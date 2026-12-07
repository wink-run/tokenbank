"""设备名归一。不依赖数据库，方便判断一台 CLI 该不该复用已有 id。"""

from __future__ import annotations

import re

# 「桌面设备」「CLI」不是电脑名。两台机器都会报到这个名字，不能用来认设备。
_PLACEHOLDER_DEVICE_NAMES = frozenset({"cli", "桌面设备", "cli 设备"})


def is_placeholder_device_name(name: str) -> bool:
    raw = re.sub(r"\s·\sCLI\s:\d+$", "", (name or "").strip())
    raw = re.sub(r"\.local$", "", raw, flags=re.I).strip().casefold()
    return raw in _PLACEHOLDER_DEVICE_NAMES


def device_identity_key(name: str, platform: str) -> tuple[str, str] | None:
    """与个人页合并规则一致：展示名 + 系统，忽略版本和 CLI 端口后缀。"""
    raw = re.sub(r"\s·\sCLI\s:\d+$", "", (name or "").strip())
    raw = re.sub(r"\.local$", "", raw, flags=re.I).strip().casefold()
    plat = (platform or "").strip().casefold()
    # 「Linux 6.8.0-45-generic · x64」：宿主机升级内核后版本号会变，不能当成另一台
    plat = re.sub(r"^linux\s+\S+\s*·", "linux ·", plat)
    if not raw:
        return None
    return (raw, plat)


def _norm_name(name: str) -> str:
    raw = re.sub(r"\s·\sCLI\s:\d+$", "", (name or "").strip())
    return re.sub(r"\.local$", "", raw, flags=re.I).strip().casefold()


def platform_family(platform: str) -> str:
    """同一台电脑换网卡、换写法时仍算同一个系统。

    桌面登记写「macOS」，设备网络常写 darwin。这不是两台机器。
    Linux 的架构（x64 / arm64）不在这里合并，两台不同的机器要分开。
    """
    plat = (platform or "").strip().casefold()
    if plat in {"darwin", "macintel", "macppc"} or plat.startswith("macos") or plat.startswith("darwin"):
        return "macos"
    if plat in {"win32"} or plat.startswith("windows"):
        return "windows"
    return ""


def pick_existing_device_id(rows, name: str, platform: str) -> str | None:
    """这台电脑已经登记过就返回那个设备号，调用方不要再新建。

    按展示名 + 系统认。占位名（桌面设备 / CLI）不复用，两台机器分不清。
    领证书时常常只有电脑名、没有系统：同名只有一台才认，避免把不同系统的机器并成一台。
    rows 按创建时间从早到晚，有多条时沿用最早的那条。
    """
    if is_placeholder_device_name(name):
        return None
    key = device_identity_key(name, platform)
    if not key:
        return None
    same = [r for r in rows or [] if device_identity_key(r.get("name") or "", r.get("platform") or "") == key]
    if same:
        return same[0].get("id") or None
    # macOS 和 darwin 是同一台换了写法，不是新设备。IP 变了也不该再开一条。
    fam = platform_family(platform)
    if fam:
        named = [
            r for r in rows or []
            if _norm_name(r.get("name") or "") == key[0]
            and platform_family(r.get("platform") or "") == fam
            and not is_placeholder_device_name(r.get("name") or "")
        ]
        if named:
            return named[0].get("id") or None
    if (platform or "").strip():
        return None
    named = [
        r for r in rows or []
        if _norm_name(r.get("name") or "") == key[0] and not is_placeholder_device_name(r.get("name") or "")
    ]
    if len(named) == 1:
        return named[0].get("id") or None
    return None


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
