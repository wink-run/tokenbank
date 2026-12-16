// client/electron/mesh/scheduler.js
// 在发起设备本地选执行设备。纯函数，不碰网络。
'use strict';

/**
 * 解析「在我的设备上跑」。
 *   codex@mine                         → { kind: 'app', id: 'codex', device: null }
 *   codex@mine/mac-mini                → { kind: 'app', id: 'codex', device: 'mac-mini' }
 *   assistant:res-1@mine/mini          → { kind: 'assistant', id: 'assistant:res-1', device: 'mini' }
 *   external:x@mine                    → { kind: 'external', id: 'external:x', device: null }
 * 没有 @mine 返回 null（就在收到请求的这台机器上跑）。社区的 @用户名 不是这个。
 */
function parseMineHarness(harnessId) {
  const raw = String(harnessId || '').trim();
  if (!raw || raw.startsWith('community:')) return null;
  const at = raw.lastIndexOf('@');
  if (at <= 0) return null;
  const head = raw.slice(0, at);
  const tail = raw.slice(at + 1);
  let device = null;
  if (tail === 'mine') device = null;
  else if (tail.startsWith('mine/')) {
    device = tail.slice('mine/'.length);
    if (!device || /[@/]/.test(device)) return null;
  } else return null;
  if (!head || head.endsWith(':')) return null;
  let kind = 'app';
  if (head.startsWith('assistant:')) kind = 'assistant';
  else if (head.startsWith('session:')) kind = 'session';
  else if (head.startsWith('external:')) kind = 'external';
  else if (head.includes(':')) return null;
  return { kind, id: head, device };
}

/** 拼回 harness_id。没设备名就是自动选（本机优先）。 */
function formatMineHarness(id, device) {
  const base = String(id || '').trim();
  if (!base) return '';
  const dev = String(device || '').trim();
  return dev ? `${base}@mine/${dev}` : `${base}@mine`;
}

/** 模型仍是 mine:<设备>/<模型>，和智能体的 @mine 不是同一套。 */
const MODEL_MINE = 'mine:';

/** mine:mac-mini/qwen3-32b → { device: 'mac-mini', model: 'qwen3-32b' } */
function parseMineModel(model) {
  const raw = String(model || '').trim();
  if (!raw.startsWith(MODEL_MINE)) return null;
  const rest = raw.slice(MODEL_MINE.length);
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash === rest.length - 1) return null;
  return { device: rest.slice(0, slash), model: rest.slice(slash + 1) };
}

function sameName(a, b) {
  return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
}

/** 设备名、别名或 device_id 都能指定设备 */
function matchesDevice(dev, wanted) {
  const aliases = (dev && dev.descriptor && dev.descriptor.aliases) || [];
  return sameName(dev.name, wanted) || String(dev.device_id) === String(wanted)
    || aliases.some((a) => sameName(a, wanted));
}

/** 设备描述里的这一项：没有返回 null；ready:false 表示列着但现在跑不了 */
function targetItem(dev, target) {
  const d = dev.descriptor || {};
  const list = target.kind === 'app' ? d.apps : target.kind === 'assistant' ? d.assistants : target.kind === 'external' ? d.externals : null;
  return list ? (list || []).find((a) => a.id === target.id) || null : null;
}

function hasTarget(dev, target) {
  const d = dev.descriptor || {};
  if (target.kind === 'app' || target.kind === 'assistant' || target.kind === 'external') {
    const it = targetItem(dev, target);
    return !!it && it.ready !== false;
  }
  if (target.kind === 'session') return (d.sessions || []).some((s) => `session:${s.agent}:${s.id}` === target.id);
  return false;
}

function hasWorkspace(dev, workspace) {
  if (!workspace) return true;
  return ((dev.descriptor || {}).workspaces || []).some((w) => w.name === workspace);
}

function busy(dev) {
  const load = (dev.descriptor || {}).load || {};
  const max = Number(load.max) || 0;
  return max > 0 && Number(load.running || 0) >= max;
}

/**
 * 选执行设备。
 * @param {{ target, workspace?, devices: Array<{ device_id, name, self?, online, descriptor, path?: {kind, rttMs} }>, priorities?: Record<string, number> }} q
 * @returns {{ device: object } | { device: null, reason: string }}
 */
function pickDevice({ target, workspace, devices, priorities = {} }) {
  if (!target) return { device: null, reason: '目标写法不对' };
  let pool = (devices || []).filter((d) => d && (d.self || d.online));
  if (target.device) {
    const named = (devices || []).filter((d) => matchesDevice(d, target.device));
    if (!named.length) return { device: null, reason: `没有叫 ${target.device} 的设备` };
    if (named.length > 1) return { device: null, reason: `有 ${named.length} 台设备都叫 ${target.device}，改个别名区分一下` };
    pool = named.filter((d) => d.self || d.online);
    if (!pool.length) return { device: null, reason: `${target.device} 离线` };
  }
  const capable = pool.filter((d) => hasTarget(d, target));
  if (!capable.length) {
    // 有设备列着它但现在跑不了：说出哪台、为什么，不说成「没装」
    const stuck = pool.map((d) => ({ d, it: targetItem(d, target) })).find((x) => x.it && x.it.ready === false);
    if (stuck) return { device: null, reason: `${stuck.it.name || target.id} 在 ${stuck.d.name || stuck.d.device_id} 上暂时跑不了：${stuck.it.why || '原因不明'}` };
    return { device: null, reason: target.device ? `${target.device} 上没有 ${target.id}` : `没有在线设备装了 ${target.id}` };
  }
  const withWs = capable.filter((d) => hasWorkspace(d, workspace));
  if (!withWs.length) return { device: null, reason: `没有设备配了工作区 ${workspace}` };
  // 点名了设备（或续上一轮）就交给它，满不满由它自己说（满了回 429）；自动挑才避开满负载的。
  // 负载是几秒前报的，刚做完的设备可能还显示满
  const free = target.device ? withWs : withWs.filter((d) => !busy(d));
  if (!free.length) return { device: null, reason: '能做的设备都满负载' };

  const prio = (d) => Number(priorities[d.device_id] ?? 0);
  const relay = (d) => (d.path && d.path.kind === 'relay' ? 1 : 0);
  const rtt = (d) => (d.path && Number.isFinite(d.path.rttMs) ? d.path.rttMs : 1e9);
  const running = (d) => Number(((d.descriptor || {}).load || {}).running || 0);
  free.sort((a, b) =>
    (b.self ? 1 : 0) - (a.self ? 1 : 0)     // 本机能做就在本机做
    || prio(b) - prio(a)                     // 用户设的优先级
    || running(a) - running(b)               // 负载低的
    || relay(a) - relay(b)                   // 直连优先于中继
    || rtt(a) - rtt(b));                     // 延迟低的
  return { device: free[0] };
}

/** 模型：本机没有时，找有这个模型的在线设备（指定设备时只看那一台） */
function pickModelDevice({ model, device, devices }) {
  let pool = (devices || []).filter((d) => d && !d.self && d.online);
  if (device) pool = pool.filter((d) => matchesDevice(d, device));
  const hits = pool.filter((d) => ((d.descriptor || {}).models || []).includes(model));
  const relay = (d) => (d.path && d.path.kind === 'relay' ? 1 : 0);
  hits.sort((a, b) => relay(a) - relay(b));
  return hits;
}

module.exports = { parseMineHarness, formatMineHarness, parseMineModel, pickDevice, pickModelDevice, matchesDevice };
