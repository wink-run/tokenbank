// client/electron/mesh/glue.js
// 把设备网络接进本地网关：启动节点、生成本机描述，以及网关和智能体接口里用到的几个入口。
// 原型阶段从 ~/.tokenbank/mesh/config.json 读配置（enabled 为 true 才启动），
// 证书和对端地址先手工写进去；正式版改成登录后向云端申请证书、从地址簿取对端。
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const scheduler = require('./scheduler');
const tunnel = require('./tunnel');
const workspaces = require('./workspaces');
const { normalizeAliases, deviceLabel } = require('./directory');
const { MeshCloud, needsCert } = require('./cloud');

let node = null;
let cfg = null;
let startChain = Promise.resolve();

function meshDir() { return path.join(os.homedir(), '.tokenbank', 'mesh'); }

function runningInDocker() {
  try { return fs.existsSync('/.dockerenv'); } catch { return false; }
}

/** 桌面版（Electron 应用）不当中继。命令行网关（TOKENBANK_CLI=1，含 Docker 里的）和容器都算网关，可以当 */
function isDesktopApp() {
  return !runningInDocker() && process.env.TOKENBANK_CLI !== '1';
}

/**
 * 设备网络不另开端口，挂在网关已有端口上（/mesh/ws、/mesh/ping）。
 * 同一局域网直连，不经中继。公网地址只在网关对外开着、云端回拨验过之后才用来当中继。
 * 公网地址：MESH_PUBLIC_ADDR 或 config 的 public_addr；不填就用云端看到的出口 IP。
 */
function meshRuntimeOpts(cfg, gatewayPort, publicListen) {
  const docker = runningInDocker();
  const open = cfg.listen !== false && !!gatewayPort;
  // 容器网桥上的广播出不去，默认关。桌面在局域网里照常发现，直连已有端口
  const lanDiscovery = open && (docker ? cfg.lan_discovery === true : cfg.lan_discovery !== false);
  if (!open) return { listen: false, lanDiscovery: false, port: 0, shareHttp: false, publicListen: false };
  return { listen: 'shared', lanDiscovery, port: gatewayPort, shareHttp: true, publicListen: publicListen !== false };
}

// 别人打开这台管理页时用的公网 IP。出口 IP、反代看到的地址可能不是这个
let reachedPublicIp = '';
let publicAddrManual = false;

function isPublicV4(host) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
    && !/^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host);
}

/** Host 头里的公网地址记下来，卡片和地址簿优先用它，不用出口或反代的 IP */
function noteReachedHost(hostHeader) {
  let h = String(hostHeader || '').trim();
  if (!h || h.startsWith('[')) return;
  h = h.replace(/:\d+$/, '');
  if (!isPublicV4(h)) return;
  reachedPublicIp = h;
  if (node && !publicAddrManual && node.port) node.opts.publicAddr = `${h}:${node.port}`;
}

function publicAddrOf(cfg, port) {
  const raw = String(process.env.MESH_PUBLIC_ADDR || cfg.public_addr || '').trim();
  if (!raw) return undefined;
  const p = port || (Number.isInteger(cfg.port) ? cfg.port : 0);
  // 只写了 IPv4 时补上入口端口
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(raw)) return `${raw}:${p}`;
  return raw;
}

/** 网关已有端口上的探活。容器把设备网络挂在这里，不另开端口 */
function handleHttp(req, res) {
  if (!node || typeof node.handleHttp !== 'function') return false;
  return node.handleHttp(req, res);
}

/** 网关已有端口上的 /mesh/ws。不是这条路径就不动 */
function handleUpgrade(req, socket, head) {
  const path = String(req.url || '').split('?')[0];
  if (path !== '/mesh/ws') return false;
  if (node && typeof node.handleUpgrade === 'function' && node.handleUpgrade(req, socket, head)) return true;
  try { socket.destroy(); } catch { /* 已经断了 */ }
  return true;
}

function readConfig() {
  try { return JSON.parse(fs.readFileSync(path.join(meshDir(), 'config.json'), 'utf8')); } catch { return null; }
}

function getNode() { return node; }

// ── 本机描述 ─────────────────────────────────────────────────────────────────

/** 同时接几个其他设备派来的任务。固定 5 个，满了就派到别的设备 */
function maxTasks() {
  return 5;
}

/** 本机负载：正在跑的智能体任务（不含派到别的设备的镜像） */
function selfLoad() {
  let running = 0;
  try {
    for (const id of require('../agent-executor').runningTasks.keys()) if (!String(id).startsWith('mesh:')) running += 1;
  } catch { running = 0; }
  return { running, max: maxTasks() };
}

/** 和桌面登记用同一个说法。process.platform 的 darwin 不是另一台电脑。 */
function reportedPlatform() {
  if (process.platform === 'darwin') return 'macOS';
  if (process.platform === 'win32') return 'Windows';
  return process.platform;
}

async function describeSelf() {
  const out = { platform: reportedPlatform(), apps: [], assistants: [], externals: [], models: [], workspaces: [], sessions: [], load: selfLoad() };
  try { out.version = require('../../package.json').version; } catch { out.version = ''; }
  // 先确认能不能跑再报：跑不起来的照样列出，标上 ready:false 和原因，别的设备不会往这儿派（借鉴 agentmesh 发布前先探活）
  try {
    const executor = require('../agent-executor');
    const agents = await executor.listAvailableAgents();
    let blocked = new Map();
    try { blocked = new Map((executor.listBlockedAssistants() || []).map((b) => [b.id, b])); } catch { /* 查不了就都当能跑 */ }
    for (const a of agents || []) {
      if (!a || a.guardian) continue;
      if (a.type === 'cli' && a.installed) out.apps.push({ id: a.id, name: a.name || a.id });
      else if (a.type === 'assistant') {
        const b = blocked.get(a.id);
        // app：它跑在哪个通用智能体上。别的设备按这个归进「跑在 Claude Code 上」，不另开「其他设备」一组
        const app = a.runtimeAgentId || b?.runtimeAgentId || '';
        out.assistants.push(b
          ? { id: a.id, name: a.name || a.id, app, ready: false, why: b.reason === 'skills' ? `缺技能：${(b.missing || []).join('、')}` : `运行它的应用不可用：${(b.missing || []).join('、')}` }
          : { id: a.id, name: a.name || a.id, app });
      }
      // 外部智能体接在这台设备的网关上：别的设备派给它也要经这台
      else if (a.type === 'external' || String(a.id || '').startsWith('external:')) {
        out.externals.push(a.online === false ? { id: a.id, name: a.name || a.id, ready: false, why: '它现在不在线' } : { id: a.id, name: a.name || a.id });
      }
    }
  } catch { /* 执行器不可用时只报模型 */ }
  // 接活和本地模型都默认开着，没有单独开关。model_requests / agent_tasks 保持 true，旧版本还看这两个标记
  const accepts = { agent_tasks: true, model_requests: true };
  out.accepts = accepts;
  // 只上报跑在这台电脑上的（本机或局域网地址）。云端账户不经这里转发
  try { out.models = require('../local-gateway').localModelNames({ hostedOnly: true }); } catch { out.models = []; }
  try { out.providers = require('../local-gateway').localProviderSummary({ hostedOnly: true }); } catch { out.providers = []; }
  try { out.workspaces = workspaces.listPublic(meshDir()); } catch { out.workspaces = []; }
  // 设备名称：和交易页「设备名称」同一个字段（~/.llm-agent/config.json 的 name）。派活时 @名称 就认它
  out.aliases = [];
  try {
    const name = String(require('../../shared/config-loader').readAgentConfig()?.name || '').trim();
    if (name) out.aliases = normalizeAliases([name]);
  } catch { /* 名称不合规（有空格等）时只显示，不能用来 @ */ }
  return out;
}

// ── 生命周期 ─────────────────────────────────────────────────────────────────

const saved = { gatewayPort: null, publicListen: true, log: null };
let cloud = null;            // MeshCloud：登录后才有
let cloudTimer = null;
let bookTimer = null;
const cloudState = { lastSync: 0, error: '', peers: 0, addressBook: [] };
let startRetryTimer = null;
// 设备列表平时不变，不必每分钟报地址。漏一轮也不该让云端把直连地址清掉（服务端保留 2 小时）
const CLOUD_SYNC_MS = 30 * 60 * 1000;

function logLine(m) {
  (saved.log || ((x) => console.log(x)))(m);
  // 桌面应用的控制台不容易打开，同一行再落到文件里，卡住时直接看这个
  try {
    const file = path.join(os.homedir(), '.tokenbank', 'mesh.log');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFile(file, `${new Date().toISOString()} ${m}\n`, () => {});
  } catch { /* 写日志失败不影响调用 */ }
}

/** 目录里看到的通路，用来对照「发出去时实际走的那条」 */
function reachNote(dev) {
  if (!dev) return '不在目录里';
  if (!dev.online && !dev.self) return '目录里标成离线';
  const p = dev.path;
  if (!p) return '在线，还没有通路';
  if (p.kind === 'relay') return `在线，经${p.via || '中继'}`;
  if (p.kind === 'direct') return '在线，直连';
  return '在线';
}

/** 证书内容（不校验签名，只看要不要续） */
function tokenUserId(token) {
  try {
    const part = String(token || '').split('.')[1];
    if (!part) return '';
    const json = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return json.sub != null ? String(json.sub) : '';
  } catch { return ''; }
}

function certClaims(cert) {
  try { return JSON.parse(Buffer.from(String(cert).split('.')[1], 'base64url').toString('utf8')); } catch { return null; }
}

function selfName() {
  try {
    const n = String(require('../../shared/config-loader').readAgentConfig()?.name || '').trim();
    if (n) return n;
  } catch { /* 用电脑名 */ }
  return os.hostname();
}

/**
 * 没有证书、快到期、换了账号或设备时，向云端领一张。领到返回 true。
 * 写进 ~/.tokenbank/mesh/config.json（cloud: true 表示证书来自云端，退出登录时一起停）
 */
/** 证书是哪把签发钥匙签的（JWS 头里的 kid） */
function certKid(cert) {
  try { return JSON.parse(Buffer.from(String(cert).split('.')[0], 'base64url').toString('utf8')).kid || ''; } catch { return ''; }
}

async function ensureCloudCert({ force = false, rotated = false } = {}) {
  if (!cloud?.ready) return false;
  const identity = require('./identity');
  const { endpointIdFromSecret } = require('./keys');
  const endpointId = endpointIdFromSecret(identity.loadOrCreateDeviceSecret(meshDir()));
  const cur = readConfig() || {};
  const claims = certClaims(cur.cert);
  // 换了账号：证书上还是旧用户时要重领，旧账号的设备网络不再认这台
  const userId = tokenUserId(cloud.token);
  if (!force && !needsCert(claims, { userId, deviceId: cloud.deviceId, endpointId })) return false;
  const name = selfName();
  let r;
  try {
    r = await cloud.requestCert({ endpointId, name });
  } catch (e) {
    // 这把密钥已经作废（设备删过，或同一设备号换过密钥）。换一把再领，只试一次
    if (!rotated && e.status === 403 && /已经吊销/.test(String(e.message || ''))) {
      logLine('[mesh] 这把设备密钥已被吊销，换一把重新入网');
      identity.rotateDeviceSecret(meshDir());
      return ensureCloudCert({ force: true, rotated: true });
    }
    // 设备还没登记到这个账号：先注册再领。原 id 属于别的账号时，改用云端发的新 id
    if (e.status !== 404 || !/没有注册|不属于这个账号/.test(String(e.message || ''))) throw e;
    const row = await cloud.registerDevice({ name, platform: reportedPlatform() });
    const id = String(row?.id || '').trim();
    if (id && id !== cloud.deviceId) {
      cloud.deviceId = id;
      try { require('../../shared/device-id').writeDeviceId(id, 'desktop'); } catch { /* 写不了就先用这次的 id 领证书 */ }
    }
    r = await cloud.requestCert({ endpointId, name });
  }
  const switchedUser = !!claims && String(claims.sub) !== String(r.user_id);
  // 证书签给的是已有设备号时，本机跟着改，不要留着这次临时生成的新号
  const issuedId = String(certClaims(r.cert)?.device_id || '').trim();
  if (issuedId && issuedId !== cloud.deviceId) {
    cloud.deviceId = issuedId;
    try { require('../../shared/device-id').writeDeviceId(issuedId, 'desktop'); } catch { /* 写不了就先用证书里的号 */ }
  }
  const next = {
    ...cur,
    cloud: true,
    cert: r.cert,
    user_id: String(r.user_id),
    issuer_keys: r.issuer_keys || [],
    relay_urls: (r.relay_urls && r.relay_urls.length) ? r.relay_urls : (cur.relay_urls || []),
  };
  delete next.relay_token;
  // 云端地址簿取代手写的对端；局域网发现照常
  if (switchedUser) next.peers = [];
  writeConfig(next);
  logLine(`[mesh] 已领到设备证书（${new Date(r.expires_at * 1000).toLocaleDateString()} 到期）`);
  // 换了密钥后，正在跑的节点还握着旧钥匙，证书对不上，必须停掉再用新钥匙起来
  const issuedEp = String(certClaims(r.cert)?.endpoint_id || '');
  const keyChanged = !!(node?.key?.endpointId && issuedEp && node.key.endpointId !== issuedEp);
  // 并到已有设备号时，正在跑的节点还记着旧号，要停掉再用新证书起来
  const idChanged = !!(node?.deviceId && issuedId && node.deviceId !== issuedId);
  if (node && (switchedUser || keyChanged || idChanged)) {
    await stop();
    await startFromConfig({});
    startCloudSync();
  } else if (node) {
    node.updateCert(r.cert, r.issuer_keys);
  }
  return true;
}

