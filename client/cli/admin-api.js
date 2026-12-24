// client/cli/admin-api.js
// Admin HTTP API server for the CLI gateway.
// Mirrors all Electron IPC handlers as REST endpoints.
// Also serves the React frontend from ../dist/.
'use strict';

const http   = require('http');
const https  = require('https');
const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const zlib   = require('zlib');

const { readAgentConfig, writeAgentConfig, readLocalConfig, writeLocalConfig } = require('../shared/config-loader');
const { isCommunityP2pEnabled } = require('../shared/community-p2p');
const { defaultServerUrlFromEnv } = require('../shared/default-server-url');
const deviceIdentity = require('../shared/device-identity');
const { ensureDeviceId } = require('../shared/device-id');
const { refreshGatewayPeerModels } = require('../shared/peer-models-sync');
const { localStats } = require('../shared/telemetry');
const billingConfig = require('../electron/billing-config');
const catalogSync = require('../electron/catalog-sync');
const cloudBilling = require('../electron/cloud-billing-sync');
const configLoader = require('../electron/config-loader');
const appsUsage = require('../shared/apps-usage-handlers');
const agentControl = require('./agent-control');
const reporter = require('../shared/device-reporter');
const backendUrls = require('../shared/backend-urls');
const remoteAuth = require('../shared/remote-auth');
const fileServe = require('../shared/file-serve');
const ipcBridge = require('./ipc-bridge');

// ── Module state ──────────────────────────────────────────────────────────────

let _gateway = null;
let _server  = null;
let _reporterGetStats = null;

const DIST_DIR = path.resolve(__dirname, '..', 'dist');

// ── Helpers ───────────────────────────────────────────────────────────────────

function rndHex(n) {
  return crypto.randomBytes(n).toString('hex');
}

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(data),
  });
  res.end(data);
}

function setCors(req, res) {
  const origin = req.headers.origin;
  // 只给 App 回显来源。别的网站不给跨域头：浏览器里的恶意页面读不到管理口的返回
  if (ipcBridge.isAppOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range, X-TokenBank-Bridge, X-TokenBank-Server');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  }
}

/** 带 Origin 的请求只接受同源和 App：挡住别的网站借用户浏览器改配置 */
function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (ipcBridge.isAppOrigin(origin)) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > 1_000_000) {
        req.destroy();
        reject(new Error('request body too large'));
      }
    });
    req.on('end', () => {
      if (!buf) { resolve({}); return; }
      try { resolve(JSON.parse(buf)); }
      catch (_) { reject(new Error('invalid JSON')); }
    });
    req.on('error', reject);
  });
}

async function parseBody(req, res) {
  try {
    return await readBody(req);
  } catch (_) {
    json(res, 400, { error: 'invalid JSON or body too large' });
    return null;
  }
}

// Check if the request accepts a given encoding
function acceptsEncoding(req, encoding) {
  const header = req.headers['accept-encoding'];
  if (!header) return encoding === 'identity';
  
  const encodings = String(header).split(',').map(e => {
    const parts = e.trim().split(';');
    const name = parts[0].trim().toLowerCase();
    let q = 1.0;
    if (parts[1]) {
      const qMatch = parts[1].match(/q\s*=\s*([\d.]+)/);
      if (qMatch) q = parseFloat(qMatch[1]);
    }
    return { name, q };
  });
  
  const match = encodings.find(e => e.name === encoding);
  if (match) return match.q > 0;
  
  const wildcard = encodings.find(e => e.name === '*');
  if (wildcard) return wildcard.q > 0;
  
  return encoding === 'identity';
}

// Determine if a content type is compressible
function isCompressible(contentType) {
  const textTypes = [
    'text/',
    'application/javascript',
    'application/json',
    'application/xml',
    'image/svg+xml',
  ];
  return textTypes.some(prefix => contentType.startsWith(prefix));
}

// Serve a static file from DIST_DIR; returns false if file not found.
// Uses async compression to avoid blocking event loop on large files.
async function serveStatic(req, res, relPath) {
  const filePath = path.join(DIST_DIR, relPath);

  // Prevent path traversal outside dist dir
  if (!filePath.startsWith(DIST_DIR + path.sep) && filePath !== DIST_DIR) {
    return false;
  }

  const ext = path.extname(filePath).toLowerCase();
  const mimeMap = {
    '.html': 'text/html',
    '.js':   'application/javascript',
    '.mjs':  'application/javascript',
    '.css':  'text/css',
    '.json': 'application/json',
    '.png':  'image/png',
    '.svg':  'image/svg+xml',
    '.ico':  'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf':  'font/ttf',
  };
  const ct = mimeMap[ext] || 'application/octet-stream';

  let data;
  try {
    data = fs.readFileSync(filePath);
  } catch {
    return false; // file not found or unreadable
  }
  
  // 入口页和脚本不缓存，否则改完前端刷新仍是旧包
  const cacheControl = ext === '.html' || ext === '.js' || ext === '.mjs' || ext === '.css'
    ? 'no-store'
    : 'public, max-age=86400';
  
  const headers = {
    'Content-Type': ct,
    'Cache-Control': cacheControl,
  };
  
  // Compression logic for text-based resources
  const isTextType = isCompressible(ct);
  const shouldCompress = isTextType && data.length > 1024 && acceptsEncoding(req, 'gzip');
  
  if (shouldCompress) {
    // Use async gzip to avoid blocking event loop
    return new Promise((resolve) => {
      zlib.gzip(data, { level: 6 }, (err, compressed) => {
        if (err) {
          // Fallback to uncompressed on error
          headers['Content-Length'] = data.length;
          if (isTextType) headers['Vary'] = 'Accept-Encoding';
          res.writeHead(200, headers);
          res.end(data);
        } else {
          headers['Content-Encoding'] = 'gzip';
          headers['Content-Length'] = compressed.length;
          headers['Vary'] = 'Accept-Encoding';
          res.writeHead(200, headers);
          res.end(compressed);
        }
        resolve(true);
      });
    });
  } else {
    headers['Content-Length'] = data.length;
    // 可压缩类型总是设置 Vary，即使未实际压缩
    if (isTextType) headers['Vary'] = 'Accept-Encoding';
    res.writeHead(200, headers);
    res.end(data);
    return true;
  }
}

// ── Apps（local-config.apps[]，与 Electron apps:* IPC 同结构）──────────────────

function readAppsCfg() {
  const cfg = readLocalConfig() || { scene_routes: [], local_keys: [] };
  if (!Array.isArray(cfg.apps)) cfg.apps = [];
  return cfg;
}

