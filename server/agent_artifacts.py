"""远程智能体成品：落到本服务，正文里的本机路径换成中转地址。"""

from __future__ import annotations

import base64
import os
import secrets
import re
import time
import unicodedata
from pathlib import Path

AGENT_MEDIA_DIR = Path(__file__).resolve().parent / "data" / "agent_media"
# 中转成品默认留 7 天，可用 AGENT_MEDIA_TTL_DAYS 覆盖
_DEFAULT_TTL_DAYS = 7
# 一批图常见十几张。上限太小会把后面的文件留在出租方磁盘上，正文里就只剩本机文件名。
# 一轮最多几个成品，和客户端收取（task-outputs MAX_FILES）一致
_ARTIFACT_MAX = 32
_ARTIFACT_MAX_CHARS = 64_000_000
# 短视频常见几 MB 到二十多 MB；太小的上限会把成片留在出租方本机
_ARTIFACT_MAX_BYTES = 32 * 1024 * 1024

# 绝对路径，结尾必须是成品文件名。不改正文里单独出现的文件名。
# 盘符前不能再是字母，否则 https:// 里的 s:/ 会被当成路径再拼一次。
_PATH_PREFIX = r"(?:~/|/(?:Users|home|tmp|var|opt|private|Volumes)|(?<![A-Za-z])[A-Za-z]:[\\/])"


def agent_media_ttl_sec() -> float:
    raw = os.getenv("AGENT_MEDIA_TTL_DAYS", str(_DEFAULT_TTL_DAYS)).strip() or str(_DEFAULT_TTL_DAYS)
    try:
        days = float(raw)
    except ValueError:
        days = float(_DEFAULT_TTL_DAYS)
    if days <= 0:
        days = float(_DEFAULT_TTL_DAYS)
    return days * 86400


def drop_if_expired(path: Path, *, now: float | None = None, ttl_sec: float | None = None) -> bool:
    """文件超过保留期就删掉。删掉了返回 True。"""
    ttl = agent_media_ttl_sec() if ttl_sec is None else ttl_sec
    moment = time.time() if now is None else now
    try:
        if path.is_symlink() or not path.is_file():
            return False
        if path.stat().st_mtime >= moment - ttl:
            return False
        path.unlink()
    except OSError:
        return False
    parent = path.parent
    try:
        if parent.is_dir() and not any(parent.iterdir()):
            parent.rmdir()
    except OSError:
        pass
    return True


def cleanup_agent_media(media_dir: Path | None = None, *, now: float | None = None, ttl_sec: float | None = None) -> int:
    """清掉超过保留期的成品。只删目录里的普通文件，默认 7 天。"""
    root = Path(media_dir) if media_dir is not None else AGENT_MEDIA_DIR
    if not root.is_dir():
        return 0
    removed = 0
    try:
        entries = list(root.iterdir())
    except OSError:
        return 0
    for task_dir in entries:
        if task_dir.is_symlink() or not task_dir.is_dir():
            continue
        try:
            files = [p for p in task_dir.iterdir() if p.is_file() and not p.is_symlink()]
        except OSError:
            continue
        for item in files:
            if drop_if_expired(item, now=now, ttl_sec=ttl_sec):
                removed += 1
    return removed


def public_origin() -> str:
    return os.getenv("PUBLIC_BASE_URL", "https://tokenbank.wink.run").strip().rstrip("/")


def _safe_task(task_id: str) -> str:
    safe = re.sub(r"[^A-Za-z0-9_-]", "", str(task_id or ""))[:80]
    return safe


def _safe_name(name: str) -> str:
    """磁盘文件名只留 ASCII。中文名不能被剥成 svg/png，否则浏览器不按图片打开。"""
    base = str(name or "file").replace("\\", "/").split("/")[-1]
    stem, dot, ext = base.rpartition(".")
    if not dot:
        stem, ext = base, ""
    ext_clean = re.sub(r"[^A-Za-z0-9]", "", ext).lower()[:8]
    stem_clean = re.sub(r"[^A-Za-z0-9._-]", "_", stem).strip("._")[:80]
    if not stem_clean:
        stem_clean = "file"
    if ext_clean:
        return f"{stem_clean}.{ext_clean}"[:120]
    return stem_clean[:120] or "file"


