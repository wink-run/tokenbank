"""设备网络：签发设备证书、地址簿、吊销列表。

内容不经过这里：设备之间直连（打不通时走 TokenBank 中继，中继只转发加密的包）。
云端只管谁是谁（证书）、去哪找（地址簿）、谁被踢了（吊销）。
"""

from __future__ import annotations

import asyncio
import base64
import ipaddress
import json
import logging
import os
import time

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

import database as db
import mesh_cert
from auth import get_current_user_id
from device_identity import is_placeholder_device_name, visible_address_entries
from pg_compat import connect

logger = logging.getLogger(__name__)
router = APIRouter()

_issuer: mesh_cert.Issuer | None = None
_tables_ready = False


def issuer() -> mesh_cert.Issuer:
    global _issuer
    if _issuer is None:
        _issuer = mesh_cert.load_issuer()
    return _issuer


async def _has_column(db, table: str, column: str) -> bool:
    async with db.execute(
        "SELECT 1 FROM information_schema.columns WHERE table_name=? AND column_name=?", (table, column)
    ) as cur:
        return bool(await cur.fetchone())


async def ensure_tables() -> None:
    """建设备网络的表。最多等 8 秒：表被别的会话锁着时宁可这次请求失败，也不能一直挂着、把后端启动或别的请求拖住"""
    if _tables_ready:
        return
    try:
        await asyncio.wait_for(_ensure_tables(), timeout=8)
    except asyncio.TimeoutError:
        logger.error("[mesh] 建表超时：数据库里有会话锁着设备网络的表（查 pg_stat_activity / pg_blocking_pids）")
        raise HTTPException(503, "设备网络的数据表正被占用，稍后再试")


async def _ensure_tables() -> None:
    global _tables_ready
    async with connect() as db:
        await db.execute("""
            CREATE TABLE IF NOT EXISTS mesh_endpoints (
                device_id    TEXT PRIMARY KEY,
                user_id      INTEGER NOT NULL,
                endpoint_id  TEXT NOT NULL,
                relay_url    TEXT,
                direct_addrs TEXT,
                cert_exp     BIGINT NOT NULL DEFAULT 0,
                updated_at   BIGINT NOT NULL DEFAULT 0
            )
        """)
        # 云端回拨验证过、从外面真的连得到的地址（能当中继的前提）
        # 列已经有了就不再 ALTER：ALTER 要拿排他锁，表正被别的会话用着时会一直等，把整个设备网络卡住
        if not await _has_column(db, "mesh_endpoints", "verified_addrs"):
            await db.execute("ALTER TABLE mesh_endpoints ADD COLUMN IF NOT EXISTS verified_addrs TEXT")
        await db.execute("CREATE INDEX IF NOT EXISTS idx_mesh_endpoints_user ON mesh_endpoints(user_id)")
        await db.execute("CREATE INDEX IF NOT EXISTS idx_mesh_endpoints_endpoint ON mesh_endpoints(endpoint_id)")
        await db.execute("""
            CREATE TABLE IF NOT EXISTS mesh_revocations (
                endpoint_id TEXT PRIMARY KEY,
                device_id   TEXT NOT NULL,
                user_id     INTEGER NOT NULL,
                revoked_at  BIGINT NOT NULL
            )
        """)
        await db.execute("CREATE INDEX IF NOT EXISTS idx_mesh_revocations_user ON mesh_revocations(user_id)")
        # 新设备入网要一台已入网的设备批准（账号的第一台自动通过）
        await db.execute("""
            CREATE TABLE IF NOT EXISTS mesh_approvals (
                device_id    TEXT PRIMARY KEY,
                user_id      INTEGER NOT NULL,
                endpoint_id  TEXT NOT NULL,
                name         TEXT,
                status       TEXT NOT NULL,
                requested_at BIGINT NOT NULL,
                decided_at   BIGINT,
                decided_by   TEXT
            )
        """)
        await db.execute("CREATE INDEX IF NOT EXISTS idx_mesh_approvals_user ON mesh_approvals(user_id)")
        # 地址簿以云端为准。各端设备登记进来，别的设备只读这份，不在本地另拼一份。
        await db.execute("""
            CREATE TABLE IF NOT EXISTS mesh_address_book (
                user_id      INTEGER NOT NULL,
                device_id    TEXT NOT NULL,
                name         TEXT NOT NULL DEFAULT '',
                platform     TEXT NOT NULL DEFAULT '',
                endpoint_id  TEXT NOT NULL DEFAULT '',
                relay_url    TEXT,
                direct_addrs TEXT NOT NULL DEFAULT '[]',
                updated_at   BIGINT NOT NULL DEFAULT 0,
                PRIMARY KEY (user_id, device_id)
            )
        """)
        await db.commit()
    _tables_ready = True


