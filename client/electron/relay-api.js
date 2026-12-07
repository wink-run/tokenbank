// client/electron/relay-api.js
// 手机经官方中继连桌面版：云端把手机工作台的 /api/* 请求经 /ws/worker 转过来（见 server/relay_tunnel.py）。
// 手机那头用的是 Docker 网页版那套接口（src/api/adapter.js 的 httpAdapter），这里把它们接到桌面版已有的 IPC handler：
//  - /api/bridge/*：直接交给 Docker 版同一份 cli/ipc-bridge.js，handler 换成本进程真的 ipcMain handler
//  - 其余 /api/*：按 Docker 版 admin-api 的路由，调用桌面版同名 handler（下面的 ROUTES）
// 只有本人账号能经云端走到这里（云端核对账号、设备归属和中继包月）。
// 手机和电脑在同一网络时不绕中继：listenLan 在局域网开同样的 /api/*，登录用 Docker 版那套连接票（cli/remote-auth.js）。
'use strict';

const http = require('http');
const { EventEmitter } = require('events');

const handlers = new Map();
const events = new EventEmitter();
events.setMaxListeners(0);
let mainSender = null;

/** main.js 最先调用：记下之后注册的 handler，窗口发出的事件同时推给手机 */
function capture(ipcMain, app) {
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, fn) => { handlers.set(channel, fn); return handle(channel, fn); };
  const removeHandler = ipcMain.removeHandler.bind(ipcMain);
  ipcMain.removeHandler = (channel) => { handlers.delete(channel); return removeHandler(channel); };
  app.on('web-contents-created', (_e, wc) => {
    if (wc.getType() !== 'window') return;
    if (!mainSender) mainSender = wc;
    const send = wc.send.bind(wc);
    wc.send = (channel, ...args) => {
      if (wc === mainSender) events.emit('event', channel, args[0]);
      return send(channel, ...args);
    };
    wc.once('destroyed', () => { if (mainSender === wc) mainSender = null; });
  });
}

const NO_WINDOW = { id: 0, send(channel, data) { events.emit('event', channel, data); }, isDestroyed: () => false };

let bridgeReady = false;
function bridge() {
  const ipcBridge = require('../cli/ipc-bridge');
  if (!bridgeReady) {
    ipcBridge.useHost({ handlers, events, sender: () => mainSender || NO_WINDOW });
    bridgeReady = true;
  }
  return ipcBridge;
}

async function call(channel, ...args) {
  const fn = handlers.get(channel);
  if (!fn) throw Object.assign(new Error(`unknown channel: ${channel}`), { status: 404 });
  return fn({ sender: mainSender || NO_WINDOW }, ...args);
}

const days = (q, d) => Math.max(1, Math.min(365, parseInt(q.get('days'), 10) || d));

function localGateway(path) {
  return call('gateway:status').then((st) => new Promise((resolve) => {
    if (!st?.running || !st.port) { resolve(null); return; }
    http.get(`http://127.0.0.1:${st.port}${path}`, (r) => {
      let buf = '';
      r.on('data', (c) => { buf += c; });
      r.on('end', () => { try { resolve(JSON.parse(buf)); } catch { resolve(null); } });
    }).on('error', () => resolve(null));
  }));
}

