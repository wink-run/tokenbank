// client/shared/remote-auth.js
// 管理口（11431）谁能调用。设计见 docs/backend-interface.md「谁能调用」。
//
// - 本机回环来的请求直接放行。
// - 后端已登录账号：其它来源必须带同一账号的登录令牌（Authorization: Bearer），向云端核实一次，缓存几分钟。
// - 后端还没登录：只放行局域网 / 容器网络来的请求（首次在网页上登录用），公网来的一律拒绝。
// - 带不了请求头的场合（图片、视频、EventSource、iframe）用短时效的文件令牌，见 signToken / verifyToken。
'use strict';

const crypto = require('crypto');
const http = require('http');
const https = require('https');

const VERIFY_TTL_MS = 5 * 60 * 1000;
const FAIL_TTL_MS = 30 * 1000;
const TOKEN_TTL_SEC = 60 * 60;

const SECRET = crypto.randomBytes(32);
const verified = new Map(); // 令牌 → { uid, until }

/** 请求方地址（去掉 IPv4 映射前缀） */
function remoteAddr(req) {
  return String(req?.socket?.remoteAddress || '').replace(/^::ffff:/, '');
}

function isLoopbackAddr(ip) {
  return ip === '::1' || /^127\./.test(ip);
}

/** 局域网、容器网络、链路本地 */
function isPrivateAddr(ip) {
  if (isLoopbackAddr(ip)) return true;
  if (/^10\./.test(ip) || /^192\.168\./.test(ip) || /^169\.254\./.test(ip)) return true;
  const m = /^172\.(\d+)\./.exec(ip);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return true; // CGNAT / Tailscale
  return /^f[cd][0-9a-f]{2}:/i.test(ip) || /^fe80:/i.test(ip);
}

function isLoopbackReq(req) {
  return isLoopbackAddr(remoteAddr(req));
}

/** 不验签地取出 JWT 里的用户号（只用于和已核实的结果比对） */
function jwtSub(token) {
  try {
    const part = String(token || '').split('.')[1];
    if (!part) return '';
    const json = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return json && json.sub != null ? String(json.sub) : '';
  } catch { return ''; }
}

function bearerOf(req) {
  const h = String(req?.headers?.authorization || '');
  return h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : '';
}

/** GET <云端>/user/profile，拿到令牌对应的用户号；失败返回 '' */
function fetchProfileUid(serverUrl, token, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(String(serverUrl).replace(/\/+$/, '') + '/user/profile'); } catch { resolve(''); return; }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname,
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      timeout: timeoutMs,
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; if (buf.length > 64 * 1024) req.destroy(); });
      res.on('end', () => {
        if (res.statusCode !== 200) { resolve(''); return; }
        try { const j = JSON.parse(buf); resolve(j && j.id != null ? String(j.id) : ''); } catch { resolve(''); }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(''));
    req.end();
  });
}

/** 令牌是否属于这个用户：向云端核实，成功缓存 5 分钟，失败缓存 30 秒 */
async function verifyAccountToken(token, { serverUrl, expectUid, fetchUid = fetchProfileUid } = {}) {
  if (!token || !expectUid) return false;
  const now = Date.now();
  const hit = verified.get(token);
  if (hit && hit.until > now) return hit.uid === expectUid;
  // 明显不是这个用户的令牌就不用问云端
  const sub = jwtSub(token);
  if (sub && sub !== expectUid) return false;
  if (!serverUrl) return false;
  const uid = await fetchUid(serverUrl, token);
  verified.set(token, { uid, until: now + (uid ? VERIFY_TTL_MS : FAIL_TTL_MS) });
  if (verified.size > 500) {
    for (const [k, v] of verified) { if (v.until <= now) verified.delete(k); }
  }
  return !!uid && uid === expectUid;
}

/** 短时效令牌：base64url(过期秒).签名，进程重启后作废 */
function signToken(ttlSec = TOKEN_TTL_SEC) {
  const exp = Math.floor(Date.now() / 1000) + Math.max(60, Math.min(24 * 3600, ttlSec | 0 || TOKEN_TTL_SEC));
  const sig = crypto.createHmac('sha256', SECRET).update(String(exp)).digest('base64url').slice(0, 32);
  return `${exp.toString(36)}.${sig}`;
}

function verifyToken(t) {
  const m = /^([0-9a-z]+)\.([A-Za-z0-9_-]{32})$/.exec(String(t || ''));
  if (!m) return false;
  const exp = parseInt(m[1], 36);
  if (!Number.isFinite(exp) || exp * 1000 < Date.now()) return false;
  const want = crypto.createHmac('sha256', SECRET).update(String(exp)).digest('base64url').slice(0, 32);
  return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[2]));
}

/**
 * 判断一个管理口请求能不能放行。
 * @param {object} req
 * @param {{ boundJwt: string, serverUrl: string, urlToken?: string, fetchUid?: Function, requireAccount?: boolean }} ctx
 *   boundJwt：后端当前登录的账号令牌；urlToken：地址里带的短时效令牌（文件、事件流）；
 *   requireAccount：没登录时局域网也不放行（桌面版：电脑常在别人的 Wi-Fi 里）
 * @returns {Promise<{ ok: boolean, status?: number, error?: string }>}
 */
async function authorize(req, { boundJwt, serverUrl, urlToken, fetchUid, requireAccount = false } = {}) {
  const ip = remoteAddr(req);
  if (isLoopbackAddr(ip)) return { ok: true };
  if (req.relayAccount && req.relayAccount !== jwtSub(boundJwt)) {
    return { ok: false, status: 403, error: 'wrong_account' };
  }
  if (urlToken && verifyToken(urlToken)) return { ok: true };
  const expectUid = jwtSub(boundJwt);
  if (!expectUid) {
    // 还没登录：首次配置只能在局域网里做
    return isPrivateAddr(ip) && !requireAccount ? { ok: true } : { ok: false, status: 403, error: 'backend_not_signed_in' };
  }
  const token = bearerOf(req);
  if (!token) return { ok: false, status: 401, error: 'auth_required' };
  if (token === boundJwt) return { ok: true };
  const ok = await verifyAccountToken(token, { serverUrl, expectUid, fetchUid });
  return ok ? { ok: true } : { ok: false, status: 403, error: 'wrong_account' };
}

function _resetForTests() { verified.clear(); }

module.exports = {
  authorize,
  isLoopbackReq,
  isPrivateAddr,
  remoteAddr,
  jwtSub,
  bearerOf,
  signToken,
  verifyToken,
  verifyAccountToken,
  _resetForTests,
};
