// client/src/platform/native.js
// iOS App（Capacitor）运行时：页面来自 capacitor://localhost，没有同源的 Docker admin-api。
// 用户可以在 App 里填自己的 Docker 后端地址（管理口 11431）；填了就和 Docker 网页版一样用全部页面，
// 没填只能用官方云端的智能体市场。
//
// 现有代码大量用相对路径 fetch('/api/…') 和 EventSource('/api/bridge/events')，
// 这里在 App 里把它们统一改写到已配置的后端，没配置时直接失败，不去打 capacitor://localhost。

const BACKEND_KEY = 'tokenbank.backendUrl';
const ONBOARDED_KEY = 'tokenbank.iosOnboarded';
// 后端登录后发的会话令牌（后端要求从别的设备连接时先输用户名密码）
const BACKEND_AUTH_KEY = 'tokenbank.backendAuth';
// 连的是桌面版（同一网络直连时地址看不出来）：桌面版自己在报设备，手机不替它登记
const BACKEND_DESKTOP_KEY = 'tokenbank.backendDesktop';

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

/** token 不传或为空时清掉登录；换地址或断开都要清。desktop：连的是桌面版 */
export function setBackendUrl(url, token = '', { desktop = false } = {}) {
  const v = normalizeBackendUrl(url);
  if (v) localStorage.setItem(BACKEND_KEY, v);
  else localStorage.removeItem(BACKEND_KEY);
  if (v && token) localStorage.setItem(BACKEND_AUTH_KEY, token);
  else localStorage.removeItem(BACKEND_AUTH_KEY);
  if (v && desktop) localStorage.setItem(BACKEND_DESKTOP_KEY, '1');
  else localStorage.removeItem(BACKEND_DESKTOP_KEY);
  return v;
}

/** 经官方中继连桌面版时的后端地址：云端的 /device/{设备}/tunnel */
export function isRelayBackend(url = getBackendUrl()) {
  return /\/device\/[^/]+\/tunnel$/.test(String(url || ''));
}

/** 连的是桌面版（经中继或同一网络直连） */
export function isDesktopBackend() {
  if (isRelayBackend()) return true;
  try { return !!getBackendUrl() && localStorage.getItem(BACKEND_DESKTOP_KEY) === '1'; } catch { return false; }
}

/** 发给后端的令牌。经中继时就是当前登录的账号令牌（会刷新，不存死） */
export function getBackendAuth() {
  try {
    if (isRelayBackend()) return localStorage.getItem('token') || '';
    return localStorage.getItem(BACKEND_AUTH_KEY) || '';
  } catch { return ''; }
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
const DURABLE_KEYS = [BACKEND_KEY, BACKEND_AUTH_KEY, BACKEND_DESKTOP_KEY, ONBOARDED_KEY, 'token', 'serverUrl'];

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
    const auth = getBackendAuth();
    let next = init;
    if (auth) {
      const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
      headers.set('X-TokenBank-Auth', auth);
      next = { ...init, headers };
    }
    return origFetch(backend + url, next).then((r) => {
      // 登录过期或后端改了密码：通知外壳提示重新登录
      if (r.status === 401 && !url.startsWith('/api/auth/')) {
        r.clone().json().then((b) => {
          if (b?.error === 'auth_required') window.dispatchEvent(new Event('tb:backend-auth'));
        }).catch(() => {});
      }
      return r;
    });
  };

  const OrigEventSource = window.EventSource;
  if (typeof OrigEventSource === 'function') {
    const Routed = function RoutedEventSource(url, opts) {
      const backend = getBackendUrl();
      let target = isRelativeApi(String(url)) && backend ? backend + url : url;
      // EventSource 带不了自定义头，令牌放在参数里
      const auth = getBackendAuth();
      if (target !== url && auth) target += `${String(url).includes('?') ? '&' : '?'}tb_auth=${encodeURIComponent(auth)}`;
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
 * 测一个后端地址能不能用：先登录（后端要求时），再看网关状态 + 资产/智能体 bridge。
 * 给了 ticket（云端发的连接票）或 username/password 就用它们登录；都没给就用已存的令牌（token 参数或本机保存的）。
 * @returns {Promise<{ ok: boolean, url: string, token?: string, noAuth?: boolean, gateway?: object, bridge?: boolean, error?: string }>}
 */
export async function probeBackend(raw, { timeoutMs = 6000, username, password, token, ticket } = {}) {
  const url = normalizeBackendUrl(raw);
  if (!url) return { ok: false, url, error: 'invalid_url' };
  let auth = token ?? (url === getBackendUrl() ? getBackendAuth() : '');
  const withTimeout = async (path, init = {}) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const headers = { ...(init.headers || {}) };
    if (auth) headers['X-TokenBank-Auth'] = auth;
    try {
      return await window.fetch(url + path, { ...init, headers, signal: ctrl.signal, cache: 'no-store' });
    } finally {
      clearTimeout(timer);
    }
  };
  // 登录：旧版后端没有 /api/auth/status，照旧直连（noAuth，界面提示升级）
  let noAuth = false;
  try {
    const r = await withTimeout('/api/auth/status');
    if (r.status === 404) noAuth = true;
    else if (!r.ok) {
      // 经中继时云端会说明原因：没开包月、电脑不在线等
      const b = await r.json().catch(() => null);
      if (b?.error) return { ok: false, url, error: b.error };
    } else if (r.ok) {
      const st = await r.json().catch(() => null);
      if (st?.product !== 'tokenbank') return { ok: false, url, error: 'not_tokenbank' };
      if (ticket || username || password) {
        const lr = await withTimeout('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(ticket ? { ticket } : { username: String(username || '').trim(), password: String(password || '') }),
        });
        const lb = await lr.json().catch(() => null);
        if (lr.status === 429) return { ok: false, url, error: 'too_many_attempts' };
        if (!lr.ok || !lb?.token) {
          const e = ticket ? (lb?.error === 'no_account' ? 'no_account' : 'bad_ticket') : 'bad_credentials';
          return { ok: false, url, error: e };
        }
        auth = lb.token;
      } else if (st.required && !st.authed) {
        return { ok: false, url, error: 'auth' };
      }
    }
  } catch (e) {
    return { ok: false, url, error: e?.name === 'AbortError' ? 'timeout' : 'unreachable' };
  }
  let gateway;
  try {
    const r = await withTimeout('/api/gateway/status');
    if (r.status === 401) return { ok: false, url, error: 'auth' };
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
  return { ok: true, url, token: auth, noAuth, gateway, bridge };
}