const PLACEHOLDER_NAMES = new Set(['cli', '桌面设备', 'cli 设备']);

/** 没有电脑名。网页写成「CLI :11430」，命令行网关会再套成「CLI · CLI :11430」。和云端 is_nameless_cli_device 同一规则，只给没有地址簿接口的老服务端用。 */
function isNamelessCli(name) {
  const raw = String(name || '').trim();
  if (/^cli\s*:\s*\d+$/i.test(raw)) return true;
  const base = raw.replace(/\s·\sCLI\s:\d+$/i, '').replace(/\.local$/i, '').trim();
  return /^cli$/i.test(base);
}

/** 地址簿保留最近这么久离线的登记设备 */
const ADDRESS_BOOK_MS = 7 * 24 * 60 * 60 * 1000;

/** 在线，或最后出现在 7 天内。老数据没带时间时先留着，避免老服务端把名单列空 */
function seenWithinBook(device, now = Date.now()) {
  if (!device) return false;
  const hasOnline = Object.prototype.hasOwnProperty.call(device, 'online') && device.online !== null && device.online !== '';
  const raw = device.last_seen || device.last_heartbeat || '';
  if (!hasOnline && !raw) return true;
  if (device.online === 1 || device.online === true || device.online === '1') return true;
  const text = String(raw).trim();
  const ms = Date.parse(text.includes('T') ? text : `${text.replace(' ', 'T')}Z`);
  return Number.isFinite(ms) && now - ms <= ADDRESS_BOOK_MS;
}

function normDeviceName(name) {
  return String(name || '').replace(/\s·\sCLI\s:\d+$/i, '').replace(/\.local$/i, '').trim().toLowerCase();
}

/** darwin / macOS 是 macos。Linux 只留架构，和云端的设备标识同一套。 */
function platformFamily(platform) {
  const p = String(platform || '').trim().toLowerCase();
  if (!p) return '';
  if (p === 'darwin' || p === 'macintel' || p === 'macppc' || p.startsWith('macos') || p.startsWith('darwin')) return 'macos';
  if (p === 'win32' || p.startsWith('windows')) return 'windows';
  if (p.startsWith('linux')) {
    const arch = (p.split('·').pop() || '').trim();
    return arch && arch !== p ? `linux:${arch}` : 'linux';
  }
  return p;
}

/**
 * 老服务端没有地址簿接口时，在本地按云端同一套规则拼一份：这个账号的设备，当前这台也算，
 * 没有电脑名的 CLI 不算，离线超过 7 天的不算。一台电脑一行。
 * 有云端地址簿时不用这个。
 */
function buildAddressBook(accountDevices, peers, { now } = {}) {
  const rows = [];
  const byId = new Map();

  /** 同名，且系统相同或有一边没报系统。占位名只认设备号。 */
  function sameComputer(name, platform, deviceId, otherName, otherPlatform, otherId) {
    const n = normDeviceName(name);
    const other = normDeviceName(otherName);
    if (!n || !other || PLACEHOLDER_NAMES.has(n) || PLACEHOLDER_NAMES.has(other)) {
      return String(deviceId || '') === String(otherId || '');
    }
    if (n !== other) return false;
    const a = platformFamily(platform);
    const b = platformFamily(otherPlatform);
    return !a || !b || a === b;
  }

  function attach(name, deviceId, platform, online) {
    const id = String(deviceId || '');
    const n = normDeviceName(name);
    const fam = platformFamily(platform);
    if (!id || isNamelessCli(name)) return;
    if (byId.has(id)) return;
    // 同名且系统是一类（或一边没报）就并进已有的一行，不管谁先出现
    let row = null;
    if (n && !PLACEHOLDER_NAMES.has(n)) {
      const named = rows.filter((r) => normDeviceName(r.name) === n);
      const families = new Set(named.map((r) => r.family).filter(Boolean));
      if (!fam) {
        if (named.length && families.size <= 1) row = named[0];
      } else if (!families.size || (families.size === 1 && families.has(fam))) {
        row = named.find((r) => !r.family || r.family === fam) || null;
      }
    }
    if (!row) {
      row = { family: fam, name: String(name || '').trim(), device_id: id, online: !!online };
      rows.push(row);
    } else {
      const hadFamily = !!row.family;
      if (fam) row.family = fam;
      // 原来没报系统、这条报了：用这条的设备号。只有新的在线、旧的不在线时也换过去
      if ((fam && !hadFamily) || (online && !row.online)) {
        row.device_id = id;
        row.online = row.online || !!online;
        if (name) row.name = String(name).trim();
      }
    }
    byId.set(id, row);
  }

  const account = accountDevices || [];
  // 7 天内离线的仍算登记设备。更久没出现的、没有电脑名的，不进这份名单
  const listed = (d) => d && !isNamelessCli(d.name) && seenWithinBook(d, now);
  for (const d of account) {
    if (!listed(d)) continue;
    attach(d.name, d.id || d.device_id, d.platform, d.online);
  }
  for (const p of peers || []) {
    // 账号名单已经有了：别的账号的设备即使还在 mesh 里，也不算进这本地址簿。
    // 只把同一台电脑的另一个设备号并进已有的一行。超过 7 天的登记不拿来认。
    if (account.length) {
      const id = String(p.device_id || '');
      const mine = account.some((d) => listed(d) && (String(d.id || d.device_id || '') === id
        || sameComputer(p.name, p.platform, id, d.name, d.platform, d.id || d.device_id)));
      if (!mine) continue;
    }
    attach(p.name, p.device_id, p.platform, p.online);
  }
  return rows.map((r) => ({ name: r.name, device_id: r.device_id }));
}

