// client/src/api/adapter.js
// Abstracts window.electronAPI (Electron mode) vs HTTP admin API (CLI mode).
import { rpc } from './rpc';

/** 桌面版（Electron preload）。Docker / CLI Web 版的 bridge 带 __web 标记，不算桌面 */
export function isElectron() {
  return typeof window !== 'undefined' && !!window.electronAPI && !window.electronAPI.__web;
}

// In CLI/browser mode the frontend is served by the same admin-api server,
// so use relative URLs (empty base) — requests go to whatever host:port the
// page was loaded from, which works correctly for both localhost and remote VMs.
// Override with VITE_ADMIN_BASE env var at build time for custom setups.
const ADMIN_BASE = import.meta.env?.VITE_ADMIN_BASE ?? '';

// Low-level fetch helper for admin API
async function adminFetch(path, options = {}) {
  const method = options.method || 'GET';
  const hasBody = !!options.body;
  const headers = {
    ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
    ...options.headers,
  };
  let res;
  try {
    res = await fetch(ADMIN_BASE + path, { ...options, method, headers });
  } catch (err) {
    throw new Error(`Admin API ${method} ${path}: network error — ${err.message}`);
  }
  if (!res.ok) {
    let detail = '';
    try { const j = await res.json(); detail = j?.error || JSON.stringify(j); } catch {}
    throw new Error(`Admin API ${method} ${path} → ${res.status}${detail ? `: ${detail}` : ''}`);
  }
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('application/json')) {
    throw new Error(`Admin API ${method} ${path}: expected JSON, got ${ct.split(';')[0] || 'unknown'}`);
  }
  return res.json();
}

// ── Electron adapter ──────────────────────────────────────────────────────────

const electronAdapter = {
  gateway: {
    status:        ()  => window.electronAPI.gateway.status(),
    getDailyStats: (days) => window.electronAPI.localStats.query(days || 1),
    getModelProviderLatency: async (days) => {
      const d = days || 7;
      if (window.electronAPI.localStats.modelLatency) {
        return window.electronAPI.localStats.modelLatency(d);
      }
      const data = await window.electronAPI.localStats.query(d);
      return data?.model_provider_latency || {};
    },
    getLog:        ()  => window.electronAPI.gateway.getLog(),
    restart:       ()  => window.electronAPI.gateway.restart(),
    refreshPeerModels: () => window.electronAPI.gateway.refreshPeerModels(),
    testProvider:  (p) => window.electronAPI.gateway.testProvider(p),
  },
  localConfig: {
    get:               ()  => window.electronAPI.localConfig.get(),
    createSceneRoute:  (d) => window.electronAPI.localConfig.createSceneRoute(d),
    updateSceneRoute:  (d) => window.electronAPI.localConfig.updateSceneRoute(d),
    deleteSceneRoute:  (id) => window.electronAPI.localConfig.deleteSceneRoute(id),
    createKey:         (d) => window.electronAPI.localConfig.createKey(d),
    deleteKey:         (id) => window.electronAPI.localConfig.deleteKey(id),
    bindKey:           (d) => window.electronAPI.localConfig.bindKey(d),
    regenAgentKey:     ()  => window.electronAPI.localConfig.regenAgentKey(),
    setCloudConfig:    (d) => window.electronAPI.localConfig.setCloudConfig(d),
  },
  config: {
    read:  ()    => window.electronAPI.config.read(),
    write: (cfg) => window.electronAPI.config.write(cfg),
    async merge(patch) {
      const api = window.electronAPI.config;
      if (api.merge) return api.merge(patch);
      // A renderer update may precede a desktop relaunch.
      const cfg = await api.read();
      if (!cfg) throw new Error('Configuration unavailable');
      return api.write({ ...cfg, ...patch });
    },
    scan:  ()    => window.electronAPI.config.scan(),
    importKeys: () => window.electronAPI.config.importKeys(),
  },
  oauth: {
    start:        (provider, opts) => window.electronAPI.oauth.start(provider, opts),
    exchange:     (sessionId, code) => window.electronAPI.oauth.exchange(sessionId, code),
    poll:         (sessionId) => window.electronAPI.oauth.poll(sessionId),
    openExternal: (url) => window.electronAPI.oauth.openExternal(url),
  },
};