// [方法, 路径（字符串或正则）, (ctx) => 结果]；ctx = { q: 查询参数, body, m: 正则匹配 }
const ROUTES = [
  // 云端已经核对过是本人；这一层不再要密码
  ['GET', '/api/auth/status', () => ({ product: 'tokenbank', required: true, authed: true })],
  ['GET', '/api/gateway/status', () => call('gateway:status')],
  ['GET', '/api/gateway/log', async () => ({ log: await call('gateway:getLog') })],
  ['GET', '/api/gateway/speed', async () => (await call('gateway:speedMap')) || {}],
  ['GET', '/api/gateway/v1-models', async () => (await localGateway('/v1/models')) || { object: 'list', data: [] }],
  ['POST', '/api/gateway/restart', async () => { await call('gateway:restart'); return { ok: true }; }],
  ['POST', '/api/gateway/test-provider', ({ body }) => call('gateway:testProvider', body)],
  ['POST', '/api/gateway/refresh-peer-models', async () => ({ ok: true, peerModels: (await call('gateway:refreshPeerModels')) || [] })],
  ['GET', '/api/local-stats', ({ q }) => call('localStats:query', days(q, 1))],
  ['GET', '/api/model-provider-latency', ({ q }) => call('localStats:modelLatency', days(q, 7))],
  ['GET', '/api/compression-stats', ({ q }) => call('localStats:compression', days(q, 1))],
  ['GET', '/api/config', async () => (await call('config:read')) || {}],
  ['POST', '/api/config', async ({ body }) => {
    const existing = (await call('config:read')) || {};
    await call('config:write', { ...existing, ...body });
    return { ok: true };
  }],
  ['GET', '/api/provider-catalog', () => call('localConfig:getBuiltinCatalog')],
  ['POST', '/api/provider-catalog/sync', async () => ({
    ...(await call('localConfig:syncProviderCatalog')),
    catalog: await call('localConfig:getBuiltinCatalog'),
  })],
  ['GET', '/api/agent/status', () => call('agent:status')],
  ['GET', '/api/agent/logs', async () => ({ logs: await call('agent:getLogs') })],
  ['POST', '/api/agent/start', () => call('agent:start')],
  ['POST', '/api/agent/stop', () => call('agent:stop')],
  ['GET', '/api/local-config', () => call('localConfig:get')],
  ['POST', '/api/local-config/cloud-config', async ({ body }) => { await call('localConfig:setCloudConfig', body); return { ok: true }; }],
  // 桌面版自己登录着账号：手机的登录、退出不改它
  ['POST', '/api/user-session', () => ({ ok: true })],
  ['DELETE', '/api/user-session', () => ({ ok: true })],
  ['GET', '/api/user-accounts', () => call('localConfig:getUserAccounts')],
  ['PUT', '/api/user-accounts', ({ body }) => call('localConfig:setUserAccounts', body)],
  ['GET', '/api/apps', () => call('apps:list')],
  ['GET', '/api/apps/supported', () => call('apps:supported')],
  ['POST', '/api/apps/npm-install', ({ body }) => call('apps:npmGlobalInstall', { id: body.id })],
  ['POST', '/api/apps/npm-uninstall', ({ body }) => call('apps:npmGlobalUninstall', { id: body.id })],
  ['POST', '/api/apps/write-config-file', ({ body }) => call('apps:writeConfigFile', body)],
  ['POST', '/api/apps/revert-config-file', ({ body }) => call('apps:revertConfigFile', body)],
  ['POST', '/api/apps/ensure-shim', ({ body }) => call('apps:ensureShimApp', body)],
  ['GET', '/api/apps/claude-models', () => call('apps:claudeModels')],
  ['POST', '/api/apps/stats', ({ body }) => call('apps:stats', body.apps || [])],
  ['POST', '/api/apps/detail', ({ body }) => call('apps:detail', { app: body.app, days: body.days })],
  ['POST', '/api/apps/session-trace', ({ body }) => call('apps:sessionTrace', body)],
  ['GET', '/api/apps/handoff-targets', () => call('apps:handoffTargets')],
  ['POST', '/api/apps', ({ body }) => call('apps:create', body)],
  ['POST', /^\/api\/apps\/([^/]+)\/regen-key$/, ({ m }) => call('apps:regenKey', decodeURIComponent(m[1]))],
  ['PUT', /^\/api\/apps\/([^/]+)$/, ({ m, body }) => call('apps:update', { ...body, id: decodeURIComponent(m[1]) })],
  ['DELETE', /^\/api\/apps\/([^/]+)$/, ({ m }) => call('apps:delete', decodeURIComponent(m[1]))],
  ['POST', '/api/local-config/routes', ({ body }) => call('localConfig:createSceneRoute', body)],
  ['PUT', /^\/api\/local-config\/routes\/([^/]+)$/, ({ m, body }) => call('localConfig:updateSceneRoute', { ...body, id: decodeURIComponent(m[1]) })],
  ['DELETE', /^\/api\/local-config\/routes\/([^/]+)$/, ({ m }) => call('localConfig:deleteSceneRoute', decodeURIComponent(m[1]))],
  ['POST', '/api/local-config/keys', ({ body }) => call('localConfig:createKey', body)],
  ['POST', /^\/api\/local-config\/keys\/([^/]+)\/bind$/, ({ m, body }) => call('localConfig:bindKey', { ...body, id: decodeURIComponent(m[1]) })],
  ['DELETE', /^\/api\/local-config\/keys\/([^/]+)$/, ({ m }) => call('localConfig:deleteKey', decodeURIComponent(m[1]))],
];

