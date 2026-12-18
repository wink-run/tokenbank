// client/cli/ipc-bridge.js
// Docker / CLI 补齐资产管理与命令行智能体纳管：
// 复用桌面版的 IPC handler（electron/ipc-handlers-resource.js、ipc-handlers-agent.js、ipc-handlers-mcp.js），
// 通过 admin-api 以 HTTP 暴露给 Web 界面，前端 src/api/webBridge.js 按 preload 同名方法调用。
//
//   POST /api/bridge/invoke   { channel, args: [] }  → { ok, result } | { ok:false, error }
//   GET  /api/bridge/events   SSE：handler 推给窗口的事件（agent:task:step 等）
//   GET  /api/bridge/ping     → { ok, channels }
//
// 安全：admin-api 本身不做鉴权（由运维控制绑定地址），但这里能执行命令行智能体，
// 所以只接受同源请求：必须带 X-TokenBank-Bridge 头（跨站请求会被 CORS 预检拦下），
// 有 Origin 时必须与 Host 一致，响应不带 Access-Control-Allow-Origin。
// 例外：App 页面来源。iOS 是 capacitor://localhost，普通网页拿不到。
// Android WebView 不能用自定义 scheme，来源固定是 https://localhost（默认端口，不带端口号）。
// 带端口的本机页面（如 http://localhost:5173）不在这里，仍然拒绝。
'use strict';

const Module = require('module');
const http = require('http');
const https = require('https');
const path = require('path');

const STUB_PATH = path.join(__dirname, 'electron-stub.js');
const ALLOWED_PREFIXES = ['resource:', 'agent:', 'community:', 'guardian:', 'mcp:', 'sessions:',
  'gateway:', 'localStats:', 'localConfig:', 'policies:', 'config:', 'apps:', 'device:'];
const LOCAL_ONLY_CHANNELS = new Set(['llm:fetch']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const APP_ORIGINS = new Set([
  'capacitor://localhost', // iOS
  'https://localhost', // Android
]);

/** 是否为 iOS / Android App 的页面来源 */
function isAppOrigin(origin) {
  return APP_ORIGINS.has(String(origin || ''));
}

/** 只有 App 来源保留 admin-api 设好的跨域头，其余一律去掉 */
function dropCorsUnlessApp(res) {
  if (!isAppOrigin(res.getHeader('Access-Control-Allow-Origin'))) res.removeHeader('Access-Control-Allow-Origin');
}

let _installed = false;
let _ready = false;
let _initError = null;
let stub = null;
let _appsGetter = null;

let _coreCtx = null;

/** admin-api 注入网关页同口径的应用列表（已保存 + 检测到的命令行智能体） */
function setAppsGetter(fn) { _appsGetter = typeof fn === 'function' ? fn : null; }

/** admin-api 注入网关、配置读写等（见 electron/ipc-handlers-core.js 的 ctx） */
function setCoreContext(ctx) { _coreCtx = ctx && typeof ctx === 'object' ? ctx : null; }

let _platformHandlers = null;
/** admin-api 注册 Docker 版自己的同名 handler（apps:*、设备代理等） */
function setPlatformHandlers(fn) { _platformHandlers = typeof fn === 'function' ? fn : null; }

/** 让共用模块里的 require('electron') 拿到替身（只装一次，须在加载 handler 之前） */
function installElectronStub() {
  if (_installed) return;
  _installed = true;
  const orig = Module._resolveFilename;
  Module._resolveFilename = function resolveWithStub(request, ...rest) {
    if (request === 'electron') return STUB_PATH;
    return orig.call(this, request, ...rest);
  };
  stub = require(STUB_PATH);
}

/** 与桌面版 main.js 的 llm:fetch 同形，但只允许访问本机（容器内网关） */
function llmFetch(_event, { url, method = 'GET', headers = {}, body, timeoutMs } = {}) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(String(url || '')); } catch { resolve({ status: 0, body: '', error: 'invalid url' }); return; }
    if (!/^https?:$/.test(u.protocol) || !LOOPBACK_HOSTS.has(u.hostname)) {
      resolve({ status: 0, body: '', error: 'llm.fetch only reaches the local gateway in Docker / web mode' });
      return;
    }
    const mod = u.protocol === 'https:' ? https : http;
    const payload = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + (u.search || ''),
      method,
      headers,
      timeout: timeoutMs || 120000,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode || 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', (e) => resolve({ status: 0, body: '', error: e.message }));
    if (payload) req.write(payload);
    req.end();
  });
}