async def _device_owner(device_id: str):
    async with connect() as db:
        async with db.execute("SELECT user_id, name FROM devices WHERE id=?", (device_id,)) as cur:
            row = await cur.fetchone()
    return (row[0], row[1]) if row else (None, None)


async def _revoke(db, *, user_id: int, device_id: str, endpoint_id: str) -> None:
    await db.execute(
        """INSERT INTO mesh_revocations (endpoint_id, device_id, user_id, revoked_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (endpoint_id) DO NOTHING""",
        (endpoint_id, device_id, user_id, int(time.time())),
    )


async def revoke_device(device_id: str, user_id: int) -> None:
    """删除设备时调用：它的证书作废，其他设备下一次拉吊销列表后拒绝它"""
    await ensure_tables()
    async with connect() as db:
        async with db.execute(
            "SELECT endpoint_id FROM mesh_endpoints WHERE device_id=? AND user_id=?", (device_id, user_id)
        ) as cur:
            row = await cur.fetchone()
        if row:
            await _revoke(db, user_id=user_id, device_id=device_id, endpoint_id=row[0])
            await db.execute("DELETE FROM mesh_endpoints WHERE device_id=? AND user_id=?", (device_id, user_id))
        await db.execute("DELETE FROM mesh_approvals WHERE device_id=? AND user_id=?", (device_id, user_id))
        await db.execute("DELETE FROM mesh_address_book WHERE device_id=? AND user_id=?", (device_id, user_id))
        await db.commit()


async def note_address(uid: int, device_id: str, *, name: str = "", platform: str = "",
                       endpoint_id: str = "", relay_url: str | None = None,
                       direct_addrs: list | None = None) -> None:
    """设备登记进云端地址簿。不传 direct_addrs 时保留已有地址，只刷新名字和登记时间。"""
    from device_identity import is_nameless_cli_device
    device_id = str(device_id or "").strip()
    if not uid or not device_id:
        return
    name = str(name or "").strip()
    if not name:
        _owner, db_name = await _device_owner(device_id)
        name = str(db_name or "").strip()
    if is_nameless_cli_device(name):
        return
    await ensure_tables()
    now = int(time.time())
    platform = str(platform or "").strip()
    endpoint_id = str(endpoint_id or "").strip().lower()
    relay = (str(relay_url).strip()[:200] or None) if relay_url else None
    async with connect() as conn:
        if direct_addrs is None:
            await conn.execute(
                """INSERT INTO mesh_address_book
                     (user_id, device_id, name, platform, endpoint_id, relay_url, direct_addrs, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, '[]', ?)
                   ON CONFLICT (user_id, device_id) DO UPDATE SET
                     name=CASE WHEN excluded.name <> '' THEN excluded.name ELSE mesh_address_book.name END,
                     platform=CASE WHEN excluded.platform <> '' THEN excluded.platform ELSE mesh_address_book.platform END,
                     endpoint_id=CASE WHEN excluded.endpoint_id <> '' THEN excluded.endpoint_id ELSE mesh_address_book.endpoint_id END,
                     relay_url=COALESCE(excluded.relay_url, mesh_address_book.relay_url),
                     updated_at=excluded.updated_at""",
                (uid, device_id, name, platform, endpoint_id, relay, now),
            )
        else:
            await conn.execute(
                """INSERT INTO mesh_address_book
                     (user_id, device_id, name, platform, endpoint_id, relay_url, direct_addrs, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT (user_id, device_id) DO UPDATE SET
                     name=CASE WHEN excluded.name <> '' THEN excluded.name ELSE mesh_address_book.name END,
                     platform=CASE WHEN excluded.platform <> '' THEN excluded.platform ELSE mesh_address_book.platform END,
                     endpoint_id=CASE WHEN excluded.endpoint_id <> '' THEN excluded.endpoint_id ELSE mesh_address_book.endpoint_id END,
                     relay_url=COALESCE(excluded.relay_url, mesh_address_book.relay_url),
                     direct_addrs=excluded.direct_addrs,
                     updated_at=excluded.updated_at""",
                (uid, device_id, name, platform, endpoint_id, relay, json.dumps(_clean_addrs(direct_addrs)), now),
            )
        await conn.commit()