/** 云端地址簿原样给界面。谁在名单里（含当前设备、不含别的账号）由云端决定，端上不再滤。 */
function displayAddressBook(rows) {
  const book = [];
  const seen = new Set();
  for (const d of rows || []) {
    const id = String(d?.device_id || '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    book.push({ name: String(d.name || '').trim() || id, device_id: id });
  }
  return book;
}

/** 入网的去拨。book 为 false，或云端地址簿已经可用时，不在本地另拼一份名单。account 为 null 表示名单没拿到，别把已有的簿清掉 */
function adoptPeers(peers, account, selfEndpoint, opts = {}) {
  const selfEp = selfEndpoint || '';
  for (const p of peers || []) {
    // 云端地址簿是这份名单的权威。换了账号的设备还在 mesh 对等列表里，也不去拨、不当中继。
    if (!inCloudBook(p.device_id)) continue;
    rememberAddrs([p.device_id, p.endpoint_id], p.direct_addrs || []);
    if (!node || !p.endpoint_id || p.endpoint_id === selfEp) continue;
    node.ensurePeer({ endpoint_id: p.endpoint_id, device_id: p.device_id, relay_url: p.relay_url, direct_addrs: p.direct_addrs || [], name: p.name }, 'cloud');
  }
  if (opts.book === false || cloudBookLive) {
    if (cloudBookLive) applyBookGate();
    return;
  }
  if (account == null) {
    if ((cloudState.addressBook || []).length) return;
    account = [];
  }
  const book = buildAddressBook(account, peers);
  cloudState.addressBook = book;
  cloudState.peers = book.length;
}

let cloudSyncing = false;
// 云端地址簿接口可用。这时不再用账号设备在本地拼名单。
let cloudBookLive = false;
// 老服务端没有地址簿接口。这时才按账号设备画，不能一直等。
let cloudBookAbsent = false;

/** 连接图能不能画。登录并且开了设备网络时，先等地址簿；没登录，或服务端没有这个接口，就不用等。 */
function addressBookReady() {
  if (!cloud?.ready || !readConfig()?.enabled) return true;
  return cloudBookLive || cloudBookAbsent;
}

function applyBookGate() {
  if (!node || typeof node.setAddressBook !== 'function') return;
  if (!cloudBookLive) node.setAddressBook(null);
  else node.setAddressBook((cloudState.addressBook || []).map((d) => d.device_id));
}

function inCloudBook(deviceId) {
  if (!cloudBookLive) return true;
  return (cloudState.addressBook || []).some((d) => String(d.device_id) === String(deviceId || ''));
}

function applyCloudBook(rows) {
  const selfId = cloud?.deviceId || node?.deviceId;
  const book = displayAddressBook(rows);
  cloudState.addressBook = book;
  cloudState.peers = book.length;
  applyBookGate();
  if (!node) return;
  const selfEp = node.addrInfo?.().endpoint_id || '';
  for (const d of rows || []) {
    if (!d?.endpoint_id || d.endpoint_id === selfEp) continue;
    // 不拨自己。名单里还有谁，云端已经定好了。
    if (String(d.device_id || '') === String(selfId || '')) continue;
    rememberAddrs([d.device_id, d.endpoint_id], d.direct_addrs || []);
    node.ensurePeer({
      endpoint_id: d.endpoint_id, device_id: d.device_id, relay_url: d.relay_url,
      direct_addrs: d.direct_addrs || [], name: d.name,
    }, 'cloud');
  }
}

/** 拉云端地址簿。老服务端没有这个接口时返回 false，调用方再用账号设备拼一份。 */
async function syncAddressBook() {
  const current = cloud;
  if (!current?.ready) return false;
  try {
    const rows = await current.addressBook();
    // 请求发出去之后换了账号：这页名单是上一份的，丢掉
    if (cloud !== current) return cloudBookLive;
    // 名单以云端地址簿为准。属于谁、要不要带上当前设备，都在云端定，这里不再用账号设备滤一遍。
    cloudBookLive = true;
    cloudBookAbsent = false;
    applyCloudBook(rows);
    return true;
  } catch (e) {
    if (cloud !== current) return cloudBookLive;
    if (e.status === 404) {
      cloudBookLive = false;
      cloudBookAbsent = true;
      applyBookGate();
      return false;
    }
    logLine(`[mesh] 拉地址簿失败：${e.message}`);
    return cloudBookLive;
  }
}

/** 本机登记进云端地址簿。刷新清空之后，别的设备要能看见这台。 */
async function registerSelfInBook() {
  if (!cloud?.ready || !node) return;
  const a = node.addrInfo();
  await cloud.registerAddress({
    deviceId: cloud.deviceId || node.deviceId,
    name: selfName(),
    platform: reportedPlatform(),
    endpointId: a.endpoint_id,
    relayUrl: a.relay_url,
    directAddrs: a.direct_addrs || [],
  });
}

/** 大约每 30 分钟：续证书、拉地址簿、再报地址。报地址要等云端回拨，不挡「已同步」 */
async function cloudSync() {
  if (!node || !cloud?.ready) return;
  if (cloudSyncing && cloudSyncing.node === node && cloudSyncing.cloud === cloud) return;
  // 每轮绑定发起时的节点和登录连接。异步等待期间可能已退出、换号或重建节点。
  const sync = { node, cloud };
  const isCurrent = () => node === sync.node && cloud === sync.cloud;
  cloudSyncing = sync;
  try {
    await ensureCloudCert();
    if (!isCurrent()) return;
    const a = node.addrInfo();
    const errors = [];
    // 按密钥吊销：同一台设备重装后换了密钥，旧密钥作废，新的照常
    try {
      const { revoked, issuerKeys } = await sync.cloud.revocationsAndKeys();
      if (!isCurrent()) return;
      node.setRevoked(revoked.map((r) => r.endpoint_id));
      // 服务端换了签发钥匙：本机证书不是现在这几把签的，马上重领、重连（不然中继和别的设备都不认）
      if (issuerKeys && issuerKeys.length && !issuerKeys.some((k) => k.kid === certKid(node.opts.cert))) {
        logLine('[mesh] 云端换了签发钥匙，重新领设备证书');
        await ensureCloudCert({ force: true });
        if (!isCurrent()) return;
        if (cloudSyncing === sync) cloudSyncing = false;
        await stop();
        await startFromConfig({});
        return;
      }
    } catch (e) { if (!isCurrent()) return; errors.push(`吊销列表：${e.message}`); }
    if (!isCurrent()) return;
    // 地址簿和在线设备一起拉。拉完就标已同步，界面不用等后面的回拨
    const peersP = sync.cloud.peers().then((list) => list || []).catch((e) => { errors.push(`在线设备：${e.message}`); return []; });
    const [peers, pulled] = await Promise.all([peersP, syncAddressBook()]);
    if (!isCurrent()) return;
    adoptPeers(peers, null, a.endpoint_id, { book: false });
    // 地址簿以云端登记为准。老服务端没有这个接口时，才用账号设备在本地拼一份
    if (!pulled) {
      let account = null;
      try { account = await sync.cloud.accountDevices(); } catch (e) { errors.push(`设备列表：${e.message}`); }
      if (!isCurrent()) return;
      adoptPeers(peers, account, a.endpoint_id);
    }
    Object.assign(cloudState, { lastSync: Date.now(), error: errors.join('；') });
    if (errors.length) logLine(`[mesh] 和云端同步有一步失败：${errors.join('；')}`);
    try { require('../agent-worker').refreshMeshHireCap(); } catch { /* 没开出租 */ }
    // 云端回拨验证：从外面真的连得到的地址，才能自动当中继。慢也不改上面的已同步
    try {
      let pub = await sync.cloud.publishAddress({ endpointId: a.endpoint_id, relayUrl: a.relay_url, directAddrs: a.direct_addrs });
      if (!isCurrent()) return;
      node.setVerified(pub?.verified || [], pub?.observed_ip || '');
      // 容器网卡上没有公网地址：云端看到的出口 IP 补进地址簿后再报一次，这一轮就能回拨验证、当中继
      const again = node.addrInfo();
      const known = new Set(a.direct_addrs || []);
      if ((again.direct_addrs || []).some((x) => !known.has(x))) {
        pub = await sync.cloud.publishAddress({ endpointId: again.endpoint_id, relayUrl: again.relay_url, directAddrs: again.direct_addrs });
        if (!isCurrent()) return;
        node.setVerified(pub?.verified || [], pub?.observed_ip || '');
      }
      const reached = reachedPublicIp && node.port ? [`${reachedPublicIp}:${node.port}`] : [];
      rememberAddrs([node.deviceId, a.endpoint_id], [...reached, node.observedIp, ...(node.verifiedAddrs || []), ...(node.addrInfo().direct_addrs || [])]);
    } catch (e) { if (isCurrent()) logLine(`[mesh] 报地址：${e.message}`); }
  } catch (e) {
    if (!isCurrent()) return;
    cloudState.error = e.message;
    logLine(`[mesh] 和云端同步失败：${e.message}`);
  } finally {
    if (cloudSyncing === sync) cloudSyncing = false;
  }
}

function scheduleStartRetry() {
  if (startRetryTimer) return;
  const ms = Number(readConfig()?.cloud_sync_ms);
  startRetryTimer = setTimeout(async () => {
    startRetryTimer = null;
    if (!cloudBookLive && !cloudBookAbsent && cloud?.ready) await syncAddressBook().catch(() => {});
    if (!node && cloud?.ready) {
      await startFromConfig({});
      if (node) { stopCloudSync(); startCloudSync(); }
    }
  }, Number.isFinite(ms) && ms >= 1000 ? ms : 15000);
  startRetryTimer.unref?.();
}

// ── 雇佣走设备通道 ─────────────────────────────────────────────────────────

/** 本机能不能接设备通道来的雇佣：设备网络开着、连着官方中继、登录了 */
function canServeHires() {
  return !!(node && node.official && !node.official.closed && cloud?.ready);
}

/**
 * 出租方：本机网关收到的请求是不是雇来的（经雇佣连接转进来、带着本机发给某张票的凭证）。
 * 只认本进程转进来的：外面的请求拿不到设备网络 Key，雇佣方发来的 x-tb-hire 在隧道里就被去掉了。
 * @returns {{ claims: object, hirerName: string } | null}
 */
function hireGrant(headers = {}) {
  const key = String(headers['x-tb-hire'] || '');
  if (!key || !node || !isMeshRequest(headers)) return null;
  return node.hire.grantFor(key);
}

/** 出租方：雇来的一单做完，先找云端结算（设备密钥签名）。云端说已取消、已到期就不交结果 */
async function settleHire(claims, status, durationMs) {
  if (!node || !cloud?.ready) return null;
  const { sign } = require('./keys');
  const sig = sign(node.key.privateKey, `tb-hire-settle|${claims.tid}|${status}`);
  return cloud.settleHire(claims.tid, { status, sig, durationMs });
}

const HIRE_POLL_MS = 1000;

/**
 * 雇佣方：领票 → 凭票连上出租方设备 → 和调自己的设备一样，用同一套接口派活、查进度、拉成品。
 * 出租方没开设备网络、旧客户端、连不上时抛 code=mesh_unavailable（已退款），调用方照旧走云端转发。
 */
async function hireViaMesh({ assistantId, prompt, owner, workerId, timeoutMs, images, files, sessionKey, onProgress } = {}) {
  const unavailable = (msg) => Object.assign(new Error(msg), { code: 'mesh_unavailable' });
  if (!node || !cloud?.ready) throw unavailable('设备网络没开');
  if (!node.official) await node._ensureOfficial();
  if (!node.official) throw unavailable('连不上官方中继');
  let t;
  try {
    t = await cloud.hireTicket({ assistantId, owner, workerId, timeoutMs, sessionKey, proto: 'http' });
  } catch (e) {
    if (e.code === 'mesh_unavailable') throw unavailable(e.message);
    throw e;
  }
  const tid = String(t.task_id);
  const refund = async () => { try { await cloud.cancelHire(tid); } catch { /* 到期也会退 */ } };
  let conn;
  try {
    conn = await node.hire.connect(t.ticket);
  } catch (e) {
    await refund();
    if (e.code === 'unreachable') throw unavailable(e.message);
    throw e;
  }
  const proxy = (r) => node.hire.proxy(conn.key, r);
  const call = async (method, p, body) => {
    const resp = await proxy({
      method, path: p, headers: { 'content-type': 'application/json' }, body: body ? Buffer.from(JSON.stringify(body)) : undefined,
    });
    const text = (await tunnel.readAll(resp)).toString('utf8');
    let obj = null;
    try { obj = JSON.parse(text); } catch { /* 下面报错 */ }
    if (!obj || resp.status >= 400) {
      throw Object.assign(new Error(obj?.error?.message || text.slice(0, 200) || `HTTP ${resp.status}`), { status: resp.status });
    }
    return obj;
  };
  const one = `/v1/agent/responses/${encodeURIComponent(tid)}`;
  let obj;
  try {
    obj = await call('POST', '/v1/agent/responses', { input: prompt, background: true, metadata: { images: images || null, files: files || null } });
  } catch (e) {
    // 出租方一个字都没回就失败：退款，交给调用方走老路
    await refund();
    if (e.code === 'unreachable' || !e.status) throw unavailable(e.message);
    throw e;
  }
  logLine(`[mesh] 雇佣 ${tid} 已交给出租方设备（${assistantId}）`);
  const deadline = Number(t.expires_at) * 1000 || (Date.now() + (timeoutMs || 620000));
  let lastParts = '';
  let errors = 0;
  const report = (o) => {
    const parts = o?.metadata?.parts;
    const sig = JSON.stringify(parts || []);
    if (!parts || sig === lastParts) return;
    lastParts = sig;
    try { onProgress?.({ type: 'agent_task_progress', task_id: tid, parts }); } catch { /* 回调出错不影响任务 */ }
  };
  report(obj);
  while (['queued', 'in_progress', 'pending'].includes(obj.status)) {
    if (Date.now() > deadline) {
      try { await call('POST', `${one}/cancel`); } catch { /* 对方不在也要退款 */ }
      await refund();
      throw Object.assign(new Error('出租方没有在时限内交回结果'), { code: 'timeout' });
    }
    await new Promise((r) => setTimeout(r, HIRE_POLL_MS));
    try {
      obj = await call('GET', one);
      errors = 0;
    } catch (e) {
      // 偶尔断一下：重连再查。一直连不上就放弃，出租方没结算的话云端到期退款
      errors += 1;
      if (errors >= 10) throw e;
      try { conn = await node.hire.connect(t.ticket); } catch { /* 下一轮再试 */ }
      continue;
    }
    report(obj);
  }
  // 成品：和本人设备一样凭清单拉，校验 sha256；雇佣只经官方中继，单个按中继上限
  const outputsMod = require('../task-outputs');
  const meshFiles = require('./files');
  const meta = obj.metadata || {};
  const artifacts = [];
  const missing = Array.isArray(meta.missing_files) ? meta.missing_files.map(String) : [];
  const dest = meshFiles.inboxDir(`hire-${tid}`);
  for (const entry of Array.isArray(meta.mesh_files) ? meta.mesh_files : []) {
    try {
      const got = await meshFiles.pull({ proxy: (_id, r) => proxy(r), deviceId: conn.key, entry, destDir: dest, viaOfficialRelay: true });
      artifacts.push(outputsMod.trustLocalArtifact({
        name: path.basename(got.path), mime: entry.mime || meshFiles.mimeOf(got.path), size: got.size, sha256: entry.sha256, path: got.path,
      }));
    } catch (e) {
      logLine(`[mesh] 雇佣 ${tid} 的成品没拉到：${e.message}`);
      missing.push(String(entry?.name || 'file'));
    }
  }
  const output = require('../agent-executor').meshOutputText(obj);
  return {
    ok: obj.status === 'completed',
    task_id: tid,
    status: obj.status,
    output,
    error: obj.error?.message || undefined,
    usage: obj.usage || {},
    credits_charged: obj.status === 'completed' ? t.credits_charged : 0,
    call_context: t.call_context,
    ...(artifacts.length ? { artifacts } : {}),
    ...(missing.length ? { missing_artifacts: missing } : {}),
    via: 'mesh',
  };
}

/** 本机网卡地址变了：马上报给云端，不等半小时一轮的同步 */
async function publishOwnAddress() {
  if (!node || !cloud?.ready || cloudSyncing) return;
  try {
    const a = node.addrInfo();
    const pub = await cloud.publishAddress({ endpointId: a.endpoint_id, relayUrl: a.relay_url, directAddrs: a.direct_addrs });
    node.setVerified(pub?.verified || [], pub?.observed_ip || '');
    logLine(`[mesh] 本机地址变了，已重新上报（${(a.direct_addrs || []).slice(0, 4).join(', ')}）`);
  } catch (e) {
    logLine(`[mesh] 本机地址上报失败：${e.message}`);
  }
}

/** 本地先拿掉一台，不等下一轮同步。用户刚删掉登记时用 */
function dropFromBook(deviceId) {
  const id = String(deviceId || '');
  if (!id) return;
  cloudState.addressBook = (cloudState.addressBook || []).filter((d) => String(d.device_id) !== id);
  cloudState.peers = cloudState.addressBook.length;
  applyBookGate();
}

/** 重新拉云端地址簿。dropId 时先从本地名单拿掉，拉失败也先不显示这台 */
async function reloadAddressBook(dropId) {
  if (dropId) dropFromBook(dropId);
  try { await syncAddressBook(); } catch { /* 本地已经先拿掉，下一轮再拉 */ }
  return getSelfSettings();
}

/** 地址簿清空。记住的云端地址也丢掉，已经连上的不拆。 */
function clearAddressBook() {
  cloudState.addressBook = [];
  cloudState.peers = 0;
  addrBook.clear();
  if (node && typeof node.forgetCloudAddrs === 'function') node.forgetCloudAddrs();
}

let peerBookAt = 0;
/** 连不上时拉一次地址簿，换掉对方已经不用的地址。20 秒内不重复打云端。force 时不等，手动刷新要用。 */
async function refreshPeerBook({ force = false } = {}) {
  if (!node || !cloud?.ready) return;
  const now = Date.now();
  if (!force && now - peerBookAt < 20000) return;
  peerBookAt = now;
  try {
    const peers = await cloud.peers();
    const ep = node.addrInfo().endpoint_id;
    adoptPeers(peers, null, ep, { book: false });
    const pulled = await syncAddressBook();
    if (!pulled) {
      let account = null;
      try { account = await cloud.accountDevices(); } catch { /* 老服务端没有云端地址簿时，用账号设备拼一份 */ }
      adoptPeers(peers, account, ep);
    }
  } catch (e) {
    logLine(`[mesh] 刷新地址簿失败：${e.message}`);
  }
}

let reconnecting = null;
/** 换一把设备密钥，用原来的设备号重新领证书。 */
async function resetMesh() {
  if (!cloud?.ready) throw Object.assign(new Error('还没登录'), { status: 401 });
  const identity = require('./identity');
  identity.rotateDeviceSecret(meshDir());
  const cur = readConfig() || {};
  delete cur.cert;
  writeConfig(cur);
  logLine('[mesh] 已重置设备密钥，重新入网');
  if (node) await stop();
  await startFromConfig({});
  if (node) startCloudSync();
  return getSelfSettings();
}

/** 云端删掉同一台电脑的重复设备号。本机如果被并走，改用留下的号再领一次证书。 */
async function cleanupDevices() {
  if (!cloud?.ready) throw Object.assign(new Error('还没登录'), { status: 401 });
  const r = await cloud.cleanup({ deviceId: cloud.deviceId });
  const id = String(r?.device_id || '').trim();
  if (id && id !== cloud.deviceId) {
    cloud.deviceId = id;
    try { require('../../shared/device-id').writeDeviceId(id, 'desktop'); } catch { /* 写不了就先用这次的号 */ }
    logLine(`[mesh] 清理后改用设备号 ${id}`);
    await ensureCloudCert({ force: true });
  }
  try {
    const peers = await cloud.peers();
    const ep = node?.addrInfo()?.endpoint_id;
    adoptPeers(peers, null, ep, { book: false });
    const pulled = await syncAddressBook();
    if (!pulled) {
      const account = await cloud.accountDevices();
      adoptPeers(peers, account, ep);
    }
  } catch { /* 名单下次同步再拉 */ }
  return { ...(await getSelfSettings()), removed: Array.isArray(r?.removed) ? r.removed : [] };
}

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

/** 普通刷新只重新登记和拉取地址，保留已连接设备及云端地址簿。 */
async function reconnectNow(why = '手动刷新') {
  if (!node) return { ok: false, error: '设备网络没开' };
  if (reconnecting) return reconnecting;
  const manual = why === '重置地址簿';
  reconnecting = (async () => {
    let cloudBook = false;
    if (manual) {
      logLine('[mesh] 手动刷新：清空云端地址簿，等设备重新登记');
      clearAddressBook();
      if (cloud?.ready) {
        try {
          await cloud.resetAddressBook();
          cloudBook = true;
          cloudBookLive = true;
          cloudBookAbsent = false;
        } catch (e) {
          cloudBookLive = false;
          if (e.status === 404) cloudBookAbsent = true;
          else logLine(`[mesh] 清空云端地址簿失败：${e.message}`);
        }
      }
    } else {
      logLine(`[mesh] ${why}，重新连接还没握上手的设备`);
    }
    await publishOwnAddress();
    if (manual && cloudBook) {
      try { await registerSelfInBook(); } catch (e) { logLine(`[mesh] 登记本机地址失败：${e.message}`); }
    }
    // 别的设备大约每分钟心跳一次，心跳时把自己登记回来。只等到一轮。
    const deadline = Date.now() + (manual ? (cloudBook ? 70000 : 12000) : 0);
    let book = cloudState.addressBook || [];
    do {
      await refreshPeerBook({ force: true });
      book = cloudState.addressBook || [];
      if (!manual || book.length || Date.now() >= deadline) break;
      await sleep(cloudBook ? 3000 : 1500);
    } while (Date.now() < deadline);
    const redialed = node ? node.reconnectStuck() : 0;
    return { ok: true, redialed, peers: book.length };
  })().finally(() => { reconnecting = null; });
  return reconnecting;
}

function startCloudSync() {
  if (cloudTimer || !cloud?.ready) return;
  cloudSync();
  const ms = Number(readConfig()?.cloud_sync_ms);
  cloudTimer = setInterval(cloudSync, Number.isFinite(ms) && ms >= 1000 ? ms : CLOUD_SYNC_MS);
  cloudTimer.unref?.();
  // 地址簿以云端为准。设备心跳大约每分钟登记一次，这里跟着拉，不额外加重服务端。
  if (!bookTimer) {
    bookTimer = setInterval(() => { syncAddressBook().catch(() => {}); }, 60 * 1000);
    bookTimer.unref?.();
  }
}

function stopCloudSync() {
  if (cloudTimer) clearInterval(cloudTimer);
  cloudTimer = null;
  if (bookTimer) clearInterval(bookTimer);
  bookTimer = null;
}

/**
 * 登录状态变了：{ serverUrl, token, deviceId }，退出登录传 null。
 * 登录后自动领证书、入网；退出登录时证书来自云端的节点一起停（手写配置的开发节点不动）。
 */
async function setCloud(ctx) {
  require('../../shared/pro-relay').setCloud(ctx);
  if (!ctx || !ctx.token || !ctx.serverUrl || !ctx.deviceId) {
    const had = !!cloud;
    cloud = null;
    cloudBookLive = false;
    cloudBookAbsent = false;
    cloudState.addressBook = [];
    cloudState.peers = 0;
    cloudState.lastSync = 0;
    if (startRetryTimer) { clearTimeout(startRetryTimer); startRetryTimer = null; }
    if (node) node.opts.cloud = false;
    stopCloudSync();
    if (had && node && readConfig()?.cloud) {
      logLine('[mesh] 已退出登录，设备网络停止');
      await stop();
    }
    return;
  }
  if (cloud && cloud.token === ctx.token && cloud.deviceId === ctx.deviceId && cloud.serverUrl === String(ctx.serverUrl).replace(/\/+$/, '')) return;
  // 换了账号：上一份地址簿作废，图先别画，等这一份拉到
  cloudBookLive = false;
  cloudBookAbsent = false;
  cloudState.addressBook = [];
  cloudState.peers = 0;
  cloudState.lastSync = 0;
  if (node && typeof node.setAddressBook === 'function') node.setAddressBook(null);
  cloud = new MeshCloud(ctx);
  // 没加入个人设备网络：这台不留在账号里，也不拉地址簿、不入网。
  if (!readConfig()?.enabled) {
    await leaveUserDevice();
    return;
  }
  // 地址簿不等节点和官方中继。图要先看到这份名单再画。
  syncAddressBook().catch(() => {});
  if (node) node.opts.cloud = true;
  if (!node) await startFromConfig({});
  if (node) { stopCloudSync(); startCloudSync(); }
}

async function startFromConfig({ gatewayPort, publicListen, log } = {}) {
  // 先同步应用保存的参数
  if (gatewayPort) saved.gatewayPort = gatewayPort;
  if (typeof publicListen === 'boolean') saved.publicListen = publicListen;
  if (log) saved.log = log;
  
  // 启动锁：所有调用都排队，确保串行执行
  let release;
  const prev = startChain;
  startChain = new Promise((r) => { release = r; });
  await prev;
  
  try {
    // 已经有运行中的 node，直接返回
    if (node) return node;
    
    // 网关还没起来：等它起来时再来
    if (!saved.gatewayPort) return null;
    cfg = readConfig();
    if (!cfg || !cfg.enabled) return null;
    
    if (cloud?.ready) {
      try {
        await ensureCloudCert();
      } catch (e) {
        cloudState.error = e.message;
        logLine(`[mesh] 领设备证书失败：${e.message}`);
      }
      cfg = readConfig();
    }
    if (!cfg.cert) {
      if (!cloudState.error) cloudState.error = '还没有设备证书：登录后自动领取';
      logLine(`[mesh] ${cloudState.error}`);
      if (cloud?.ready) scheduleStartRetry();
      return null;
    }
    
    // 如果已有 node（例如重建场景），先停止旧实例
    if (node) {
      logLine('[mesh] 检测到已有节点，停止旧实例');
      await stop();
    }
    
    const runtime = meshRuntimeOpts(cfg, saved.gatewayPort, saved.publicListen);
    const manualAddr = publicAddrOf(cfg, runtime.port);
    publicAddrManual = !!manualAddr;
    const { MeshNode } = require('./node');
    const isDesktop = isDesktopApp();
    node = new MeshNode({
      dir: meshDir(),
      userId: cfg.user_id,
      cert: cfg.cert,
      issuerKeys: cfg.issuer_keys || [],
      peers: cfg.peers || [],
      revoked: cfg.revoked || [],
      relayUrls: cfg.relay_urls || [],
      // 挂在网关已有端口上，不另开。publicListen 为假时不把这个端口报给别人（网关只绑在本机）
      listen: runtime.listen === 'shared' ? '0.0.0.0' : runtime.listen,
      port: runtime.port,
      shareHttp: runtime.shareHttp,
      publicListen: runtime.publicListen,
      publicAddr: manualAddr || (reachedPublicIp && runtime.port ? `${reachedPublicIp}:${runtime.port}` : undefined),
      relay: { mode: cfg.relay_mode || 'auto', pref: cfg.relay_pref || 'auto', prefAt: Number(cfg.relay_pref_at) || 0 },
      cloud: !!cloud?.ready,
      relayDumpFile: cfg.relay_dump || undefined,
      gatewayPort: saved.gatewayPort,
      describeSelf,
      presenceMs: cfg.presence_ms || 5000,
      lanDiscovery: runtime.lanDiscovery,
      lanPort: cfg.lan_port,
      log: logLine,
      isDesktop,
      // 先入网再同步。官方中继最多等 12 秒，地址簿不能排在它后面
      deferRelay: true,
    });
    try {
      await node.start();
      cloudState.error = '';
    } catch (e) {
      logLine(`[mesh] 启动失败：${e.message}`);
      cloudState.error = e.message;
      try { await node?.stop(); } catch { /* 没开起来 */ }
      node = null;
      if (cloud?.ready) scheduleStartRetry();
      return null;
    }
    // 接着跟上次没做完的远端任务
    try { require('../agent-executor').resumeMeshTasks(); } catch { /* 执行器没就绪 */ }
    // 某台设备重新上线：它身上没做完的、标过失联的任务再查一次
    node.on('peer', ({ device_id: id }) => {
      try { require('../agent-executor').resumeMeshTasks(id); } catch { /* 执行器没就绪 */ }
    });
    node.on('addrs', () => { publishOwnAddress().catch(() => {}); });
    node.on('need-peers', () => { refreshPeerBook().catch(() => {}); });
    node.on('stuck', () => { reconnectNow('长时间连不上').catch(() => {}); });
    if (cloud?.ready) startCloudSync();
    // 连上官方中继后，出租时告诉云端「本机能接设备通道的雇佣」
    const t = setTimeout(() => { try { require('../agent-worker').refreshMeshHireCap(); } catch { /* 没开出租 */ } }, 3000);
    t.unref?.();
    return node;
  } finally {
    // 释放锁
    release();
  }
}

async function stop() {
  stopCloudSync();
  setTimeout(() => { try { require('../agent-worker').refreshMeshHireCap(); } catch { /* 没开出租 */ } }, 0).unref?.();
  const n = node;
  node = null;
  if (n) await n.stop();
}

// ── 网关用到的入口 ───────────────────────────────────────────────────────────

function isMeshKey(key) { return !!node && node.isMeshKey(key); }
function isMeshRequest(headers) { return !!node && node.isMeshRequest(headers || {}); }
function isHop(headers) { return !!(headers && headers['x-tb-mesh-hop']); }

/** /v1/devices */
/** 离线超过这么久的设备不再列出（重装、重建留下的旧记录）；它再上线会自动回来 */
const STALE_MS = 30 * 24 * 60 * 60 * 1000;

/** host:port 或 ws://host:port/mesh/ws 里的 IP */
function hostOf(addr) {
  let s = String(addr || '').replace(/^wss?:\/\//, '').replace(/\/.*$/, '');
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    return end > 1 ? s.slice(1, end) : '';
  }
  return s.replace(/:\d+$/, '');
}

// 云端地址簿：device_id / endpoint_id → 地址。经官方中继连上时直连地址不在通路上，卡片仍要显示
const addrBook = new Map();

function rememberAddrs(ids, addrs) {
  const list = [...new Set((addrs || []).map((a) => String(a || '').trim()).filter(Boolean))];
  if (!list.length) return;
  for (const id of ids) if (id) addrBook.set(String(id), list);
}

function bookedAddrs(d) {
  if (!d) return [];
  return [
    ...(d.device_id ? addrBook.get(String(d.device_id)) || [] : []),
    ...(d.endpoint_id ? addrBook.get(String(d.endpoint_id)) || [] : []),
  ];
}

/** 卡片上放一个 IP：公网优先，其次局域网 / Tailscale */
function pickIp(addrs) {
  const hosts = [];
  for (const a of addrs || []) {
    const h = hostOf(a);
    if (h && !hosts.includes(h)) hosts.push(h);
  }
  const pub = hosts.find((h) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h) && !/^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(h));
  if (pub) return pub;
  const lan = hosts.find((h) => /^(10\.|192\.168\.|100\.)/.test(h));
  return lan || hosts[0] || '';
}