/** 会话管理。扫盘失败时返回空列表，不拖垮整座 bridge。 */
function registerSessionHandlers(target) {
  const fs = require('fs');
  const os = require('os');
  let knowledgeJob = { status: 'idle', ok: false, content: '', model: null, scanned: 0, error: null, projectPaths: {}, finishedAt: 0 };

  function deps() {
    return {
      sessionBrowser: require('../electron/session-browser'),
      localStats: require('../electron/local-stats'),
    };
  }

  target.__handlers.set('sessions:listAll', async (_e, opts = {}) => {
    try {
      return await require('../electron/session-manager').getSessionsAsync(deps(), opts || {});
    } catch (e) {
      console.error('[sessions:listAll]', e.message);
      return [];
    }
  });

  target.__handlers.set('sessions:setMeta', (_e, payload = {}) => {
    try {
      const sessionManager = require('../electron/session-manager');
      const r = deps().localStats.setSessionMeta(payload);
      try { sessionManager.invalidateSessionsCache(); } catch { /* ignore */ }
      return r;
    } catch (e) {
      console.error('[sessions:setMeta]', e.message);
      return null;
    }
  });

  target.__handlers.set('sessions:export', (_e, payload = {}) => {
    try { return require('../electron/session-manager').exportSession(deps(), payload || {}); }
    catch (e) { console.error('[sessions:export]', e.message); return { error: 'export_failed' }; }
  });

  target.__handlers.set('sessions:continue', async (_e, payload = {}) => {
    try { return await require('../electron/session-manager').continueSession(deps(), payload || {}); }
    catch (e) { console.error('[sessions:continue]', e.message); return { error: 'continue_failed' }; }
  });

  target.__handlers.set('sessions:knowledgeStart', (_e, { model } = {}) => {
    if (knowledgeJob.status === 'running') return { status: knowledgeJob.status };
    knowledgeJob = { status: 'running', ok: false, content: '', model: null, scanned: 0, error: null, projectPaths: {}, finishedAt: 0 };
    require('../electron/session-manager').synthesizeKnowledge(deps(), model ? { model } : {})
      .then((r) => {
        knowledgeJob = {
          status: 'ready', ok: !!r.ok, content: r.content || '', model: r.model || null,
          scanned: r.scanned || 0, error: r.error || null, projectPaths: r.projectPaths || {}, finishedAt: Date.now(),
        };
      })
      .catch((e) => {
        console.error('[knowledgeJob]', e.message);
        knowledgeJob = { status: 'error', ok: false, content: '', model: null, scanned: 0, error: 'mine_failed', projectPaths: {}, finishedAt: Date.now() };
      });
    return { status: knowledgeJob.status };
  });

  target.__handlers.set('sessions:knowledgeResult', () => ({ ...knowledgeJob }));

  // 没有系统保存框：写到调用方给的路径，且必须落在家目录或挂载的项目目录里
  target.__handlers.set('sessions:saveAgentsMd', (_e, { content, defaultPath } = {}) => {
    try {
      const text = typeof content === 'string' ? content : '';
      const fallback = path.join(os.homedir(), 'AGENTS.md');
      const abs = path.resolve(typeof defaultPath === 'string' && defaultPath.trim() ? defaultPath.trim() : fallback);
      const roots = [os.homedir(), process.env.TOKENBANK_WORKDIR || '/workspace'].map((r) => path.resolve(r));
      const allowed = roots.some((root) => abs === root || abs.startsWith(root + path.sep));
      if (!allowed) return { error: 'save_failed' };
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, text, 'utf8');
      return { ok: true, file: abs };
    } catch (e) {
      console.error('[sessions:saveAgentsMd]', e.message);
      return { error: 'save_failed' };
    }
  });

  // 容器里没有桌面应用可拉起；交接文档已复制，由用户贴进目标对话
  target.__handlers.set('sessions:launch', () => ({ error: 'launch_unsupported_platform' }));
}

/** 加载并注册与桌面版相同的 handler；失败不影响网关其它功能 */
function init() {
  if (_ready || _initError) return _ready;
  try {
    installElectronStub();
    require('../electron/ipc-handlers-resource').registerResourceHandlers();
    require('../electron/ipc-handlers-agent').registerAgentHandlers();
    require('../electron/guardian/ipc').registerGuardianHandlers();
    // MCP 管理与桌面版同一套 handler；写到容器内的用户目录（HOME=/data）
    require('../electron/ipc-handlers-mcp').registerMcpHandlers();
    // 会话管理：列表、收藏、导出、交接。容器里没有系统保存框，AGENTS.md 直接写到给定路径。
    registerSessionHandlers(stub);
    // 网关、统计、本机配置、策略组、模型配置：与桌面版同一套 handler
    if (_coreCtx) {
      require('../electron/ipc-handlers-core').registerCoreHandlers({
        ..._coreCtx,
        notify: (channel, data) => stub.BrowserWindow.getAllWindows()[0].webContents.send(channel, data),
      });
    }
    if (_platformHandlers) _platformHandlers(stub.ipcMain);
    stub.__handlers.set('llm:fetch', llmFetch);
    // 没有系统文件对话框：选工作目录 = 校验 Web 界面填写的路径，默认 /workspace（挂载的项目目录）
    stub.__handlers.set('agent:pickWorkingDir', async (_event, opts = {}) => {
      const fs = require('fs');
      const fallback = process.env.TOKENBANK_WORKDIR || process.cwd();
      const wanted = String((opts && opts.defaultPath) || '').trim() || fallback;
      const abs = path.resolve(fallback, wanted);
      try {
        if (fs.statSync(abs).isDirectory()) return { success: true, path: abs };
      } catch { /* 不存在 */ }
      return { success: false, error: `目录不存在：${abs}` };
    });
    // 已纳管应用与 Web 界面「网关」页同源：admin-api 注入（含检测到的命令行智能体），否则读 local-config
    try {
      const { readLocalConfig } = require('../shared/config-loader');
      require('../electron/mcp-gateway-targets').setAppsGetter(() => {
        try { return _appsGetter ? _appsGetter() : (readLocalConfig()?.apps || []); } catch { return []; }
      });
    } catch { /* 回退到默认路径读取 */ }
    try { require('../electron/resource-manager').ensureBuiltinAssistants(); } catch { /* 无可投射目标时只纳管 */ }
    _ready = true;
  } catch (e) {
    _initError = e;
    console.warn('[ipc-bridge] init failed:', e.message);
  }
  return _ready;
}