async def release_device_account(device_id: str, user_id: int) -> None:
    """设备改登别的账号：从原账号的设备网络和云端地址簿拿掉。密钥不吊销，本机还用这把。"""
    device_id = str(device_id or "").strip()
    if not user_id or not device_id:
        return
    await ensure_tables()
    async with connect() as conn:
        await conn.execute(
            "DELETE FROM mesh_endpoints WHERE device_id=? AND user_id=?",
            (device_id, user_id),
        )
        await conn.execute(
            "DELETE FROM mesh_approvals WHERE device_id=? AND user_id=?",
            (device_id, user_id),
        )
        await conn.execute(
            "DELETE FROM mesh_address_book WHERE device_id=? AND user_id=?",
            (device_id, user_id),
        )
        await conn.commit()


async def forget_address(uid: int, device_id: str) -> None:
    device_id = str(device_id or "").strip()
    if not uid or not device_id:
        return
    await ensure_tables()
    async with connect() as conn:
        await conn.execute(
            "DELETE FROM mesh_address_book WHERE user_id=? AND device_id=?",
            (uid, device_id),
        )
        await conn.commit()


def _clean_addrs(addrs) -> list[str]:
    out = []
    for a in addrs or []:
        s = str(a or "").strip()
        if s and len(s) <= 64 and ":" in s:
            out.append(s)
    return out[:16]


# ── 证书 ──────────────────────────────────────────────────────────────────────

class CertRequest(BaseModel):
    device_id: str
    endpoint_id: str
    name: str = ""


class CleanupRequest(BaseModel):
    device_id: str = ""


