"""设备注册、心跳、列表、删除"""

import secrets
import time

import jwt

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

import database as db
from auth import ALGORITHM, SECRET_KEY, get_current_user_id
from device_assets import devices_with_assets

router = APIRouter()


class RegisterRequest(BaseModel):
    type: str = "desktop"
    name: str = ""
    platform: str = ""
    version: str = ""
    gateway_port: int = 11430
    device_id: str = ""


class HeartbeatRequest(BaseModel):
    device_id: str
    online: bool = True
    stats: dict = Field(default_factory=dict)
    # 客户端升级后心跳可刷新设备元数据，避免 DB 长期滞留旧版本/错误 type
    version: str = ""
    name: str = ""
    platform: str = ""
    type: str = ""
    # 自建后端的管理口地址；旧客户端不带时不改库里的
    admin_urls: list[str] | None = None


@router.post("/device/register")
async def register_device(req: RegisterRequest, uid: int = Depends(get_current_user_id)):
    sent = req.device_id.strip()
    device_id = sent
    owner_id = await db.get_device_owner(device_id) if device_id else None
    if owner_id is not None and owner_id != uid:
        # 这个 id 是别人的，本机另外生成，不能并到对方那条记录上
        device_id = ""
        owner_id = None
    # Docker 每次重建本地文件会丢，带上来的是新 id。同名 CLI 复用已有的那条。
    # 占位名不按名字并。真实电脑名已经有记录时，下面会沿用，不再新建。
    owned_by_user = owner_id == uid
    same_cli = None
    if (req.type or "").strip() == "cli" and not db.is_placeholder_device_name(req.name):
        same_cli = await db.find_device_by_identity(uid, req.name, req.platform, type_="cli")
    reused = db.reuse_cli_device_id(owned_by_user, same_cli, req.type, req.name)
    if reused:
        device_id = reused
    if not device_id:
        device_id = "dev-" + secrets.token_hex(8)
    # 这台电脑已经有记录就沿用，不要因为本机又生成了一个号再开一条。
    # 占位名（桌面设备 / CLI）不在这里复用，两台机器会分不清。
    if not owned_by_user and not db.is_placeholder_device_name(req.name):
        from device_identity import pick_existing_device_id
        same = pick_existing_device_id(await db.list_user_device_identities(uid), req.name, req.platform)
        if same:
            device_id = same
    # 领证书时若比注册更早，会先补一条没有系统的记录。已经有同名电脑就删掉这条，不留第二个设备号。
    if owned_by_user and device_id and sent and sent == device_id and not db.is_placeholder_device_name(req.name):
        from device_identity import pick_existing_device_id
        rows = await db.list_user_device_identities(uid)
        current = next((r for r in rows if r["id"] == device_id), None)
        same = pick_existing_device_id([r for r in rows if r["id"] != device_id], req.name, req.platform)
        if same and current is not None and not str(current.get("platform") or "").strip():
            await db.delete_device(device_id, uid)
            device_id = same
    row = await db.upsert_device(
        device_id=device_id,
        user_id=uid,
        type_=req.type,
        name=req.name,
        platform=req.platform,
        version=req.version,
        gateway_port=req.gateway_port,
    )
    if (req.type or "").strip() == "cli":
        await db.delete_cli_device_duplicates(uid, device_id, req.name, req.platform)
    return row


@router.post("/device/heartbeat")
async def device_heartbeat(req: HeartbeatRequest, uid: int = Depends(get_current_user_id)):
    # verify device belongs to this user
    owner_id = await db.get_device_owner(req.device_id)
    if owner_id != uid:
        raise HTTPException(404, "Device not found")
    stats = req.stats or {}
    inventory = stats.get("inventory")
    if isinstance(inventory, dict) and not inventory:
        inventory = None
    await db.record_device_heartbeat(
        device_id=req.device_id,
        user_id=uid,
        online=req.online,
        calls=int(stats.get("calls", 0)),
        errors=int(stats.get("errors", 0)),
        providers=int(stats.get("providers_active", 0)),
        inventory=inventory,
        version=req.version.strip(),
        name=req.name.strip(),
        platform=req.platform.strip(),
        type_=req.type.strip(),
        admin_urls=req.admin_urls,
    )
    return {"ok": True}


@router.get("/user/devices")
async def list_devices(uid: int = Depends(get_current_user_id)):
    devices = await db.get_user_devices(uid)
    return {"devices": devices}


@router.get("/user/devices/assets")
async def list_device_assets(uid: int = Depends(get_current_user_id)):
    """各设备上报的资产清单（只有名字、来源和内容摘要），客户端据此提醒设备之间不一致。"""
    rows = await db.get_user_devices_inventory(uid)
    return {"devices": devices_with_assets(rows)}


@router.delete("/device/{device_id}")
async def remove_device(device_id: str, uid: int = Depends(get_current_user_id)):
    # 删除设备即吊销它的设备网络证书：其他设备拉到吊销列表后拒绝它，中继也不再放行
    try:
        from mesh_router import revoke_device
        await revoke_device(device_id, uid)
    except Exception as e:  # 吊销失败不挡删除，记日志
        import logging
        logging.getLogger(__name__).warning("mesh revoke on delete failed: %s", e)
    await db.delete_device(device_id, uid)
    return {"ok": True}


# ── 手机 App 连自建后端：云端发一张只对这台设备有效、两分钟过期的连接票 ──────────────
# App 不把账号令牌交给后端（地址可能是伪造的），只交这张票；后端拿自己的账号令牌找云端验票。
# 票不带 sub，当不了登录令牌；用单独的密钥派生，和登录令牌互不通用。
_TICKET_KEY = SECRET_KEY + ":device-connect"
_TICKET_TTL = 120


class TicketVerifyRequest(BaseModel):
    ticket: str
    device_id: str


@router.post("/device/{device_id}/connect-ticket")
async def connect_ticket(device_id: str, uid: int = Depends(get_current_user_id)):
    if await db.get_device_owner(device_id) != uid:
        raise HTTPException(404, "Device not found")
    exp = int(time.time()) + _TICKET_TTL
    ticket = jwt.encode({"uid": uid, "dev": device_id, "typ": "device-connect", "exp": exp}, _TICKET_KEY, algorithm=ALGORITHM)
    return {"ticket": ticket, "expires_at": exp}


@router.post("/device/connect-ticket/verify")
async def verify_connect_ticket(req: TicketVerifyRequest, uid: int = Depends(get_current_user_id)):
    """后端验票：票是这台设备的、签发给同一账号、没过期"""
    try:
        claims = jwt.decode(req.ticket, _TICKET_KEY, algorithms=[ALGORITHM])
    except Exception:
        raise HTTPException(401, "invalid ticket")
    if claims.get("typ") != "device-connect" or claims.get("dev") != req.device_id.strip() or int(claims.get("uid", -1)) != uid:
        raise HTTPException(401, "invalid ticket")
    if await db.get_device_owner(req.device_id.strip()) != uid:
        raise HTTPException(401, "invalid ticket")
    return {"ok": True}
