// client/src/platform/native.js
// iOS App（Capacitor）运行时：页面来自 capacitor://localhost，没有同源的 Docker admin-api。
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

/** 换后端或断开后整页重载：bridge、缓存页面和登录同步都按新后端重新来 */
export function reloadApp() {
  window.location.replace(window.location.origin + '/');
}

function isRelativeApi(url) {
  return typeof url === 'string' && url.startsWith('/api/');
}

/** App 里把相对的 /api/… 请求改写到已配置的后端；网页版什么都不做 */
export function installNativeRequestRouting() {
  if (!isNativeApp() || window.__tbNativeRouting) return;
  window.__tbNativeRouting = true;

  const origFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : (input instanceof URL ? input.href : null);
    if (url == null || !isRelativeApi(url)) return origFetch(input, init);
    const backend = getBackendUrl();
    if (!backend) return Promise.reject(new TypeError('backend not configured'));
    return origFetch(backend + url, init);
  };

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
      return await window.fetch(url + path, { ...init, signal: ctrl.signal, cache: 'no-store' });
    } finally {
      clearTimeout(timer);
    }
  };
  let gateway;
  try {
    const r = await withTimeout('/api/gateway/status');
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
