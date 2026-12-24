"""Single-worker reverse tunnel. Device sockets never choose the recipient of a request."""
import asyncio
import base64
import logging
import re
import secrets
import time
from urllib.parse import quote

import jwt
from fastapi import APIRouter, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, StreamingResponse

import auth
from db_pool import get_pool

router = APIRouter()
_peers = {}
_MAX = 10 * 1024 * 1024
_AGENT = re.compile(r"v1/agent/(?:harnesses|responses(?:/[\w.-]+(?:/cancel)?)?|files/[\w-]+/[^/]+)")
_HEADERS = ('authorization', 'x-api-key', 'idempotency-key', 'content-type', 'range', 'x-tokenbank-bridge')


class Peer:
    def __init__(self, ws):
        self.ws = ws
        self.pending = {}
        self.modes = set()
        self.lock = asyncio.Lock()

    async def send(self, msg):
        async with self.lock:
            await asyncio.wait_for(self.ws.send_json(msg), 15)

    def abort(self, key):
        q = self.pending.pop(key, None)
        if q is not None:
            while not q.empty():
                q.get_nowait()
            q.put_nowait({'error': True})


def live(uid, device):
    peer = _peers.get((uid, device))
    return {k: bool(peer and k in peer.modes) for k in ('mobile', 'agent')}


@router.websocket("/ws/pro")
async def tunnel(ws: WebSocket):
    await ws.accept()
    token = ws.headers.get('authorization', '').removeprefix('Bearer ')
    uid = auth.decode_token(token)
    device = ws.query_params.get('device', '')
    if not uid or not await get_pool().fetchval(
            "SELECT 1 FROM devices WHERE id=$1 AND user_id=$2", device, uid):
        await ws.close(4403)
        return
    key = uid, device
    peer = Peer(ws)
    peer.uid = uid
    peer.device = device
    old = _peers.get(key)
    _peers[key] = peer
    try:
        if old:
            await old.ws.close(4000)
        while _peers.get(key) is peer:
            msg = await asyncio.wait_for(ws.receive_json(), 70)
            if 'modes' in msg:
                if auth.decode_token(token) != uid:
                    break
                peer.modes = set(msg['modes']) & {'mobile', 'agent'}
                await peer.send({'pong': True})
                continue
            rid = msg.get('id')
            q = peer.pending.get(rid)
            if q is not None:
                if q.full():
                    peer.abort(rid)
                    await peer.send({'cancel': rid})
                else:
                    q.put_nowait(msg)
    except (WebSocketDisconnect, asyncio.TimeoutError, RuntimeError, ValueError):
        pass
    finally:
        if _peers.get(key) is peer:
            _peers.pop(key)
        for rid in list(peer.pending):
            peer.abort(rid)
        try:
            await ws.close()
        except RuntimeError:
            pass


async def authorize(device=None, uid=None, endpoint=None):
    row = await get_pool().fetchrow("""
        SELECT d.id,d.user_id,a.valid_until FROM devices d
        LEFT JOIN pro_accounts a ON a.uid=d.user_id
        WHERE (($1::text IS NOT NULL AND d.pro_endpoint=$1) OR (d.id=$2 AND d.user_id=$3))
        AND EXISTS(SELECT 1 FROM system_config WHERE key='pro_relay_enabled' AND value='1')
    """, endpoint, device, uid)
    if not row:
        raise HTTPException(404, 'relay_unavailable')
    if (row['valid_until'] or 0) <= time.time():
        raise HTTPException(403, 'pro_required')
    peer = _peers.get((row['user_id'], row['id']))
    if not peer or ('agent' if endpoint else 'mobile') not in peer.modes:
        raise HTTPException(503, 'device_offline')
    return peer


