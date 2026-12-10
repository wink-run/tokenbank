"""设备名归一。不依赖数据库，方便判断一台 CLI 该不该复用已有 id。"""

from __future__ import annotations

import json
import re

# 「桌面设备」「CLI」不是电脑名。两台机器都会报到这个名字，不能用来认设备。
_PLACEHOLDER_DEVICE_NAMES = frozenset({"cli", "桌面设备", "cli 设备"})
# 浏览器打不开本机电脑名时临时写成「CLI :11430」。这不是一台设备。
_NAMELESS_CLI = re.compile(r"^cli\s*:\s*\d+$", re.I)


def is_placeholder_device_name(name: str) -> bool:
    raw = re.sub(r"\s·\sCLI\s:\d+$", "", (name or "").strip())
    raw = re.sub(r"\.local$", "", raw, flags=re.I).strip().casefold()
    return raw in _PLACEHOLDER_DEVICE_NAMES


def _admin_url_set(raw) -> set[str]:
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except (TypeError, ValueError):
            return set()
    out = set()
    for u in raw if isinstance(raw, list) else []:
        s = str(u or "").strip().rstrip("/")
        if s.startswith("http://") or s.startswith("https://"):
            out.add(s[:200])
    return out


def other_account_device_ids(rows, *, keep_id: str, keep_user: int, urls) -> list[tuple[str, int]]:
    """同一管理口地址已经由现在这个账号报上来：别的账号上的旧记录该去掉。

    rows 是 (device_id, user_id, admin_urls)。同一账号里的不删。
    """
    want = _admin_url_set(urls)
    if not want or keep_user is None:
        return []
    keep = str(keep_id or "")
    out = []
    for device_id, user_id, have in rows:
        if str(device_id or "") == keep or int(user_id) == int(keep_user):
            continue
        if want.intersection(_admin_url_set(have)):
            out.append((str(device_id), int(user_id)))
    return out


def is_nameless_cli_device(name: str) -> bool:
    """只有端口、没有电脑名。网页打不开本机身份时会报到这个名字，不能算一台设备。"""
    return bool(_NAMELESS_CLI.match((name or "").strip()))


def visible_address_entries(rows) -> list[dict]:
    """云端地址簿里给端侧看的行。没有电脑名的 CLI :端口 不算一台。

    每行是 (device_id, name, platform, endpoint_id, relay_url, direct_addrs, updated_at)。
    """
    devices = []
    for r in rows:
        if is_nameless_cli_device(r[1] or ""):
            continue
        try:
            addrs = json.loads(r[5] or "[]")
        except (json.JSONDecodeError, TypeError):
            addrs = []
        devices.append({
            "device_id": r[0],
            "name": r[1] or "",
            "platform": r[2] or "",
            "endpoint_id": r[3] or "",
            "relay_url": r[4] or None,
            "direct_addrs": addrs if isinstance(addrs, list) else [],
            "updated_at": int(r[6] or 0),
        })
    return devices


def _norm_name(name: str) -> str:
    raw = re.sub(r"\s·\sCLI\s:\d+$", "", (name or "").strip())
    return re.sub(r"\.local$", "", raw, flags=re.I).strip().casefold()


def os_family(platform: str) -> str:
    """系统只分大类，写法不同仍是同一台。

    macOS、darwin、MacIntel 都是 macos。Windows / win32 都是 windows。
    Linux 带上架构（x64 / arm64），内核版本不算。两台 Linux 架构不同就分开。
    没报系统时是空字符串。
    """
    plat = (platform or "").strip().casefold()
    if not plat:
        return ""
    if plat in {"darwin", "macintel", "macppc"} or plat.startswith("macos") or plat.startswith("darwin"):
        return "macos"
    if plat == "win32" or plat.startswith("windows"):
        return "windows"
    if plat.startswith("linux"):
        arch = plat.split("·")[-1].strip() if "·" in plat else ""
        return f"linux:{arch}" if arch else "linux"
    return plat


def device_identity_key(name: str, platform: str) -> tuple[str, str] | None:
    """一台电脑一个键：名字 + 系统大类。占位名没有键，不能拿来认设备。"""
    raw = _norm_name(name)
    if not raw or is_placeholder_device_name(name):
        return None
    return (raw, os_family(platform))


def pick_existing_device_id(rows, name: str, platform: str) -> str | None:
    """这台电脑已经登记过就返回那个设备号（最早的一条），调用方不要再新建。

    占位名（桌面设备 / CLI）不复用。没带系统时，只有同名而且系统大类都一样才认。
    """
    if is_placeholder_device_name(name):
        return None
    key = device_identity_key(name, platform)
    if not key:
        return None
    if key[1]:
        same = [r for r in rows or [] if device_identity_key(r.get("name") or "", r.get("platform") or "") == key]
        if same:
            return same[0].get("id") or None
        return None
    # 领证书常常只有电脑名。同名的几条如果系统都是一类（或没写），仍是这一台。
    named = [
        r for r in rows or []
        if _norm_name(r.get("name") or "") == key[0] and not is_placeholder_device_name(r.get("name") or "")
    ]
    if len(named) == 1:
        return named[0].get("id") or None
    families = {os_family(r.get("platform") or "") for r in named}
    families.discard("")
    if named and len(families) <= 1:
        return named[0].get("id") or None
    return None


def duplicate_ids(rows) -> dict:
    """同一台电脑多出来的设备号。rows 按创建时间从早到晚。

    留下最早的那条。占位名不并。没报系统的，只要同名且没有另一种系统，就算这一台。
    返回 {留下的 id: [要删的 id, ...]}。
    """
    by_name: dict[str, list] = {}
    for r in rows or []:
        key = device_identity_key(r.get("name") or "", r.get("platform") or "")
        if not key or not r.get("id"):
            continue
        by_name.setdefault(key[0], []).append(r)
    out = {}
    for group in by_name.values():
        families = []
        for r in group:
            fam = os_family(r.get("platform") or "")
            if fam and fam not in families:
                families.append(fam)
        if len(families) > 1:
            # 系统不同是两台，空系统不并进去。同一种系统里多出来的号仍清掉。
            buckets: dict[str, list] = {}
            for r in group:
                fam = os_family(r.get("platform") or "")
                if not fam:
                    continue
                buckets.setdefault(fam, []).append(r["id"])
            for ids in buckets.values():
                if len(ids) >= 2:
                    out[ids[0]] = ids[1:]
            continue
        ids = [r["id"] for r in group]
        if len(ids) >= 2:
            out[ids[0]] = ids[1:]
    return out


def reuse_cli_device_id(owned_by_user: bool, same_cli_id: str | None, type_: str, name: str) -> str | None:
    """Docker / CLI 重建后会带一个库里没有的新 id。

    同一用户下名字和系统相同的 CLI 已有记录时，返回那条，避免一台容器堆出很多 device id。
    桌面版、以及「CLI 设备」这种占位名不复用，避免两台机器被并成一条。
    """
    if (type_ or "").strip() != "cli":
        return None
    if is_placeholder_device_name(name):
        return None
    if owned_by_user or not same_cli_id:
        return None
    return same_cli_id
