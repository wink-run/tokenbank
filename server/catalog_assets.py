"""社区目录资产独立存储 —— 技能配套文件不再内嵌到目录文档中。

设计：
- 资产存储在文件系统 _ASSET_STORE/{catalog_id}/{file_path_hash}
- 目录文档 metadata.files 仅保留清单（path + size + sha256），不带 content
- 客户端纳管时按需下载资产，校验完整性后落盘
- 兼容已发布的内嵌式条目（content 非空时优先用；空时下载）
"""

from __future__ import annotations

import hashlib
import os
from pathlib import Path
from typing import Optional

# 资产存储根目录（相对服务端工作目录）
_ASSET_STORE = Path(__file__).resolve().parent / "data" / "catalog-assets"


def _catalog_asset_dir(catalog_id: str) -> Path:
    """单条目录项的资产目录。"""
    cid = str(catalog_id or "").strip()
    if not cid or "/" in cid or "\\" in cid or cid in (".", ".."):
        raise ValueError("invalid catalog_id")
    return _ASSET_STORE / cid


def _file_path_hash(file_path: str) -> str:
    """文件路径哈希，用作磁盘文件名（避免路径穿越）。"""
    return hashlib.sha256(file_path.encode("utf-8")).hexdigest()[:16]


def _sha256_content(content: bytes) -> str:
    """内容 SHA-256（用于完整性校验）。"""
    return hashlib.sha256(content).hexdigest()


async def _ensure_asset_store() -> None:
    """确保资产存储目录存在。"""
    _ASSET_STORE.mkdir(parents=True, exist_ok=True)


def _decode_file_content(file: dict) -> bytes | None:
    """解码 metadata.files 条目的 content（utf8 或 base64）。"""
    if not isinstance(file, dict):
        return None
    encoding = str(file.get("encoding") or "utf8").lower()
    raw = str(file.get("content") or "")
    if not raw:
        return None
    try:
        if encoding in ("utf8", "utf-8", ""):
            return raw.encode("utf-8")
        elif encoding == "base64":
            import base64
            return base64.b64decode(raw)
    except Exception:
        pass
    return None


def offload_skill_assets(catalog_id: str, files: list[dict]) -> list[dict]:
    """
    把技能的 metadata.files 配套内容写入独立存储，返回清单（不含 content）。
    
    Args:
        catalog_id: 目录项 ID
        files: 原始 metadata.files，含 {path, content, encoding?}
    
    Returns:
        清单列表 [{path, size, sha256}]，不含 content
    """
    if not files or not isinstance(files, list):
        return []
    
    cid = str(catalog_id or "").strip()
    if not cid:
        raise ValueError("catalog_id required")
    
    asset_dir = _catalog_asset_dir(cid)
    asset_dir.mkdir(parents=True, exist_ok=True)
    
    manifest: list[dict] = []
    for file in files:
        if not isinstance(file, dict):
            continue
        path = str(file.get("path") or "").strip()
        if not path:
            continue
        
        content = _decode_file_content(file)
        if content is None:
            # 已经是清单格式（无 content），保留
            if file.get("sha256"):
                manifest.append({
                    "path": path,
                    "size": int(file.get("size") or 0),
                    "sha256": str(file.get("sha256") or ""),
                })
            continue
        
        # 存储到文件系统
        sha = _sha256_content(content)
        dest = asset_dir / _file_path_hash(path)
        dest.write_bytes(content)
        
        manifest.append({
            "path": path,
            "size": len(content),
            "sha256": sha,
        })
    
    return manifest


def load_skill_asset(catalog_id: str, file_path: str) -> bytes | None:
    """
    加载单个技能资产。
    
    Args:
        catalog_id: 目录项 ID
        file_path: 文件相对路径（metadata.files[].path）
    
    Returns:
        文件内容字节，不存在返回 None
    """
    cid = str(catalog_id or "").strip()
    path = str(file_path or "").strip()
    if not cid or not path:
        return None
    
    try:
        asset_dir = _catalog_asset_dir(cid)
        dest = asset_dir / _file_path_hash(path)
        if not dest.is_file():
            return None
        return dest.read_bytes()
    except Exception:
        return None


