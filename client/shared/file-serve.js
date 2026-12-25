// client/shared/file-serve.js
// GET /api/fs/<令牌>/<绝对路径>：把后端机器上的文件原样发给前端（图片、视频、PDF、下载）。
// 前端可能在另一台机器上，不能用 file://。令牌放在路径里，HTML 预览中的相对资源也能按同一前缀取到。
// 只读家目录、工作目录和 Token Bank 数据目录里的文件。
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.avif': 'image/avif', '.heic': 'image/heic',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.flac': 'audio/flac',
  '.pdf': 'application/pdf', '.json': 'application/json', '.zip': 'application/zip',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint', '.doc': 'application/msword', '.xls': 'application/vnd.ms-excel',
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
};

function mimeOf(file) {
  return MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
}

/** 允许读取的根目录 */
function allowedRoots() {
  const roots = [os.homedir(), process.env.TOKENBANK_WORKDIR, process.env.TOKENBANK_DATA_DIR, process.env.HOME]
    .filter(Boolean)
    .map((r) => { try { return fs.realpathSync(path.resolve(r)); } catch { return path.resolve(r); } });
  return [...new Set(roots)];
}

function within(root, p) {
  return p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/**
 * 解析并校验路径：展开 ~，跟随符号链接后仍须在允许的根目录里。
 * @returns {{ ok: true, file: string, stat: fs.Stats } | { ok: false, status: number, error: string }}
 */
function resolveReadable(rawPath, roots = allowedRoots()) {
  let p = String(rawPath || '').replace(/^file:\/\//i, '');
  if (!p) return { ok: false, status: 400, error: 'missing_path' };
  if (p.startsWith('/~/')) p = p.slice(1); // 地址里的 ~/x 前面会多一个斜杠
  if (p === '~' || p.startsWith('~/')) p = path.join(os.homedir(), p.slice(1));
  // Windows 盘符路径从 URL 里取出来会是 /C:/…
  if (/^\/[A-Za-z]:[\\/]/.test(p)) p = p.slice(1);
  if (!path.isAbsolute(p)) return { ok: false, status: 400, error: 'not_absolute' };
  let real;
  try { real = fs.realpathSync(path.resolve(p)); } catch { return { ok: false, status: 404, error: 'not_found' }; }
  if (!roots.some((r) => within(r, real))) return { ok: false, status: 403, error: 'outside_allowed_dirs' };
  let stat;
  try { stat = fs.statSync(real); } catch { return { ok: false, status: 404, error: 'not_found' }; }
  if (!stat.isFile()) return { ok: false, status: 400, error: 'not_a_file' };
  return { ok: true, file: real, stat };
}

/** 解析 Range: bytes=a-b（只支持单段） */
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m || (!m[1] && !m[2])) return null;
  let start; let end;
  if (m[1] === '') { start = Math.max(0, size - Number(m[2])); end = size - 1; }
  else { start = Number(m[1]); end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1); }
  if (!(start >= 0) || start > end || start >= size) return 'invalid';
  return { start, end };
}

/** 图片、文本等：禁止脚本，避免借管理口同源去调接口 */
const CSP_EMBED = "sandbox allow-same-origin; default-src 'self' data: blob:; style-src 'self' 'unsafe-inline' data:; img-src 'self' data: blob:";
/**
 * 系统浏览器打开的 HTML / SVG：允许脚本和常见网页资源。
 * 不给 allow-same-origin，页面拿不到管理口的源，也就调不了本机接口。
 */
const CSP_PAGE = [
  'sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads',
  "default-src * data: blob: 'unsafe-inline' 'unsafe-eval'",
  "script-src * 'unsafe-inline' 'unsafe-eval' blob: data:",
  "style-src * 'unsafe-inline' data:",
  'img-src * data: blob:',
  'media-src * data: blob:',
  'font-src * data:',
  'connect-src *',
  'frame-src *',
  'worker-src * blob:',
].join('; ');

function isBrowsablePage(file) {
  const ext = path.extname(file).toLowerCase();
  return ext === '.html' || ext === '.htm' || ext === '.svg';
}

/**
 * 发送文件。filePath 已经过 resolveReadable 校验。
 * @param {{ download?: boolean }} [opts]
 */
function sendFile(req, res, file, stat, { download = false } = {}) {
  const type = mimeOf(file);
  const headers = {
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=60',
    'Last-Modified': stat.mtime.toUTCString(),
    // 下载当附件；浏览器里打开的网页要能跑脚本
    'Content-Security-Policy': (!download && isBrowsablePage(file)) ? CSP_PAGE : CSP_EMBED,
    'X-Content-Type-Options': 'nosniff',
  };
  if (download) {
    headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`;
  }
  const range = parseRange(req.headers.range, stat.size);
  if (range === 'invalid') {
    res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
    res.end();
    return;
  }
  if (range) {
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${range.start}-${range.end}/${stat.size}`, 'Content-Length': range.end - range.start + 1 });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(file, { start: range.start, end: range.end }).on('error', () => res.destroy()).pipe(res);
    return;
  }
  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  if (req.method === 'HEAD') { res.end(); return; }
  fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
}

/**
 * 拆出 /api/fs/<令牌>/<路径>?download=1
 * @returns {{ token: string, filePath: string, download: boolean } | null}
 */
function parseFsUrl(rawUrl) {
  const u = new URL(String(rawUrl || ''), 'http://x');
  const m = /^\/api\/fs\/([^/]+)(\/.*)$/.exec(u.pathname);
  if (!m) return null;
  let filePath;
  try { filePath = decodeURIComponent(m[2]); } catch { return null; }
  return { token: m[1], filePath, download: u.searchParams.get('download') === '1' };
}

module.exports = { parseFsUrl, resolveReadable, sendFile, allowedRoots, mimeOf, parseRange };