@router.post("/mesh/cert")
async def request_cert(req: CertRequest, request: Request, uid: int = Depends(get_current_user_id)):
    """登录后的设备来领证书。设备要先注册（/device/register）。换了密钥（重装）时旧的那把自动吊销"""
    await ensure_tables()
    device_id = req.device_id.strip()
    endpoint_id = req.endpoint_id.strip().lower()
    owner, db_name = await _device_owner(device_id)
    # 登录后领证书可能比 /device/register 更早。还没有这条记录就补上，别报「没有注册」。
    # 连接不能也叫 db：赋值出现在函数里，Python 会把这里的 db 当成还没绑上的局部变量，直接 500。
    # 这台电脑已经有设备号就领到最早的那条上。同名且系统是一类才并，占位名不并。
    if not is_placeholder_device_name(req.name):
        from device_identity import pick_existing_device_id
        same = pick_existing_device_id(await db.list_user_device_identities(uid), req.name.strip(), "")
        if same:
            device_id = same
            owner, db_name = uid, req.name.strip() or db_name
    if owner is None:
        # 登录后领证书可能比 /device/register 更早。还没有这条记录就补上，别报「没有注册」。
        await db.upsert_device(device_id, uid, "desktop", req.name.strip(), "", "", 11430)
        owner, db_name = uid, req.name.strip() or db_name
    if owner != uid:
        raise HTTPException(404, "设备没有注册，或不属于这个账号")
    if not mesh_cert.ENDPOINT_ID_RE.match(endpoint_id):
        raise HTTPException(400, "endpoint_id 不对")
    async with connect() as conn:
        async with conn.execute("SELECT 1 FROM mesh_revocations WHERE endpoint_id=?", (endpoint_id,)) as cur:
            if await cur.fetchone():
                raise HTTPException(403, "这把设备密钥已经吊销，请在设备上重置设备网络")
        # 同一把密钥已经在本账号的另一个设备号上：本机换了设备号。挪过去即可，不能吊销这把密钥，也不必再等批准。
        async with conn.execute(
            "SELECT device_id FROM mesh_endpoints WHERE endpoint_id=? AND user_id=? AND device_id<>?",
            (endpoint_id, uid, device_id),
        ) as cur:
            moved = await cur.fetchall()
        for row in moved:
            await conn.execute("DELETE FROM mesh_endpoints WHERE device_id=? AND user_id=?", (row[0], uid))
            await conn.execute("DELETE FROM mesh_approvals WHERE device_id=? AND user_id=?", (row[0], uid))
        async with conn.execute(
            "SELECT endpoint_id, user_id FROM mesh_endpoints WHERE device_id=?", (device_id,)
        ) as cur:
            old = await cur.fetchone()
        if not moved and not old and not await _approved(conn, uid, device_id, endpoint_id, req.name.strip() or (db_name or "")):
            await conn.commit()
            raise HTTPException(403, {"code": "approval_pending", "message": "等我已入网的设备批准"})
        if old and old[0] != endpoint_id:
            await _revoke(conn, user_id=uid, device_id=device_id, endpoint_id=old[0])
        # 同一把密钥只能属于一台设备（别的账号占着时不挪）
        async with conn.execute(
            "SELECT device_id FROM mesh_endpoints WHERE endpoint_id=? AND device_id<>?", (endpoint_id, device_id)
        ) as cur:
            if await cur.fetchone():
                raise HTTPException(409, "这把设备密钥已经被另一台设备用了")
        cert, exp = mesh_cert.issue_cert(issuer(), user_id=uid, device_id=device_id, endpoint_id=endpoint_id,
                                         name=req.name.strip() or (db_name or ""))
        await conn.execute(
            """INSERT INTO mesh_endpoints (device_id, user_id, endpoint_id, cert_exp, updated_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT (device_id) DO UPDATE SET user_id=excluded.user_id, endpoint_id=excluded.endpoint_id,
                 cert_exp=excluded.cert_exp, updated_at=excluded.updated_at""",
            (device_id, uid, endpoint_id, exp, int(time.time())),
        )
        await conn.commit()
    await note_address(uid, device_id, name=req.name.strip() or (db_name or ""), endpoint_id=endpoint_id)
    iss = issuer()
    return {
        "cert": cert,
        "expires_at": exp,
        "user_id": str(uid),
        "issuer_keys": mesh_cert.issuer_keys(iss),
        "relay_urls": _relay_urls_for(request),
    }


# ── 新设备批准 ────────────────────────────────────────────────────────────────

def _approval_required() -> bool:
    return os.environ.get("MESH_REQUIRE_APPROVAL", "1") != "0"


async def _approved(db, uid: int, device_id: str, endpoint_id: str, name: str) -> bool:
    """这台能不能领证书：批准过；或者账号下还没有已入网的设备（第一台）；或者关了批准。没批准的记成待批准"""
    async with db.execute("SELECT status FROM mesh_approvals WHERE device_id=? AND user_id=?", (device_id, uid)) as cur:
        row = await cur.fetchone()
    if row and row[0] == "approved":
        return True
    async with db.execute("SELECT COUNT(*) FROM mesh_endpoints WHERE user_id=?", (uid,)) as cur:
        joined = (await cur.fetchone())[0]
    now = int(time.time())
    if joined == 0 or not _approval_required():
        await db.execute(
            """INSERT INTO mesh_approvals (device_id, user_id, endpoint_id, name, status, requested_at, decided_at, decided_by)
               VALUES (?, ?, ?, ?, 'approved', ?, ?, ?)
               ON CONFLICT (device_id) DO UPDATE SET status='approved', endpoint_id=excluded.endpoint_id, decided_at=excluded.decided_at""",
            (device_id, uid, endpoint_id, name, now, now, "first" if joined == 0 else "auto"),
        )
        return True
    await db.execute(
        """INSERT INTO mesh_approvals (device_id, user_id, endpoint_id, name, status, requested_at)
           VALUES (?, ?, ?, ?, 'pending', ?)
           ON CONFLICT (device_id) DO UPDATE SET endpoint_id=excluded.endpoint_id, name=excluded.name,
             requested_at=excluded.requested_at, status='pending'""",
        (device_id, uid, endpoint_id, name, now),
    )
    return False