function deviceIp(d) {
  if (!node || !d) return '';
  const known = [];
  try {
    for (const p of node.diagnose().peers || []) {
      if ((p.device_id && p.device_id === d.device_id) || (p.endpoint_id && p.endpoint_id === d.endpoint_id)) known.push(...(p.addrs || []));
    }
  } catch { /* 没有诊断 */ }
  // 本机：手动指定或别人实际访问的公网地址优先，云端看到的出口 IP 可能是反代
  const configured = hostOf(node.opts?.publicAddr);
  const prefer = d.self ? (publicAddrManual ? [configured] : [reachedPublicIp, configured]).filter(Boolean) : [];
  const viaDirect = !d.self && d.path?.kind === 'direct' ? [d.path.addr] : [];
  const selfAddrs = d.self
    ? [...prefer, ...(node.verifiedAddrs || []), ...(node.addrInfo().direct_addrs || []), node.observedIp]
    : [];
  // 对端自己报的地址比地址簿新：地址簿里可能还是上一次的出口 IP
  return pickIp([...prefer, ...viaDirect, ...(d.descriptor?.relay?.addrs || []), ...selfAddrs, ...bookedAddrs(d), ...known]);
}

/** 云端地址簿原样交出去。没拉到是 null，拉到了就是这份（含当前设备）。 */
function addressBookPayload() {
  if (!cloudBookLive) return { addressBook: null, addressBookDevices: null };
  const entries = [];
  for (const d of cloudState.addressBook || []) {
    const device_id = String(d?.device_id || '');
    if (!device_id) continue;
    entries.push({ device_id, name: String(d.name || '').trim() });
  }
  return { addressBook: entries.map((d) => d.device_id), addressBookDevices: entries };
}