def hydrate_skill_files(catalog_id: str, manifest: list[dict]) -> list[dict]:
    """
    把清单格式（不含 content）的 metadata.files 重新填充 content（用于向后兼容）。
    
    Args:
        catalog_id: 目录项 ID
        manifest: 清单列表 [{path, size, sha256}]
    
    Returns:
        完整文件列表 [{path, content, encoding?, size, sha256}]
    """
    if not manifest or not isinstance(manifest, list):
        return []
    
    result: list[dict] = []
    for entry in manifest:
        if not isinstance(entry, dict):
            continue
        path = str(entry.get("path") or "").strip()
        if not path:
            continue
        
        # 已有 content：保留
        if entry.get("content"):
            result.append(entry)
            continue
        
        # 加载独立存储的内容
        content = load_skill_asset(catalog_id, path)
        if content is None:
            # 文件不存在：保留清单（客户端会下载）
            result.append(entry)
            continue
        
        # 检测编码
        try:
            content.decode("utf-8")
            result.append({
                "path": path,
                "content": content.decode("utf-8"),
                "size": entry.get("size", len(content)),
                "sha256": entry.get("sha256", ""),
            })
        except UnicodeDecodeError:
            import base64
            result.append({
                "path": path,
                "content": base64.b64encode(content).decode("ascii"),
                "encoding": "base64",
                "size": entry.get("size", len(content)),
                "sha256": entry.get("sha256", ""),
            })
    
    return result


def prepare_catalog_for_publish(doc: dict) -> dict:
    """
    发布前处理：把技能配套文件卸载到独立存储，目录文档仅保留清单。
    
    Args:
        doc: 完整目录文档 {version, mcp, prompts, skills, assistants}
    
    Returns:
        处理后的文档（metadata.files 仅含清单）
    """
    if not isinstance(doc, dict):
        return doc
    
    out = {**doc}
    
    # 仅处理 skills（prompt / assistant 通常无配套文件）
    if isinstance(doc.get("skills"), list):
        processed_skills = []
        for skill in doc["skills"]:
            if not isinstance(skill, dict):
                processed_skills.append(skill)
                continue
            
            meta = skill.get("metadata")
            if not isinstance(meta, dict):
                processed_skills.append(skill)
                continue
            
            files = meta.get("files")
            if not isinstance(files, list) or not files:
                processed_skills.append(skill)
                continue
            
            # 检查是否已经是清单格式
            has_content = any(f.get("content") for f in files if isinstance(f, dict))
            if not has_content:
                # 已经是清单，保留
                processed_skills.append(skill)
                continue
            
            # 卸载到独立存储
            catalog_id = str(skill.get("catalog_id") or skill.get("catalogId") or "").strip()
            if not catalog_id:
                processed_skills.append(skill)
                continue
            
            try:
                manifest = offload_skill_assets(catalog_id, files)
                processed_skills.append({
                    **skill,
                    "metadata": {
                        **meta,
                        "files": manifest,
                    },
                })
            except Exception as e:
                # 卸载失败：保留原始（向后兼容）
                import logging
                logging.warning(f"offload assets for {catalog_id} failed: {e}")
                processed_skills.append(skill)
        
        out["skills"] = processed_skills
    
    return out


def catalog_item_for_install(item: dict) -> dict:
    """
    纳管时返回的完整条目：清单格式补齐 content（用于客户端立即落盘）。
    
    Args:
        item: 目录项 {catalog_id, type, name, content, metadata: {files: [...]}}
    
    Returns:
        补齐后的条目（metadata.files 含 content）
    """
    if not isinstance(item, dict):
        return item
    
    catalog_id = str(item.get("catalog_id") or item.get("catalogId") or "").strip()
    if not catalog_id:
        return item
    
    meta = item.get("metadata")
    if not isinstance(meta, dict):
        return item
    
    files = meta.get("files")
    if not isinstance(files, list) or not files:
        return item
    
    # 检查是否已有 content
    has_content = any(f.get("content") for f in files if isinstance(f, dict))
    if has_content:
        # 已有完整内容，直接返回
        return item
    
    # 补齐 content
    try:
        hydrated = hydrate_skill_files(catalog_id, files)
        return {
            **item,
            "metadata": {
                **meta,
                "files": hydrated,
            },
        }
    except Exception as e:
        import logging
        logging.warning(f"hydrate files for {catalog_id} failed: {e}")
        return item