function matchRoute(method, path) {
  for (const [mth, pattern, fn] of ROUTES) {
    if (mth !== method) continue;
    if (typeof pattern === 'string' ? pattern === path : pattern.test(path)) {
      return { fn, m: typeof pattern === 'string' ? null : path.match(pattern) };
    }
  }
  return null;
}

/** 普通接口：{ status, body } */
async function handleRest(method, rawPath, bodyText) {
  const u = new URL(rawPath, 'http://relay');
  const route = matchRoute(method, u.pathname);
  if (!route) return { status: 404, body: { ok: false, error: 'not_found' } };
  let body = {};
  try { body = bodyText ? JSON.parse(bodyText) : {}; } catch { return { status: 400, body: { ok: false, error: 'bad_json' } }; }
  try {
    const result = await route.fn({ q: u.searchParams, body: body || {}, m: route.m });
    return { status: 200, body: result === undefined ? null : result };
  } catch (e) {
    return { status: e.status || 500, body: { ok: false, error: e.message || String(e) } };
  }
}

/**
 * /api/bridge/*：拼一对最小的 req / res 交给 ipc-bridge.handle，和 Docker 版走同一份代码。
 * onChunk 收事件流的每一段；返回的 close() 在手机断开时调用。
 */
function handleBridge(method, rawPath, bodyText, { onDone, onChunk }) {
  const path = new URL(rawPath, 'http://relay').pathname;
  const req = new EventEmitter();
  req.headers = { 'x-tokenbank-bridge': '1' };
  req.method = method;
  req.url = rawPath;
  const res = {
    statusCode: 200,
    _h: {},
    _buf: '',
    _stream: false,
    setHeader(k, v) { this._h[k.toLowerCase()] = v; },
    getHeader(k) { return this._h[k.toLowerCase()]; },
    removeHeader(k) { delete this._h[k.toLowerCase()]; },
    writeHead(status, headers = {}) {
      this.statusCode = status;
      for (const [k, v] of Object.entries(headers)) this.setHeader(k, v);
      this._stream = String(this.getHeader('content-type') || '').includes('text/event-stream');
      return this;
    },
    write(chunk) {
      if (this._stream) onChunk(String(chunk));
      else this._buf += String(chunk);
      return true;
    },
    end(chunk) {
      if (chunk) this.write(chunk);
      if (!this._stream) onDone(this.statusCode, this._buf);
    },
  };
  bridge().handle(req, res, path, method).catch((e) => onDone(500, JSON.stringify({ ok: false, error: e.message })));
  // handle 同步挂上读请求体的监听后再喂数据
  setImmediate(() => {
    if (bodyText) req.emit('data', bodyText);
    req.emit('end');
  });
  return () => req.emit('close');
}

const openStreams = new Map();