function devicesView() {
  const bookPayload = addressBookPayload();
  // 开关开着但节点还没起来（Docker 里常见：入口绑失败、证书还在领）不能当成「没开设备网络」
  if (!node) {
    const on = !!(readConfig()?.enabled);
    return {
      enabled: on, ready: false, error: on ? (cloudState.error || '') : '', devices: [],
      addressBook: bookPayload.addressBook, addressBookDevices: bookPayload.addressBookDevices,
      addressBookReady: addressBookReady(),
    };
  }
  const now = Date.now();
  // 连不上的原因：每台试过哪些直连地址、结果如何，官方中继的情况（借鉴 agentmesh 失败时说清楚每条路）
  let diag;
  try { diag = node.diagnose(); } catch { /* 老节点没有诊断 */ }
  if (!Array.isArray(diag?.peers)) diag = { official: null, peers: [] };
  const diagOf = (d) => diag.peers.find((p) => (p.device_id && p.device_id === d.device_id) || (p.endpoint_id && p.endpoint_id === d.endpoint_id)) || null;
  const book = cloudBookLive ? new Set((cloudState.addressBook || []).map((d) => String(d.device_id))) : null;
  const listed = node.directory.list().filter((d) => {
    if (!(d.self || d.online || !d.lastSeen || now - d.lastSeen < STALE_MS)) return false;
    // 本机留在目录里，连接图左边要它的地址和通路。别的设备只留云端地址簿里的。
    if (book && !d.self && !book.has(String(d.device_id))) return false;
    return true;
  });
  const known = new Set(listed.map((d) => d.device_id));
  const knownEp = new Set(listed.map((d) => d.endpoint_id).filter(Boolean));
  return {
    enabled: true,
    ready: true,
    relay: node.relayInfo(),
    addressBook: bookPayload.addressBook,
    addressBookDevices: bookPayload.addressBookDevices,
    addressBookReady: addressBookReady(),
    official: diag.official ? { configured: diag.official.configured, connected: diag.official.connected } : null,
    // 地址簿里有、但从来没连上过的设备（还不在目录里）：给界面说明为什么没连上
    unreached: diag.peers
      .filter((p) => !(p.device_id && known.has(p.device_id)) && !(p.endpoint_id && knownEp.has(p.endpoint_id)))
      .map((p) => ({ name: p.name, device_id: p.device_id, waiting: p.waiting, relay_wait: !!p.relay_wait, attempts: p.attempts, on_official: !!(p.device_id && diag.official?.peers?.includes(p.device_id)) })),
    devices: listed.map((d) => ({
      device_id: d.device_id,
      name: d.name,
      aliases: d.descriptor?.aliases || [],
      label: deviceLabel(d),
      self: !!d.self,
      online: !!d.online,
      last_seen_sec_ago: d.self ? 0 : Math.round((now - (d.lastSeen || now)) / 1000),
      // 连接方式：self / direct（addr_kind：lan、tailscale、ipv6、public）/ relay（via：经哪个中继）
      connection: d.self ? 'self' : !d.online ? 'offline' : (d.path ? d.path.kind : 'unknown'),
      addr_kind: d.path?.addr_kind || null,
      // 卡片上显示的 IP：直连用正在走的地址，否则用地址簿里的；本机优先公网
      ip: deviceIp(d),
      via: d.path?.kind === 'relay' ? { kind: d.path.relay_kind, device_id: d.path.relay_device, label: d.path.via } : null,
      rtt_ms: d.path && Number.isFinite(d.path.rttMs) ? d.path.rttMs : null,
      // 这台在当中继：正在替哪些设备转发（界面标「中继 · N」）
      relay: relayView(d),
      ...(d.self || (d.online && d.path) ? {} : (() => {
        const p = diagOf(d);
        return { diag: { waiting: !!p?.waiting, relay_wait: !!p?.relay_wait, attempts: p?.relay_wait ? [] : (p?.attempts || []), on_official: !!(diag.official?.peers || []).includes(d.device_id) } };
      })()),
      platform: d.descriptor?.platform || '',
      version: d.descriptor?.version || '',
      apps: d.descriptor?.apps || [],
      assistants: d.descriptor?.assistants || [],
      externals: d.descriptor?.externals || [],
      models: d.descriptor?.models || [],
      providers: d.descriptor?.providers || [],
      accepts: d.descriptor?.accepts || null,
      workspaces: d.descriptor?.workspaces || [],
      load: d.descriptor?.load || null,
    })),
  };
}

/** 设备描述里的中继信息，把设备号换成名字 */
function relayView(d) {
  const r = d.descriptor?.relay;
  if (!r) return null;
  const name = (id) => { const x = node.directory.get(id) || (String(id) === node.deviceId ? node.directory.list().find((y) => y.self) : null); return x ? deviceLabel(x) : id; };
  return {
    enabled: !!r.enabled,
    verified: !!r.verified,
    sessions: Number(r.sessions) || 0,
    serving: (r.serving || []).map(([a, b]) => [name(a), name(b)]),
  };
}

/** /v1/models 追加：别的设备独有的模型 */
function extraModels(existingIds) {
  if (!node) return [];
  const have = new Set(existingIds || []);
  const out = [];
  for (const d of node.directory.list()) {
    if (d.self || !d.online) continue;
    for (const m of d.descriptor?.models || []) {
      const label = deviceLabel(d);
      if (!have.has(m)) { have.add(m); out.push({ id: m, object: 'model', owned_by: `mine:${label}` }); }
      out.push({ id: `mine:${label}/${m}`, object: 'model', owned_by: `mine:${label}` });
    }
  }
  return out;
}

/** /v1/agent/harnesses 追加：<应用>@mine 和 <应用>@mine/<设备> */
function extraHarnesses() {
  if (!node) return [];
  const out = [];
  const seen = new Set();
  for (const d of node.directory.list()) {
    if (d.self || !d.online) continue;
    const items = [...(d.descriptor?.apps || []), ...(d.descriptor?.assistants || []), ...(d.descriptor?.externals || [])];
    for (const a of items) {
      if (!seen.has(a.id)) {
        seen.add(a.id);
        out.push({ id: scheduler.formatMineHarness(a.id), name: `${a.name}（我的设备，自动选）`, kind: 'mine', base: a.id });
      }
      const label = deviceLabel(d);
      out.push({ id: scheduler.formatMineHarness(a.id, label), name: `${a.name} @ ${label}`, kind: 'mine', base: a.id, device: label, online: true });
    }
  }
  return out;
}