def media_type_for_name(name: str) -> str | None:
    """按扩展名给出类型。没有点号的 svg/png 也认，兼容已经落盘的旧地址。"""
    base = str(name or "").rsplit("/", 1)[-1].lower()
    ext = base.rsplit(".", 1)[-1] if "." in base else base
    return {
        "png": "image/png",
        "jpg": "image/jpeg",
        "jpeg": "image/jpeg",
        "gif": "image/gif",
        "webp": "image/webp",
        "svg": "image/svg+xml",
        "pdf": "application/pdf",
        "txt": "text/plain",
        "md": "text/markdown",
        "json": "application/json",
        "csv": "text/csv",
        "html": "text/html",
        "zip": "application/zip",
        "mp3": "audio/mpeg",
        "wav": "audio/wav",
        "m4a": "audio/mp4",
        "mp4": "video/mp4",
        "m4v": "video/x-m4v",
        "webm": "video/webm",
        "mov": "video/quicktime",
        "mkv": "video/x-matroska",
        "srt": "text/plain",
        "vtt": "text/vtt",
    }.get(ext)


def _decode_data_url(url: str) -> bytes | None:
    header, sep, body = str(url or "").partition(",")
    if not sep or not header.startswith("data:") or not header.endswith(";base64"):
        return None
    try:
        raw = base64.b64decode(body, validate=False)
    except Exception:
        return None
    if not raw or len(raw) > _ARTIFACT_MAX_BYTES:
        return None
    return raw


def publish_agent_artifacts(
    task_id: str,
    raw,
    *,
    media_dir: Path | None = None,
    origin: str | None = None,
    uploader=None,
    ref_resolver=None,
) -> list:
    """校验并落盘。返回项含 url；local 只给改写正文用，不要发给调用方。

    配了 COS 时，图片和文件上传到对象存储，地址换成 COS。上传失败仍写本机。
    """
    out = []
    if not isinstance(raw, list):
        return out
    safe_task = _safe_task(task_id)
    if not safe_task:
        return out
    root = Path(media_dir) if media_dir is not None else AGENT_MEDIA_DIR
    host = (origin if origin is not None else public_origin()).rstrip("/")
    # 测试传入 media_dir 时不碰线上 COS，除非显式给了 uploader
    cos_put = uploader
    if cos_put is None and media_dir is None:
        from cos_media import enabled, put_bytes
        if enabled():
            cos_put = put_bytes
    cleanup_agent_media(root)
    total = 0
    used = set()
    for item in raw:
        if len(out) >= _ARTIFACT_MAX:
            break
        if not isinstance(item, dict):
            continue
        # 出租方已经传到 COS 的大文件：只换下载地址，不经本服务再传一道
        if item.get("cos_key") and not item.get("dataUrl"):
            ref = _artifact_from_ref(item, ref_resolver)
            if ref:
                out.append(ref)
            continue
        data_url = str(item.get("dataUrl") or "").strip()
        if len(data_url) > _ARTIFACT_MAX_CHARS or total + len(data_url) > _ARTIFACT_MAX_CHARS:
            continue
        blob = _decode_data_url(data_url)
        if blob is None:
            continue
        raw_name = str(item.get("name") or "file").replace("\\", "/").split("/")[-1][:120] or "file"
        name = _safe_name(raw_name)
        stem, dot, ext = name.rpartition(".")
        if not dot:
            stem, ext = name, ""
        candidate = name
        n = 2
        while candidate in used:
            suffix = f"-{n}"
            candidate = (f"{stem}{suffix}.{ext}" if ext else f"{stem}{suffix}")[:120]
            n += 1
        used.add(candidate)
        mime = str(item.get("mime") or "application/octet-stream").split(";")[0].strip()[:80]
        if "/" not in mime:
            mime = "application/octet-stream"
        cos_url = ""
        if cos_put is not None:
            try:
                # 对象私有，路径带随机段：知道任务号也猜不到地址
                cos_url = str(cos_put(f"agent-media/{safe_task}/{secrets.token_urlsafe(12)}/{candidate}", blob, mime) or "")
            except Exception:
                cos_url = ""
        if not cos_url:
            dest_dir = root / safe_task
            try:
                dest_dir.mkdir(parents=True, exist_ok=True)
                (dest_dir / candidate).write_bytes(blob)
            except OSError:
                continue
            cos_url = f"{host}/media/agent/{safe_task}/{candidate}"
        kind = "image" if mime.startswith("image/") and "svg" not in mime else "file"
        local = str(item.get("localPath") or "").strip()
        out.append({
            # 展示和路径匹配用原文件名；地址里用安全名
            "name": raw_name,
            "mime": mime,
            "kind": kind,
            "url": cos_url,
            "dataUrl": data_url,
            "local": local,
        })
        total += len(data_url)
    return out


