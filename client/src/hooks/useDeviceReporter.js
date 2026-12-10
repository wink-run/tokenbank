// client/src/hooks/useDeviceReporter.js
// Registers the current device with the backend and sends periodic heartbeats.
// Runs in the renderer where the JWT (localStorage 'token') is available.
import { useEffect, useRef } from 'react';
import { isElectron, getGateway, getConfig } from '../api/adapter';
import { rpcOr } from '../api/rpc';
import { registerDevice, heartbeatDevice, deleteDevice } from '../api/client';
import { getSelfSettings } from '../api/meshDevices';
import { buildAccountsSummary } from '../lib/accountsSummary';
import { buildAccountsConfig } from '../lib/account-config-sync';
import { alignSyncAccountSecretsFromCloud } from '../lib/sync-account-secrets';
import { getSyncServerBase } from '../config';

/** 设备网络（桌面版）：注册完把云端地址、登录令牌、设备号交给主进程，它去领证书、拉地址簿；退出登录传 null */
async function _shareMeshCloud(deviceId) {
  const api = typeof window !== 'undefined' ? window.electronAPI?.mesh : null;
  if (!api?.setCloud) return;
  if (!deviceId) { api.setCloud(null).catch(() => {}); return; }
  try {
    const token = localStorage.getItem('token') || '';
    const serverUrl = await getSyncServerBase();
    if (token && serverUrl) await api.setCloud({ serverUrl, token, deviceId });
  } catch { /* 设备网络没开或主进程没就绪 */ }
}

const HEARTBEAT_INTERVAL_MS = 60 * 1000; // 60s（服务端 2 分钟无心跳会标离线，须小于该阈值）
const RECONNECT_INTERVAL_MS = 30 * 1000;      // retry interval while offline
const MAX_FAILURES_BEFORE_RECONNECT = 2;       // failures before trying re-register

// Module-level singleton — prevents concurrent registrations.
// Keyed by user id so a real user-switch still re-registers.
let _registeredForUserId = null;
let _registrationPromise = null;
let _deviceId            = null;
let _deviceMeta          = { name: '', platform: '', version: '', type: 'desktop' }; // 心跳同步用
let _heartbeatTimer      = null;
let _consecutiveFailures = 0;
let _reregistering       = false; // guard against concurrent re-register attempts
// 桌面版关掉个人设备网络后不再登记、不再心跳，避免刚删掉的设备又被写回账号。
let _reporting           = true;
let _reportGen           = 0;

function _stopHeartbeats() {
  if (_heartbeatTimer) {
    clearInterval(_heartbeatTimer);
    _heartbeatTimer = null;
  }
}