/**
 * 已保存的应用 + 本机检测到、尚未保存的命令行智能体（与桌面版 apps:list 的虚拟 shim 条目同口径）。
 * Docker 里装了 pi、Claude Code、Codex 等 CLI 后，网关页即可看到并「纳管」。
 */
function listAppsWithDetected() {
  const saved = readAppsCfg().apps;
  let detected = [];
  try {
    const agentLinker = require('../electron/agent-linker');
    const { canonicalAppEntityId } = require('../electron/app-handlers');
    const toolIds = new Set((configLoader.tools() || []).map(t => t.id));
    const apiKeyIds = (configLoader.apiKeyApps() || []).map(a => a.id);
    const shimIds = new Set(saved.filter(a => a.link_method === 'shim').map(a => a.agent_id));
    const apiKeyCanonical = new Set([
      ...saved.filter(a => a.link_method === 'api-key' && a.preset_id).map(a => canonicalAppEntityId(a.preset_id)),
      ...apiKeyIds.map(id => canonicalAppEntityId(id)),
    ]);
    detected = agentLinker.list()
      .filter(t => t.installed && !shimIds.has(t.id) && toolIds.has(t.id))
      .filter(t => !apiKeyCanonical.has(canonicalAppEntityId(t.id)))
      .filter(t => {
        const caps = configLoader.appCapabilities(t.id);
        return caps ? !!caps.gateway_proxy : true;
      })
      .map(t => {
        let ent = null;
        try { ent = configLoader.appEntityById(t.id); } catch { /* ignore */ }
        return {
          id: 'app-shim-' + t.id,
          name: ent?.name || t.name || t.id,
          icon: ent?.icon || '🤖',
          capabilities: ent?.capabilities || t.capabilities || null,
          link_method: 'shim',
          agent_id: t.id,
          api_key: null,
          route_id: null,
          description: '',
          type: t.type || 'cli',
          route_bindable: ent ? ent.route_bindable !== false : (t.route_bindable !== false),
          unsupported: !!t.unsupported,
          note: t.note || null,
          installed: t.installed,
          linked: t.linked,
          hosted: true,
          _virtual: true,
        };
      });
  } catch (e) {
    console.warn('[admin-api] detect CLI agents failed:', e.message);
  }
  // 写配置文件类的命令行智能体（Pi 家族：pi / omo / prime / omp）：命令已装、尚未添加 → 虚拟行「纳管」
  try {
    const piCfg = require('../electron/pi-config');
    const { canonicalAppEntityId } = require('../electron/app-handlers');
    const linked = new Set(saved.filter(a => a.preset_id).map(a => canonicalAppEntityId(a.preset_id)));
    for (const d of (configLoader.apiKeyApps() || [])) {
      if (d.enable_3p === false) continue;
      const profile = piCfg.profileForEntity(d.id);
      if (!profile || !commandInstalled(profile.command)) continue;
      const cid = canonicalAppEntityId(d.id);
      if (linked.has(cid)) continue;
      let ent = null;
      try { ent = configLoader.appEntityById(cid); } catch { /* ignore */ }
      detected.push({
        id: 'app-apikey-' + cid,
        name: ent?.name || d.name || cid,
        icon: ent?.icon || d.icon || '🤖',
        link_method: 'api-key',
        host_method: 'config-file',
        _virtual_apikey: true,
        preset_id: cid,
        capabilities: ent?.capabilities || null,
        route_bindable: ent ? ent.route_bindable !== false : (d.route_bindable !== false),
        route_multi_select: !!ent?.route_multi_select,
        config_file: piCfg.modelsFile(profile),
        patch: d.patch || null,
        env: d.env || null,
        configured: false,
        installed: true,
        linked: false,
        api_key: null,
        route_id: null,
      });
      linked.add(cid);
    }
  } catch (e) {
    console.warn('[admin-api] detect config-file agents failed:', e.message);
  }
  // 与桌面版 apps:list 对齐：已保存的 config-file 应用补 host_method，
  // 否则 Docker Web UI 改下拉时因 app.host_method 缺失跳过 write-config-file。
  const withHostMethod = saved.map((app) => {
    if (app.host_method) return app;
    if (app.config_file || app.inject === 'config-file') return { ...app, host_method: 'config-file' };
    return app;
  });
  return [...withHostMethod, ...detected];
}

ipcBridge.setAppsGetter(listAppsWithDetected);

/** 本机配置：缺的数组补上，共用 handler 可以直接 push */
function localConfigOrDefault() {
  const lc = readLocalConfig() || {};
  for (const k of ['scene_routes', 'local_keys', 'apps', 'policies']) if (!Array.isArray(lc[k])) lc[k] = [];
  return lc;
}

/** 刷新社区模型列表（关了社区共享就清空） */
async function refreshPeerModelsNow() {
  if (!isCommunityP2pEnabled(readAgentConfig())) {
    _gateway?.setPeerModels?.([]);
    return [];
  }
  return refreshGatewayPeerModels(_gateway, readLocalConfig, defaultServerUrlFromEnv, readAgentConfig);
}