def _artifact_from_ref(item: dict, resolver=None) -> dict | None:
    try:
        if resolver is None:
            from hire_files import resolve_ref as resolver
        got = resolver(item)
    except ValueError:
        return None
    mime = got.get("mime") or "application/octet-stream"
    kind = "image" if mime.startswith("image/") and "svg" not in mime else "file"
    return {
        "name": str(item.get("name") or got.get("name") or "file")[:120],
        "mime": mime,
        "kind": kind,
        "url": got["url"],
        "size": got.get("size"),
        "dataUrl": "",
        "local": str(item.get("localPath") or "").strip(),
    }


def _dir_tokens(local: str) -> tuple[set, set]:
    """成品所在目录。带斜杠的可整段替换；只有文件夹名的只拿掉代码块里的那一处。"""
    raw = str(local or "").replace("\\", "/").rstrip("/")
    parts = [p for p in raw.split("/") if p and p not in (".", "..")]
    paths: set[str] = set()
    names: set[str] = set()
    if len(parts) < 2:
        return paths, names
    parent = raw.rsplit("/", 1)[0]
    if parent:
        paths.add(parent)
    for i in range(len(parts) - 1):
        rel = "/".join(parts[i:-1])
        if "/" in rel:
            paths.add(rel)
    names.add(parts[-2])
    return paths, names


def _nfc(text: str) -> str:
    return unicodedata.normalize("NFC", str(text or ""))


def _strip_local_dirs(text: str, paths: set, names: set) -> str:
    """目录不是可打开的地址。只拿掉整段目录，不拆开更长的路径。"""
    mapping = {path: "" for path in paths if path}
    out = _replace_exact(text, mapping)

    def _is_dir(body: str) -> bool:
        token = body.strip().strip("`").replace("\\", "/").rstrip("/")
        return bool(token) and (token in names or token in paths)

    def _fence(match: re.Match) -> str:
        return "" if _is_dir(match.group(1)) else match.group(0)

    def _inline(match: re.Match) -> str:
        return "" if _is_dir(match.group(1)) else match.group(0)

    out = re.sub(r"```[^\n]*\n(.*?)```", _fence, out, flags=re.S)
    out = re.sub(r"`([^`\n]+)`", _inline, out)
    out = re.sub(r"```[^\n]*\n\s*```", "", out)
    return out


_EDGE = r"[\w./\\-]"


def _path_aliases(local: str) -> list[str]:
    """同一份文件的几种写法，不把别的路径算进来。"""
    raw = _nfc(local).replace("\\", "/")
    found: list[str] = []

    def add(item: str) -> None:
        if item and item not in found:
            found.append(item)

    add(raw)
    if raw.startswith("/private/tmp/"):
        add("/tmp/" + raw[len("/private/tmp/"):])
    elif raw.startswith("/tmp/"):
        add("/private/tmp/" + raw[len("/tmp/"):])
    home = re.match(r"^/(?:Users|home)/[^/]+(/.*)?$", raw)
    if home:
        add("~" + (home.group(1) or ""))
    return found


def _claim(mapping: dict, token: str, url: str) -> None:
    """同一段只能指向一个地址。第二次指向别处就作废，宁可不换。"""
    key = _nfc(token).replace("\\", "/")
    if not key or not url or key == url:
        return
    prev = mapping.get(key, "")
    if prev is None:
        return
    if prev and prev != url:
        mapping[key] = None
        return
    mapping[key] = url


def _replace_exact(text: str, mapping: dict) -> str:
    """一次换完。两侧必须是路径边界，换进去的文字不再参与匹配。"""
    keys = [key for key, url in mapping.items() if key and url is not None]
    if not keys:
        return text
    forms = []
    lookup = {}
    for key in sorted(keys, key=len, reverse=True):
        forms.append(key)
        lookup[key] = mapping[key]
        win = key.replace("/", "\\")
        if win != key:
            forms.append(win)
            lookup[win] = mapping[key]
    alt = "|".join(re.escape(item) for item in forms)
    pat = re.compile(rf"(?<!{_EDGE})(?:{alt})(?!{_EDGE})")

    def repl(match: re.Match) -> str:
        return lookup.get(match.group(0), match.group(0))

    return pat.sub(repl, text)


