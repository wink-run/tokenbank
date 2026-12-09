// 分享链接在 iOS 上直接用 App 打开（通用链接）：
// https://<云端>/a/<智能体>[?share=<分享>] 和 /agents/<智能体> → 「智能体」栏打开这个智能体的对话，带 share 就接着那段聊。
// 没装 App 的照旧在浏览器里打开网页。

/** 链接 → { agentId, shareId }；不是智能体链接返回 null */
export function parseAppLink(url) {
  try {
    const u = new URL(String(url || ''));
    const m = u.pathname.match(/^\/(?:a|agents)\/([^/]+)\/?$/);
    if (!m) return null;
    const agentId = decodeURIComponent(m[1]).trim();
    if (!agentId) return null;
    return { agentId, shareId: (u.searchParams.get('share') || '').trim() };
  } catch {
    return null;
  }
}

// 冷启动时链接可能比「智能体」栏先到：先记下，那边挂上后来取
let pending = null;
let lastUrl = '';
let lastAt = 0;

export function takePendingLink() {
  const p = pending;
  pending = null;
  return p;
}

export function handleAppUrl(url) {
  const link = parseAppLink(url);
  if (!link) return false;
  // 启动链接和 appUrlOpen 可能各来一次
  const now = Date.now();
  if (url === lastUrl && now - lastAt < 3000) return true;
  lastUrl = url;
  lastAt = now;
  pending = link;
  window.dispatchEvent(new CustomEvent('tb:app-link', { detail: link }));
  return true;
}

let started = false;
export function initAppLinks() {
  if (started) return;
  started = true;
  import('@capacitor/app').then(({ App }) => {
    App.addListener('appUrlOpen', (e) => handleAppUrl(e?.url));
    App.getLaunchUrl().then((r) => { if (r?.url) handleAppUrl(r.url); }).catch(() => {});
  }).catch(() => {});
}
