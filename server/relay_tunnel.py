"""手机经官方中继连自己的桌面版。

桌面版没有对外的管理口，但一直连着云端的 /ws/worker。手机工作台的 /api/* 请求打到
  /device/{device_id}/tunnel/api/...
云端核对账号、设备归属和中继包月，再把请求经那条连接转给桌面版：
  云端 → 桌面 {type:'tunnel_request', tid, method, path, body}
  桌面 → 云端 {type:'tunnel_response', tid, status, body}           普通请求，一次回完
  桌面 → 云端 {type:'tunnel_event', tid, chunk} … {type:'tunnel_end', tid}  /api/bridge/events 的事件流，原样转发
  云端 → 桌面 {type:'tunnel_close', tid}                              手机断开了，桌面停止推送
中继包月用积分兑换，按天数累加，没开通或到期时回 402。
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import secrets
import time
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse

import database as db
from auth import decode_token, get_current_user_id
from pg_compat import connect
from worker_pool import pool, worker_owner_id

logger = logging.getLogger("server")
router = APIRouter()

PASS_CREDITS = float(os.getenv("RELAY_PASS_CREDITS", "10000"))
PASS_DAYS = int(os.getenv("RELAY_PASS_DAYS", "30"))
REQUEST_TIMEOUT_SEC = float(os.getenv("RELAY_TUNNEL_TIMEOUT_SEC", "120"))
MAX_BODY = 20 * 1024 * 1024
STREAM_PATHS = {"api/bridge/events"}

_tables_ready = False


async def ensure_tables() -> None:
    global _tables_ready
    if _tables_ready:
        return
    async with connect() as conn:
        await conn.execute("""
            CREATE TABLE IF NOT EXISTS relay_passes (
                user_id    INTEGER PRIMARY KEY,
                expires_at BIGINT NOT NULL DEFAULT 0,
                updated_at BIGINT NOT NULL DEFAULT 0
            )
        """)
        await conn.commit()
    _tables_ready = True


async def pass_expires_at(user_id: int) -> int:
    await ensure_tables()
    async with connect() as conn:
        async with conn.execute("SELECT expires_at FROM relay_passes WHERE user_id=?", (user_id,)) as cur:
            row = await cur.fetchone()
    return int(row[0]) if row else 0


def _pass_view(expires_at: int, now: Optional[float] = None) -> dict:
    now = time.time() if now is None else now
    return {
        "active": expires_at > now,
        "expires_at": expires_at,
        "price_credits": PASS_CREDITS,
        "days": PASS_DAYS,
    }


async def buy_pass(user_id: int, now: Optional[float] = None) -> dict:
    """扣积分续一期（和雇佣智能体一样走 deduct_credits）。没到期的接着往后加，到期了从现在算"""
    now = time.time() if now is None else now
    ok, balance = await db.deduct_credits(user_id, PASS_CREDITS, model_name=f"relay_pass:{PASS_DAYS}d", tier="relay")
    if not ok:
        raise HTTPException(402, "insufficient_credits")
    expires_at = max(await pass_expires_at(user_id), int(now)) + PASS_DAYS * 86400
    async with connect() as conn:
        await conn.execute(
            "INSERT INTO relay_passes(user_id, expires_at, updated_at) VALUES(?,?,?) "
            "ON CONFLICT (user_id) DO UPDATE SET expires_at=excluded.expires_at, updated_at=excluded.updated_at",
            (user_id, expires_at, int(now)),
        )
        await conn.commit()
    return {**_pass_view(expires_at, now), "balance": balance}


@router.get("/relay/pass")
async def get_pass(uid: int = Depends(get_current_user_id)):
    return _pass_view(await pass_expires_at(uid))


@router.post("/relay/pass")
async def post_pass(uid: int = Depends(get_current_user_id)):
    return await buy_pass(uid)


# ── 转发 ──────────────────────────────────────────────────────────────────────

def _request_user(request: Request) -> Optional[int]:
    """账号令牌：Authorization、X-TokenBank-Auth（App 连后端时带的头），或 tb_auth 参数（EventSource 带不了头）"""
    raw = request.headers.get("authorization") or ""
    token = raw[7:].strip() if raw.lower().startswith("bearer ") else ""
    token = token or request.headers.get("x-tokenbank-auth") or request.query_params.get("tb_auth") or ""
    return decode_token(token) if token else None


def find_device_worker(user_id: int, device_id: str):
    for w in list(pool._workers):
        if getattr(w, "device_id", "") == device_id and worker_owner_id(w) == user_id:
            return w
    return None


def _forward_path(path: str, request: Request) -> str:
    q = [(k, v) for k, v in request.query_params.multi_items() if k != "tb_auth"]
    qs = "&".join(f"{k}={v}" for k, v in q)
    return "/" + path + (f"?{qs}" if qs else "")


def _waiters(worker) -> dict:
    return worker.tunnels


def on_worker_message(worker, msg: dict) -> bool:
    """/ws/worker 收到的中转回包；是中转消息返回 True"""
    kind = msg.get("type")
    if kind not in ("tunnel_response", "tunnel_event", "tunnel_end"):
        return False
    q = _waiters(worker).get(str(msg.get("tid") or ""))
    if q is not None:
        q.put_nowait(msg)
    return True


def on_worker_closed(worker) -> None:
    for q in list(_waiters(worker).values()):
        q.put_nowait({"type": "tunnel_end", "error": "device_offline"})
    _waiters(worker).clear()


def _error(status: int, code: str) -> JSONResponse:
    return JSONResponse({"ok": False, "error": code}, status_code=status)


@router.api_route("/device/{device_id}/tunnel/{path:path}", methods=["GET", "POST", "PUT", "DELETE"])
async def tunnel(device_id: str, path: str, request: Request):
    uid = _request_user(request)
    if not uid:
        return _error(401, "auth_required")
    if not path.startswith("api/"):
        return _error(404, "not_found")
    if await db.get_device_owner(device_id) != uid:
        return _error(404, "device_not_found")
    if await pass_expires_at(uid) <= time.time():
        return _error(402, "relay_pass_required")
    worker = find_device_worker(uid, device_id)
    if worker is None:
        return _error(503, "device_offline")

    body = await request.body()
    if len(body) > MAX_BODY:
        return _error(413, "payload_too_large")
    tid = secrets.token_hex(8)
    q: asyncio.Queue = asyncio.Queue()
    _waiters(worker)[tid] = q
    req = {
        "type": "tunnel_request",
        "tid": tid,
        "method": request.method,
        "path": _forward_path(path, request),
        "body": body.decode("utf-8", "replace") if body else None,
    }
    try:
        await worker.send(req)
    except Exception:
        _waiters(worker).pop(tid, None)
        return _error(503, "device_offline")

    if path in STREAM_PATHS and request.method == "GET":
        return StreamingResponse(_stream(worker, tid, q, request), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})

    try:
        msg = await asyncio.wait_for(q.get(), timeout=REQUEST_TIMEOUT_SEC)
    except asyncio.TimeoutError:
        return _error(504, "device_timeout")
    finally:
        _waiters(worker).pop(tid, None)
    if msg.get("type") != "tunnel_response":
        return _error(503, msg.get("error") or "device_offline")
    status = int(msg.get("status") or 200)
    payload = msg.get("body")
    content = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False)
    return Response(content=content, status_code=status, media_type="application/json")


async def _stream(worker, tid: str, q: asyncio.Queue, request: Request):
    try:
        while True:
            try:
                msg = await asyncio.wait_for(q.get(), timeout=25)
            except asyncio.TimeoutError:
                if await request.is_disconnected():
                    break
                yield ": ping\n\n"
                continue
            if msg.get("type") != "tunnel_event":
                break
            yield str(msg.get("chunk") or "")
    finally:
        _waiters(worker).pop(tid, None)
        try:
            await worker.send({"type": "tunnel_close", "tid": tid})
        except Exception:
            pass