def _verify_device_sig(endpoint_id: str, text: str, sig: str) -> bool:
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    try:
        pub = Ed25519PublicKey.from_public_bytes(bytes.fromhex(endpoint_id))
        pub.verify(base64.urlsafe_b64decode(sig + "=" * (-len(sig) % 4)), text.encode())
        return True
    except (InvalidSignature, ValueError):
        return False


@router.get("/mesh/pending")
async def list_pending(uid: int = Depends(get_current_user_id)):
    """等批准的新设备"""
    await ensure_tables()
    async with connect() as db:
        async with db.execute(
            "SELECT device_id, endpoint_id, name, requested_at FROM mesh_approvals WHERE user_id=? AND status='pending' ORDER BY requested_at",
            (uid,),
        ) as cur:
            rows = await cur.fetchall()
    return {"pending": [{"device_id": r[0], "endpoint_id": r[1], "name": r[2] or "", "requested_at": r[3]} for r in rows]}


class DecisionRequest(BaseModel):
    device_id: str                 # 要批准 / 拒绝的新设备
    approver_device_id: str        # 已入网、做决定的这台
    approve: bool = True
    sig: str                       # 做决定的设备用设备密钥签 `tb-mesh-approve|<新设备>|<新设备的 endpoint_id>|<approve|reject>`


@router.post("/mesh/approve")
async def decide(req: DecisionRequest, uid: int = Depends(get_current_user_id)):
    """已入网的设备批准或拒绝新设备。要那台设备的签名：只有登录令牌（比如密码泄露）加不了设备"""
    await ensure_tables()
    async with connect() as db:
        async with db.execute(
            "SELECT endpoint_id FROM mesh_endpoints WHERE device_id=? AND user_id=?", (req.approver_device_id, uid)
        ) as cur:
            approver = await cur.fetchone()
        if not approver:
            raise HTTPException(403, "只有已入网的设备能批准")
        async with db.execute(
            "SELECT endpoint_id FROM mesh_approvals WHERE device_id=? AND user_id=? AND status='pending'", (req.device_id, uid)
        ) as cur:
            pending = await cur.fetchone()
        if not pending:
            raise HTTPException(404, "没有这台等批准的设备")
        verb = "approve" if req.approve else "reject"
        if not _verify_device_sig(approver[0], f"tb-mesh-approve|{req.device_id}|{pending[0]}|{verb}", req.sig):
            raise HTTPException(403, "签名不对")
        if req.approve:
            await db.execute(
                "UPDATE mesh_approvals SET status='approved', decided_at=?, decided_by=? WHERE device_id=? AND user_id=?",
                (int(time.time()), req.approver_device_id, req.device_id, uid),
            )
        else:
            await db.execute("DELETE FROM mesh_approvals WHERE device_id=? AND user_id=?", (req.device_id, uid))
        await db.commit()
    return {"ok": True, "device_id": req.device_id, "approved": req.approve}


def _relay_urls_for(request: Request) -> list[str]:
    """配了 MESH_RELAY_URLS 用配的；没配就用后端内置的中继（按这次请求的域名算地址），开箱即用"""
    configured = mesh_cert.relay_urls()
    if configured:
        return configured
    import mesh_relay
    if not mesh_relay.enabled():
        return []
    url = mesh_relay.own_relay_url(request)
    return [url] if url else []


# ── 地址簿 ────────────────────────────────────────────────────────────────────

class AddressRequest(BaseModel):
    device_id: str
    endpoint_id: str
    relay_url: str = ""
    direct_addrs: list[str] = Field(default_factory=list)