// ── HTTP adapter ──────────────────────────────────────────────────────────────

const httpAdapter = {
  gateway: {
    status:        ()  => rpc('gateway:status', [], () => adminFetch('/api/gateway/status')),
    getDailyStats: (days) => rpc('localStats:query', [days || 1], () => adminFetch('/api/local-stats?days=' + (days || 1))),
    getModelProviderLatency: (days) => rpc('localStats:modelLatency', [days || 7], () => adminFetch('/api/model-provider-latency?days=' + (days || 7))),
    getLog:        ()  => rpc('gateway:getLog', [], () => adminFetch('/api/gateway/log').then(r => r.log || [])),
    restart:       ()  => rpc('gateway:restart', [], () => adminFetch('/api/gateway/restart', { method: 'POST' })),
    refreshPeerModels: () => rpc('gateway:refreshPeerModels', [], () => adminFetch('/api/gateway/refresh-peer-models', { method: 'POST' })),
    testProvider:  (p) => rpc('gateway:testProvider', [p], () => adminFetch('/api/gateway/test-provider', { method: 'POST', body: JSON.stringify(p) })),
  },
  localConfig: {
    get:               ()        => rpc('localConfig:get', [], () => adminFetch('/api/local-config')),
    createSceneRoute:  (d)       => rpc('localConfig:createSceneRoute', [d], () => adminFetch('/api/local-config/routes', { method: 'POST', body: JSON.stringify(d) })),
    updateSceneRoute:  (d)       => rpc('localConfig:updateSceneRoute', [d], () => {
      const { id, ...rest } = d || {};
      return adminFetch(`/api/local-config/routes/${id}`, { method: 'PUT', body: JSON.stringify(rest) });
    }),
    deleteSceneRoute:  (id)      => rpc('localConfig:deleteSceneRoute', [id], () => adminFetch(`/api/local-config/routes/${id}`, { method: 'DELETE' })),
    createKey:         (d)       => rpc('localConfig:createKey', [d || {}], () => adminFetch('/api/local-config/keys', { method: 'POST', body: JSON.stringify(d) })),
    deleteKey:         (id)      => rpc('localConfig:deleteKey', [id], () => adminFetch(`/api/local-config/keys/${id}`, { method: 'DELETE' })),
    bindKey:           (d)       => rpc('localConfig:bindKey', [d], () => {
      const { id, ...rest } = d || {};
      return adminFetch(`/api/local-config/keys/${id}/bind`, { method: 'POST', body: JSON.stringify(rest) });
    }),
    regenAgentKey:     ()        => rpc('localConfig:regenAgentKey', [], () => adminFetch('/api/local-config/agent-key/regen', { method: 'POST' })),
    setCloudConfig:    (d)       => rpc('localConfig:setCloudConfig', [d || {}], () => adminFetch('/api/local-config/cloud-config', { method: 'POST', body: JSON.stringify(d) })),
  },
  config: {
    read:  ()    => rpc('config:read', [], () => adminFetch('/api/config')),
    merge: (patch) => httpAdapter.config.write(patch),
    // 网页版调用方会只传要改的字段：合并写
    write: (cfg) => rpc('config:merge', [cfg], () => adminFetch('/api/config', { method: 'POST', body: JSON.stringify(cfg) })),
    scan:  ()    => Promise.resolve([]), // no HTTP equivalent — server-side scan not available remotely
    importKeys: () => Promise.resolve([]), // 本机扫描仅桌面端，HTTP 模式无等价
  },
  oauth: {
    // OAuth 订阅登录依赖桌面端本地流程，HTTP/远程模式不支持
    start:        () => Promise.reject(new Error('OAuth 登录仅桌面客户端支持')),
    exchange:     () => Promise.reject(new Error('OAuth 登录仅桌面客户端支持')),
    poll:         () => Promise.reject(new Error('OAuth 登录仅桌面客户端支持')),
    openExternal: (url) => { try { window.open(url, '_blank'); } catch {} return Promise.resolve({ ok: true }); },
  },
  apps: {
    list:           ()        => rpc('apps:list', [], () => adminFetch('/api/apps')),
    // Docker：列出可用 npm 一键安装的命令行智能体（Claude Code、pi 等），装在容器内
    supported:      ()        => rpc('apps:supported', [], () => adminFetch('/api/apps/supported')),
    npmGlobalInstall:   (id)  => rpc('apps:npmGlobalInstall', [{ id }], () => adminFetch('/api/apps/npm-install', { method: 'POST', body: JSON.stringify({ id }) })),
    npmGlobalUninstall: (id)  => rpc('apps:npmGlobalUninstall', [{ id }], () => adminFetch('/api/apps/npm-uninstall', { method: 'POST', body: JSON.stringify({ id }) })),
    create:         (d)       => rpc('apps:create', [d], () => adminFetch('/api/apps', { method: 'POST', body: JSON.stringify(d) })),
    update:         (d)       => rpc('apps:update', [d], () => {
      const { id, ...rest } = d || {};
      return adminFetch(`/api/apps/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(rest) });
    }),
    delete:         (id)      => rpc('apps:delete', [id], () => adminFetch(`/api/apps/${encodeURIComponent(id)}`, { method: 'DELETE' })),
    regenKey:       (id)      => rpc('apps:regenKey', [id], () => adminFetch(`/api/apps/${encodeURIComponent(id)}/regen-key`, { method: 'POST' })),
    ensureShimApp:  (d)       => rpc('apps:ensureShimApp', [d || {}], () => adminFetch('/api/apps/ensure-shim', { method: 'POST', body: JSON.stringify(d || {}) })),
    stats:          (list)    => rpc('apps:stats', [list || []], () => adminFetch('/api/apps/stats', { method: 'POST', body: JSON.stringify({ apps: list || [] }) })),
    presets:        ()        => Promise.resolve([]),
    claudeModels:   ()        => rpc('apps:claudeModels', [], () => adminFetch('/api/apps/claude-models')),
    claudeDevModeStatus: ()   => Promise.resolve({ installed: false, dev_mode_ready: false }),
    writeEnv:       ()        => Promise.resolve({ ok: false, error: 'desktop-only' }),
    // Pi 家族（pi / omo / prime / omp）写 models.json；其它写配置文件类应用的做法由后端决定
    writeConfigFile:  (d)     => rpc('apps:writeConfigFile', [d || {}], () => adminFetch('/api/apps/write-config-file', { method: 'POST', body: JSON.stringify(d || {}) })),
    revertConfigFile: (d)     => rpc('apps:revertConfigFile', [d || {}], () => adminFetch('/api/apps/revert-config-file', { method: 'POST', body: JSON.stringify(d || {}) })),
    detail:         (app, days) => rpc('apps:detail', [{ app, days }], () => adminFetch('/api/apps/detail', { method: 'POST', body: JSON.stringify({ app, days }) })),
    sessionTrace:     (agent_id, session_id) => rpc('apps:sessionTrace', [{ agent_id, session_id }], () => adminFetch('/api/apps/session-trace', { method: 'POST', body: JSON.stringify({ agent_id, session_id }) })),
    handoffTargets: ()        => rpc('apps:handoffTargets', [], () => adminFetch('/api/apps/handoff-targets')),
    onChanged:      undefined,
  },
};

// ── Exports ───────────────────────────────────────────────────────────────────

// Returns the right adapter at call time (safe even if called before React mounts).
// Falls back to httpAdapter if the specific sub-namespace is missing from the preload.
export function getGateway()     { return (isElectron() && window.electronAPI.gateway)     ? electronAdapter.gateway     : httpAdapter.gateway;     }
export function getLocalConfig() { return (isElectron() && window.electronAPI.localConfig) ? electronAdapter.localConfig : httpAdapter.localConfig; }
export function getConfig()      { return (isElectron() && window.electronAPI.config)      ? electronAdapter.config      : httpAdapter.config;      }
export function getOauth()       { return (isElectron() && window.electronAPI.oauth)       ? electronAdapter.oauth       : httpAdapter.oauth;       }
/** 应用纳管 CRUD：桌面 IPC 或 Docker admin-api */
export function getApps()        { return (isElectron() && window.electronAPI?.apps)       ? window.electronAPI.apps       : httpAdapter.apps;        }