/** agent-worker 收到中转消息时调用；send 发回云端 */
function onMessage(msg, send) {
  const tid = String(msg.tid || '');
  if (msg.type === 'tunnel_close') {
    openStreams.get(tid)?.();
    openStreams.delete(tid);
    return;
  }
  if (msg.type !== 'tunnel_request' || !tid) return;
  const method = String(msg.method || 'GET').toUpperCase();
  const rawPath = String(msg.path || '/');
  const reply = (status, body) => send({ type: 'tunnel_response', tid, status, body });

  if (rawPath.startsWith('/api/bridge/')) {
    const close = handleBridge(method, rawPath, msg.body, {
      onDone: (status, text) => reply(status, text),
      onChunk: (chunk) => send({ type: 'tunnel_event', tid, chunk }),
    });
    if (rawPath.startsWith('/api/bridge/events')) openStreams.set(tid, close);
    return;
  }
  handleRest(method, rawPath, msg.body).then(({ status, body }) => reply(status, JSON.stringify(body)));
}

// ── 同一网络里直连 ─────────────────────────────────────────────────────────────

const LAN_PORT = Number(process.env.TOKENBANK_DESKTOP_API_PORT) || 11431;
const LAN_MAX_BODY = 20 * 1024 * 1024;
let lanUrls = () => [];

function readText(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { buf += c; if (buf.length > LAN_MAX_BODY) { req.destroy(); reject(new Error('body_too_large')); } });
    req.on('end', () => resolve(buf));
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function serveLan(req, res) {
  const remoteAuth = require('../cli/remote-auth');
  const ipcBridge = bridge();
  ipcBridge.setCors(req, res);
  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  const url = String(req.url || '/').split('?')[0];
  if (!url.startsWith('/api/')) { sendJson(res, 404, { ok: false, error: 'not_found' }); return; }
  // 本机的界面走 IPC，这个口只给别的设备用：本机网页、本机进程一律不放行
  if (remoteAuth.isLoopback(req)) { sendJson(res, 403, { ok: false, error: 'remote_only' }); return; }
  if (await remoteAuth.guard(req, res, url, method)) return;
  require('../cli/backend-urls').note(req);
  if (url.startsWith('/api/bridge/')) { await ipcBridge.handle(req, res, url, method); return; }
  let text = '';
  try { text = method === 'GET' || method === 'DELETE' ? '' : await readText(req); }
  catch (e) { sendJson(res, 413, { ok: false, error: e.message }); return; }
  const out = await handleRest(method, req.url, text);
  sendJson(res, out.status, out.body);
}

/**
 * 在局域网开工作台接口。cloudContext() → { serverUrl, token, deviceId }：手机交来的连接票拿它问云端。
 * 端口被占就不开，手机照旧经官方中继连。
 */
function listenLan({ cloudContext, port = LAN_PORT, host = '0.0.0.0', log = console.log } = {}) {
  const remoteAuth = require('../cli/remote-auth');
  remoteAuth.setTicketVerifier(remoteAuth.cloudTicketVerifier(cloudContext));
  const server = http.createServer((req, res) => {
    serveLan(req, res).catch((e) => { try { sendJson(res, 500, { ok: false, error: e.message }); } catch { /* 已经回过 */ } });
  });
  server.on('error', (e) => { lanUrls = () => []; log(`[relay-api] 局域网入口没开（${e.code || e.message}），手机经官方中继连`); });
  server.listen(port, host, () => {
    const backendUrls = require('../cli/backend-urls');
    lanUrls = () => backendUrls.list({ port, bindHost: host });
    log(`[relay-api] 局域网入口 ${host}:${port}`);
  });
  return server;
}

/** 报给云端的直连地址（随心跳），手机同一网络时先试这些 */
function adminUrls() {
  try { return lanUrls(); } catch { return []; }
}

module.exports = { capture, onMessage, listenLan, adminUrls, _internal: { handlers, events, handleRest, matchRoute, serveLan } };