// ── Docker 版自己的 handler：与桌面版同名的 apps:*、设备代理、设备信息 ─────────────
// 应用纳管在容器里有自己的做法（npm 装在容器内、检测到的命令行智能体等），但对外名字和参数与桌面版一致。
function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function registerDockerHandlers(ipcMain) {
  const on = (ch, fn) => ipcMain.handle(ch, (_e, ...args) => fn(...args));

  on('apps:list', () => listAppsWithDetected());
  on('apps:supported', () => listSupportedCliApps());
  on('apps:npmGlobalInstall', async ({ id } = {}) => {
    const appId = String(id || '').trim();
    if (!appId) throw httpError(400, 'id required');
    return npmGlobalInstall(appId);
  });
  on('apps:npmGlobalUninstall', async ({ id } = {}) => {
    const appId = String(id || '').trim();
    if (!appId) throw httpError(400, 'id required');
    return npmGlobalUninstall(appId);
  });

  // 写配置文件类应用的纳管（与桌面版共用 electron/config-file-write.js）
  on('apps:writeConfigFile', async (body = {}) => {
    const cfg = readAppsCfg();
    const appRec = cfg.apps.find(a => a.id === body.app_id);
    if (!appRec) throw httpError(404, 'app-not-found');
    if (!appRec.config_file && appRec.inject !== 'config-file') return { ok: false, error: 'not-config-file-app' };
    try {
      const writer = require('../electron/config-file-write');
      const r = await writer.writeConfigFile({
        appRec,
        config_file: body.config_file,
        patch: body.patch,
        env: body.env,
        route_id: body.route_id,
        route_ids: body.route_ids,
        allowCreate: true,
      });
      if (r?.ok) {
        const next = readAppsCfg();
        const idx = next.apps.findIndex(a => a.id === appRec.id);
        if (idx >= 0) { next.apps[idx] = { ...next.apps[idx], hosted: true }; persistAppsCfg(next); }
      }
      return r;
    } catch (e) {
      return { ok: false, error: String(e.message || e).slice(0, 300) };
    }
  });
  on('apps:revertConfigFile', (body = {}) => {
    const appRec = readAppsCfg().apps.find(a => a.id === body.app_id);
    try {
      return require('../electron/config-file-write').revertConfigFile({ appRec, config_file: body.config_file });
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  // 检测到的命令行智能体落成正式记录
  on('apps:ensureShimApp', (body = {}) => {
    const agentId = String(body.agent_id || '').trim();
    if (!agentId) throw httpError(400, 'agent_id required');
    const cfg = readAppsCfg();
    const existing = cfg.apps.find(a => a.agent_id === agentId && a.link_method === 'shim');
    if (existing) return existing;
    const app = {
      id: 'app-shim-' + agentId,
      name: body.name || agentId, icon: body.icon || '🤖',
      link_method: 'shim', agent_id: agentId,
      api_key: 'sk-local-' + rndHex(16), route_id: null,
      description: '', allowed_models: [], max_rpm: null,
      max_concurrent: null, allow_stream: true,
      created_at: new Date().toISOString(),
    };
    cfg.apps.push(app);
    persistAppsCfg(cfg);
    return app;
  });

  on('apps:claudeModels', () => { try { return configLoader.claudeModels() || []; } catch { return []; } });
  on('apps:stats', (list) => appsUsage.getAppStats(localStats, Array.isArray(list) ? list : []));
  on('apps:detail', ({ app, days } = {}) => appsUsage.getAppDetail(localStats, app, days));
  on('apps:sessionTrace', ({ agent_id, session_id } = {}) => appsUsage.getSessionTrace(localStats, agent_id, session_id));
  on('apps:handoffTargets', () => appsUsage.getHandoffTargets());

  on('apps:create', (body = {}) => {
    const cfg = readAppsCfg();
    const app = createAppRecord(body);
    cfg.apps.push(app);
    persistAppsCfg(cfg);
    if (app.link_method === 'shim' && app.agent_id === 'claude-code'
      && app.hosted && (app.route_id || (app.route_ids && app.route_ids.length))) {
      try {
        const { syncShimClaudeEndpointConfig, defaultGatewayOrigin } = require('../shared/shim-linker-bootstrap');
        syncShimClaudeEndpointConfig(app, { gatewayOrigin: defaultGatewayOrigin() });
      } catch (e) {
        console.warn('[admin-api] claude endpoint sync (create):', e.message);
      }
    }
    return app;
  });

  // 找不到返回 null（与桌面版一致）
  on('apps:update', async (body = {}) => {
    const appId = body.id;
    const cfg = readAppsCfg();
    const idx = cfg.apps.findIndex(a => a.id === appId);
    if (idx === -1) return null;
    const oldRouteIds = cfg.apps[idx].route_ids || (cfg.apps[idx].route_id ? [cfg.apps[idx].route_id] : []);
    const { api_key: _drop, id: _id, ...patch } = body;
    cfg.apps[idx] = { ...cfg.apps[idx], ...patch };
    persistAppsCfg(cfg);
    const updated = cfg.apps[idx];
    // config-file 应用路由变化后同步重写本地配置，不依赖前端 host_method
    if (updated.config_file || updated.inject === 'config-file') {
      const newRouteIds = updated.route_ids || (updated.route_id ? [updated.route_id] : []);
      if (JSON.stringify(oldRouteIds) !== JSON.stringify(newRouteIds)) {
        try {
          const wr = await require('../electron/config-file-write').writeConfigFile({
            appRec: updated, route_id: updated.route_id, route_ids: updated.route_ids, allowCreate: false,
          });
          if (!wr?.ok) console.warn('[admin-api] route-changed rewrite failed:', wr?.error);
        } catch (e) {
          console.warn('[admin-api] route-changed rewrite error:', e.message);
        }
      }
    }
    // Claude Code shim：路由/托管变化时写 ~/.claude/settings.json
    if (updated.link_method === 'shim' && updated.agent_id === 'claude-code'
      && ['route_id', 'route_ids', 'hosted'].some((k) => Object.prototype.hasOwnProperty.call(patch, k))) {
      try {
        const { syncShimClaudeEndpointConfig, defaultGatewayOrigin } = require('../shared/shim-linker-bootstrap');
        syncShimClaudeEndpointConfig(updated, { gatewayOrigin: defaultGatewayOrigin() });
      } catch (e) {
        console.warn('[admin-api] claude endpoint sync:', e.message);
      }
    }
    return updated;
  });

  on('apps:delete', (appId) => {
    const cfg = readAppsCfg();
    cfg.apps = cfg.apps.filter(a => a.id !== appId);
    persistAppsCfg(cfg);
    return { ok: true };
  });

  on('apps:regenKey', (appId) => {
    const cfg = readAppsCfg();
    const idx = cfg.apps.findIndex(a => a.id === appId);
    if (idx === -1) return { ok: false, error: 'not found' };
    if (!(cfg.apps[idx].link_method === 'api-key' || cfg.apps[idx].link_method === 'manual')) {
      return { ok: false, error: 'not-key-app' };
    }
    cfg.apps[idx].api_key = 'sk-local-' + rndHex(16);
    persistAppsCfg(cfg);
    return { ok: true, api_key: cfg.apps[idx].api_key };
  });

  // P2P 贡献 Agent 启停（桌面版同名）
  on('agent:status', () => ({ running: agentControl.isRunning() }));
  on('agent:start', () => { agentControl.startAgent(); return { running: agentControl.isRunning() }; });
  on('agent:stop', () => { agentControl.stopAgent(); return { running: false }; });
  on('agent:getLogs', () => agentControl.getLogs());

  // 设备信息（App 连后端时显示是哪台）
  on('device:identity', () => {
    const st = _gateway?.getStatus?.() || {};
    let pkgVer = '0.0.0';
    try { pkgVer = require('../package.json').version || pkgVer; } catch (_) { /* 默认 */ }
    return {
      ...deviceIdentity.collect({ type: 'cli', port: st.port || 11430, version: pkgVer }),
      device_id: ensureDeviceId('cli'),
    };
  });
}

ipcBridge.setPlatformHandlers(registerDockerHandlers);

// 网关、统计、本机配置、策略组、模型配置：与桌面版共用 electron/ipc-handlers-core.js
ipcBridge.setCoreContext({
  get gateway() { return _gateway; },
  localStats,
  readLocalConfig: localConfigOrDefault,
  writeLocalConfig,
  readAgentConfig: () => readAgentConfig() || {},
  writeAgentConfig,
  syncGateway: (cfg) => syncGateway(cfg || {}),
  listApps: () => (listAppsWithDetected() || []).filter((a) => !a.draft && !a._virtual_apikey),
  resolveAppDataSources: (app) => appsUsage.resolveAppDataSources(app),
  beforeStatsQuery: () => appsUsage.maybeSyncSessionTelemetry(localStats),
  refreshPeerModels: () => refreshPeerModelsNow(),
  afterCloudConfig: () => {
    refreshPeerModelsNow().catch(() => {});
    scheduleCatalogSync(null);
  },
  afterConfigWrite: () => {
    syncAgentProviderModelsFromAccounts();
    try { syncGateway(readLocalConfig() || {}); } catch { /* 下次同步 */ }
  },
});

// ── 命令行智能体一键安装（Docker 内 npm i -g，装到 NPM_CONFIG_PREFIX，与桌面版 apps:npmGlobalInstall 一致）──

/** 命令行智能体的可执行命令名（检测是否已装） */
const CLI_COMMANDS = {
  'claude-code': 'claude', codex: 'codex', opencode: 'opencode', openclaw: 'openclaw',
  'deepseek-harness': 'dsh', pi: 'pi', omo: 'omo', 'kimi-code': 'kimi', hermes: 'hermes',
};

function cliCommandFor(id) {
  try {
    const profile = require('../electron/pi-config').profileForEntity(id);
    if (profile?.command) return profile.command;
  } catch { /* ignore */ }
  try {
    const tool = (configLoader.tools() || []).find(t => t.id === id);
    if (tool?.detect?.command) return tool.detect.command;
  } catch { /* ignore */ }
  return CLI_COMMANDS[id] || null;
}

function commandInstalled(cmd) {
  if (!cmd) return false;
  try { return !!require('../electron/shim-installer').resolveRealCommand(cmd); } catch { return false; }
}

/** 应用百宝箱：Docker 里只列能用 npm 装的命令行智能体，安装状态按命令是否在 PATH */
function listSupportedCliApps() {
  const pkgs = configLoader.appNpmPackages() || {};
  const urls = configLoader.appInstallUrls() || {};
  const uninstallUrls = configLoader.appUninstallUrls() || {};
  const out = [];
  for (const [id, pkg] of Object.entries(pkgs)) {
    let ent = null;
    try { ent = configLoader.appEntityById(id); } catch { /* ignore */ }
    out.push({
      id,
      name: ent?.name || id,
      icon: ent?.icon || '🤖',
      capabilities: ent?.capabilities || null,
      install_url: urls[id] || null,
      uninstall_url: uninstallUrls[id] || null,
      install_guide: null,
      uninstall_guide: null,
      npm_package: pkg,
      kind: 'cli',
      installed: commandInstalled(cliCommandFor(id)),
    });
  }
  out.sort((a, b) => (Number(b.installed) - Number(a.installed)) || a.name.localeCompare(b.name));
  return out;
}

/** 装 / 卸后刷新各处的检测缓存，网关页和资产页立即看到变化 */
function invalidateAgentCaches() {
  try { require('../electron/shim-installer').clearCommandCache(); } catch { /* ignore */ }
  try { require('../electron/resource-agent-targets').invalidateAgentInstalledCache(); } catch { /* ignore */ }
  try { require('../electron/agent-executor').listAvailableAgents({ force: true }).catch(() => {}); } catch { /* ignore */ }
}

function runNpm(args, timeout = 300000) {
  return new Promise((resolve) => {
    require('child_process').execFile('npm', args, { timeout, env: process.env },
      (err, _stdout, stderr) => resolve(err
        ? { ok: false, error: (String(stderr || '') || err.message).slice(0, 400) }
        : { ok: true }));
  });
}

function npmRootGlobal() {
  return new Promise((resolve) => {
    require('child_process').execFile('npm', ['root', '-g'], { timeout: 20000, env: process.env },
      (err, stdout) => resolve(err ? null : (String(stdout || '').trim() || null)));
  });
}

async function npmGlobalInstall(id) {
  const pkg = (configLoader.appNpmPackages() || {})[id];
  if (!pkg) return { ok: false, error: 'no-npm-package' };
  const extra = String((configLoader.appNpmInstallArgs() || {})[id] || '').split(/\s+/).filter(Boolean);
  let name = id;
  try { name = configLoader.appEntityById(id)?.name || id; } catch { /* ignore */ }
  // 失败时由看护认出原因：中断残留 / 网络抖动自动处理后重试，其它给出办法（见 electron/guardian/install-fix.js）
  const { installWithRepair, sweepNpmStaging } = require('../electron/guardian/install-fix');
  const r = await installWithRepair({
    id, name, pkg,
    attempt: () => runNpm(['i', '-g', `${pkg}@latest`, ...extra]),
    sweep: async () => { sweepNpmStaging(await npmRootGlobal(), pkg); },
  });
  invalidateAgentCaches();
  return r.ok ? { ok: true, pkg, guardian: r.guardian } : r;
}

async function npmGlobalUninstall(id) {
  const pkg = (configLoader.appNpmPackages() || {})[id];
  if (!pkg) return { ok: false, error: 'no-npm-package' };
  const r = await runNpm(['uninstall', '-g', pkg], 120000);
  invalidateAgentCaches();
  return r.ok ? { ok: true, pkg } : r;
}

function persistAppsCfg(cfg) {
  writeLocalConfig(cfg);
  syncGateway(cfg);
  return cfg;
}

function createAppRecord(data = {}) {
  return {
    id: 'app-' + rndHex(8),
    name: data.name || '未命名应用',
    icon: data.icon || '🔧',
    link_method: data.link_method || 'api-key',
    agent_id: data.agent_id || null,
    api_key: (data.link_method === 'api-key' || data.link_method === 'manual')
      ? ('sk-local-' + rndHex(16)) : null,
    route_id: data.route_id || null,
    description: data.description || '',
    allowed_models: data.allowed_models || [],
    max_rpm: data.max_rpm || null,
    max_concurrent: data.max_concurrent || null,
    allow_stream: data.allow_stream !== false,
    env: data.env || null,
    preset_id: data.preset_id || null,
    inject: data.inject || (data.env ? 'env' : null),
    config_file: data.config_file || null,
    patch: data.patch || null,
    hosted: data.hosted === true,
    draft: data.draft === true,
    created_at: new Date().toISOString(),
  };
}

// ── syncGateway ───────────────────────────────────────────────────────────────

/** 智能体接口的本机钥匙：和桌面版一样，缺了就生成一次存进本机配置 */
function applyAgentApiKey(lc) {
  try {
    if (!_gateway || typeof _gateway.setAgentApiKey !== 'function') return '';
    let key = String(lc?.agent_api_key || '').trim();
    if (!key) {
      const cur = readLocalConfig() || {};
      key = String(cur.agent_api_key || '').trim();
      if (!key) {
        key = 'sk-local-' + require('crypto').randomBytes(16).toString('hex');
        cur.agent_api_key = key;
        writeLocalConfig(cur);
      }
    }
    _gateway.setAgentApiKey(key);
    return key;
  } catch (e) { console.warn('[admin-api] agent api key:', e.message); return ''; }
}

// 路由、应用 → 网关：与桌面版共用 electron/gateway-sync.js
function syncGateway(lc) {
  if (!_gateway) return;
  require('../electron/gateway-sync').syncGatewayFromConfig(_gateway, lc || {}, {
    ensureAgentApiKey: applyAgentApiKey,
    defaultServerUrl: defaultServerUrlFromEnv() || '',
  });
}

/** 用户 JWT（个人页登录 token，非 P2P cloud_config.token） */
function userBearerToken(req) {
  if (!req?.headers) return '';
  const h = req.headers.authorization || req.headers.Authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(String(h));
  return m ? m[1].trim() : '';
}

function resolveBillingServerUrl(req) {
  const hdr = req?.headers?.['x-tokenbank-server'] || req?.headers?.['X-TokenBank-Server'];
  if (hdr) {
    const fromHdr = cloudBilling.normalizeBase(String(hdr));
    if (fromHdr) return fromHdr;
  }
  const cfg = readLocalConfig() || {};
  return cloudBilling.normalizeBase(cfg.cloud_config?.url) || defaultServerUrlFromEnv() || '';
}

function applyUserBillingCfg(cfg) {
  try { billingConfig.applyPricingOverrides(cfg.provider_pricing_overrides || {}); } catch {}
  writeLocalConfig(cfg);
  syncAgentProviderModelsFromAccounts();
}

/** 后台拉 /api/catalog 写入 ~/.tokenbank/providers.registry.yaml（与 Electron 对齐） */
function catalogSyncOpts(req, body = {}) {
  const serverUrl = catalogSync.resolveSyncServerUrl({
    baseUrl: body.serverUrl || resolveBillingServerUrl(req),
    readLocalConfig,
  });
  const token = userBearerToken(req) || readLocalConfig()?.user_session?.jwt || null;
  // 设置页 URL 与 cloud_config 不一致时，以本次同步地址为准写回
  if (serverUrl) {
    const lc = readLocalConfig() || { scene_routes: [], local_keys: [] };
    const cur = cloudBilling.normalizeBase(lc.cloud_config?.url || '');
    if (cur !== serverUrl) {
      lc.cloud_config = { ...(lc.cloud_config || {}), url: serverUrl };
      writeLocalConfig(lc);
    }
  }
  return { readLocalConfig, applyUserBillingCfg, baseUrl: serverUrl, serverUrl, token };
}

function scheduleCatalogSync(req) {
  return catalogSync.scheduleBackgroundSync(catalogSyncOpts(req));
}

async function syncProviderCatalogApi(req, body = {}) {
  return catalogSync.syncCatalogToRegistry(catalogSyncOpts(req, body));
}

/** 账户/刊例价模型 → agent config（与 Electron main 对齐） */
function syncAgentProviderModelsFromAccounts() {
  try {
    const agentCfg = readAgentConfig() || { providers: [] };
    const localCfg = readLocalConfig() || {};
    const { cfg, changed } = billingConfig.syncGatewayProvidersFromAccounts(agentCfg, localCfg);
    if (changed) writeAgentConfig(cfg);
  } catch (e) {
    console.warn('[admin-api] sync provider models skipped:', e.message);
  }
}

async function pullUserBillingApi(_token, _req) {
  configLoader.reloadRegistryDoc();
  const cfg = readLocalConfig() || { scene_routes: [], local_keys: [] };
  applyUserBillingCfg(cfg);
  return billingConfig.getUserAccounts(cfg);
}

async function pushUserBillingApi(token, req, patch) {
  let cfg = readLocalConfig() || { scene_routes: [], local_keys: [] };
  if (Array.isArray(patch.user_subscriptions)) cfg.user_subscriptions = patch.user_subscriptions;
  if (Array.isArray(patch.user_payg_providers)) cfg.user_payg_providers = patch.user_payg_providers;
  if (patch.subscription_plans && typeof patch.subscription_plans === 'object') {
    cfg.subscription_plans = patch.subscription_plans;
  }
  if (patch.provider_pricing_overrides && typeof patch.provider_pricing_overrides === 'object') {
    cfg.provider_pricing_overrides = patch.provider_pricing_overrides;
  }
  if (patch.source_template_overrides && typeof patch.source_template_overrides === 'object') {
    cfg.source_template_overrides = patch.source_template_overrides;
  }
  if (patch.custom_source_templates && typeof patch.custom_source_templates === 'object') {
    cfg.custom_source_templates = patch.custom_source_templates;
  }
  if (patch.direct_source_billing && typeof patch.direct_source_billing === 'object') {
    cfg.direct_source_billing = patch.direct_source_billing;
  }
  // 跨端同步删除墓碑
  const syncMod = require('../shared/account-config-sync');
  if (patch.removed_account_ids && typeof patch.removed_account_ids === 'object') {
    cfg.removed_account_ids = syncMod.mergeRemovedMaps(cfg.removed_account_ids, patch.removed_account_ids);
  }
  if (patch.removed_direct_ids && typeof patch.removed_direct_ids === 'object') {
    cfg.removed_direct_ids = syncMod.mergeRemovedMaps(cfg.removed_direct_ids, patch.removed_direct_ids);
  }
  const presentAcct = [];
  for (const row of cfg.user_subscriptions || []) if (row?.id) presentAcct.push(row.id);
  for (const row of cfg.user_payg_providers || []) if (row?.id) presentAcct.push(row.id);
  cfg.removed_account_ids = syncMod.pruneRemovedAgainstPresent(cfg.removed_account_ids, presentAcct);
  cfg.removed_direct_ids = syncMod.pruneRemovedAgainstPresent(
    cfg.removed_direct_ids,
    Object.keys(cfg.direct_source_billing || {}),
  );
  writeLocalConfig(cfg);
  syncGateway(cfg);
  applyUserBillingCfg(cfg);
  return billingConfig.getUserAccounts(cfg);
}

// 测试供给源：gateway:testProvider（electron/ipc-handlers-core.js），与桌面版同一份

// ── Auth middleware ───────────────────────────────────────────────────────────

// ── Request router ────────────────────────────────────────────────────────────

const isLoopbackReq = remoteAuth.isLoopbackReq;

/** 管理口谁能调：见 cli/remote-auth.js 与 docs/backend-interface.md */
async function authorizeApi(req, url) {
  if (!originAllowed(req)) return { ok: false, status: 403, error: 'origin_not_allowed' };
  const lc = readLocalConfig() || {};
  const fsReq = url.startsWith('/api/fs/') ? fileServe.parseFsUrl(req.url) : null;
  // 地址里的短时效令牌只认读文件和事件流，不能拿来调用功能
  let urlToken = '';
  if (fsReq) urlToken = fsReq.token;
  else if (req.method === 'GET' && (url === '/api/events' || url === '/api/bridge/events')) {
    urlToken = new URL(req.url, 'http://x').searchParams.get('t') || '';
  }
  const auth = await remoteAuth.authorize(req, {
    boundJwt: String(lc.user_session?.jwt || ''),
    serverUrl: String(lc.cloud_config?.url || defaultServerUrlFromEnv() || ''),
    urlToken,
  });
  // A LAN client setting up an unbound gateway cannot access private memories.
  return { ...auth, fsReq, memoryOwner: isLoopbackReq(req) || !!remoteAuth.jwtSub(lc.user_session?.jwt) };
}

async function handleRequest(req, res) {
  setCors(req, res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url    = req.url.split('?')[0];
  const method = req.method.toUpperCase();

  let memoryOwner = false;
  if (url.startsWith('/api/')) {
    const auth = await authorizeApi(req, url);
    memoryOwner = auth.memoryOwner;
    if (!auth.ok) return json(res, auth.status || 403, { error: auth.error || 'forbidden' });
    // 别的设备通过验证后用来打开这里的地址，随心跳报给云端，手机 App 据此列出能直接连的设备
    if (!isLoopbackReq(req)) backendUrls.note(req);

    // 读文件：图片、视频、下载（前端可能不在这台机器上）
    if (auth.fsReq) {
      if (method !== 'GET' && method !== 'HEAD') return json(res, 405, { error: 'method_not_allowed' });
      const r = fileServe.resolveReadable(auth.fsReq.filePath);
      if (!r.ok) return json(res, r.status, { error: r.error });
      fileServe.sendFile(req, res, r.file, r.stat, { download: auth.fsReq.download });
      return;
    }
    // 换一个短时效令牌，给 <img>、<video>、EventSource 这类带不了请求头的地方用
    if (url === '/api/auth/url-token' && method === 'POST') {
      return json(res, 200, { token: remoteAuth.signToken() });
    }
  }

  // ── 资产管理 / 命令行智能体（复用桌面版 IPC handler，见 ipc-bridge.js）────────
  // 统一入口：/api/rpc 调功能、/api/events 收推送（旧的 /api/bridge/* 照旧可用）
  if (url === '/api/rpc' || url === '/api/events' || url.startsWith('/api/bridge/')) {
    const mapped = url === '/api/rpc' ? '/api/bridge/invoke' : (url === '/api/events' ? '/api/bridge/events' : url);
    await ipcBridge.handle(req, res, mapped, method, memoryOwner);
    return;
  }

  // ── Gateway routes ──────────────────────────────────────────────────────────

  if (method === 'GET' && url === '/api/gateway/status') {
    return json(res, 200, _gateway.getStatus());
  }

  // Docker / CLI Web：设备注册用标识（无电脑名时回退 IP）
  if (method === 'GET' && url === '/api/device-identity') return json(res, 200, await ipcBridge.call('device:identity'));

  if (method === 'POST' && url === '/api/gateway/refresh-peer-models') {
    try {
      if (!isCommunityP2pEnabled(readAgentConfig())) {
        _gateway?.setPeerModels?.([]);
        return json(res, 200, { ok: true, peerModels: [] });
      }
      const names = await refreshGatewayPeerModels(_gateway, readLocalConfig, defaultServerUrlFromEnv, readAgentConfig);
      return json(res, 200, { ok: true, peerModels: names });
    } catch (e) {
      return json(res, 500, { error: e.message });
    }
  }

  // CLI Web：同源代理本地 /v1/models，避免浏览器跨端口拉取失败后误回退云端社区列表
  if (method === 'GET' && url === '/api/gateway/v1-models') {
    const st = _gateway?.getStatus?.() || {};
    if (!st.running || !st.port) return json(res, 200, { object: 'list', data: [] });
    return new Promise((resolve) => {
      http.get(`http://127.0.0.1:${st.port}/v1/models`, (r) => {
        let buf = '';
        r.on('data', (c) => { buf += c; });
        r.on('end', () => {
          try { json(res, 200, JSON.parse(buf)); }
          catch { json(res, 200, { object: 'list', data: [] }); }
          resolve();
        });
      }).on('error', () => {
        json(res, 200, { object: 'list', data: [] });
        resolve();
      });
    });
  }

  // 网关测速表代理（CLI/Docker Web 无 electronAPI，前端 useSpeedMap 走这里取速）
  if (method === 'GET' && url === '/api/gateway/speed') {
    const st = _gateway?.getStatus?.() || {};
    if (!st.running || !st.port) return json(res, 200, {});
    return new Promise((resolve) => {
      http.get(`http://127.0.0.1:${st.port}/speed`, (r) => {
        let buf = '';
        r.on('data', (c) => { buf += c; });
        r.on('end', () => {
          try { json(res, 200, JSON.parse(buf)); }
          catch { json(res, 200, {}); }
          resolve();
        });
      }).on('error', () => { json(res, 200, {}); resolve(); });
    });
  }

  if (method === 'GET' && url === '/api/gateway/log') {
    return json(res, 200, { log: _gateway.getLog() });
  }

  if (method === 'GET' && url === '/api/gateway/stats') {
    return json(res, 200, _gateway.getDailyStats());
  }

  // 本地 SQLite 统计（Dashboard / Profile / 盘点页；与 gateway :11430 同源逻辑）
  if (method === 'GET' && url.startsWith('/api/local-stats')) {
    return json(res, 200, await ipcBridge.call('localStats:query', Math.max(1, Math.min(365, parseInt(new URL('http://x' + req.url).searchParams.get('days'), 10) || 1))));
  }

  if (method === 'GET' && url.startsWith('/api/model-provider-latency')) {
    return json(res, 200, await ipcBridge.call('localStats:modelLatency', Math.max(1, Math.min(365, parseInt(new URL('http://x' + req.url).searchParams.get('days'), 10) || 7))));
  }

  // 压缩比统计（盘点页 / Dashboard；与 local-gateway :11430 同源）
  if (method === 'GET' && url.startsWith('/api/compression-stats')) {
    return json(res, 200, await ipcBridge.call('localStats:compression', Math.max(1, Math.min(365, parseInt(new URL('http://x' + req.url).searchParams.get('days'), 10) || 1))));
  }

  if (method === 'POST' && url === '/api/gateway/restart') {
    await ipcBridge.call('gateway:restart');
    return json(res, 200, { ok: true });
  }

  if (method === 'POST' && url === '/api/gateway/test-provider') {
    const body = await parseBody(req, res);
    if (body === null) return;
    return json(res, 200, await ipcBridge.call('gateway:testProvider', body));
  }

  // ── Agent config routes ─────────────────────────────────────────────────────

  if (method === 'GET' && url === '/api/config') {
    return json(res, 200, (await ipcBridge.call('config:read')) || {});
  }

  if (method === 'POST' && url === '/api/config') {
    const body = await parseBody(req, res);
    if (body === null) return;
    // 旧接口是合并写；新的 config:write 是整份写
    const merged = { ...(readAgentConfig() || {}), ...body };
    if (Array.isArray(body.providers)) merged.providers = body.providers;
    return json(res, 200, await ipcBridge.call('config:write', merged));
  }

  if (method === 'GET' && url === '/api/provider-catalog') {
    configLoader.reloadRegistryDoc();
    return json(res, 200, configLoader.builtinCatalogPayload());
  }

  if (method === 'POST' && url === '/api/provider-catalog/sync') {
    const body = await parseBody(req, res);
    if (body === null) return;
    const result = await syncProviderCatalogApi(req, body || {});
    const payload = {
      ...result,
      serverUrl: catalogSync.resolveSyncServerUrl(catalogSyncOpts(req, body || {})),
      catalog: configLoader.builtinCatalogPayload(),
      template_count: (configLoader.billingSourcesList() || []).length,
    };
    return json(res, result.ok ? 200 : 502, payload);
  }

  // ── P2P 贡献 Agent（Docker / CLI，对应 Electron agent:* IPC）────────────────

  if (method === 'GET' && url === '/api/agent/status') return json(res, 200, await ipcBridge.call('agent:status'));

  if (method === 'GET' && url === '/api/agent/logs') return json(res, 200, { logs: await ipcBridge.call('agent:getLogs') });

  if (method === 'POST' && url === '/api/agent/start') return json(res, 200, await ipcBridge.call('agent:start'));

  if (method === 'POST' && url === '/api/agent/stop') return json(res, 200, await ipcBridge.call('agent:stop'));

  // ── Local config routes ─────────────────────────────────────────────────────

  if (method === 'GET' && url === '/api/local-config') {
    return json(res, 200, await ipcBridge.call('localConfig:get'));
  }

  if (method === 'POST' && url === '/api/local-config/agent-key/regen') {
    return json(res, 200, await ipcBridge.call('localConfig:regenAgentKey'));
  }

  if (method === 'POST' && url === '/api/local-config/cloud-config') {
    const body = await parseBody(req, res);
    if (body === null) return;
    return json(res, 200, await ipcBridge.call('localConfig:setCloudConfig', { url: body.url || '', token: body.token || '' }));
  }

  // 登录态同步：供 CLI 网关进程获知用户 JWT（心跳 / 用量上报）
  if (method === 'POST' && url === '/api/user-session') {
    const jwt = userBearerToken(req);
    if (!jwt) return json(res, 401, { error: 'Not authenticated' });
    const lc = readLocalConfig() || { scene_routes: [], local_keys: [] };
    lc.user_session = { jwt };
    writeLocalConfig(lc);
    if (_gateway?.setUserAuth) _gateway.setUserAuth(jwt);
    reporter.setUserJwt(jwt);
    if (_reporterGetStats) reporter.start(_reporterGetStats);
    scheduleCatalogSync(req);
    return json(res, 200, { ok: true });
  }

  if (method === 'DELETE' && url === '/api/user-session') {
    const lc = readLocalConfig() || { scene_routes: [], local_keys: [] };
    delete lc.user_session;
    writeLocalConfig(lc);
    if (_gateway?.setUserAuth) _gateway.setUserAuth(null);
    reporter.setUserJwt(null);
    reporter.stop();
    agentControl.stopAgent();
    try {
      const ac = readAgentConfig() || {};
      delete ac.worker_key;
      delete ac.server_url;
      writeAgentConfig(ac);
    } catch {}
    return json(res, 200, { ok: true });
  }

  // 个人页：订阅 / 按量（与 Electron 相同，经云端 /user/accounts 同步）
  if (method === 'GET' && url === '/api/user-accounts') {
    const data = await pullUserBillingApi(userBearerToken(req), req);
    return json(res, 200, data);
  }

  if (method === 'PUT' && url === '/api/user-accounts') {
    const body = await parseBody(req, res);
    if (body === null) return;
    const data = await pushUserBillingApi(userBearerToken(req), req, body);
    return json(res, 200, data);
  }

  // ── Apps（Docker Web UI 新建/编辑应用）──────────────────────────────────────

  // ── 应用纳管：旧 REST 路径转到 apps:* handler（见 registerDockerHandlers）──────
  if (method === 'GET' && url === '/api/apps') return json(res, 200, await ipcBridge.call('apps:list'));
  if (method === 'GET' && url === '/api/apps/supported') return json(res, 200, await ipcBridge.call('apps:supported'));
  if (method === 'GET' && url === '/api/apps/claude-models') return json(res, 200, await ipcBridge.call('apps:claudeModels'));
  if (method === 'GET' && url === '/api/apps/handoff-targets') return json(res, 200, await ipcBridge.call('apps:handoffTargets'));

  const appsPost = {
    '/api/apps/npm-install': (b) => ['apps:npmGlobalInstall', { id: b.id }],
    '/api/apps/npm-uninstall': (b) => ['apps:npmGlobalUninstall', { id: b.id }],
    '/api/apps/write-config-file': (b) => ['apps:writeConfigFile', b],
    '/api/apps/revert-config-file': (b) => ['apps:revertConfigFile', b],
    '/api/apps/ensure-shim': (b) => ['apps:ensureShimApp', b],
    '/api/apps/stats': (b) => ['apps:stats', b.apps || b.list || []],
    '/api/apps/detail': (b) => ['apps:detail', { app: b.app, days: b.days }],
    '/api/apps/session-trace': (b) => ['apps:sessionTrace', { agent_id: b.agent_id, session_id: b.session_id }],
    '/api/apps': (b) => ['apps:create', b],
  };
  if (method === 'POST' && appsPost[url]) {
    const body = await parseBody(req, res);
    if (body === null) return;
    const [channel, arg] = appsPost[url](body || {});
    try {
      return json(res, 200, await ipcBridge.call(channel, arg));
    } catch (e) {
      return json(res, e.status || 500, { ok: false, error: e.message });
    }
  }

  const appMatch = url.match(/^\/api\/apps\/([^/]+)(\/regen-key)?$/);
  if (appMatch) {
    const appId = decodeURIComponent(appMatch[1]);
    if (method === 'PUT' && !appMatch[2]) {
      const body = await parseBody(req, res);
      if (body === null) return;
      const updated = await ipcBridge.call('apps:update', { ...(body || {}), id: appId });
      return updated ? json(res, 200, updated) : json(res, 404, { error: 'not found' });
    }
    if (method === 'DELETE' && !appMatch[2]) return json(res, 200, await ipcBridge.call('apps:delete', appId));
    if (method === 'POST' && appMatch[2]) {
      const r = await ipcBridge.call('apps:regenKey', appId);
      if (r?.error === 'not found') return json(res, 404, r);
      if (r?.error === 'not-key-app') return json(res, 400, r);
      return json(res, 200, r);
    }
  }

  // ── Scene routes ────────────────────────────────────────────────────────────

  // 路由、密钥：旧接口转到 localConfig:* handler（与桌面版同一份）
  if (method === 'POST' && url === '/api/local-config/routes') {
    const body = await parseBody(req, res);
    if (body === null) return;
    return json(res, 200, await ipcBridge.call('localConfig:createSceneRoute', body));
  }

  const routeUpdateMatch = url.match(/^\/api\/local-config\/routes\/([^/]+)$/);
  if (routeUpdateMatch && method === 'PUT') {
    const body = await parseBody(req, res);
    if (body === null) return;
    const r = await ipcBridge.call('localConfig:updateSceneRoute', { ...body, id: routeUpdateMatch[1] });
    return r ? json(res, 200, r) : json(res, 404, { error: 'not found' });
  }
  if (routeUpdateMatch && method === 'DELETE') {
    return json(res, 200, await ipcBridge.call('localConfig:deleteSceneRoute', routeUpdateMatch[1]));
  }

  if (method === 'POST' && url === '/api/local-config/keys') {
    const body = await parseBody(req, res);
    if (body === null) return;
    return json(res, 200, await ipcBridge.call('localConfig:createKey', { note: body.note || '' }));
  }

  const keyMatch = url.match(/^\/api\/local-config\/keys\/([^/]+)(\/bind)?$/);
  if (keyMatch && method === 'DELETE' && !keyMatch[2]) {
    return json(res, 200, await ipcBridge.call('localConfig:deleteKey', keyMatch[1]));
  }
  if (keyMatch && method === 'POST' && keyMatch[2]) {
    const body = await parseBody(req, res);
    if (body === null) return;
    const k = await ipcBridge.call('localConfig:bindKey', { id: keyMatch[1], model_key: body.model_key || null });
    return k ? json(res, 200, k) : json(res, 404, { error: 'not found' });
  }

  // ── Static file serving (SPA) ───────────────────────────────────────────────

  if (!fs.existsSync(DIST_DIR)) {
    return json(res, 404, { error: 'Frontend not built. Run: npm run build' });
  }

  // Try to serve the exact path first
  const relPath = url === '/' ? 'index.html' : url.replace(/^\//, '');
  if (await serveStatic(req, res, relPath)) return;

  // 未实现的 /api/* 返回 JSON 404，避免 SPA index.html 被 fetch().json() 误解析
  if (url.startsWith('/api/')) {
    return json(res, 404, { error: 'Not found' });
  }

  // SPA fallback — serve index.html for non-asset paths
  if (!url.startsWith('/assets/')) {
    if (await serveStatic(req, res, 'index.html')) return;
  }

  json(res, 404, { error: 'Not found' });
}

// ── Public API ─────────────────────────────────────────────────────────────────

/**
 * Start the admin API server.
 * @param {number} port
 * @param {object} gatewayInstance  — the local-gateway module
 * @returns {http.Server}
 */
function start(port, gatewayInstance, bindHost = '127.0.0.1', opts = {}) {
  _gateway = gatewayInstance;
  _reporterGetStats = opts.reporterGetStats || null;
  applyAgentApiKey(readLocalConfig() || {});
  reporter.setAdminUrls(() => backendUrls.list({ port, bindHost }));

  _server = http.createServer((req, res) => {
    try { require('../electron/mesh/glue').noteReachedHost(req.headers.host); } catch { /* 设备网络还没挂上 */ }
    handleRequest(req, res).catch((err) => {
      console.error('[admin-api] unhandled error:', err.message);
      try { json(res, 500, { error: 'Internal server error' }); } catch (_) {}
    });
  });

  _server.listen(port, bindHost, () => {
    require('../shared/pro-relay').register('mobile', handleRequest);
    console.log(`[admin-api] listening on ${bindHost}:${port}`);
    scheduleCatalogSync(null);
  });

  return _server;
}

/**
 * Stop the admin API server.
 */
function stop() {
  agentControl.stopAgent();
  if (_server) {
    require('../shared/pro-relay').register('mobile', null);
    _server.close();
    _server = null;
  }
}

module.exports = { start, stop, _syncGatewayForTests: (lc, gw) => { _gateway = gw; syncGateway(lc); } };
