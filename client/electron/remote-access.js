// client/electron/remote-access.js
// 桌面版「允许手机连接」：在管理口（默认 11431）开出与 Docker 版相同的对外接口，见 docs/backend-interface.md。
//  - POST /api/rpc {channel,args}   调用功能，channel 与桌面 IPC 同名（只开放下面允许的几组）
//  - GET  /api/events               SSE，窗口收到的推送原样转发（只转允许的几组）
//  - GET  /api/fs/<令牌>/<绝对路径>  读文件：图片、视频、下载
//  - POST /api/auth/url-token       换短时效令牌给 <img>/<video>/EventSource 用
//  - 旧路径 /api/bridge/invoke|events|ping、/api/gateway/status 照旧可用
// 谁能调用：本机回环；其它来源必须带与电脑登录的同一账号的令牌（未登录时一律拒绝，局域网也不行）。
'use strict';

const http = require('http');
const { EventEmitter } = require('events');
const { execFileSync } = require('child_process');
const remoteAuth = require('../shared/remote-auth');
const fileServe = require('../shared/file-serve');
const backendUrls = require('../shared/backend-urls');

const FIREWALL_RULE = 'Token Bank Remote Access';

/** Windows 默认会拦局域网进来的连接。能加上规则就加，没权限时把原因留给设置页。 */
function allowWindowsFirewall(port) {
  if (process.platform !== 'win32') return '';
  const exe = process.execPath;
  try {
    execFileSync('netsh', ['advfirewall', 'firewall', 'delete', 'rule', `name=${FIREWALL_RULE}`], {
      stdio: 'ignore', timeout: 4000, windowsHide: true,
    });
  } catch { /* 还没有这条规则 */ }
  try {
    execFileSync('netsh', [
      'advfirewall', 'firewall', 'add', 'rule',
      `name=${FIREWALL_RULE}`, 'dir=in', 'action=allow', `program=${exe}`,
      'enable=yes', 'profile=any', 'protocol=TCP', `localport=${port}`,
    ], { stdio: 'ignore', timeout: 4000, windowsHide: true });
    return '';
  } catch {
    return 'firewall';
  }
}

const ALLOWED_PREFIXES = ['resource:', 'agent:', 'community:', 'guardian:', 'mcp:', 'sessions:',
  'gateway:', 'localStats:', 'localConfig:', 'policies:', 'config:', 'apps:', 'device:'];
// 要弹本机窗口、打开本机程序，或改电脑登录账号的：只给电脑自己用
const DENIED = new Set([
  'agent:pickFiles', 'agent:pickWorkingDir', 'agent:loginCursorCli',
  'resource:pickImportPath', 'resource:openPath',
  'sessions:launch',
  'gateway:setUserAuth',
]);
const EVENT_PREFIXES = [...ALLOWED_PREFIXES, 'catalog:'];
// iOS 是 capacitor://localhost；Android WebView 只能是 https://localhost（不带端口）
const APP_ORIGINS = new Set(['capacitor://localhost', 'https://localhost']);

const handlers = new Map();
const events = new EventEmitter();
events.setMaxListeners(0);

/** 记下所有 ipcMain.handle 注册的 handler。要在任何 handler 注册前调用 */
function installRegistry(ipcMain) {
  if (ipcMain.__tbRegistry) return;
  ipcMain.__tbRegistry = true;
  const handle = ipcMain.handle.bind(ipcMain);
  const handleOnce = ipcMain.handleOnce?.bind(ipcMain);
  const removeHandler = ipcMain.removeHandler.bind(ipcMain);
  ipcMain.handle = (channel, fn) => { handlers.set(channel, fn); return handle(channel, fn); };
  if (handleOnce) ipcMain.handleOnce = (channel, fn) => { handlers.set(channel, fn); return handleOnce(channel, fn); };
  ipcMain.removeHandler = (channel) => { handlers.delete(channel); return removeHandler(channel); };
}