def _split_addr(addr: str):
    """'1.2.3.4:41750' / '[2408::1]:41750' → (host, port)；不合法返回 None"""
    a = str(addr or "").strip()
    try:
        if a.startswith("["):
            host, _, port = a[1:].partition("]:")
        else:
            host, _, port = a.rpartition(":")
        ip = ipaddress.ip_address(host)
        return ip, int(port)
    except ValueError:
        return None


def _ip_global(ip: str) -> bool:
    try:
        return ipaddress.ip_address(str(ip or "").strip()).is_global
    except ValueError:
        return False


def _client_ip(request: Request) -> str:
    """设备出口 IP。前面还有反代时 X-Real-IP 是那一层，真实来源在 X-Forwarded-For 最前面。"""
    for part in (request.headers.get("x-forwarded-for") or "").split(","):
        ip = part.strip()
        if _ip_global(ip):
            return ip
    real = (request.headers.get("x-real-ip") or "").strip()
    if _ip_global(real):
        return real
    return request.client.host if request.client else ""


def _public(ip) -> bool:
    """云端只回拨公网地址：局域网、运营商 NAT（100.64/10，Tailscale 也在这里）、回环、链路本地都跳过"""
    if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_unspecified or ip.is_reserved:
        return False
    if ip.version == 4 and ip in ipaddress.ip_network("100.64.0.0/10"):
        return False
    return True


async def _dial_back(addrs: list[str], endpoint_id: str) -> list[str]:
    """同时回拨每个公网地址的 http://<地址>/mesh/ping，回的 endpoint_id 对得上才算「从外面连得到」。
    一台电脑常有好几个公网 IPv6 地址：并发、最多 8 个、每个 2 秒，整体 3 秒内一定返回，不拖慢设备的同步"""
    import asyncio
    import httpx
    targets = []
    for a in addrs:
        hp = _split_addr(a)
        if hp and _public(hp[0]):
            targets.append((a, f"[{hp[0]}]" if hp[0].version == 6 else str(hp[0]), hp[1]))
    targets = targets[:8]
    if not targets:
        return []
    async with httpx.AsyncClient(timeout=2.0, trust_env=False) as client:
        async def one(a, host, port):
            try:
                r = await client.get(f"http://{host}:{port}/mesh/ping")
                return a if r.status_code == 200 and str(r.json().get("endpoint_id", "")).lower() == endpoint_id else None
            except Exception:
                return None
        try:
            got = await asyncio.wait_for(asyncio.gather(*(one(*t) for t in targets)), timeout=3.0)
        except asyncio.TimeoutError:
            return []
    return [a for a in got if a]


@router.post("/mesh/address")
async def publish_address(req: AddressRequest, request: Request, uid: int = Depends(get_current_user_id)):
    """设备隔一段时间报一次自己在哪；云端回拨验证哪些地址从外面连得到，并告诉设备它的出口 IP"""
    await ensure_tables()
    endpoint_id = req.endpoint_id.strip().lower()
    addrs = _clean_addrs(req.direct_addrs)
    verified = await _dial_back(addrs, endpoint_id) if os.environ.get("MESH_DIAL_BACK", "1") != "0" else []
    async with connect() as db:
        cur = await db.execute(
            """UPDATE mesh_endpoints SET relay_url=?, direct_addrs=?, verified_addrs=?, updated_at=?
               WHERE device_id=? AND user_id=? AND endpoint_id=?""",
            (req.relay_url.strip()[:200] or None, json.dumps(addrs), json.dumps(verified), int(time.time()),
             req.device_id.strip(), uid, endpoint_id),
        )
        await db.commit()
    if getattr(cur, "rowcount", 1) == 0:
        raise HTTPException(404, "这台设备还没领证书")
    await note_address(
        uid, req.device_id.strip(), endpoint_id=endpoint_id,
        relay_url=req.relay_url.strip(), direct_addrs=addrs,
    )
    observed = _client_ip(request)
    return {"ok": True, "verified": verified, "observed_ip": observed}