async def forward(request, peer, path, endpoint=None, ticket=False):
    if len(peer.pending) >= 64:
        raise HTTPException(429, 'device_busy')
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > _MAX:
            raise HTTPException(413, 'request_too_large')
        body.extend(chunk)
    rid = secrets.token_hex(16)
    q = peer.pending[rid] = asyncio.Queue(64)
    headers = {k: request.headers[k] for k in _HEADERS if k in request.headers}
    query = request.url.query
    if ticket:
        headers.pop('authorization', None)
        query = 'download=1' if request.query_params.get('download') == '1' else ''
    url = '/' + quote(path, safe='/:-._~') + ('?' + query if query else '')

    async def cleanup():
        if peer.pending.pop(rid, None) is not None:
            try:
                await peer.send({'cancel': rid})
            except Exception:
                pass

    is_events = path in ('api/events', 'api/bridge/events')

    async def stream():
        next_check = time.time() + 20
        size = len(body)
        count = 0
        try:
            while True:
                msg = await asyncio.wait_for(q.get(), 660)
                if msg.get('error'):
                    raise RuntimeError('relay interrupted')
                if msg.get('end'):
                    peer.pending.pop(rid, None)
                    return
                if is_events and time.time() >= next_check:
                    try:
                        if await authorize(device=peer.device, uid=peer.uid) is not peer:
                            return
                    except HTTPException:
                        return
                    next_check = time.time() + 20
                chunk = base64.b64decode(msg['data'], validate=True)
                size += len(chunk)
                yield chunk
                count += 1
                if count % 8 == 0:
                    await peer.send({'ack': rid})
        finally:
            await cleanup()
            try:
                await get_pool().execute('''INSERT INTO pro_usage(uid,calls,bytes) VALUES($1,1,$2)
                    ON CONFLICT(uid) DO UPDATE SET calls=pro_usage.calls+1,bytes=pro_usage.bytes+excluded.bytes''',
                    peer.uid, size)
            except Exception:
                logging.getLogger('server').warning('Pro usage update failed', exc_info=True)

    try:
        await peer.send(dict(id=rid, method=request.method, url=url, headers=headers,
                             endpoint=endpoint, ticket=ticket, body=base64.b64encode(body).decode()))
        head = await asyncio.wait_for(q.get(), 660 if endpoint else 120)
        if not 200 <= head.get('status', 0) <= 599:
            raise HTTPException(502, 'device_disconnected')
        # Device-supplied data must never run scripts in the cloud portal's origin.
        out = {'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no',
               'Content-Security-Policy': "sandbox; default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'",
               'X-Content-Type-Options': 'nosniff'}
        for key, value in head.get('headers', {}).items():
            if key.lower() in ('content-type', 'content-range', 'accept-ranges', 'content-length', 'content-disposition'):
                if '\r' not in str(value) and '\n' not in str(value):
                    out[key] = str(value)
        return StreamingResponse(stream(), status_code=head['status'], headers=out)
    except asyncio.TimeoutError:
        await cleanup()
        raise HTTPException(504, 'relay_timeout')
    except BaseException:
        await cleanup()
        raise


@router.api_route('/relay/{endpoint}/v1/agent/{tail:path}', methods=['GET','POST','HEAD'])
async def agent(request: Request, endpoint: str, tail: str):
    path = 'v1/agent/' + tail
    if not _AGENT.fullmatch(path):
        raise HTTPException(404)
    if not tail.startswith('files/') and not (request.headers.get('authorization') or request.headers.get('x-api-key')):
        raise HTTPException(401, 'api_key_required')
    return await forward(request, await authorize(endpoint=endpoint), path, endpoint)


@router.api_route('/relay/mobile/{device}/api/{tail:path}', methods=['GET','POST','PUT','PATCH','DELETE','HEAD'])
async def mobile(request: Request, device: str, tail: str):
    token = request.headers.get('authorization', '').removeprefix('Bearer ')
    uid = auth.decode_token(token)
    ticket = False
    if not uid and request.method in ('GET','HEAD'):
        if tail in ('events', 'bridge/events') or tail.startswith('fs/'):
            raw = tail.split('/')[1] if tail.startswith('fs/') else request.query_params.get('t', '')
            try:
                data = jwt.decode(raw, auth.SECRET_KEY, algorithms=[auth.ALGORITHM], audience='pro-media',
                                  options={'require': ['exp']})
                if data['device'] == device:
                    uid = int(data['uid'])
                    ticket = True
            except (jwt.InvalidTokenError, KeyError, ValueError):
                pass
    if not uid:
        raise HTTPException(401)
    peer = await authorize(device=device, uid=uid)
    if tail == 'auth/url-token' and request.method == 'POST':
        exp = min(int(time.time()) + 3600, jwt.decode(token, auth.SECRET_KEY, algorithms=[auth.ALGORITHM])['exp'])
        scoped = jwt.encode(dict(uid=uid, device=device, exp=exp, aud='pro-media'),
                            auth.SECRET_KEY, algorithm=auth.ALGORITHM)
        return JSONResponse({'token': scoped}, headers={'Cache-Control': 'no-store'})
    return await forward(request, peer, 'api/' + tail, ticket=ticket)