/** 桌面版才有「加入个人设备互联」。网关还没起来时分不出来，先不当作已关闭。 */
async function _meshToggle() {
  if (!isElectron()) return 'web';
  for (let i = 0; i < 5; i++) {
    const s = await getSelfSettings().catch(() => null);
    // 网关没起来时 getSelfSettings 只回 { enabled: false }，没有 can_enable。那不是「用户关了」。
    if (s && (s.enabled === true || Object.prototype.hasOwnProperty.call(s, 'can_enable') || s.cloud || s.running != null)) {
      return s.enabled ? 'on' : 'off';
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return 'unknown';
}

/** 开关个人设备网络时调用。关掉就停心跳；打开就重新登记并恢复心跳。 */
export async function setDeviceReporting(on) {
  const gen = ++_reportGen;
  _reporting = !!on;
  if (!on) {
    _stopHeartbeats();
    _deviceId = null;
    return;
  }
  _registrationPromise = _doRegister();
  await _registrationPromise;
  if (gen !== _reportGen || !_reporting || !_deviceId) return;
  await _shareMeshCloud(_deviceId);
  _sendHeartbeat();
  if (!_heartbeatTimer) _heartbeatTimer = setInterval(_sendHeartbeat, HEARTBEAT_INTERVAL_MS);
}

/** 解析本机唯一设备 ID：桌面版用 ~/.tokenbank/device-id（主进程 IPC） */
async function _resolveDeviceId(cfg) {
  if (isElectron() && window.electronAPI?.app?.getDeviceId) {
    const id = window.electronAPI.app.getDeviceId();
    if (id && id !== cfg?.device_id) {
      getConfig().write({ ...(cfg || {}), device_id: id }).catch(() => {});
    }
    return id;
  }

  // Docker / CLI Web：经 admin-api 读 ~/.tokenbank/device-id
  try {
    const j = await rpcOr('device:identity', [], '/api/device-identity');
    if (j?.device_id) {
      if (j.device_id !== cfg?.device_id) {
        getConfig().write({ ...(cfg || {}), device_id: j.device_id }).catch(() => {});
      }
      return j.device_id;
    }
  } catch {}

  const fallback = String(cfg?.device_id || '').trim();
  if (fallback) return fallback;

  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const id = `dev-${Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')}`;
  await getConfig().write({ ...(cfg || {}), device_id: id }).catch(() => {});
  return id;
}

/** 浏览器 UA 里的系统版本。Chromium 把 macOS 冻在 10.15.7，不能当成真实版本。 */
function _browserPlatform() {
  const ua = navigator.userAgent || '';
  const mac = ua.match(/Mac OS X (\d+[._]\d+(?:[._]\d+)?)/);
  if (mac) {
    const ver = mac[1].replace(/_/g, '.');
    if (ver === '10.15.7' || ver === '10.15') return 'macOS';
    return `macOS ${ver}`;
  }
  const win = ua.match(/Windows NT (\d+\.\d+)/);
  if (win) return parseFloat(win[1]) >= 10 ? 'Windows' : `Windows NT ${win[1]}`;
  return navigator.userAgentData?.platform || navigator.platform || 'Web';
}

/** 「CLI」是拿不到电脑名时的占位。带上「 · CLI :端口」之后仍不是机器名。 */
function _usableDeviceName(name) {
  const n = String(name || '').trim();
  if (!n) return '';
  const base = n.replace(/\s·\sCLI\s:\d+$/i, '').replace(/\.local$/i, '').trim();
  if (/^cli$/i.test(base) || /^cli\s*:\s*\d+$/i.test(base)) return '';
  return n;
}

/** 解析应用版本：优先 Electron preload 注入的 package.json 版本，勿用 agent 配置里的 version */
function _resolveAppVersion(identityVersion) {
  if (isElectron() && window.electronAPI?.version) {
    return window.electronAPI.version;
  }
  if (identityVersion) return identityVersion;
  return '0.0.0';
}

/** 采集设备名称 / 平台 / 版本。优先系统电脑名和 sw_vers，不用浏览器 UA 里的假版本。 */
async function _collectDeviceMeta(port) {
  const type = isElectron() ? 'desktop' : 'cli';
  let identity = null;

  if (isElectron() && typeof window.electronAPI?.app?.getDeviceIdentity === 'function') {
    try { identity = window.electronAPI.app.getDeviceIdentity({}) || null; } catch { identity = null; }
  }
  if (!_usableDeviceName(identity?.name)) {
    try {
      const j = await rpcOr('device:identity', [], '/api/device-identity');
      if (_usableDeviceName(j?.name)) identity = j;
    } catch { /* 开发态 Vite 没有这条接口时走下面的兜底 */ }
  }

  // 设了「设备名称」（交易页 / 盘点里改的）就用它；否则用电脑名。
  // 网页打不开本机身份时不要编一个「CLI :端口」——那不是一台设备。
  let custom = '';
  try { custom = String((await getConfig().read())?.name || '').trim(); } catch { custom = ''; }
  const named = custom || _usableDeviceName(identity?.name);
  if (!named && type !== 'desktop') return null;
  const name = named || '桌面设备';
  // 10.15.7 是 Chromium 冻结的 UA，不能覆盖系统读到的真实版本
  const platform = (identity?.platform && !/10\.15\.7/.test(identity.platform))
    ? identity.platform
    : _browserPlatform();
  const version = _resolveAppVersion(identity?.version);
  return { type, name, platform, version };
}

async function _doRegister() {
  if (!_reporting) return;
  try {
    const gwStatus = await getGateway().status().catch(() => null);
    const port     = gwStatus?.port || 11430;

    const cfg = await getConfig().read().catch(() => ({}));
    const storedId = await _resolveDeviceId(cfg);

    const meta = await _collectDeviceMeta(port);
    if (!meta) return;
    const { type, name, platform, version } = meta;
    _deviceMeta = { name, platform, version, type };

    const res   = await registerDevice({ device_id: storedId, type, name, platform, version, gateway_port: port });
    // 登记发出去之后用户把网络关了：这台不该留在账号里。
    if (!_reporting) {
      const stray = res.data?.id || res.data?.device_id || storedId;
      if (stray) deleteDevice(stray).catch(() => {});
      return;
    }
    // Backend returns the devices table row: primary key column is "id", not "device_id"
    const newId = res.data?.id || res.data?.device_id;
    if (!newId) return;
    // 服务端认出这台电脑已经登记过，会返回原来的号。写回本机，下次不要再拿新号去登记。
    _deviceId = newId;
    if (newId !== storedId && isElectron() && window.electronAPI?.app?.setDeviceId) {
      try { window.electronAPI.app.setDeviceId(newId); } catch { /* 写不了文件时，下次注册仍会对上已有记录 */ }
    }
    if (newId !== cfg?.device_id) {
      getConfig().write({ ...(cfg || {}), device_id: newId }).catch(() => {});
    }
  } catch {
    // Not logged in, backend down — silent
  }
}

/** 读本机账户：摘要（个人页展示）+ 可同步配置（不含 Key，供其他终端拉取） */
async function _loadAccountsBundle() {
  let accounts = null;
  const getUA = window.electronAPI?.localConfig?.getUserAccounts;
  if (getUA) {
    try { accounts = await getUA(); } catch { /* 离线 */ }
  }
  // CLI / Docker Web：经 admin-api 读 ~/.llm-agent/local-config.json
  if (!accounts) {
    try {
      const token = localStorage.getItem('token') || '';
      const res = await fetch('/api/user-accounts', {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (res.ok) accounts = await res.json();
    } catch { /* 未登录或网关未就绪 */ }
  }
  if (!accounts) return { summary: null, config: null };
  let providers = [];
  let includeSecrets = false;
  let syncAccountSecretsAt = 0;
  try {
    let cfg = await getConfig().read();
    if (Array.isArray(cfg?.providers)) providers = cfg.providers;
    // 先采纳其它终端更新的开关，再决定这次心跳带不带密钥
    try {
      const shared = await alignSyncAccountSecretsFromCloud(cfg || {});
      includeSecrets = !!shared.value;
      syncAccountSecretsAt = Number(shared.at) || 0;
    } catch {
      includeSecrets = !!cfg?.sync_account_secrets;
      syncAccountSecretsAt = Number(cfg?.sync_account_secrets_at) || 0;
    }
  } catch { /* 网关配置未就绪 */ }
  return {
    summary: buildAccountsSummary(accounts),
    config: buildAccountsConfig(accounts, providers, {
      includeSecrets,
      syncAccountSecrets: includeSecrets,
      syncAccountSecretsAt,
    }),
  };
}

/** 采集本机 1/7/30 天盘点快照，随心跳上报云端 */
async function _collectInventory() {
  const query = window.electronAPI?.localStats?.query;
  const comp  = window.electronAPI?.localStats?.compression;
  const { summary: accountsSummary, config: accountsConfig } = await _loadAccountsBundle();
  const attach = (snap) => {
    if (!snap) return snap;
    if (accountsSummary) snap.accounts_summary = accountsSummary;
    // 有配置才带上，避免一次失败的空对象把云端已有配置冲掉
    if (accountsConfig) snap.accounts_config = accountsConfig;
    return snap;
  };
  if (query) {
    const [d1, d7, d30] = await Promise.all([
      query(1).catch(() => null),
      query(7).catch(() => null),
      query(30).catch(() => null),
    ]);
    // 压缩比 summary 一并随快照上报，供云端各端汇总
    const [c1, c7, c30] = await Promise.all([
      comp ? comp(1).catch(() => null) : Promise.resolve(null),
      comp ? comp(7).catch(() => null) : Promise.resolve(null),
      comp ? comp(30).catch(() => null) : Promise.resolve(null),
    ]);
    const inv = {};
    if (d1) { if (c1) d1.compression = c1; inv['1'] = attach(d1); }
    if (d7) { if (c7) d7.compression = c7; inv['7'] = attach(d7); }
    if (d30) { if (c30) d30.compression = c30; inv['30'] = attach(d30); }
    // 还没有用量快照时也上报账户配置，方便另一台终端立刻能同步
    if (!inv['1'] && (accountsSummary || accountsConfig)) inv['1'] = attach({});
    return inv;
  }
  const d1 = await getGateway().getDailyStats().catch(() => ({}));
  const snap = d1?.total_calls != null ? attach({ ...d1 }) : (accountsSummary ? attach({}) : null);
  return snap ? { '1': snap } : {};
}

/** 保存「同步账户密钥」后立刻上报，不等下一次定时心跳 */
export function requestAccountsHeartbeat() {
  const run = () => _sendHeartbeat().catch(() => {});
  if (_deviceId) run();
  else if (_registrationPromise) _registrationPromise.then(run).catch(() => {});
}

async function _sendHeartbeat() {
  if (!_reporting || !_deviceId) return;
  try {
    // 每次心跳重新读电脑名和系统版本，避免第一次失败后一直上报 CLI / 10.15.7
    const gwStatus = await getGateway().status().catch(() => null);
    const meta = await _collectDeviceMeta(gwStatus?.port || 11430);
    if (!meta?.name) return;
    _deviceMeta = meta;
    const inv = await _collectInventory();
    const d1 = inv['1'] || {};
    // 桌面版开了「允许手机连接」：报出手机能连的地址；关着报空，云端清掉旧地址
    let adminUrls;
    if (window.electronAPI?.remoteAccess?.get) {
      try { adminUrls = (await window.electronAPI.remoteAccess.get())?.urls || []; } catch { adminUrls = undefined; }
    }
    await heartbeatDevice(_deviceId, {
      ...(adminUrls ? { admin_urls: adminUrls } : {}),
      type             : _deviceMeta.type,
      version          : _deviceMeta.version,
      name             : _deviceMeta.name,
      platform         : _deviceMeta.platform,
      calls            : d1?.total_calls  || 0,
      errors           : 0,  // not tracked in local stats
      providers_active : (d1?.providers || []).length,
      inventory        : inv,
    });
    // Successful heartbeat — reset failure counter
    _consecutiveFailures = 0;
  } catch {
    // Heartbeat failed — count failures and attempt re-registration once threshold reached
    _consecutiveFailures += 1;
    if (!_reporting) return;
    if (_consecutiveFailures >= MAX_FAILURES_BEFORE_RECONNECT && !_reregistering) {
      _reregistering = true;
      _doRegister().then(() => {
        _reregistering       = false;
        _consecutiveFailures = 0;
        // Immediately send a heartbeat so the device shows online again
        _sendHeartbeat();
      }).catch(() => { _reregistering = false; });
    }
  }
}

/** 本机正在上报的设备 id。个人页用来标出「本机」。注册完成前可能为空。 */
export function getReportedDeviceId() {
  return _deviceId || null;
}

export function useDeviceReporter(user) {
  const timerRef = useRef(null);

  useEffect(() => {
    if (!user) {
      // 退出登录：证书来自云端的设备网络一起停
      _reporting = false;
      _stopHeartbeats();
      _shareMeshCloud(null);
      return undefined;
    }

    const uid = user.id;
    const gen = ++_reportGen;
    let active = true;

    (async () => {
      const toggle = await _meshToggle();
      if (!active || gen !== _reportGen) return;
      // 桌面版关着个人设备网络：不登记。主进程拿到登录态后会把这台从账号删掉。
      if (toggle === 'off') {
        _reporting = false;
        _stopHeartbeats();
        _deviceId = null;
        const cfg = await getConfig().read().catch(() => ({}));
        const id = await _resolveDeviceId(cfg).catch(() => '');
        if (!active || gen !== _reportGen || _reporting) return;
        if (id) await _shareMeshCloud(id);
        return;
      }
      _reporting = true;
      // 用户切换时重置；每次挂载都重新 register，确保版本号等与 package.json 同步
      if (_registeredForUserId !== uid) {
        _registeredForUserId = uid;
        _deviceId            = null;
        _consecutiveFailures = 0;
      }
      _registrationPromise = _doRegister();
      await _registrationPromise;
      if (!active || gen !== _reportGen || !_reporting) return;
      await _shareMeshCloud(_deviceId);
      _sendHeartbeat();
      if (!_heartbeatTimer) _heartbeatTimer = setInterval(_sendHeartbeat, HEARTBEAT_INTERVAL_MS);
      timerRef.current = _heartbeatTimer;
    })();

    return () => { active = false; };
  }, [user?.id]);
}
