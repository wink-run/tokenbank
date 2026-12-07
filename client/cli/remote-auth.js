// client/cli/remote-auth.js
// 后端的远程登录：本机（回环地址）照旧直接用；从别的机器来的 /api 请求要先用用户名密码登录。
//  - 用户名密码取环境变量 TOKENBANK_USERNAME / TOKENBANK_PASSWORD；
//    没设时第一次启动生成一个随机密码，写进配置目录的 remote-auth.json 并打在日志里
//  - 登录后发一个会话令牌：网页放在 HttpOnly Cookie 里，App 放在 X-TokenBank-Auth 头里（SSE 用 tb_auth 参数）
//  - 经反向代理转来的请求（带 X-Forwarded-For / Forwarded）不算本机
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const AUTH_PATH = process.env.TOKENBANK_AUTH_FILE
  || path.join(process.env.LLM_AGENT_CONFIG_DIR || path.join(os.homedir(), '.llm-agent'), 'remote-auth.json');
const COOKIE = 'tb_auth';
const HEADER = 'x-tokenbank-auth';
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
const MAX_SESSIONS = 50;
// 同一地址一分钟内最多错 5 次
const FAIL_WINDOW_MS = 60 * 1000;
const FAIL_LIMIT = 5;

let state = null;
const fails = new Map();
// 手机 App 用账号登录时交来的连接票由它验（admin-api 注入：拿本机账号令牌问云端）
let ticketVerifier = null;

function setTicketVerifier(fn) { ticketVerifier = typeof fn === 'function' ? fn : null; }

/**
 * 拿本机登录的账号令牌问云端：这张票是不是签给这台设备的主人。Docker 和桌面版共用。
 * getCtx() → { serverUrl, token, deviceId }，没登录时返回空。
 */
function cloudTicketVerifier(getCtx) {
  return async (ticket) => {
    const ctx = getCtx();
    if (!ctx?.serverUrl || !ctx.token || !ctx.deviceId) return false;
    const r = await fetch(`${String(ctx.serverUrl).replace(/\/+$/, '')}/device/connect-ticket/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ctx.token}` },
      body: JSON.stringify({ ticket, device_id: ctx.deviceId }),
      signal: AbortSignal.timeout(8000),
    });
    return r.ok;
  };
}

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 32).toString('hex');
}

function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

function save() {
  try {
    fs.mkdirSync(path.dirname(AUTH_PATH), { recursive: true });
    fs.writeFileSync(AUTH_PATH, JSON.stringify(state, null, 2), { mode: 0o600 });
  } catch (e) {
    console.warn('[remote-auth] save failed:', e.message);
  }
}

function load() {
  if (state) return state;
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(AUTH_PATH, 'utf8')); } catch { /* 第一次启动 */ }
  const envUser = String(process.env.TOKENBANK_USERNAME || '').trim();
  const envPass = String(process.env.TOKENBANK_PASSWORD || '');
  if (envPass) {
    const username = envUser || 'admin';
    const same = saved && saved.username === username && saved.hash === hashPassword(envPass, saved.salt);
    if (same) state = saved;
    else {
      // 换了用户名或密码：旧会话全部作废
      const salt = crypto.randomBytes(16).toString('hex');
      state = { username, salt, hash: hashPassword(envPass, salt), sessions: {} };
      save();
    }
  } else if (saved?.hash && saved?.salt) {
    state = saved;
  } else {
    const password = crypto.randomBytes(12).toString('base64url');
    const salt = crypto.randomBytes(16).toString('hex');
    state = { username: envUser || 'admin', salt, hash: hashPassword(password, salt), sessions: {} };
    save();
    console.log('');
    console.log('[remote-auth] ================================================================');
    console.log('[remote-auth] 从别的设备（手机 App、其他电脑的浏览器）连接这个后端需要登录：');
    console.log(`[remote-auth]   用户名: ${state.username}`);
    console.log(`[remote-auth]   密码:   ${password}`);
    console.log('[remote-auth] 想自己定：设环境变量 TOKENBANK_USERNAME / TOKENBANK_PASSWORD 后重启。');
    console.log('[remote-auth] ================================================================');
    console.log('');
  }
  if (!state.sessions || typeof state.sessions !== 'object') state.sessions = {};
  return state;
}