class AddressBookEntry(BaseModel):
    device_id: str
    name: str = ""
    platform: str = ""
    endpoint_id: str = ""
    relay_url: str = ""
    direct_addrs: list[str] = Field(default_factory=list)


@router.post("/mesh/address-book")
async def register_address_book(req: AddressBookEntry, uid: int = Depends(get_current_user_id)):
    """端侧设备把自己登记进云端地址簿。设备要先属于这个账号。"""
    device_id = req.device_id.strip()
    owner = await db.get_device_owner(device_id)
    if owner != uid:
        raise HTTPException(404, "设备没有注册，或不属于这个账号")
    await note_address(
        uid, device_id, name=req.name, platform=req.platform, endpoint_id=req.endpoint_id,
        relay_url=req.relay_url, direct_addrs=req.direct_addrs,
    )
    return {"ok": True}


@router.post("/mesh/address-book/reset")
async def reset_address_book(uid: int = Depends(get_current_user_id)):
    """清空这个账号的云端地址簿。各端再把自己登记进来。"""
    await ensure_tables()
    async with connect() as conn:
        await conn.execute("DELETE FROM mesh_address_book WHERE user_id=?", (uid,))
        await conn.commit()
    return {"ok": True}


@router.get("/mesh/address-book")
async def get_address_book(uid: int = Depends(get_current_user_id)):
    """云端地址簿。端侧只显示这里有的设备。"""
    await ensure_tables()
    async with connect() as conn:
        async with conn.execute(
            """SELECT device_id, name, platform, endpoint_id, relay_url, direct_addrs, updated_at
               FROM mesh_address_book WHERE user_id=? ORDER BY updated_at DESC""",
            (uid,),
        ) as cur:
            rows = await cur.fetchall()
    return {"devices": visible_address_entries(rows)}


@router.get("/mesh/revoked-endpoints")
async def revoked_endpoints(request: Request):
    """给官方中继用：被吊销的设备密钥和签发方公钥（带 MESH_RELAY_ACCESS_TOKEN）"""
    want = os.environ.get("MESH_RELAY_ACCESS_TOKEN", "")
    if not want or request.headers.get("authorization", "") != f"Bearer {want}":
        raise HTTPException(401, "unauthorized")
    await ensure_tables()
    async with connect() as db:
        async with db.execute("SELECT endpoint_id FROM mesh_revocations ORDER BY revoked_at DESC LIMIT 100000") as cur:
            rows = await cur.fetchall()
    return {"endpoints": [r[0] for r in rows], "issuer_keys": mesh_cert.issuer_keys(issuer())}