/** 窗口收到的推送同时转给连上来的手机 */
function mirrorEvents(app) {
  app.on('web-contents-created', (_e, wc) => {
    const send = wc.send.bind(wc);
    wc.send = (channel, ...args) => {
      if (events.listenerCount('event') && EVENT_PREFIXES.some((p) => String(channel).startsWith(p))) {
        events.emit('event', channel, args[0]);
      }
      return send(channel, ...args);
    };
  });
}

function channelAllowed(channel) {
  const ch = String(channel || '');
  return !DENIED.has(ch) && ALLOWED_PREFIXES.some((p) => ch.startsWith(p));
}

// 远程调用没有窗口：handler 往 sender 发的进度也走事件流
const remoteSender = {
  id: -1,
  send(channel, data) { events.emit('event', channel, data); },
  isDestroyed() { return false; },
};

async function call(channel, args = [], memoryOwner = false) {
  const fn = channelAllowed(channel) ? handlers.get(channel) : null;
  if (!fn) { const e = new Error(`unknown channel: ${channel}`); e.status = 404; throw e; }
  // remote：调用方不在这台电脑前（手机、网页），交付成品时要换成它取得到的地址
  return fn({ sender: remoteSender, remote: true, memoryOwner }, ...args);
}

// ── HTTP ─────────────────────────────────────────────────────────────────────

function setCors(req, res) {
  const origin = req.headers.origin;
  if (!APP_ORIGINS.has(origin)) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range, X-TokenBank-Bridge, X-TokenBank-Server');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
}

