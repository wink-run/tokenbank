// client/src/platform/native.js
// App（Capacitor）运行时没有同源的 Docker admin-api。
// iOS 页面来源是 capacitor://localhost，Android 是 https://localhost。
// 用户可以在 App 里填自己的 Docker 后端地址（管理口 11431）；填了就和 Docker 网页版一样用全部页面，
// 没填只能用官方云端的智能体市场。
//
// 现有代码大量用相对路径 fetch('/api/…') 和 EventSource('/api/bridge/events')，
// 这里在 App 里把它们统一改写到已配置的后端，没配置时直接失败，不去打 capacitor://localhost。

const BACKEND_KEY = 'tokenbank.backendUrl';
const ONBOARDED_KEY = 'tokenbank.iosOnboarded';

/** 是否运行在 iOS App（Capacitor 原生壳）里 */
export function isNativeApp() {
  try { return !!window.Capacitor?.isNativePlatform?.(); } catch { return false; }
}

/** 归一化后端地址：补协议、去掉末尾斜杠和 /api 之类的后缀 */
export function normalizeBackendUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  try {
    const u = new URL(s);
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '').replace(/\/api(\/.*)?$/, '')}`;
  } catch {
    return '';
  }
}

/** App 里已保存的 Docker 后端地址（网页版恒为空） */
export function getBackendUrl() {
  if (!isNativeApp()) return '';
  try { return normalizeBackendUrl(localStorage.getItem(BACKEND_KEY) || ''); } catch { return ''; }
}

export function setBackendUrl(url) {
  const v = normalizeBackendUrl(url);
  if (v) localStorage.setItem(BACKEND_KEY, v);
  else localStorage.removeItem(BACKEND_KEY);
  return v;
}

/** 有没有可用的管理后端：网页版同源即有；App 里要用户配置过 */
export function hasBackend() {
  return !isNativeApp() || !!getBackendUrl();
}

/** 网关所在主机与协议：网页版取地址栏，App 取已配置的后端 */
export function backendLocation() {
  const backend = getBackendUrl();
  if (backend) {
    try {
      const u = new URL(backend);
      return { protocol: u.protocol, hostname: u.hostname };
    } catch { /* 走地址栏 */ }
  }
  try {
    return { protocol: window.location.protocol, hostname: window.location.hostname };
  } catch {
    return { protocol: 'http:', hostname: '127.0.0.1' };
  }
}

export function isOnboarded() {
  try { return localStorage.getItem(ONBOARDED_KEY) === '1'; } catch { return true; }
}

export function markOnboarded() {
  try { localStorage.setItem(ONBOARDED_KEY, '1'); } catch { /* 下次再显示欢迎页 */ }
}

// 后端地址、登录和引导状态另存一份到原生存储（UserDefaults）：
// WebView 的 localStorage 可能被系统清掉，清了就从原生存储找回，不用重新绑定后端、重新登录。
const DURABLE_KEYS = [BACKEND_KEY, ONBOARDED_KEY, 'token', 'serverUrl'];

/** 启动时、渲染前调用：补回丢失的键，之后对这些键的写入同步到原生存储 */
export async function restoreDurableStorage() {
  if (!isNativeApp()) return;
  let Preferences;
  try { ({ Preferences } = await import('@capacitor/preferences')); } catch { return; }
  await Promise.all(DURABLE_KEYS.map(async (key) => {
    try {
      const local = localStorage.getItem(key);
      if (local != null) { await Preferences.set({ key, value: local }); return; }
      const { value } = await Preferences.get({ key });
      if (value != null) localStorage.setItem(key, value);
    } catch { /* 原生存储不可用就只用 localStorage */ }
  }));
  const proto = Storage.prototype;
  const origSet = proto.setItem;
  const origRemove = proto.removeItem;
  proto.setItem = function setItem(key, value) {
    origSet.call(this, key, value);
    if (this === window.localStorage && DURABLE_KEYS.includes(key)) Preferences.set({ key, value: String(value) }).catch(() => {});
  };
  proto.removeItem = function removeItem(key) {
    origRemove.call(this, key);
    if (this === window.localStorage && DURABLE_KEYS.includes(key)) Preferences.remove({ key }).catch(() => {});
  };
}

/** 换后端或断开后整页重载：bridge、缓存页面和登录同步都按新后端重新来 */
export function reloadApp() {
  window.location.replace(window.location.origin + '/');
}

function isRelativeApi(url) {
  return typeof url === 'string' && url.startsWith('/api/');
}

function isAndroidApp() {
  try { return isNativeApp() && window.Capacitor?.getPlatform?.() === 'android'; } catch { return false; }
}

function headerMap(headers) {
  const out = {};
  new Headers(headers || undefined).forEach((value, key) => { out[key] = value; });
  return out;
}

/**
 * Android 页面来源是 https://localhost，WebView 访问局域网 http 后端经常直接失败。
 * 明文请求改走系统网络，不经过 WebView。
 */
async function androidHttpFetch(url, init = {}) {
  const http = window.Capacitor?.Plugins?.CapacitorHttp;
  if (!http?.request) throw new TypeError('CapacitorHttp unavailable');
  if (init.signal?.aborted) {
    const err = new Error('Aborted');
    err.name = 'AbortError';
    throw err;
  }
  const method = String(init.method || 'GET').toUpperCase();
  const pending = http.request({
    url,
    method,
    headers: headerMap(init.headers),
    data: init.body == null || method === 'GET' || method === 'HEAD' ? undefined : init.body,
    responseType: 'text',
    connectTimeout: 8000,
    readTimeout: 8000,
  });
  const res = await new Promise((resolve, reject) => {
    const onAbort = () => {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      reject(err);
    };
    init.signal?.addEventListener?.('abort', onAbort, { once: true });
    pending.then(resolve, reject).finally(() => init.signal?.removeEventListener?.('abort', onAbort));
  });
  const body = typeof res.data === 'string' ? res.data : (res.data == null ? '' : JSON.stringify(res.data));
  return new Response(body, { status: res.status || 0, headers: res.headers || {} });
}

/** App 里访问后端：Android 的 http 走原生请求，其余仍用原来的 fetch */
function backendFetch(url, init, origFetch = window.fetch.bind(window)) {
  if (isAndroidApp() && typeof url === 'string' && /^http:\/\//i.test(url)
    && window.Capacitor?.Plugins?.CapacitorHttp?.request) {
    return androidHttpFetch(url, init);
  }
  return origFetch(url, init);
}

/** 账号登录令牌：后端不在本机时，管理口凭它认出是不是同一个账号 */
function accountToken() {
  try { return localStorage.getItem('token') || ''; } catch { return ''; }
}

/** 给 /api/… 请求补上登录令牌（调用方自己带了就不动） */
function withAuth(init) {
  const token = accountToken();
  if (!token) return init;
  const headers = new Headers(init?.headers || undefined);
  if (!headers.has('Authorization')) headers.set('Authorization', `Bearer ${token}`);
  return { ...(init || {}), headers };
}

/**
 * 相对的 /api/… 请求：App 里改写到已配置的后端；App 和网页版都带上登录令牌，
 * 后端在别的机器上时管理口要凭它放行（见 docs/backend-interface.md）。桌面窗口走 IPC，不装。
 */
export function installApiRouting() {
  if (window.__tbApiRouting) return;
  if (window.electronAPI && !window.electronAPI.__web) return;
  window.__tbApiRouting = true;
  const native = isNativeApp();

  const origFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : (input instanceof URL ? input.href : null);
    if (url == null) return origFetch(input, init);
    // 探测后端时用的是完整地址，Android 上同样改走原生请求
    if (!isRelativeApi(url)) return backendFetch(url, init, origFetch);
    if (!native) return origFetch(input, withAuth(init));
    const backend = getBackendUrl();
    if (!backend) return Promise.reject(new TypeError('backend not configured'));
    return backendFetch(backend + url, withAuth(init), origFetch);
  };

  if (!native) return;
  const OrigEventSource = window.EventSource;
  if (typeof OrigEventSource === 'function') {
    const Routed = function RoutedEventSource(url, opts) {
      const backend = getBackendUrl();
      const target = isRelativeApi(String(url)) && backend ? backend + url : url;
      return new OrigEventSource(target, opts);
    };
    Routed.prototype = OrigEventSource.prototype;
    Routed.CONNECTING = OrigEventSource.CONNECTING;
    Routed.OPEN = OrigEventSource.OPEN;
    Routed.CLOSED = OrigEventSource.CLOSED;
    window.EventSource = Routed;
  }
}

/** @deprecated 用 installApiRouting */
export const installNativeRequestRouting = installApiRouting;

/**
 * 测一个后端地址能不能用：网关状态 + 资产/智能体 bridge。
 * @returns {Promise<{ ok: boolean, url: string, gateway?: object, bridge?: boolean, error?: string }>}
 */
export async function probeBackend(raw, { timeoutMs = 6000 } = {}) {
  const url = normalizeBackendUrl(raw);
  if (!url) return { ok: false, url, error: 'invalid_url' };
  const withTimeout = async (path, init) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await window.fetch(url + path, { ...withAuth(init), signal: ctrl.signal, cache: 'no-store' });
    } finally {
      clearTimeout(timer);
    }
  };
  let gateway;
  try {
    const r = await withTimeout('/api/gateway/status');
    if (r.status === 401 || r.status === 403) {
      // 后端没登录 / 登的是别的账号 / 没带令牌
      const body = await r.json().catch(() => null);
      const code = String(body?.error || '');
      return { ok: false, url, error: ['backend_not_signed_in', 'wrong_account', 'auth_required'].includes(code) ? code : `HTTP ${r.status}` };
    }
    if (!r.ok) return { ok: false, url, error: `HTTP ${r.status}` };
    const ct = r.headers.get('content-type') || '';
    if (!ct.includes('application/json')) return { ok: false, url, error: 'not_tokenbank' };
    gateway = await r.json();
  } catch (e) {
    return { ok: false, url, error: e?.name === 'AbortError' ? 'timeout' : 'unreachable' };
  }
  let bridge = false;
  try {
    const r = await withTimeout('/api/bridge/ping', { headers: { 'X-TokenBank-Bridge': '1' } });
    const body = r.ok ? await r.json().catch(() => null) : null;
    bridge = !!body?.ok;
  } catch { /* 旧版后端没有 bridge 或还没放行 App 来源 */ }
  return { ok: true, url, gateway, bridge };
}