/** 本机直连才算本机：回环地址，并且没经过反向代理 */
function isLoopback(req) {
  if (req.headers['x-forwarded-for'] || req.headers.forwarded || req.headers['x-real-ip']) return false;
  const ip = String(req.socket?.remoteAddress || '');
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function readCookie(req, name) {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}

function tokenFrom(req) {
  const h = String(req.headers[HEADER] || '').trim();
  if (h) return h;
  const q = String(req.url || '').split('?')[1];
  if (q) {
    const v = new URLSearchParams(q).get('tb_auth');
    if (v) return v;
  }
  return readCookie(req, COOKIE);
}

function validToken(token) {
  if (!token) return false;
  const s = load();
  const key = sha256(token);
  const exp = s.sessions[key];
  if (!exp) return false;
  if (exp < Date.now()) { delete s.sessions[key]; save(); return false; }
  return true;
}

/** 这个请求能不能用 /api：本机直接放行，别的要带有效令牌 */
function isAllowed(req) {
  return isLoopback(req) || validToken(tokenFrom(req));
}

function clientKey(req) {
  return String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
}

function tooManyFails(key) {
  const now = Date.now();
  const list = (fails.get(key) || []).filter((t) => now - t < FAIL_WINDOW_MS);
  fails.set(key, list);
  return list.length >= FAIL_LIMIT;
}

/**
 * 校验用户名密码，对了就发新令牌。
 * @returns {{ ok: true, token: string } | { ok: false, status: number, error: string }}
 */
function login(req, username, password) {
  const key = clientKey(req);
  if (tooManyFails(key)) return { ok: false, status: 429, error: 'too_many_attempts' };
  const s = load();
  const userOk = crypto.timingSafeEqual(Buffer.from(sha256(username)), Buffer.from(sha256(s.username)));
  const passOk = crypto.timingSafeEqual(Buffer.from(hashPassword(password, s.salt)), Buffer.from(s.hash));
  if (!userOk || !passOk) {
    fails.get(key).push(Date.now());
    return { ok: false, status: 401, error: 'bad_credentials' };
  }
  fails.delete(key);
  return { ok: true, token: issueSession() };
}

/** 用连接票登录：票由云端签发给这台设备的主人，云端验过才发会话 */
async function loginWithTicket(req, ticket) {
  const key = clientKey(req);
  if (tooManyFails(key)) return { ok: false, status: 429, error: 'too_many_attempts' };
  let ok = false;
  try { ok = !!ticketVerifier && await ticketVerifier(ticket); } catch { ok = false; }
  if (!ok) {
    fails.get(key).push(Date.now());
    return { ok: false, status: 401, error: ticketVerifier ? 'bad_ticket' : 'no_account' };
  }
  fails.delete(key);
  return { ok: true, token: issueSession() };
}

function issueSession() {
  const s = load();
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  for (const [k, exp] of Object.entries(s.sessions)) if (exp < now) delete s.sessions[k];
  const keys = Object.keys(s.sessions);
  if (keys.length >= MAX_SESSIONS) {
    keys.sort((a, b) => s.sessions[a] - s.sessions[b]).slice(0, keys.length - MAX_SESSIONS + 1).forEach((k) => delete s.sessions[k]);
  }
  s.sessions[sha256(token)] = now + SESSION_TTL_MS;
  save();
  return token;
}

function logout(req) {
  const token = tokenFrom(req);
  if (!token) return;
  const s = load();
  if (s.sessions[sha256(token)]) { delete s.sessions[sha256(token)]; save(); }
}

function sessionCookie(token) {
  const maxAge = token ? Math.floor(SESSION_TTL_MS / 1000) : 0;
  return `${COOKIE}=${token ? encodeURIComponent(token) : ''}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
}

function readJson(req) {
  return new Promise((resolve) => {
    let buf = '';
    req.on('data', (c) => { buf += c; if (buf.length > 10_000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(buf || '{}')); } catch { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

/**
 * 处理 /api/auth/*，并拦下没登录的远程 /api 请求。
 * @returns {Promise<boolean>} true 表示已经回了响应
 */
async function guard(req, res, url, method) {
  if (url === '/api/auth/status' && method === 'GET') {
    const local = isLoopback(req);
    send(res, 200, { product: 'tokenbank', required: !local, authed: local || validToken(tokenFrom(req)) });
    return true;
  }
  if (url === '/api/auth/login' && method === 'POST') {
    const body = await readJson(req);
    const r = body.ticket
      ? await loginWithTicket(req, String(body.ticket))
      : login(req, String(body.username || ''), String(body.password || ''));
    if (!r.ok) { send(res, r.status, { ok: false, error: r.error }); return true; }
    send(res, 200, { ok: true, token: r.token }, { 'Set-Cookie': sessionCookie(r.token) });
    return true;
  }
  if (url === '/api/auth/logout' && method === 'POST') {
    logout(req);
    send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('') });
    return true;
  }
  if (url.startsWith('/api/') && !isAllowed(req)) {
    send(res, 401, { error: 'auth_required' });
    return true;
  }
  return false;
}

module.exports = { guard, isAllowed, isLoopback, load, setTicketVerifier, cloudTicketVerifier, HEADER, _internal: { login, tokenFrom, validToken, reset: () => { state = null; fails.clear(); }, AUTH_PATH } };