def _replace_unlocated_names(text: str, names: dict) -> str:
    """没有本机路径的旧结果：只按「整段路径的最后一段正好是这个唯一文件名」来换。"""
    if not names:
        return text
    ordered = sorted(names, key=len, reverse=True)
    name_alt = "|".join(re.escape(name) for name in ordered)
    # 目录名只含路径字符。标点留在句子里，不能被算进路径。
    seg = r"[\w.-]+"
    prefix = (
        r"(?:~/"
        r"|/(?:Users|home|tmp|var|opt|private|Volumes)/"
        r"|(?<![A-Za-z])[A-Za-z]:[\\/])"
    )
    pat = re.compile(
        rf"(?<!{_EDGE})(?:{prefix}(?:{seg}[\\/])*|(?:{seg}[\\/])+)(?:{name_alt})(?!{_EDGE})"
    )

    def repl(match: re.Match) -> str:
        raw = match.group(0).replace("\\", "/")
        if "://" in raw or "/media/agent/" in raw:
            return match.group(0)
        base = raw.rsplit("/", 1)[-1]
        return names.get(base) or match.group(0)

    return pat.sub(repl, text)


def rewrite_artifact_paths(text: str, artifacts: list) -> str:
    """正文里的出租方路径换成中转地址。只换整段，且一段只对应一个文件。"""
    out = _nfc(text)
    ready = []
    for art in artifacts or []:
        if not isinstance(art, dict):
            continue
        url = str(art.get("url") or "")
        name = _nfc(art.get("name") or "")
        if not url or not name:
            continue
        ready.append((name, url, _nfc(art.get("local") or "").replace("\\", "/")))
    exact: dict[str, str | None] = {}
    suffixes: dict[str, str | None] = {}
    bare: dict[str, str | None] = {}
    no_local: dict[str, str | None] = {}
    dir_paths: set[str] = set()
    dir_names: set[str] = set()
    for name, url, local in ready:
        _claim(bare, name, url)
        if not local:
            _claim(no_local, name, url)
            continue
        for alias in _path_aliases(local):
            _claim(exact, alias, url)
            if alias.startswith("./"):
                continue
            if not alias.startswith("/") and not alias.startswith("~") and not re.match(r"^[A-Za-z]:/", alias):
                _claim(exact, "./" + alias, url)
        parts = [p for p in local.split("/") if p and p not in (".", "..")]
        for i in range(1, len(parts) - 1):
            rel = "/".join(parts[i:])
            _claim(suffixes, rel, url)
            _claim(suffixes, "./" + rel, url)
        paths, names = _dir_tokens(local)
        dir_paths.update(paths)
        for alias in _path_aliases(local):
            parent = alias.rsplit("/", 1)[0] if "/" in alias else ""
            if parent and parent not in ("~",):
                dir_paths.add(parent)
        dir_names.update(names)
    for rel, url in suffixes.items():
        if url:
            _claim(exact, rel, url)
    for name, url in bare.items():
        if url:
            _claim(exact, name, url)
    located = {name for name, _url, local in ready if local}
    for name in list(no_local):
        if name in located or bare.get(name) is None:
            no_local[name] = None
    out = _replace_exact(out, exact)
    out = _replace_unlocated_names(out, {name: url for name, url in no_local.items() if url})
    if dir_paths or dir_names:
        out = _strip_local_dirs(out, dir_paths, dir_names)
    return out


_LOCAL_PATH_RE = re.compile(_PATH_PREFIX + r"[^\s`'\"<>|]+")


def redact_remaining_local_paths(text: str) -> str:
    """没能换成中转地址的绝对路径只留文件名。"""
    def _base(match: re.Match) -> str:
        raw = match.group(0).replace("\\", "/").rstrip("/")
        name = raw.split("/")[-1]
        return name or match.group(0)

    return _LOCAL_PATH_RE.sub(_base, str(text or ""))


def public_artifacts(artifacts: list) -> list:
    """去掉本机路径后再发给调用方。"""
    view = []
    for art in artifacts or []:
        if not isinstance(art, dict) or not art.get("url"):
            continue
        # 只给中转地址。data URL 留在服务端落盘，避免再把大包塞进给调用方的响应
        entry = {
            "name": art.get("name"),
            "mime": art.get("mime"),
            "kind": art.get("kind"),
            "url": art.get("url"),
        }
        if art.get("size"):
            entry["size"] = art.get("size")
        view.append(entry)
    return view