@router.post("/mesh/cleanup")
async def cleanup_devices(req: CleanupRequest, uid: int = Depends(get_current_user_id)):
    """同一台电脑有多个设备号时，只留最早的那条。入网记录挪到留下的号上，其余删掉。"""
    from device_identity import duplicate_ids
    await ensure_tables()
    caller = req.device_id.strip()
    rows = await db.list_user_device_identities(uid)
    plan = duplicate_ids(rows)
    removed = []
    adopt = caller
    async with connect() as conn:
        for keep, extras in plan.items():
            async with conn.execute(
                "SELECT endpoint_id FROM mesh_endpoints WHERE device_id=? AND user_id=?", (keep, uid),
            ) as cur:
                keep_ep = await cur.fetchone()
            async with conn.execute(
                "SELECT 1 FROM mesh_approvals WHERE device_id=? AND user_id=?", (keep, uid),
            ) as cur:
                keep_approval = await cur.fetchone()
            for extra in extras:
                if caller == extra:
                    adopt = keep
                async with conn.execute(
                    "SELECT endpoint_id FROM mesh_endpoints WHERE device_id=? AND user_id=?", (extra, uid),
                ) as cur:
                    extra_ep = await cur.fetchone()
                # 留下的号还没入网、重复号已经入网：把证书挪过去，不要把正在用的密钥吊销掉
                if extra_ep and not keep_ep:
                    await conn.execute(
                        "UPDATE mesh_endpoints SET device_id=? WHERE device_id=? AND user_id=?",
                        (keep, extra, uid),
                    )
                    keep_ep = extra_ep
                elif extra_ep:
                    await _revoke(conn, user_id=uid, device_id=extra, endpoint_id=extra_ep[0])
                    await conn.execute(
                        "DELETE FROM mesh_endpoints WHERE device_id=? AND user_id=?", (extra, uid),
                    )
                async with conn.execute(
                    "SELECT 1 FROM mesh_approvals WHERE device_id=? AND user_id=?", (extra, uid),
                ) as cur:
                    extra_approval = await cur.fetchone()
                if keep_approval:
                    await conn.execute(
                        "DELETE FROM mesh_approvals WHERE device_id=? AND user_id=?", (extra, uid),
                    )
                elif extra_approval:
                    await conn.execute(
                        "UPDATE mesh_approvals SET device_id=? WHERE device_id=? AND user_id=?",
                        (keep, extra, uid),
                    )
                    keep_approval = True
                await conn.execute("DELETE FROM devices WHERE id=? AND user_id=?", (extra, uid))
                async with conn.execute(
                    "SELECT 1 FROM mesh_address_book WHERE device_id=? AND user_id=?", (keep, uid),
                ) as cur:
                    keep_book = await cur.fetchone()
                if keep_book:
                    await conn.execute(
                        "DELETE FROM mesh_address_book WHERE device_id=? AND user_id=?", (extra, uid),
                    )
                else:
                    await conn.execute(
                        "UPDATE mesh_address_book SET device_id=? WHERE device_id=? AND user_id=?",
                        (keep, extra, uid),
                    )
                removed.append({"id": extra, "kept": keep})
        await conn.commit()
    return {"ok": True, "removed": removed, "device_id": adopt}


@router.get("/mesh/peers")
async def list_peers(uid: int = Depends(get_current_user_id)):
    """本账号所有入网设备（不含已吊销的）。地址超过 2 小时没更新的不给直连地址，免得白拨。
    设备大约每 30 分钟报一次，漏报一轮仍算新的。"""
    await ensure_tables()
    now = int(time.time())
    async with connect() as db:
        async with db.execute(
            """SELECT m.device_id, m.endpoint_id, m.relay_url, m.direct_addrs, m.updated_at, m.cert_exp,
                      d.name, d.online, d.last_seen, m.verified_addrs
               FROM mesh_endpoints m JOIN devices d ON d.id = m.device_id
               WHERE m.user_id=? AND m.cert_exp > ?
                 AND NOT EXISTS (SELECT 1 FROM mesh_revocations r WHERE r.endpoint_id = m.endpoint_id)""",
            (uid, now),
        ) as cur:
            rows = await cur.fetchall()
    peers = []
    for r in rows:
        fresh = now - int(r[4] or 0) < 2 * 3600
        try:
            addrs = json.loads(r[3] or "[]") if fresh else []
        except json.JSONDecodeError:
            addrs = []
        try:
            verified = json.loads(r[9] or "[]") if fresh else []
        except (json.JSONDecodeError, TypeError):
            verified = []
        peers.append({
            "device_id": r[0], "endpoint_id": r[1], "relay_url": r[2] or None, "direct_addrs": addrs,
            "verified_addrs": verified,
            "name": r[6] or "", "online": bool(r[7]), "last_seen": r[8], "address_updated_at": int(r[4] or 0),
        })
    return {"peers": peers}


@router.get("/mesh/revocations")
async def list_revocations(uid: int = Depends(get_current_user_id)):
    await ensure_tables()
    async with connect() as db:
        async with db.execute(
            "SELECT endpoint_id, device_id, revoked_at FROM mesh_revocations WHERE user_id=? ORDER BY revoked_at DESC LIMIT 500",
            (uid,),
        ) as cur:
            rows = await cur.fetchall()
    # 带上现在的签发公钥：服务端换了钥匙，设备看到自己的证书不是这几把签的就马上重领
    return {
        "revoked": [{"endpoint_id": r[0], "device_id": r[1], "revoked_at": r[2]} for r in rows],
        "issuer_keys": mesh_cert.issuer_keys(issuer()),
    }
