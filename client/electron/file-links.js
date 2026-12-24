'use strict';

/**
 * 网关签名下载地址：接口调用方拿成品用。
 *
 * 能调到网关接口的，就能用同一个地址取文件：宿主机调 Docker 里的网关、局域网、反向代理后面、本机都一样，
 * 不用猜调用方在哪，也不经云端。地址是
 *   <这次请求的 scheme://host>/v1/agent/files/<文件令牌>/<文件名>?exp=<过期秒>&sig=<签名>
 * 文件令牌是本机路径的 base64url，签名是网关自己的密钥对「令牌|过期时间」做的 HMAC。
 * 只有执行器收取过的成品会被签出地址，过期或改动过的地址一律拒绝。可以直接放进 <img>、<video>。
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROUTE_PREFIX = '/v1/agent/files/';
// 和输出目录保留期对齐之前先给 7 天：够调用方取，又不会长期有效
const DEFAULT_TTL_SEC = 7 * 24 * 3600;

let cachedSecret = null;

function secretFile() {
  return path.join(os.homedir(), '.tokenbank', 'file-link.key');
}

/** 网关自己的签名密钥。第一次用时生成，存在本机，只有本机进程读得到 */
function secret() {
  if (cachedSecret) return cachedSecret;
  const file = secretFile();
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(raw)) {
      cachedSecret = Buffer.from(raw, 'hex');
      return cachedSecret;
    }
  } catch { /* 还没有：下面生成 */ }
  const key = crypto.randomBytes(32);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, key.toString('hex'), { mode: 0o600 });
  } catch { /* 写不了只在本次运行有效：重启后旧地址失效，不影响安全 */ }
  cachedSecret = key;
  return key;
}

function mac(token, exp) {
  return crypto.createHmac('sha256', secret()).update(`${token}|${exp}`).digest('base64url');
}

function encodeToken(filePath) {
  return Buffer.from(String(filePath), 'utf8').toString('base64url');
}

function decodeToken(token) {
  if (!/^[A-Za-z0-9_-]{1,4096}$/.test(String(token || ''))) return '';
  try { return Buffer.from(token, 'base64url').toString('utf8'); } catch { return ''; }
}

/**
 * 这次请求的对外地址。反向代理后面优先用 X-Forwarded-*，否则用 Host。
 * @returns {string} 例如 http://192.168.1.5:11430；拿不到 Host 返回空串
 */
function requestOrigin(req) {
  if (req?.relayOrigin) return req.relayOrigin;
  const h = req?.headers || {};
  const first = (v) => String(Array.isArray(v) ? v[0] : (v || '')).split(',')[0].trim();
  const host = first(h['x-forwarded-host']) || first(h.host);
  if (!host || !/^[A-Za-z0-9.\-:[\]]+$/.test(host)) return '';
  let proto = first(h['x-forwarded-proto']).toLowerCase();
  if (proto !== 'http' && proto !== 'https') proto = req?.socket?.encrypted ? 'https' : 'http';
  return `${proto}://${host}`;
}

/**
 * 给一个本机文件签下载地址。
 * @param {string} origin requestOrigin 的结果；空串时给站内相对地址
 * @param {string} filePath 本机绝对路径（执行器收取的成品）
 * @param {{ ttlSec?: number, now?: number, name?: string }} [opts]
 */
function signedUrl(origin, filePath, { ttlSec = DEFAULT_TTL_SEC, now = Date.now(), name } = {}) {
  const token = encodeToken(filePath);
  const exp = Math.floor(now / 1000) + Math.max(60, Number(ttlSec) || DEFAULT_TTL_SEC);
  const file = encodeURIComponent(String(name || path.basename(filePath)) || 'file');
  return `${origin || ''}${ROUTE_PREFIX}${token}/${file}?exp=${exp}&sig=${mac(token, exp)}`;
}

/**
 * 核对下载地址。
 * @returns {{ ok: true, file: string, download: boolean } | { ok: false, status: number, error: string }}
 */
function verifyUrl(rawUrl, { now = Date.now() } = {}) {
  let u;
  try { u = new URL(String(rawUrl || ''), 'http://x'); } catch { return { ok: false, status: 400, error: 'bad_url' }; }
  if (!u.pathname.startsWith(ROUTE_PREFIX)) return { ok: false, status: 404, error: 'not_found' };
  const [token] = u.pathname.slice(ROUTE_PREFIX.length).split('/');
  const exp = Number(u.searchParams.get('exp'));
  const sig = String(u.searchParams.get('sig') || '');
  if (!token || !Number.isFinite(exp) || !sig) return { ok: false, status: 403, error: 'bad_signature' };
  const want = Buffer.from(mac(token, exp));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return { ok: false, status: 403, error: 'bad_signature' };
  if (exp * 1000 < now) return { ok: false, status: 410, error: 'expired' };
  const file = decodeToken(token);
  if (!file || !path.isAbsolute(file)) return { ok: false, status: 400, error: 'bad_token' };
  return { ok: true, file, download: u.searchParams.get('download') === '1' };
}

/** 这条请求是不是取成品的 */
function isFileRoute(cleanPath) {
  return String(cleanPath || '').startsWith(ROUTE_PREFIX);
}

/**
 * 处理 GET/HEAD /v1/agent/files/…。不看接口密钥，只认签名。
 * 发送复用管理口 /api/fs 的逻辑（Range、防脚本的 CSP）。
 */
function serve(req, res) {
  const method = String(req.method || 'GET').toUpperCase();
  const fail = (status, error) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: error, type: 'file_error' } }));
  };
  if (method !== 'GET' && method !== 'HEAD') return fail(405, 'method_not_allowed');
  const v = verifyUrl(req.url);
  if (!v.ok) return fail(v.status, v.error);
  const fileServe = require('../shared/file-serve');
  const r = fileServe.resolveReadable(v.file);
  if (!r.ok) return fail(r.status, r.error);
  fileServe.sendFile(req, res, r.file, r.stat, { download: v.download });
  return undefined;
}

module.exports = {
  signedUrl,
  verifyUrl,
  requestOrigin,
  isFileRoute,
  serve,
  ROUTE_PREFIX,
  DEFAULT_TTL_SEC,
  _reset: () => { cachedSecret = null; },
};
