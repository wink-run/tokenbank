// client/src/api/meshDevices.js
// 设备网络：本人名下各台设备上有什么（应用、专业智能体、模型源），给各页的「所在设备」列用。
// 数据来自本机网关 GET /v1/devices；本机设置（接活、开放模型、工作区）也经本机网关改。
import { useCallback, useEffect, useState } from 'react';
import { usePageActive } from '../hooks/usePageActivity';
import { getGateway, getLocalConfig } from './adapter';
import { resolveLocalGatewayBase } from './gatewayModels';

async function gatewayJson(method, path, body) {
  let port = 11430;
  try { port = (await getGateway().status())?.port || port; } catch { /* 用默认端口 */ }
  let key = '';
  try { key = String((await getLocalConfig().get())?.agent_api_key || ''); } catch { key = ''; }
  const res = await fetch(`${resolveLocalGatewayBase(port)}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { json = null; }
  if (!res.ok) {
    const err = new Error(json?.error?.message || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

/** @returns {Promise<{ enabled: boolean, devices: object[], relay: object|null }>} relay：本机在用哪个中继（using：'official' / 'self' / device_id） */
export async function fetchDevices() {
  try {
    const json = await gatewayJson('GET', '/devices');
    if (typeof json?.enabled !== 'boolean' || !Array.isArray(json.data) ||
        json.data.some(d => !d || typeof d !== 'object' || !d.device_id) ||
        (json.ready !== undefined && typeof json.ready !== 'boolean')) {
      throw new Error('设备列表格式异常，请检查网关后重试');
    }
    return {
      enabled: !!json?.enabled,
      // ready：开关开着但本机节点还没连上时为 false，界面不要说成「没开设备网络」
      ready: json?.ready !== false,
      error: json?.error || '',
      devices: Array.isArray(json?.data) ? json.data : [],
      relay: json?.relay || null,
      // 连不上时的诊断：官方中继的情况、地址簿里还没连上过的设备各试过什么
      official: json?.official || null,
      // null：没有云端地址簿（没登录，或服务端没有这个接口），连接图按账号设备画。数组：只画这份名单里的。
      addressBook: Array.isArray(json?.address_book) ? json.address_book.map((id) => String(id)) : null,
      // 和 addressBook 同一份，多了名字。拓扑按这个画，避免只拿到设备号。
      addressBookDevices: Array.isArray(json?.address_book_devices)
        ? json.address_book_devices.map((d) => ({ device_id: String(d?.device_id || ''), name: String(d?.name || '').trim() })).filter((d) => d.device_id)
        : null,
      // false：地址簿还在拉，连接图先别画。老网关没有这个字段时当作已经可以画。
      addressBookReady: json?.address_book_ready !== false,
      unreached: Array.isArray(json?.unreached) ? json.unreached : [],
    };
  } catch (e) {
    throw new Error(e.message || '设备状态查询失败');
  }
}

// 几个页面同时用：共享一份，10 秒刷新一次
// loaded：第一次 /devices 回来之前是 false，拓扑图用它显示加载，后台刷新不再变回 false
let cache = { enabled: false, ready: false, error: '', devices: [], relay: null, official: null, addressBook: null, addressBookDevices: null, addressBookReady: true, unreached: [], loaded: false };
let loadedAt = 0;
let inflight = null;
const listeners = new Set();

function load(force = false) {
  if (!force && Date.now() - loadedAt < 5000) return Promise.resolve(cache);
  if (inflight) return inflight;
  inflight = fetchDevices().then((v) => {
    cache = { ...v, loaded: true, lastUpdated: Date.now(), stale: false };
    loadedAt = Date.now();
    return cache;
  }).catch((e) => {
    cache = { ...cache, loaded: true, stale: true, error: e.message };
    loadedAt = Date.now();
    return cache;
  }).finally(() => {
    inflight = null;
    listeners.forEach((fn) => fn(cache));
  });
  return inflight;
}

/**
 * 我的设备。没开设备网络时 enabled=false，各页不显示「所在设备」。
 * @returns {{ enabled: boolean, devices: object[], self: object|null, others: object[], relay: object|null, refresh: () => Promise }}
 */
const subscriptions = new Map();
let refreshTimer;
function scheduleRefresh() {
  clearTimeout(refreshTimer);
  if (!subscriptions.size) return;
  refreshTimer = setTimeout(async () => { await load(true); scheduleRefresh(); }, Math.min(...subscriptions.values()));
}

export function useMeshDevices({ intervalMs = 10000 } = {}) {
  const active = usePageActive();
  const [state, setState] = useState(cache);
  useEffect(() => {
    if (!active) return undefined;
    let alive = true;
    const fn = (v) => { if (alive) setState(v); };
    listeners.add(fn);
    load().then(fn);
    subscriptions.set(fn, Math.max(1000, intervalMs));
    scheduleRefresh();
    return () => { alive = false; listeners.delete(fn); subscriptions.delete(fn); scheduleRefresh(); };
  }, [intervalMs, active]);
  const refresh = useCallback(() => load(true), []);
  const devices = state.devices || [];
  return {
    enabled: !!state.enabled,
    ready: state.ready !== false,
    error: state.error || '',
    stale: !!state.stale,
    lastUpdated: state.lastUpdated || null,
    devices,
    self: devices.find((d) => d.self) || null,
    others: devices.filter((d) => !d.self),
    relay: state.relay || null,
    official: state.official || null,
    addressBook: state.addressBook ?? null,
    addressBookDevices: state.addressBookDevices ?? null,
    addressBookReady: state.addressBookReady !== false,
    unreached: state.unreached || [],
    loading: !state.loaded,
    refresh,
  };
}

/** 这台设备是不是账号现在用的中继；是的话返回 { sessions }（正在转发几对设备） */
export function relayBadge(device, relay) {
  if (!device || !relay) return null;
  const using = relay.using === 'self' ? (device.self ? device.device_id : null) : relay.using;
  if (!using || using === 'official' || device.device_id !== using) return null;
  return { sessions: Number(device.relay?.sessions) || 0 };
}

/** 设备显示名：设备名称优先，没有就用电脑名 */
export function deviceLabel(d) {
  return String(d?.label || (d?.aliases || [])[0] || d?.name || d?.device_id || '');
}

/**
 * 某个应用 / 专业智能体在哪几台设备上。kind 是 'apps' 或 'assistants'。
 * 本机总排第一（includeSelf 为 true 时）；其他设备只列描述里有它的。
 */
export function devicesHaving(devices, kind, id, { includeSelf = true } = {}) {
  const out = [];
  for (const d of devices || []) {
    if (d.self) {
      if (includeSelf) out.push({ label: deviceLabel(d), self: true, online: true, device_id: d.device_id });
      continue;
    }
    if ((d[kind] || []).some((x) => x.id === id)) {
      out.push({ label: deviceLabel(d), self: false, online: !!d.online, device_id: d.device_id });
    }
  }
  return out;
}

/** 只在其他设备上的应用 / 专业智能体：本机列表里没有的 → [{ id, name, devices }] */
export function remoteOnly(devices, kind, localIds) {
  const local = new Set(localIds || []);
  const byId = new Map();
  for (const d of devices || []) {
    if (d.self) continue;
    for (const x of d[kind] || []) {
      if (!x?.id || local.has(x.id)) continue;
      if (!byId.has(x.id)) byId.set(x.id, { id: x.id, name: x.name || x.id, app: String(x.app || ''), devices: [] });
      else if (!byId.get(x.id).app && x.app) byId.get(x.id).app = String(x.app);
      byId.get(x.id).devices.push({ label: deviceLabel(d), self: false, online: !!d.online, device_id: d.device_id });
    }
  }
  return [...byId.values()];
}

/** 其他设备开放出来的模型源 → [{ key, name, type, models, device }] */
export function remoteProviders(devices) {
  const out = [];
  for (const d of devices || []) {
    if (d.self) continue;
    for (const p of d.providers || []) {
      out.push({ key: `${d.device_id}:${p.id}`, id: p.id, name: p.name, type: p.type, models: p.models,
        device: { label: deviceLabel(d), self: false, online: !!d.online, device_id: d.device_id } });
    }
  }
  return out;
}

// ── 本机设置 ───────────────────────────────────────────────────────────────

export async function getSelfSettings() {
  try { return await gatewayJson('GET', '/devices/self/settings'); }
  catch { return { enabled: false }; }
}

export function updateSelfSettings(patch) {
  return gatewayJson('PUT', '/devices/self/settings', patch).finally(() => load(true));
}

/** 删掉一台登记之后，重新拉地址簿。deviceId 先从本地名单拿掉 */
export function reloadAddressBook(deviceId) {
  return gatewayJson('POST', '/devices/self/address-book/reload', { device_id: deviceId || '' }).finally(() => load(true));
}

export function addWorkspace(name, path) {
  return gatewayJson('POST', '/devices/self/workspaces', { name, path }).finally(() => load(true));
}

export function removeWorkspace(name) {
  return gatewayJson('DELETE', `/devices/self/workspaces/${encodeURIComponent(name)}`).finally(() => load(true));
}

/** 我的设备页的刷新：拆掉还没握上手的连接，重新拉地址再拨。已经连上的不动。 */
export function reconnectDevices() {
  return gatewayJson('POST', '/devices/reconnect', {});
}

/** 换一把设备密钥，用原来的设备号重新入网 */
export function resetMesh() {
  return gatewayJson('POST', '/devices/reset', {});
}

/** 删掉同一台电脑的重复设备号 */
export function cleanupMesh() {
  return gatewayJson('POST', '/devices/cleanup', {});
}

/**
 * 游乐场列表：本机的智能体后面，接上我的其他设备上的（id 是 <id>@mine/<设备>）。
 * 同一个应用 / 专业智能体紧跟在本机那一项后面；本机没有的放到同类最后。
 */
export function withMeshAgents(localAgents, devices) {
  const list = [...(localAgents || [])];
  const others = (devices || []).filter((d) => !d.self);
  if (!others.length) return list;
  for (const d of others) {
    const label = deviceLabel(d);
    const device = { label, self: false, online: !!d.online, device_id: d.device_id };
    const add = (x, kind) => {
      const entry = {
        id: `${x.id}@mine/${label}`,
        name: x.name || x.id,
        type: kind === 'apps' ? 'cli' : kind === 'externals' ? 'external' : 'assistant',
        custom: kind === 'assistants' ? true : undefined,
        installed: true,
        // 那台设备报了跑不了（缺技能、应用不可用、外部智能体不在线）：派之前就说原因
        mesh: { base: x.id, device, ...(x.ready === false ? { why: x.why || '' } : {}) },
        description: x.ready === false ? (x.why || '') : '',
      };
      if (list.some((a) => a.id === entry.id)) return;
      // 紧跟在同一个东西（本机那项或别的设备那项）后面
      let at = -1;
      list.forEach((a, i) => { if (a.id === x.id || a.mesh?.base === x.id) at = i; });
      if (at < 0) list.forEach((a, i) => { if (a.type === entry.type) at = i; });
      list.splice(at + 1, 0, entry);
    };
    for (const x of d.apps || []) add(x, 'apps');
    for (const x of d.assistants || []) add(x, 'assistants');
    for (const x of d.externals || []) add(x, 'externals');
  }
  return list;
}

/** 这台设备上现在能跑：装了，并且不是离线或已被标明跑不了 */
function meshVariantUsable(agent) {
  if (!agent || agent.installed === false) return false;
  const dev = agent.mesh?.device;
  if (!dev) return true;
  return !!dev.online && !agent.mesh.why;
}

/**
 * 游乐场侧栏：同一个智能体只留一行（本机 + 其他设备并在一起）。
 * 行的 id 用本机那条（没有本机就用一台能跑的），换设备不换对话。
 * preferredId 是默认执行的那台：本机能跑就用本机，否则用一台在线的。
 * variants 留给对话框里的设备切换。
 */
export function mergeMeshAgents(list) {
  const out = [];
  const at = new Map();
  for (const raw of list || []) {
    if (!raw) continue;
    // 社区出租的不按设备合并
    if (raw.type === 'community' || raw.community) {
      out.push(raw);
      continue;
    }
    const key = `${raw.type || ''}|${raw.mesh?.base || raw.id}`;
    const i = at.get(key);
    if (i == null) {
      at.set(key, out.length);
      out.push({ ...raw, variants: [raw], preferredId: raw.id });
      continue;
    }
    const variants = [...out[i].variants, raw];
    const local = variants.find((v) => !v.mesh);
    const usable = variants.find(meshVariantUsable);
    // 列表身份优先本机，这样本机对话还在原来的 id 上
    const identity = local || usable || variants[0];
    const preferred = (local && meshVariantUsable(local)) ? local : (usable || identity);
    out[i] = {
      ...identity,
      variants,
      preferredId: preferred.id,
      // 任意一台能跑，这一行就不算「未安装」
      installed: variants.some(meshVariantUsable) ? true : identity.installed,
    };
  }
  return out;
}