function sendJson(res, status, obj) {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

/**
 * 模型请求：mine:<设备>/<模型> 钉到那台设备；普通模型名在本机没有任何供给源时，交给有这个模型的设备。
 * 首个字节之前失败就换下一台。
 * @returns {Promise<boolean>} true 表示已经处理（已写响应）
 */
async function routeChat({ model, cleanPath, body, req, res, localHasModel }) {
  if (!node || isHop(req.headers)) return false;
  const pin = scheduler.parseMineModel(model);
  // 没钉设备：交给网关的降级链（「我的设备」是其中一层，见 local-gateway withMeshProviders）
  if (!pin) return false;
  const wanted = pin ? pin.model : model;
  const candidates = scheduler.pickModelDevice({ model: wanted, device: pin?.device, devices: node.directory.list() });
  if (!candidates.length) {
    if (!pin) return false;
    sendJson(res, 404, { error: { message: `${pin.device} 不在线，或没有开放模型 ${pin.model}`, type: 'mesh_no_device' } });
    return true;
  }
  const payload = Buffer.from(JSON.stringify({ ...body, model: wanted }));
  // 没钉设备的已经排进网关的降级链（本机 → 我的设备 → 免费 → 社区 → 付费），这里只处理钉了设备的
  let lastErr = '';
  for (const dev of candidates) {
    try {
      const resp = await node.proxy(dev.device_id, {
        method: 'POST', path: cleanPath,
        headers: { 'content-type': 'application/json', accept: req.headers.accept || 'application/json' },
        body: payload,
      });
      if (resp.status >= 500 && dev !== candidates[candidates.length - 1]) {
        lastErr = `${deviceLabel(dev)}: HTTP ${resp.status}`;
        await tunnel.readAll(resp).catch(() => {});
        continue;
      }
      resp.headers['x-tb-mesh-device'] = encodeURIComponent(deviceLabel(dev));
      console.log(`[mesh] 模型 ${wanted} → ${deviceLabel(dev)}`);
      await tunnel.pipeTo(resp, res);
      return true;
    } catch (e) {
      lastErr = `${deviceLabel(dev)}: ${e.message}`;
    }
  }
  sendJson(res, 502, { error: { message: `我的设备都没能处理：${lastErr}`, type: 'mesh_error' } });
  return true;
}

// ── 智能体 ───────────────────────────────────────────────────────────────────

const MESH_ID = /^mesh:([^:]+):(.+)$/;

function meshTaskId(deviceId, id) { return `mesh:${deviceId}:${id}`; }
function parseMeshTaskId(id) {
  const m = String(id || '').match(MESH_ID);
  return m ? { deviceId: m[1], id: m[2] } : null;
}

function rewriteResponse(obj, deviceId, deviceName) {
  if (!obj || typeof obj !== 'object') return obj;
  if (typeof obj.id === 'string' && !obj.id.startsWith('mesh:')) obj.id = meshTaskId(deviceId, obj.id);
  if (obj.response) rewriteResponse(obj.response, deviceId, deviceName);
  if (obj.metadata && typeof obj.metadata === 'object') obj.metadata.mesh_device = deviceName;
  return obj;
}

/** SSE 逐行改写任务号 */
function sseRewriter(deviceId, deviceName) {
  let carry = '';
  const fix = (line) => {
    if (!line.startsWith('data: ')) return line;
    try {
      const obj = rewriteResponse(JSON.parse(line.slice(6)), deviceId, deviceName);
      // 记下任务号：流式派的也要在本机记镜像（任务树）
      const id = obj?.id || obj?.response?.id;
      if (!fn.taskId && typeof id === 'string' && id.startsWith('mesh:')) fn.taskId = id;
      return `data: ${JSON.stringify(obj)}`;
    } catch { return line; }
  };
  const fn = (chunk) => {
    const text = carry + chunk.toString('utf8');
    const lines = text.split('\n');
    carry = lines.pop();
    return Buffer.from(lines.map(fix).map((l) => `${l}\n`).join(''));
  };
  fn.flush = () => (carry ? Buffer.from(fix(carry)) : null);
  return fn;
}

/**
 * 别的设备派来的活：执行前在本机再核实一次（设备描述只是线索，可能已经过时）。
 * 目标应用没装、智能体跑不起来、外部智能体不在线、工作区不在，直接说原因，不跑到一半才失败。
 * @returns {Promise<{ ok: true } | { ok: false, message: string }>}
 */
async function checkIncoming({ harnessId, workspace } = {}) {
  const id = String(harnessId || '').trim();
  if (workspace) {
    try {
      if (!resolveWorkspace(String(workspace))) return { ok: false, message: `这台设备上没有工作区「${workspace}」` };
    } catch (e) {
      // 工作区没配、目录被删了：resolve 会抛出带原因的错
      if (e && e.status) return { ok: false, message: e.message };
    }
  }
  // 还带着 @mine 时核对的是智能体本身，不是整串 id
  const parsed = scheduler.parseMineHarness(id);
  const checkId = parsed ? parsed.id : id;
  if (!checkId || checkId.startsWith('session:')) return { ok: true };
  try {
    const self = await describeSelf();
    const all = [...self.apps, ...self.assistants, ...self.externals];
    const hit = all.find((a) => a.id === checkId);
    if (!hit) return { ok: false, message: `这台设备上没有 ${checkId}（没装或已经删了）` };
    if (hit.ready === false) return { ok: false, message: `${hit.name} 在这台设备上暂时跑不了：${hit.why}` };
  } catch { /* 查不了就不拦，照常执行 */ }
  return { ok: true };
}

/**
 * 智能体任务：harness 带 @mine 时调用。
 * 选到本机返回 { local: '<本机 harness>' }，由 agent-http 照常执行；否则转到那台设备并写好响应。
 */
function pickDispatchDevice(target, workspace, pinDevice) {
  const devices = node.directory.list();
  const picked = scheduler.pickDevice({ target, workspace, devices });
  if (!pinDevice) return picked;
  const id = pinDevice(picked.device?.device_id);
  if (!id) return picked;
  const device = devices.find(d => d.device_id === id);
  if (!device || (!device.self && !device.online)) {
    return { reason: '原执行设备离线，暂不转派。请在设备恢复后用原请求键重试' };
  }
  return { device };
}

async function routeAgentCreate({ harnessId, body, req, res, extraMeta, pinDevice }) {
  if (!node) {
    sendJson(res, 503, { error: { message: '设备网络没有启动', type: 'mesh_disabled' } });
    return { handled: true, ok: false, error: 'mesh disabled' };
  }
  if (isHop(req.headers)) {
    sendJson(res, 409, { error: { message: '经设备网络转来的任务不能再转给设备网络', type: 'mesh_loop' } });
    return { handled: true, ok: false, error: 'mesh loop' };
  }
  const target = scheduler.parseMineHarness(harnessId);
  const meta = body.metadata && typeof body.metadata === 'object' ? body.metadata : {};
  // 续上一轮：上一轮在哪台设备，这一轮就去哪台
  const prev = parseMeshTaskId(body.previous_response_id);
  if (prev && target) {
    const d = node.directory.get(prev.deviceId);
    if (d && !d.self && !d.online) {
      const e = prevOfflineError(target, d);
      sendJson(res, 409, { error: { message: e.message, type: e.code, device: e.device, alternatives: e.alternatives } });
      return { handled: true, ok: false, error: e.message };
    }
    if (d) target.device = d.name;
  }
  const picked = pickDispatchDevice(target, meta.workspace, pinDevice);
  if (!picked.device) {
    logLine(`[mesh] 调不到 ${harnessId}：${picked.reason}`);
    sendJson(res, 404, { error: { message: picked.reason, type: 'mesh_no_device' } });
    return { handled: true, ok: false, error: picked.reason };
  }
  if (picked.device.self) return { handled: false, local: target.id };

  const dev = picked.device;
  // parent_id 是本机的任务号，那台设备不认识：任务树记在本机
  // parent_id 是本机的任务号，那台设备不认识：任务树记在本机
  const { parent_id: _parent, ...restMeta } = meta;
  const forward = { ...body, metadata: { ...restMeta, harness_id: target.id } };
  if (prev) forward.previous_response_id = prev.id;
  const headers = { 'content-type': 'application/json' };
  if (req.headers['idempotency-key']) headers['idempotency-key'] = req.headers['idempotency-key'];
  logLine(`[mesh] 调用 ${target.id} → ${deviceLabel(dev)}（${reachNote(dev)}）`);
  try {
    const resp = await node.proxy(dev.device_id, {
      method: 'POST', path: '/v1/agent/responses', headers, body: Buffer.from(JSON.stringify(forward)),
    });
    const streaming = body.stream && !body.background && String(resp.headers['content-type'] || '').includes('event-stream');
    logLine(`[mesh] ${deviceLabel(dev)} 应答 HTTP ${resp.status}${streaming ? '，流式' : ''}（${target.id}）`);
    if (streaming) {
      const rw = sseRewriter(dev.device_id, deviceLabel(dev));
      await tunnel.pipeTo(resp, res, rw);
      return { handled: true, ok: true, device: deviceLabel(dev), taskId: rw.taskId, target: target.id };
    }
    const text = (await tunnel.readAll(resp)).toString('utf8');
    let obj;
    try { obj = JSON.parse(text); } catch { obj = null; }
    if (!obj) { res.writeHead(resp.status, { 'Content-Type': 'application/json' }); res.end(text); return { handled: true, ok: resp.status < 400, device: deviceLabel(dev) }; }
    const out = rewriteResponse(obj, dev.device_id, deviceLabel(dev));
    if (extraMeta && out.metadata && typeof out.metadata === 'object') Object.assign(out.metadata, extraMeta);
    const replyLen = require('../agent-executor').meshOutputText(out).length;
    logLine(`[mesh] ${deviceLabel(dev)} 这次返回正文 ${replyLen} 字（${target.id}，HTTP ${resp.status}）`);
    sendJson(res, resp.status, out);
    return { handled: true, ok: resp.status < 400, error: obj.error?.message, device: deviceLabel(dev), taskId: resp.status < 400 ? out.id : undefined, status: out.status, target: target.id, response: out };
  } catch (e) {
    logLine(`[mesh] 调用 ${target.id} → ${deviceLabel(dev)} 失败：${e.message}`);
    sendJson(res, e.status || 502, { error: { message: `${deviceLabel(dev)}：${e.message}`, type: 'mesh_error' } });
    return { handled: true, ok: false, error: e.message };
  }
}

// ── 程序内派活（执行器、MCP、游乐场用） ─────────────────────────────────────

/**
 * 把一个 @mine 任务交给某台设备，后台跑，马上返回任务号。
 * 选到本机时返回 { local: '<本机 harness>' }，由调用方照常在本机执行。
 * @returns {Promise<{ id: string, device: string, deviceId: string, response: object } | { local: string }>}
 */
/**
 * 本机的项目目录在那台设备上对应哪个工作区：按目录名找同名的（不分大小写）。
 * @returns {{ workspace: string|null, note: string }}
 */
function mapWorkspace(dev, localDir) {
  const label = deviceLabel(dev);
  const dirName = path.basename(String(localDir || '').replace(/[\\/]+$/, ''));
  if (!dirName) return { workspace: null, note: '' };
  const list = (dev.descriptor || {}).workspaces || [];
  const hit = list.find((w) => String(w.name || '').toLowerCase() === dirName.toLowerCase());
  if (hit) return { workspace: hit.name, note: `在 ${label} 的工作区「${hit.name}」里跑（对应本机的 ${dirName}）` };
  return { workspace: null, note: `${label} 上没有「${dirName}」工作区，在它的默认工作区里跑。要对上，在那台设备「我的设备 → 工作区」里加一个同名的` };
}

/**
 * 上一轮在哪台设备，这一轮就去哪台；那台离线了不硬等：报清楚，并列出还能接着做的设备。
 * 换设备是新会话，之前的对话上下文带不过去，由调用方跟用户说明。
 */
function prevOfflineError(target, prevDev, devices = node ? node.directory.list() : []) {
  const label = deviceLabel(prevDev);
  const alternatives = [];
  for (const d of devices) {
    if (d.device_id === prevDev.device_id || !(d.self || d.online)) continue;
    const name = d.self ? null : deviceLabel(d);
    const ok = scheduler.pickDevice({ target: { ...target, device: d.self ? null : name }, devices: d.self ? [d] : devices });
    if (ok.device && ok.device.device_id === d.device_id) {
      alternatives.push({ device: d.self ? '本机' : name, self: !!d.self, harnessId: d.self ? target.id : scheduler.formatMineHarness(target.id, name) });
    }
  }
  const tail = alternatives.length
    ? `可以换到 ${alternatives.map((a) => a.device).join('、')} 接着做，但那是新会话，之前的对话上下文带不过去`
    : '现在没有别的在线设备能做，等它上线再接着聊';
  return Object.assign(new Error(`上一轮在 ${label} 上跑，${label} 现在离线。${tail}`), {
    status: 409, code: 'mesh_prev_offline', device: label, alternatives,
  });
}

async function submitAgentTask({ harnessId, input, metadata = {}, previousResponseId, idempotencyKey, pinDevice, localDir } = {}) {
  if (!node) throw Object.assign(new Error('设备网络没有启动'), { status: 503 });
  const target = scheduler.parseMineHarness(harnessId);
  if (!target) throw Object.assign(new Error(`不是设备网络的目标：${harnessId}`), { status: 400 });
  const prev = parseMeshTaskId(previousResponseId);
  if (prev) {
    const d = node.directory.get(prev.deviceId);
    if (d && !d.self && !d.online) throw prevOfflineError(target, d);
    if (d) target.device = d.name;
  }
  const picked = pickDispatchDevice(target, metadata.workspace, pinDevice);
  if (!picked.device) {
    logLine(`[mesh] 调不到 ${harnessId}：${picked.reason}`);
    throw Object.assign(new Error(picked.reason), { status: 404 });
  }
  if (picked.device.self) return { local: target.id };
  const dev = picked.device;
  // 本机选的项目目录：那台设备上找同名工作区；找不到就在它的默认工作区里跑，并说清楚
  let workspaceNote = '';
  if (!metadata.workspace && localDir) {
    const mapped = mapWorkspace(dev, localDir);
    if (mapped.workspace) metadata = { ...metadata, workspace: mapped.workspace };
    workspaceNote = mapped.note;
  }
  const forward = {
    input,
    background: true,
    metadata: { ...metadata, harness_id: target.id },
  };
  if (prev) forward.previous_response_id = prev.id;
  const headers = { 'content-type': 'application/json' };
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  logLine(`[mesh] 后台调用 ${target.id} → ${deviceLabel(dev)}（${reachNote(dev)}）`);
  let resp;
  try {
    resp = await node.proxy(dev.device_id, {
      method: 'POST', path: '/v1/agent/responses', headers, body: Buffer.from(JSON.stringify(forward)),
    });
  } catch (e) {
    logLine(`[mesh] 后台调用 ${target.id} → ${deviceLabel(dev)} 失败：${e.message}`);
    throw Object.assign(new Error(`${deviceLabel(dev)}：${e.message}`), { status: e.status || 502 });
  }
  const text = (await tunnel.readAll(resp)).toString('utf8');
  let obj = null;
  try { obj = JSON.parse(text); } catch { /* 下面报错 */ }
  if (!obj || resp.status >= 400 || !obj.id) {
    const msg = obj?.error?.message || text.slice(0, 200) || `HTTP ${resp.status}`;
    logLine(`[mesh] 后台调用 ${target.id} → ${deviceLabel(dev)} 失败：HTTP ${resp.status} ${msg}`);
    throw Object.assign(new Error(`${deviceLabel(dev)}：${msg}`), { status: resp.status >= 400 ? resp.status : 502 });
  }
  const out = rewriteResponse(obj, dev.device_id, deviceLabel(dev));
  const replyLen = require('../agent-executor').meshOutputText(out).length;
  logLine(`[mesh] 后台任务已交给 ${deviceLabel(dev)}（${target.id}，HTTP ${resp.status}，正文 ${replyLen} 字）`);
  return { id: out.id, device: deviceLabel(dev), deviceId: dev.device_id, target: target.id, response: out, workspaceNote };
}

/**
 * 查或取消另一台设备上的任务。连不上时 status 为 'unreachable'（结果还在那台设备上）。
 * @param {string} id mesh:<device_id>:<任务号>
 * @param {'get'|'cancel'} op
 */
async function fetchAgentTask(id, op = 'get', { stepsAfter } = {}) {
  const parsed = parseMeshTaskId(id);
  if (!parsed) throw Object.assign(new Error(`不是设备网络的任务号：${id}`), { status: 400 });
  if (!node) return { id, object: 'response', status: 'unreachable', error: { message: '设备网络没有启动', type: 'mesh_disabled' } };
  const dev = node.directory.get(parsed.deviceId);
  const label = dev ? deviceLabel(dev) : parsed.deviceId;
  const q = op !== 'cancel' && Number.isFinite(stepsAfter) ? `?steps_after=${stepsAfter}` : '';
  const p = `/v1/agent/responses/${encodeURIComponent(parsed.id)}${op === 'cancel' ? '/cancel' : ''}${q}`;
  try {
    const resp = await node.proxy(parsed.deviceId, { method: op === 'cancel' ? 'POST' : 'GET', path: p, headers: {} });
    const text = (await tunnel.readAll(resp)).toString('utf8');
    let obj = null;
    try { obj = JSON.parse(text); } catch { /* 下面处理 */ }
    if (!obj) return { id, object: 'response', status: 'unreachable', httpStatus: resp.status, error: { message: text.slice(0, 200), type: 'mesh_error' } };
    const out = rewriteResponse(obj, parsed.deviceId, label);
    if (resp.status >= 400) out.httpStatus = resp.status;
    return out;
  } catch (e) {
    return { id, object: 'response', status: 'unreachable', error: { message: `${label}：${e.message}`, type: 'mesh_unreachable' } };
  }
}

/**
 * 从另一台设备拉一个登记过的文件（mesh/files.js）。只能经官方中继时，大文件按上限拒绝。
 * @returns {Promise<{ path: string, size: number }>}
 */
async function pullFile({ deviceId, entry, destDir }) {
  if (!node) throw new Error('设备网络没有启动');
  const dev = node.directory.get(deviceId);
  if (!dev || !dev.online) throw new Error(`${dev ? deviceLabel(dev) : '那台设备'}不在线，文件还在它那里，等它上线再拉`);
  const p = dev.path || {};
  const viaOfficialRelay = p.kind === 'relay' && p.relay_kind === 'official';
  return require('./files').pull({ proxy: (id, r) => node.proxy(id, r), deviceId, entry, destDir, viaOfficialRelay });
}

/**
 * 接活方：开工前把派活方带来的图片、附件拉过来。图片交给智能体（dataUrl），其它附件放进工作目录，路径写进任务说明。
 * @returns {Promise<{ images: string[], note: string, dir: string }>}
 */
async function pullInputs({ deviceId, inputs, workingDir }) {
  const files = require('./files');
  const fsx = require('fs');
  const sub = require('crypto').randomBytes(6).toString('hex');
  const dir = workingDir && fsx.existsSync(workingDir) ? path.join(workingDir, '.tokenbank-uploads', sub) : files.inboxDir(`in-${sub}`);
  const images = [];
  const others = [];
  for (const entry of inputs || []) {
    const got = await pullFile({ deviceId, entry, destDir: dir });
    const mime = String(entry.mime || files.mimeOf(got.path));
    if (mime.startsWith('image/') && !mime.includes('svg') && got.size <= 20 * 1024 * 1024) {
      images.push(`data:${mime};base64,${fsx.readFileSync(got.path).toString('base64')}`);
    } else {
      others.push(got.path);
    }
  }
  const note = others.length ? `\n\n附件已放在这台设备上：\n${others.map((p) => `- ${p}`).join('\n')}` : '';
  return { images, note, dir };
}

/** 本机的设备号（文件清单里写「在哪台」） */
function selfDeviceId() { return node ? node.deviceId : ''; }

/** GET /v1/agent/responses/mesh:<设备>:<任务号>（以及 /cancel）转到那台设备 */
async function routeAgentById({ id, op, res }) {
  if (!parseMeshTaskId(id)) return false;
  const out = await fetchAgentTask(id, op);
  const status = out.status === 'unreachable' ? (out.httpStatus || 503) : (out.httpStatus || 200);
  delete out.httpStatus;
  sendJson(res, status, out);
  return true;
}

// ── 设备名称 ─────────────────────────────────────────────────────────────────
// 每台设备只有一个「设备名称」：盘点页显示它、派活时 @名称 认它、出租接单上报的也是它。
// 存在设备自己的 ~/.llm-agent/config.json 的 name（交易页原来的「供给名称」）。电脑名和 device_id 照样能用。

/** 名称不能和另一台在线设备的电脑名或设备名称重复 */
function nameConflict(name, selfId) {
  if (!node || !name) return null;
  for (const d of node.directory.list()) {
    if (String(d.device_id) === String(selfId) || (!d.self && !d.online)) continue;
    const taken = [d.name, ...(d.descriptor?.aliases || [])].map((x) => String(x || '').toLowerCase());
    if (taken.includes(name.toLowerCase())) return `名称「${name}」已经被 ${deviceLabel(d)} 用了`;
  }
  return null;
}

/** 校验一个名称；空字符串表示清掉，回到电脑名 */
function checkName(raw) {
  const name = String(raw ?? '').trim();
  if (!name) return '';
  return normalizeAliases([name])[0];
}

/** 改本机的设备名称：写进本机配置，马上推给其他设备 */
async function setSelfName(raw) {
  const name = checkName(raw);
  const selfId = node ? node.deviceId : null;
  const conflict = nameConflict(name, selfId);
  if (conflict) { const e = new Error(conflict); e.status = 409; throw e; }
  const loader = require('../../shared/config-loader');
  const cur = loader.readAgentConfig() || {};
  if (name) cur.name = name; else delete cur.name;
  loader.writeAgentConfig(cur);
  if (node) await node.tick();
  return { device_id: selfId, hostname: node ? node.deviceName : null, name: name || null };
}

/** 给某台设备改名：本机直接改；别的设备经隧道转过去，由那台设备自己保存 */
async function setName(deviceId, raw) {
  const id = String(deviceId || '');
  if (!id || id === 'self' || (node && id === node.deviceId)) return setSelfName(raw);
  if (!node) { const e = new Error('设备网络没有启动，只能改本机的名称'); e.status = 503; throw e; }
  const target = node.directory.list().find((d) => !d.self && (String(d.device_id) === id || deviceLabel(d) === id || d.name === id));
  if (!target) { const e = new Error(`没有这台设备：${id}`); e.status = 404; throw e; }
  if (!target.online) { const e = new Error(`${deviceLabel(target)} 离线，等它上线再改`); e.status = 409; throw e; }
  const name = checkName(raw);
  const conflict = nameConflict(name, target.device_id);
  if (conflict) { const e = new Error(conflict); e.status = 409; throw e; }
  const resp = await node.proxy(target.device_id, {
    method: 'PUT', path: '/v1/devices/self/name',
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ name })),
  });
  const text = (await tunnel.readAll(resp)).toString('utf8');
  let obj = null;
  try { obj = JSON.parse(text); } catch { /* 非 JSON */ }
  if (resp.status >= 400) { const e = new Error(obj?.error?.message || `那台设备没改成：HTTP ${resp.status}`); e.status = resp.status; throw e; }
  return obj;
}