/** 带 Origin 的只认同源和 App：挡住别的网站借浏览器调用 */
function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin || APP_ORIGINS.has(origin)) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (c) => {
      buf += c;
      if (buf.length > 20 * 1024 * 1024) { reject(new Error('payload too large')); req.destroy(); }
    });
    req.on('end', () => { try { resolve(buf ? JSON.parse(buf) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

function createHandler(ctx) {
  return async function onRequest(req, res) {
    setCors(req, res);
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    const url = req.url.split('?')[0];
    const method = req.method.toUpperCase();
    if (!url.startsWith('/api/')) return json(res, 404, { error: 'not_found' });
    if (!originAllowed(req)) return json(res, 403, { error: 'origin_not_allowed' });

    const fsReq = url.startsWith('/api/fs/') ? fileServe.parseFsUrl(req.url) : null;
    const isEvents = method === 'GET' && (url === '/api/events' || url === '/api/bridge/events');
    let urlToken = '';
    if (fsReq) urlToken = fsReq.token;
    else if (isEvents) urlToken = new URL(req.url, 'http://x').searchParams.get('t') || '';
    const lc = ctx.readLocalConfig?.() || {};
    const auth = await remoteAuth.authorize(req, {
      boundJwt: String(lc.user_session?.jwt || ''),
      serverUrl: String(ctx.serverUrl?.() || lc.cloud_config?.url || ''),
      urlToken,
      requireAccount: true,
    });
    if (!auth.ok) return json(res, auth.status || 403, { error: auth.error || 'forbidden' });
    if (!remoteAuth.isLoopbackReq(req)) backendUrls.note(req);

    if (fsReq) {
      if (method !== 'GET' && method !== 'HEAD') return json(res, 405, { error: 'method_not_allowed' });
      const r = fileServe.resolveReadable(fsReq.filePath);
      if (!r.ok) return json(res, r.status, { error: r.error });
      fileServe.sendFile(req, res, r.file, r.stat, { download: fsReq.download });
      return;
    }
    if (url === '/api/auth/url-token' && method === 'POST') return json(res, 200, { token: remoteAuth.signToken() });
    if (url === '/api/gateway/status' && method === 'GET') return json(res, 200, ctx.gatewayStatus?.() || {});

    if (url === '/api/bridge/ping' && method === 'GET') {
      return json(res, 200, { ok: true, channels: [...handlers.keys()].filter(channelAllowed) });
    }
    if ((url === '/api/rpc' || url === '/api/bridge/invoke') && method === 'POST') {
      if (req.headers['x-tokenbank-bridge'] !== '1') return json(res, 403, { ok: false, error: 'forbidden' });
      let body;
      try { body = await readJson(req); } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
      const channel = String(body.channel || '');
      if (!channelAllowed(channel) || !handlers.has(channel)) return json(res, 404, { ok: false, error: `unknown channel: ${channel}` });
      try {
        const result = await call(channel, Array.isArray(body.args) ? body.args : [], true);
        return json(res, 200, { ok: true, result: result === undefined ? null : result });
      } catch (e) {
        return json(res, 200, { ok: false, error: e?.message || String(e) });
      }
    }
    if (isEvents) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      const onEvent = (channel, data) => {
        try { res.write(`data: ${JSON.stringify({ channel, data })}\n\n`); } catch { /* 连接已断 */ }
      };
      events.on('event', onEvent);
      const beat = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, 25000);
      req.on('close', () => { clearInterval(beat); events.off('event', onEvent); });
      return;
    }
    return json(res, 404, { error: 'not_found' });
  };
}

// ── 开关 ─────────────────────────────────────────────────────────────────────

let server = null;
let state = { running: false, port: 0, error: '' };

function start(ctx, port) {
  if (server) return Promise.resolve(status(ctx));
  return new Promise((resolve) => {
    const s = http.createServer(createHandler(ctx));
    s.once('error', (e) => {
      server = null;
      state = { running: false, port, error: e.code === 'EADDRINUSE' ? 'port_in_use' : (e.message || 'listen_failed') };
      resolve(status(ctx));
    });
    s.listen(port, '0.0.0.0', () => {
      require('../shared/pro-relay').register('mobile', createHandler(ctx));
      server = s;
      // 服务已经在听，防火墙没加上时仍保持运行，设置页提示去放行
      state = { running: true, port, error: allowWindowsFirewall(port) };
      resolve(status(ctx));
    });
  });
}

function stop() {
  if (!server) return Promise.resolve();
  require('../shared/pro-relay').register('mobile', null);
  const s = server;
  server = null;
  state = { running: false, port: state.port, error: '' };
  return new Promise((resolve) => s.close(() => resolve()));
}

function enabledIn(cfg) { return !!cfg?.remote_access?.enabled; }

/** 当前状态与手机可用的地址（只在开着时给） */
function status(ctx) {
  const cfg = ctx.readAgentConfig?.() || {};
  const lc = ctx.readLocalConfig?.() || {};
  return {
    enabled: enabledIn(cfg),
    running: state.running,
    port: state.port || ctx.port,
    error: state.error,
    signed_in: !!lc.user_session?.jwt,
    urls: state.running ? backendUrls.list({ port: state.port, bindHost: '0.0.0.0' }) : [],
  };
}

/**
 * @param {object} ctx
 * @param {Electron.IpcMain} ctx.ipcMain
 * @param {number} ctx.port
 * @param {() => object} ctx.readAgentConfig
 * @param {(cfg: object) => void} ctx.writeAgentConfig
 * @param {() => object} ctx.readLocalConfig
 * @param {() => string} [ctx.serverUrl]
 * @param {() => object} [ctx.gatewayStatus]
 */
function setup(ctx) {
  ctx.ipcMain.handle('remoteAccess:get', () => status(ctx));
  ctx.ipcMain.handle('remoteAccess:set', async (_e, enabled) => {
    const cfg = ctx.readAgentConfig() || {};
    cfg.remote_access = { ...(cfg.remote_access || {}), enabled: !!enabled };
    ctx.writeAgentConfig(cfg);
    if (enabled) await start(ctx, ctx.port);
    else await stop();
    return status(ctx);
  });
  if (enabledIn(ctx.readAgentConfig())) start(ctx, ctx.port);
}

module.exports = { installRegistry, mirrorEvents, setup, status, stop, _internal: { channelAllowed, createHandler, handlers, events } };
