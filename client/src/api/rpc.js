// client/src/api/rpc.js
// 网页版 / App 调后端功能的唯一入口。桌面窗口走 Electron IPC，不用这里。
const ADMIN_BASE = import.meta.env?.VITE_ADMIN_BASE ?? '';

// 统一入口：POST /api/rpc { channel, args }，与桌面版 IPC 同名（见 docs/backend-interface.md）。
// 还没升级的后端没有 /api/rpc 或没有这个 channel：记下来，之后直接走旧的 REST 路径。
const _noRpc = new Set();
export async function rpc(channel, args = [], legacy) {
  if (!_noRpc.has(channel) && !_noRpc.has('*')) {
    let res = null;
    try {
      res = await fetch(ADMIN_BASE + '/api/rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-TokenBank-Bridge': '1' },
        body: JSON.stringify({ channel, args }),
      });
    } catch (err) {
      throw new Error(`Admin API ${channel}: network error — ${err.message}`);
    }
    const body = await res.json().catch(() => null);
    if (res.ok && body?.ok) return body.result;
    if (res.ok && body && body.ok === false) throw new Error(body.error || `${channel} failed`);
    if (res.status === 404) _noRpc.add(/unknown channel/.test(body?.error || '') ? channel : '*');
    else throw new Error(`Admin API ${channel} → ${res.status}${body?.error ? `: ${body.error}` : ''}`);
  }
  if (typeof legacy !== 'function') throw new Error(`${channel}: backend does not support it`);
  return legacy();
}


/** rpc，旧后端退回 GET 一条 REST 路径（失败抛错，由调用方兜底） */
export function rpcOr(channel, args, restPath) {
  return rpc(channel, args, async () => {
    const r = await fetch(ADMIN_BASE + restPath);
    if (!r.ok) throw new Error(`${restPath} ${r.status}`);
    return r.json();
  });
}