/** 当前账号的记忆库，和资产页读写记忆用同一个 owner。 */
function memoryStore() {
  const owner = memoryProfile();
  if (!owner) {
    const e = new Error('记忆库还没就绪');
    e.status = 503;
    throw e;
  }
  const db = require('../agent-executor')._getDb();
  return { db, owner, memory: require('../agent-memory') };
}

/** 把本机的一条资产、工具或记忆装到另一台自己的设备上。对端收到后写入它自己的库。 */
async function installResource(deviceId, resourceId, kind = 'resource') {
  const id = String(deviceId || '');
  if (!node) { const e = new Error('设备网络没有启动'); e.status = 503; throw e; }
  const target = node.directory.list().find((d) => !d.self && (String(d.device_id) === id || deviceLabel(d) === id));
  if (!target) { const e = new Error('没有这台设备'); e.status = 404; throw e; }
  if (!target.online) { const e = new Error(`${deviceLabel(target)} 离线，等它上线再装`); e.status = 409; throw e; }
  let payload;
  if (kind === 'mcp') {
    payload = require('../mcp-manager').packForPeer(resourceId);
  } else if (kind === 'memory') {
    const { db, owner, memory } = memoryStore();
    payload = memory.packForPeer(db, owner, resourceId);
  } else {
    const rm = require('../resource-manager');
    rm.init();
    payload = rm.packForPeer(resourceId);
  }
  const resp = await node.proxy(target.device_id, {
    method: 'POST', path: '/v1/devices/self/resources',
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify(payload)),
  });
  const text = (await tunnel.readAll(resp)).toString('utf8');
  let obj = null;
  try { obj = JSON.parse(text); } catch { /* 非 JSON */ }
  if (resp.status >= 400) {
    const e = new Error(obj?.error?.message || `${deviceLabel(target)} 没装上：HTTP ${resp.status}`);
    e.status = resp.status;
    throw e;
  }
  return { ...(obj || { success: true }), device: deviceLabel(target) };
}

/** 另一台设备经隧道送来的资产、工具或记忆，装进本机 */
function installResourceHere(payload) {
  const body = payload || {};
  if (body.type === 'mcp') return require('../mcp-manager').installFromPeer(body);
  if (body.type === 'memory') {
    const { db, owner, memory } = memoryStore();
    return memory.installFromPeer(db, owner, body);
  }
  const rm = require('../resource-manager');
  rm.init();
  return rm.installFromPeer(body);
}

/** 本机移除一个外部智能体。对端经隧道叫过来时也走这里。 */
function removeExternalHere(id) {
  const agentId = String(id || '').trim();
  if (!agentId) {
    const e = new Error('缺少外部智能体');
    e.status = 400;
    throw e;
  }
  const removed = require('../external-agents').remove(agentId);
  if (!removed) {
    const e = new Error('没有这个外部智能体');
    e.status = 404;
    throw e;
  }
  return { success: true, removed: true };
}

/** 移除外部智能体：本机直接删；别的设备经隧道由那台自己移除。 */
async function removeExternal(deviceId, agentId) {
  const id = String(agentId || '').trim();
  if (!id) {
    const e = new Error('缺少外部智能体');
    e.status = 400;
    throw e;
  }
  const devId = String(deviceId || '');
  if (!devId || devId === 'self' || (node && devId === node.deviceId)) {
    const out = removeExternalHere(id);
    if (node) await node.tick();
    return out;
  }
  if (!node) {
    const e = new Error('设备网络没有启动，只能移除本机的外部智能体');
    e.status = 503;
    throw e;
  }
  const target = node.directory.list().find((d) => !d.self && (String(d.device_id) === devId || deviceLabel(d) === devId));
  if (!target) {
    const e = new Error('没有这台设备');
    e.status = 404;
    throw e;
  }
  if (!target.online) {
    const e = new Error(`${deviceLabel(target)} 离线，等它上线再移除`);
    e.status = 409;
    throw e;
  }
  const resp = await node.proxy(target.device_id, {
    method: 'POST', path: '/v1/devices/self/externals/remove',
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ id })),
  });
  const text = (await tunnel.readAll(resp)).toString('utf8');
  let obj = null;
  try { obj = JSON.parse(text); } catch { /* 非 JSON */ }
  if (resp.status >= 400) {
    const e = new Error(obj?.error?.message || `${deviceLabel(target)} 没移除：HTTP ${resp.status}`);
    e.status = resp.status;
    throw e;
  }
  return { ...(obj || { success: true }), device: deviceLabel(target) };
}

/** 隧道转来的任务：metadata.workspace → 本机路径；都没给时用默认工作区 */
// ── 本机设置（盘点页选中本机时：接活、开放模型、工作区） ─────────────────────
// 只在本机改：路径不出本机，接口也不在隧道白名单里

function writeConfig(next) {
  fs.mkdirSync(meshDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(meshDir(), 'config.json'), JSON.stringify(next, null, 2), { mode: 0o600 });
  cfg = next;
}

function meshOff() {
  return Object.assign(new Error('设备网络没有开启'), { status: 503 });
}

// 关掉网络时正在进行的「从账号删除」作废，避免和紧接着的重新登记打架
let leaveGeneration = 0;

/** 打开个人设备网络：先把这台登记到当前账号，再领证书入网。 */
async function registerWithAccount() {
  leaveGeneration += 1;
  if (!cloud?.ready) return;
  let version = '';
  try { version = require('../../package.json').version || ''; } catch { /* 没有版本号也登记 */ }
  try {
    const row = await cloud.registerDevice({ name: selfName(), platform: reportedPlatform(), version });
    const id = String(row?.id || '').trim();
    if (id && id !== cloud.deviceId) {
      cloud.deviceId = id;
      try { require('../../shared/device-id').writeDeviceId(id, 'desktop'); } catch { /* 写不了就先用云端这次返回的号 */ }
    }
  } catch (e) {
    logLine(`[mesh] 登记到账号失败：${e.message}`);
  }
}