function channelAllowed(channel) {
  const ch = String(channel || '');
  if (LOCAL_ONLY_CHANNELS.has(ch)) return true;
  return ALLOWED_PREFIXES.some((p) => ch.startsWith(p));
}

/** 只接受同源：自定义头 + Origin 与 Host 一致 */
function sameOrigin(req, { requireHeader = true } = {}) {
  if (requireHeader && req.headers['x-tokenbank-bridge'] !== '1') return false;
  const origin = req.headers.origin;
  if (!origin || isAppOrigin(origin)) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

function send(res, status, body) {
  dropCorsUnlessApp(res);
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

/** @returns {boolean} 是否处理了该请求 */
async function handle(req, res, url, method, memoryOwner = false) {
  if (!url.startsWith('/api/bridge/')) return false;

  if (url === '/api/bridge/ping' && method === 'GET') {
    if (!sameOrigin(req)) { send(res, 403, { ok: false, error: 'forbidden' }); return true; }
    const ok = init();
    send(res, 200, {
      ok,
      error: ok ? undefined : (_initError && _initError.message),
      channels: ok ? [...stub.__handlers.keys()].filter(channelAllowed) : [],
    });
    return true;
  }

  if (url === '/api/bridge/invoke' && method === 'POST') {
    if (!sameOrigin(req)) { send(res, 403, { ok: false, error: 'forbidden' }); return true; }
    if (!init()) { send(res, 503, { ok: false, error: (_initError && _initError.message) || 'bridge unavailable' }); return true; }
    let body;
    try { body = await readJson(req); } catch (e) { send(res, 400, { ok: false, error: e.message }); return true; }
    const channel = String(body.channel || '');
    const fn = channelAllowed(channel) ? stub.__handlers.get(channel) : null;
    if (!fn) { send(res, 404, { ok: false, error: `unknown channel: ${channel}` }); return true; }
    const args = Array.isArray(body.args) ? body.args : [];
    try {
      // 经 HTTP 调进来的都是浏览器或 App，不在这台机器的窗口里：交付成品时按远程处理
      const result = await fn({ sender: stub.BrowserWindow.getAllWindows()[0].webContents, remote: true, memoryOwner }, ...args);
      send(res, 200, { ok: true, result: result === undefined ? null : result });
    } catch (e) {
      send(res, 200, { ok: false, error: e.message || String(e) });
    }
    return true;
  }

  if (url === '/api/bridge/events' && method === 'GET') {
    // EventSource 不能带自定义头：只校验 Origin
    if (!sameOrigin(req, { requireHeader: false })) { send(res, 403, { ok: false, error: 'forbidden' }); return true; }
    if (!init()) { send(res, 503, { ok: false, error: 'bridge unavailable' }); return true; }
    dropCorsUnlessApp(res);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    const onEvent = (channel, data) => {
      try { res.write(`data: ${JSON.stringify({ channel, data })}\n\n`); } catch { /* 连接已断 */ }
    };
    stub.__events.on('event', onEvent);
    const beat = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, 25000);
    req.on('close', () => { clearInterval(beat); stub.__events.off('event', onEvent); });
    return true;
  }

  send(res, 404, { ok: false, error: 'not_found' });
  return true;
}

/** 进程内直接调一个 channel（旧的 REST 路径转到同一个 handler） */
async function call(channel, ...args) {
  if (!init()) throw new Error((_initError && _initError.message) || 'bridge unavailable');
  const fn = stub.__handlers.get(channel);
  if (!fn) throw new Error(`unknown channel: ${channel}`);
  return fn({ sender: stub.BrowserWindow.getAllWindows()[0].webContents }, ...args);
}

module.exports = { handle, init, call, installElectronStub, setAppsGetter, setCoreContext, setPlatformHandlers, isAppOrigin, _internal: { channelAllowed, sameOrigin } };
