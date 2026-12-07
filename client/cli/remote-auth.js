// client/cli/remote-auth.js
// 后端的远程登录：本机（回环地址）照旧直接用；从别的机器来的 /api 请求要证明是这台后端的主人：
//  - 网页版：用 Token Bank 账号登录（原来的登录），带账号令牌来；后端拿它问云端，和本机登录的是同一个账号才放行。
//    后端还没登录账号时，第一个用账号登录的人就是主人
//  - 手机 App：账号令牌，或云端签的连接票换来的会话令牌（X-TokenBank-Auth 头，SSE 用 tb_auth 参数）
//  - 经反向代理转来的请求（带 X-Forwarded-For / Forwarded）不算本机
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const AUTH_PATH = process.env.TOKENBANK_AUTH_FILE
  || path.join(process.env.LLM_AGENT_CONFIG_DIR || path.join(os.homedir(), '.llm-agent'), 'remote-auth.json');
const COOKIE = 'tb_auth';
// 网页版放账号令牌的 Cookie（src/lib/web-auth-cookie.js）。和 tb_auth 分开：
// 以前密码登录留下的 tb_auth 是 HttpOnly，网页脚本改不了，同名会一直带着失效的旧会话
const ACCOUNT_COOKIE = 'tb_account';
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
// 网页版、手机带来的 Token Bank 账号令牌由它验（admin-api 注入：问云端，并核对是不是本机登录的账号）
let accountVerifier = null;
const accountCache = new Map();
const ACCOUNT_OK_MS = 5 * 60 * 1000;
const ACCOUNT_BAD_MS = 30 * 1000;

function setAccountVerifier(fn) { accountVerifier = typeof fn === 'function' ? fn : null; accountCache.clear(); }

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
  try { state = JSON.parse(fs.readFileSync(AUTH_PATH, 'utf8')); } catch { state = null; }
  if (!state || typeof state !== 'object') state = {};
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

/** 请求里带的所有令牌：头、Bearer、参数、Cookie。有一个有效就算登录了 */
function tokensFrom(req) {
  const out = [];
  const add = (v) => { const t = String(v || '').trim(); if (t && !out.includes(t)) out.push(t); };
  add(req.headers[HEADER]);
  const bearer = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (bearer) add(bearer[1]);
  const q = String(req.url || '').split('?')[1];
  if (q) add(new URLSearchParams(q).get('tb_auth'));
  add(readCookie(req, ACCOUNT_COOKIE));
  add(readCookie(req, COOKIE));
  return out;
}

function tokenFrom(req) {
  return tokensFrom(req)[0] || '';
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

/** 是不是这台后端主人的 Token Bank 账号令牌（结果缓存几分钟，不用每个请求都问云端） */
async function accountOk(token) {
  if (!accountVerifier || !token || token.split('.').length !== 3) return false;
  const key = sha256(token);
  const hit = accountCache.get(key);
  if (hit && hit.until > Date.now()) return hit.ok;
  let ok = false;
  try { ok = !!(await accountVerifier(token)); } catch { ok = false; }
  if (accountCache.size > 200) accountCache.clear();
  accountCache.set(key, { ok, until: Date.now() + (ok ? ACCOUNT_OK_MS : ACCOUNT_BAD_MS) });
  return ok;
}

/** 这个请求能不能用 /api：本机直接放行，别的要带会话令牌或主人的账号令牌 */
async function isAllowed(req) {
  if (isLoopback(req)) return true;
  const tokens = tokensFrom(req);
  if (tokens.some(validToken)) return true;
  for (const t of tokens) if (await accountOk(t)) return true;
  return false;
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
  const s = load();
  let changed = false;
  for (const t of tokensFrom(req)) if (s.sessions[sha256(t)]) { delete s.sessions[sha256(t)]; changed = true; }
  if (changed) save();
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
    send(res, 200, { product: 'tokenbank', required: !local, authed: await isAllowed(req) });
    return true;
  }
  if (url === '/api/auth/login' && method === 'POST') {
    const body = await readJson(req);
    const r = body.ticket ? await loginWithTicket(req, String(body.ticket)) : { ok: false, status: 400, error: 'ticket_required' };
    if (!r.ok) { send(res, r.status, { ok: false, error: r.error }); return true; }
    send(res, 200, { ok: true, token: r.token }, { 'Set-Cookie': sessionCookie(r.token) });
    return true;
  }
  if (url === '/api/auth/logout' && method === 'POST') {
    logout(req);
    send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('') });
    return true;
  }
  if (url.startsWith('/api/') && !(await isAllowed(req))) {
    // 带着失效的旧会话 Cookie 来的：顺手清掉
    const stale = readCookie(req, COOKIE) && !validToken(readCookie(req, COOKIE));
    send(res, 401, { error: 'auth_required' }, stale ? { 'Set-Cookie': sessionCookie('') } : {});
    return true;
  }
  return false;
}

module.exports = { guard, isAllowed, isLoopback, load, setTicketVerifier, cloudTicketVerifier, setAccountVerifier, forgetAccounts: () => accountCache.clear(), HEADER, _internal: { tokenFrom, validToken, reset: () => { state = null; fails.clear(); accountCache.clear(); }, AUTH_PATH } };