/** 关掉个人设备网络：云端删掉这台，本地证书作废。下次打开会重新登记、重新领证书。 */
async function leaveUserDevice() {
  const gen = leaveGeneration;
  if (readConfig()?.enabled) return;
  if (!cloud?.ready || !cloud.deviceId) return;
  try {
    await cloud.removeDevice();
  } catch (e) {
    logLine(`[mesh] 从账号去掉这台设备失败：${e.message}`);
  }
  // 删除请求还在飞的时候用户又打开了：把这台登记回去。
  if (readConfig()?.enabled) {
    await registerWithAccount();
    return;
  }
  if (gen !== leaveGeneration) return;
  cloudBookLive = false;
  cloudBookAbsent = false;
  cloudState.addressBook = [];
  cloudState.peers = 0;
  cloudState.lastSync = 0;
  const cur = readConfig();
  // 只作废云端发的证书。手写的开发证书留着。
  if (cur?.cert && cur.cloud) {
    const next = { ...cur };
    delete next.cert;
    writeConfig(next);
  }
}

/** 最近用过的目录（智能体任务的工作目录），给「从最近项目添加」用 */
function recentDirs(limit = 10) {
  const out = [];
  try {
    const db = require('../local-stats').getDb();
    const rows = db ? db.prepare(`
      SELECT json_extract(context, '$.workingDir') AS dir, MAX(created_at) AS ts
      FROM agent_tasks WHERE id NOT LIKE 'mesh:%' GROUP BY dir ORDER BY ts DESC LIMIT 200
    `).all() : [];
    const home = os.homedir();
    for (const r of rows) {
      const d = String(r.dir || '');
      if (!d || d === home || d === '/' || !path.isAbsolute(d)) continue;
      try { if (!fs.statSync(d).isDirectory()) continue; } catch { continue; }
      out.push(d);
      if (out.length >= limit) break;
    }
  } catch { /* 统计库不可用 */ }
  return out;
}

function getSelfSettings() {
  const c = readConfig();
  const cloudInfo = {
    connected: !!cloud?.ready, last_sync: cloudState.lastSync || null, error: cloudState.error || null, peers: cloudState.peers,
    address_book: cloudState.addressBook || [],
  };
  // can_enable：登录了就能一键开（证书自动领）；没登录时要有手写的证书
  if (!c || !c.enabled) return { enabled: false, can_enable: !!cloud?.ready || !!c?.cert, cloud: cloudInfo };
  const ws = workspaces.read(meshDir());
  try { workspaces.ensureBuiltinDefault(); } catch { /* 建不了目录时仍把路径显示出来 */ }
  return {
    enabled: true,
    running: !!node,
    load: selfLoad(),
    // 中继：本机当不当（auto / on / off）；用哪个（auto / official / 某台设备的 device_id），全账号同一个
    relay_mode: c.relay_mode || 'auto',
    relay_pref: node ? node.relayInfo().pref.value : (c.relay_pref || 'auto'),
    // 桌面版不当中继，下拉里不出现「本机」
    can_relay: node ? !node.opts.isDesktop : !isDesktopApp(),
    relay: node ? node.relayInfo() : null,
    default_workspace: ws.default || '',
    builtin_workspace: { path: workspaces.BUILTIN_DISPLAY },
    workspaces: Object.entries(ws.workspaces).map(([name, w]) => {
      const p = workspaces.expandHome(w && w.path);
      let exists = false;
      try { exists = !!p && fs.statSync(p).isDirectory(); } catch { exists = false; }
      return { name, path: String(w?.path || ''), exists, default: name === ws.default };
    }),
    recent: recentDirs(),
    has_cert: !!c.cert,
    cloud: cloudInfo,
  };
}

/** 改接活 / 中继 / 默认工作区；改完马上推给其他设备 */
async function updateSelfSettings(patch = {}) {
  // 开关设备网络本身：开了就领证书、入网；关了就断开
  if (typeof patch.enabled === 'boolean') {
    const cur = readConfig() || {};
    if (patch.enabled && !cur.cert && !cloud?.ready) {
      throw Object.assign(new Error('先登录 TokenBank：登录后自动领设备证书'), { status: 409 });
    }
    writeConfig({ ...cur, enabled: patch.enabled });
    if (patch.enabled) {
      // 先登记到账号。上次关掉时证书已作废，这里强制重领再入网。
      await registerWithAccount();
      try { await ensureCloudCert({ force: true }); } catch (e) {
        cloudState.error = e.message;
        logLine(`[mesh] 领设备证书失败：${e.message}`);
      }
      await startFromConfig({});
      if (!node) throw Object.assign(new Error(cloudState.error || '设备网络没能启动，看一下日志'), { status: 500 });
    } else {
      await stop();
      // 断开之后从账号删掉这台，页面不再画拓扑。
      await leaveUserDevice();
    }
    const { enabled: _e, ...rest } = patch;
    if (!Object.keys(rest).length) return getSelfSettings();
    patch = rest;
  }
  const c = readConfig();
  if (!c || !c.enabled) throw meshOff();
  const next = { ...c };
  if (patch.relay_mode !== undefined) {
    if (!['auto', 'on', 'off'].includes(patch.relay_mode)) throw Object.assign(new Error('relay_mode 只能是 auto、on、off'), { status: 400 });
    next.relay_mode = patch.relay_mode;
  }
  if (patch.relay_pref !== undefined) {
    const v = String(patch.relay_pref || 'auto');
    if (v !== 'auto' && v !== 'official' && !(node && node.directory.list().some((d) => String(d.device_id) === v))) {
      throw Object.assign(new Error('没有这台设备'), { status: 400 });
    }
    next.relay_pref = v;
    next.relay_pref_at = Date.now();
  }
  writeConfig(next);
  if (typeof patch.default_workspace === 'string') {
    const ws = workspaces.read(meshDir());
    const name = patch.default_workspace.trim();
    if (name && !ws.workspaces[name]) throw Object.assign(new Error(`没有工作区 ${name}`), { status: 404 });
    ws.default = name;
    workspaces.write(meshDir(), ws);
  }
  // 改当前默认目录的路径，不另加一条工作区
  if (typeof patch.default_path === 'string') {
    const raw = patch.default_path.trim();
    if (!raw) throw Object.assign(new Error('缺少目录'), { status: 400 });
    const abs = path.resolve(workspaces.expandHome(raw));
    try { if (!fs.statSync(abs).isDirectory()) throw new Error(); } catch {
      throw Object.assign(new Error(`目录不存在：${raw}`), { status: 400 });
    }
    const home = os.homedir();
    const stored = abs === home ? '~' : abs.startsWith(home + path.sep) ? '~' + abs.slice(home.length) : abs;
    const ws = workspaces.read(meshDir());
    let name = ws.default && ws.workspaces[ws.default] ? ws.default : 'default';
    ws.workspaces[name] = { path: stored };
    ws.default = name;
    workspaces.write(meshDir(), ws);
  }
  if (node && patch.relay_mode !== undefined) await node.setRelayMode(next.relay_mode).catch(() => {});
  if (node && patch.relay_pref !== undefined) await node.setRelayPref(next.relay_pref).catch(() => {});
  try { await node?.tick?.(); } catch { /* 下一轮 presence 再推 */ }
  return getSelfSettings();
}

const WS_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

async function addWorkspace({ name, path: dirPath } = {}) {
  const c = readConfig();
  if (!c || !c.enabled) throw meshOff();
  const p = String(dirPath || '').trim();
  if (!p) throw Object.assign(new Error('缺少目录'), { status: 400 });
  const abs = path.resolve(workspaces.expandHome(p));
  try { if (!fs.statSync(abs).isDirectory()) throw new Error(); } catch {
    throw Object.assign(new Error(`目录不存在：${p}`), { status: 400 });
  }
  const n = String(name || '').trim() || path.basename(abs).replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 40);
  if (!WS_NAME.test(n)) throw Object.assign(new Error('工作区名只能用字母、数字、点、横线、下划线，最多 40 个字'), { status: 400 });
  const ws = workspaces.read(meshDir());
  if (ws.workspaces[n] && workspaces.expandHome(ws.workspaces[n].path) !== abs) {
    throw Object.assign(new Error(`工作区名「${n}」已经有了`), { status: 409 });
  }
  const home = os.homedir();
  ws.workspaces[n] = { path: abs.startsWith(home + path.sep) ? '~' + abs.slice(home.length) : abs };
  if (!ws.default) ws.default = n;
  workspaces.write(meshDir(), ws);
  try { await node?.tick?.(); } catch { /* 下一轮再推 */ }
  return getSelfSettings();
}

async function removeWorkspace(name) {
  const c = readConfig();
  if (!c || !c.enabled) throw meshOff();
  const ws = workspaces.read(meshDir());
  if (!ws.workspaces[name]) throw Object.assign(new Error(`没有工作区 ${name}`), { status: 404 });
  delete ws.workspaces[name];
  if (ws.default === name) ws.default = Object.keys(ws.workspaces)[0] || '';
  workspaces.write(meshDir(), ws);
  try { await node?.tick?.(); } catch { /* 下一轮再推 */ }
  return getSelfSettings();
}

function meshDirPath() { return meshDir(); }

/** 降级链里的「我的设备」层：每台报了本地模型的在线设备一个虚拟源 */
function meshProviders() {
  if (!node) return [];
  const out = [];
  for (const d of node.directory.list()) {
    if (d.self || !d.online) continue;
    const models = d.descriptor?.models || [];
    if (!models.length) continue;
    const label = deviceLabel(d);
    out.push({
      id: `mesh:${d.device_id}`, name: `${label}（我的设备）`, label: `${label}（我的设备）`, type: 'mesh', enabled: true,
      base_url: `mesh://${d.device_id}`, models: [...models], _meshDevice: d.device_id,
    });
  }
  return out;
}

function meshProviderLabel(via) {
  const id = String(via || '').replace(/^mesh:/, '');
  const d = node?.directory.get(id);
  return d ? deviceLabel(d) : id;
}

/** 经隧道转来的请求：是哪台设备发的（名称） */
function meshFromLabel(headers = {}) {
  if (!node || !node.isMeshRequest(headers)) return '';
  const id = String(headers['x-tb-mesh-from'] || '');
  const d = id ? node.directory.get(id) : null;
  return d ? deviceLabel(d) : id;
}

/** 工作区的配置（worktree_init 等）。没写名字时用默认工作区 */
function workspaceConfig(name) {
  try {
    const ws = workspaces.read(meshDir());
    const n = String(name || '').trim() || ws.default;
    return n ? { name: n, ...(ws.workspaces[n] || {}) } : null;
  } catch { return null; }
}

function isSelfDevice(name) {
  if (!node) return true;
  const self = node.directory.list().find((d) => d.self);
  return !!self && scheduler.matchesDevice(self, name);
}

function findDevice(name) {
  if (!node) return null;
  return node.directory.list().find((d) => !d.self && scheduler.matchesDevice(d, name)) || null;
}

/** 到某台设备现在怎么走，记进路由明细：{ kind: 'direct', addr_kind } 或 { kind: 'relay', via_kind, via } */
function meshPathOf(ref) {
  if (!node || !ref) return null;
  const id = String(ref).replace(/^mesh:/, '');
  const d = node.directory.get(id) || findDevice(id);
  const p = d?.path;
  if (!p) return null;
  return p.kind === 'relay' ? { kind: 'relay', via_kind: p.relay_kind, via: p.via } : { kind: 'direct', addr_kind: p.addr_kind || 'lan' };
}

function resolveWorkspace(name) {
  return workspaces.resolve(meshDir(), name);
}

module.exports = {
  memoryProfile() {
    if (!cloud) return 'offline';
    const id = tokenUserId(cloud.token);
    return id ? JSON.stringify([cloud.serverUrl, id]) : null;
  },
  setCloud, cloudStatus: () => ({ connected: !!cloud?.ready, ...cloudState }),
  getSelfSettings, updateSelfSettings, addWorkspace, removeWorkspace, reloadAddressBook, selfLoad,
  canServeHires, hireViaMesh, hireGrant, settleHire,
  meshDirPath, workspaceConfig, isSelfDevice, findDevice, meshProviders, meshProviderLabel, meshFromLabel, meshPathOf,
  submitAgentTask,
  fetchAgentTask,
  parseMeshTaskId,
  startFromConfig, stop, getNode, logLine, handleHttp, handleUpgrade, noteReachedHost,
  isMeshKey, isMeshRequest, isHop, checkIncoming, mapWorkspace, prevOfflineError, pullFile, pullInputs, selfDeviceId,
  devicesView, extraModels, extraHarnesses, reconnectNow, resetMesh, cleanupDevices,
  routeChat, routeAgentCreate, routeAgentById, resolveWorkspace, setName, setSelfName, installResource, installResourceHere,
  removeExternal, removeExternalHere,
  _internal: { sseRewriter, rewriteResponse, parseMeshTaskId, describeSelf, buildAddressBook, displayAddressBook, isDesktopApp },
};
