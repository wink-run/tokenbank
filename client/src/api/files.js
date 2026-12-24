// client/src/api/files.js
// 后端机器上的文件 → 前端能直接用的地址（<img>、<video>、下载）。
// 前端可能在另一台机器上（手机、别的电脑），不能用 file://；走管理口 /api/fs/<令牌>/<路径>。
// 桌面窗口和后端在同一台机器，沿用原来的 IPC 预览，这里返回 null。见 docs/backend-interface.md。
import { useEffect, useState } from 'react';
import { getBackendUrl } from '../platform/native';

const ADMIN_BASE = import.meta.env?.VITE_ADMIN_BASE ?? '';
const REFRESH_BEFORE_MS = 5 * 60 * 1000;

let cached = null; // { token, until }
let inflight = null;

function isDesktopWindow() {
  return typeof window !== 'undefined' && !!window.electronAPI && !window.electronAPI.__web;
}

/** 短时效令牌（默认 1 小时），快过期时换新的 */
export async function urlToken() {
  if (cached && cached.until - REFRESH_BEFORE_MS > Date.now()) return cached.token;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const r = await fetch(`${ADMIN_BASE}/api/auth/url-token`, { method: 'POST', headers: { 'X-TokenBank-Bridge': '1' } });
      const j = r.ok ? await r.json().catch(() => null) : null;
      const token = String(j?.token || '');
      if (!token) return '';
      const exp = token.split('.').length === 2 ? parseInt(token.split('.')[0], 36) : NaN;
      cached = { token, until: Number.isFinite(exp) ? exp * 1000 : Date.now() + 30 * 60 * 1000 };
      return token;
    } catch {
      return '';
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** /Users/a/图.png → /Users/a/%E5%9B%BE.png；C:\a\b.png → /C:/a/b.png */
function encodePath(p) {
  let s = String(p || '').replace(/^file:\/\//i, '').replace(/\\/g, '/');
  if (!s.startsWith('/')) s = '/' + s; // ~/x → /~/x，C:/x → /C:/x
  return s.split('/').map((seg) => encodeURIComponent(seg).replace(/%3A/gi, ':')).join('/');
}

/**
 * 后端上文件的访问地址。桌面窗口返回 null（用原来的预览）。
 * @param {string} filePath 后端机器上的绝对路径（可带 ~/ 或 file://）
 * @param {{ download?: boolean }} [opts]
 */
export async function fileUrl(filePath, { download = false } = {}) {
  if (!filePath || isDesktopWindow()) return null;
  const token = await urlToken();
  if (!token) return null;
  const base = getBackendUrl() || ADMIN_BASE;
  const raw = String(filePath).replace(/^file:\/\//i, '');
  return `${base}/api/fs/${token}${encodePath(raw)}${download ? '?download=1' : ''}`;
}

/** HTML 应在浏览器里渲染成网页，不能带 download=1 变成附件 */
export function isHtmlPath(filePath) {
  const s = String(filePath || '').split(/[?#]/)[0];
  return /\.html?$/i.test(s);
}

/** 组件里用：路径变了重新取地址 */
export function useFileUrl(filePath, opts) {
  const download = !!opts?.download;
  const [url, setUrl] = useState(null);
  useEffect(() => {
    let alive = true;
    setUrl(null);
    fileUrl(filePath, { download }).then((u) => { if (alive) setUrl(u); });
    return () => { alive = false; };
  }, [filePath, download]);
  return url;
}

/** 前端和后端是不是不在同一台机器上的那种连接（网页版 / App） */
export function isRemoteFrontend() {
  return !isDesktopWindow();
}
