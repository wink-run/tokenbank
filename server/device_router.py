"""设备注册、心跳、列表、删除"""

import logging
import secrets

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

import database as db
from auth import get_current_user_id
from device_assets import devices_with_assets
from device_identity import is_nameless_cli_device, other_account_device_ids

logger = logging.getLogger(__name__)


async def _touch_address_book(uid: int, device_id: str, name: str = "", platform: str = "") -> None:
    """登记进云端地址簿。云端是这份名单的权威，登记失败不挡设备注册和心跳。"""
    try:
        from mesh_router import note_address
        await note_address(uid, device_id, name=name or "", platform=platform or "")
    except Exception as e:
        logger.warning("address book: %s", e)


async def _drop_from_account(device_id: str, uid: int) -> None:
    """从某个账号的设备列表、设备网络和云端地址簿里拿掉。"""
    try:
        from mesh_router import release_device_account
        await release_device_account(device_id, uid)
    except Exception as e:
        logger.warning("release device account: %s", e)
    await db.delete_device(device_id, uid)


async def _move_to_account(device_id: str, old_uid: int, new_uid: int, name: str = "", platform: str = "") -> None:
    """同一台设备改登新账号：旧账号不再看见它，云端地址簿改记到新账号下。"""
    try:
        from mesh_router import release_device_account
        await release_device_account(device_id, old_uid)
    except Exception as e:
        logger.warning("release device account: %s", e)
    await db.reassign_device_owner(device_id, old_uid, new_uid)
    await _touch_address_book(new_uid, device_id, name, platform)


async def _drop_other_accounts_at_urls(uid: int, device_id: str, urls) -> None:
    """这台后端换过账号后，旧账号上同一管理口地址的残留记录删掉。"""
    if not urls:
        return
    try:
        rows = await db.list_device_admin_rows()
    except Exception as e:
        logger.warning("address book: %s", e)
        return
    for other_id, other_uid in other_account_device_ids(rows, keep_id=device_id, keep_user=uid, urls=urls):
        await _drop_from_account(other_id, other_uid)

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
    # 网页没有电脑名时会报到「CLI :端口」。这不是一台设备，有旧记录就删掉。
    if is_nameless_cli_device(req.name):
        if device_id and owner_id == uid:
            await db.delete_device(device_id, uid)
            try:
                from mesh_router import forget_address
                await forget_address(uid, device_id)
            except Exception as e:
                logger.warning("address book: %s", e)
        return {"ok": True, "ignored": True}
    if owner_id is not None and owner_id != uid:
        # 这台设备改登了现在的账号。从旧账号的列表和云端地址簿拿掉，设备号仍是原来的。
        await _move_to_account(device_id, owner_id, uid, req.name, req.platform)
        owner_id = uid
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
    # 这台电脑已经有设备号就沿用最早的那条。占位名不并。
    # 本次带来的号如果只是一条没有系统的空记录，删掉，不留第二个号。
    if not db.is_placeholder_device_name(req.name):
        from device_identity import pick_existing_device_id
        rows = await db.list_user_device_identities(uid)
        same = pick_existing_device_id(rows, req.name, req.platform)
        if same and same != device_id:
            current = next((r for r in rows if r["id"] == device_id), None)
            if owned_by_user and current is not None and not str(current.get("platform") or "").strip():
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
    await _touch_address_book(uid, device_id, req.name, req.platform)
    return row


@router.post("/device/heartbeat")
async def device_heartbeat(req: HeartbeatRequest, uid: int = Depends(get_current_user_id)):
    # verify device belongs to this user
    owner_id = await db.get_device_owner(req.device_id)
    if owner_id is None:
        raise HTTPException(404, "Device not found")
    if owner_id != uid:
        # 登录换成了另一个账号：心跳也把这台设备从旧账号挪走
        await _move_to_account(req.device_id, owner_id, uid, req.name, req.platform)
    if is_nameless_cli_device(req.name):
        await db.delete_device(req.device_id, uid)
        try:
            from mesh_router import forget_address
            await forget_address(uid, req.device_id)
        except Exception as e:
            logger.warning("address book: %s", e)
        return {"ok": True, "removed": True}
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
    await _touch_address_book(uid, req.device_id, req.name, req.platform)
    await _drop_other_accounts_at_urls(uid, req.device_id, req.admin_urls)
    return {"ok": True}


@router.get("/user/devices")
async def list_devices(uid: int = Depends(get_current_user_id)):
    devices = await db.get_user_devices(uid)
    kept = []
    for dev in devices:
        if is_nameless_cli_device(dev.get("name") or ""):
            await db.delete_device(dev["id"], uid)
            try:
                from mesh_router import forget_address
                await forget_address(uid, dev["id"])
            except Exception as e:
                logger.warning("address book: %s", e)
            continue
        kept.append(dev)
    return {"devices": kept}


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
