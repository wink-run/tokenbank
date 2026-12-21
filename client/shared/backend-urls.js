// client/shared/backend-urls.js
// 自建后端从外面能用哪些地址打开管理口：随心跳报给云端，手机 App 登录账号后据此列出能连的设备。
//  1. 环境变量 TOKENBANK_PUBLIC_URL（逗号分隔），放最前
//  2. 别的设备实际用来打开这里的地址（请求的 Host），最近 5 个，存盘
//  3. 本机局域网 IPv4 + 管理口（只在对外监听、且不在容器里时）。多张网卡时只留默认路由那一侧，并探一下网关是否真的通。
'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const FILE = path.join(process.env.LLM_AGENT_CONFIG_DIR || path.join(os.homedir(), '.llm-agent'), 'backend-urls.json');
const MAX_SEEN = 5;

let seen = null;

function loadSeen() {
  if (seen) return seen;
  try { seen = JSON.parse(fs.readFileSync(FILE, 'utf8')).seen || []; } catch { seen = []; }
  if (!Array.isArray(seen)) seen = [];
  return seen;
}

function isLocalHostname(h) {
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || h.endsWith('.localhost');
}

/** 记下别的设备用来打开这里的地址。本机地址不记 */
function note(req) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (!host || host.length > 120 || !/^[A-Za-z0-9.\-:[\]]+$/.test(host)) return;
  const hostname = host.replace(/:\d+$/, '');
  if (isLocalHostname(hostname)) return;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ? 'https' : 'http';
  const url = `${proto}://${host}`;
  const list = loadSeen();
  if (list[0] === url) return;
  seen = [url, ...list.filter((u) => u !== url)].slice(0, MAX_SEEN);
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify({ seen }, null, 2));
  } catch { /* 下次再记 */ }
}

// VPN、虚拟机、USB 网桥的地址，手机在家里的 Wi-Fi 上连不到
const VIRTUAL_IFACE = /^(utun|ipsec|ppp|awdl|llw|bridge|gif|stf|vmnet|vboxnet|vnic|docker|veth|br-|cni|flannel|zt|tailscale|wg|anpi|pktap|lo|gpd|tun|tap|wintun|vethernet|vmware|virtualbox|hyper-v|npcap|bluetooth)/i;

let probeCache = { key: '', at: 0, addrs: null };

function ipv4ToInt(ip) {
  const p = String(ip || '').split('.').map((x) => Number(x));
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
}

function sameSubnet(ip, addr, netmask) {
  const a = ipv4ToInt(ip);
  const b = ipv4ToInt(addr);
  const m = ipv4ToInt(netmask || '255.255.255.0');
  if (a == null || b == null || m == null || m === 0) return false;
  return (a & m) === (b & m);
}

function isVirtualIface(name) {
  return VIRTUAL_IFACE.test(String(name || '')) || /^ap\d/i.test(String(name || ''));
}

/** 家里路由器那类地址。VPN 常用的 198.18、100.64 不算。 */
function isRfc1918(ip) {
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(String(ip || ''));
}

function hostOfUrl(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

/** 手机在局域网上用不上的地址：私网，以及 VPN / 虚拟网卡常用的段 */
function notForPhone(host) {
  return isRfc1918(host) || /^(100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|198\.1[89]\.)/.test(String(host || ''));
}

function collectIfaces(table) {
  const out = [];
  for (const [name, list] of Object.entries(table || {})) {
    for (const a of list || []) {
      const v4 = a.family === 'IPv4' || a.family === 4;
      if (!v4 || a.internal) continue;
      const address = String(a.address || '');
      if (!address || /^127\./.test(address) || /^169\.254\./.test(address)) continue;
      out.push({
        name,
        address,
        netmask: a.netmask || '255.255.255.0',
        virtual: isVirtualIface(name),
      });
    }
  }
  return out;
}

function parseNetstat(text) {
  const routes = [];
  for (const line of String(text || '').split('\n')) {
    const p = line.trim().split(/\s+/);
    if (p[0] !== 'default' || p.length < 4) continue;
    const gateway = p[1];
    const flags = p[2] || '';
    const netif = p[3];
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(gateway) || !netif) continue;
    routes.push({ gateway, netif, flags, ifscope: flags.includes('I') });
  }
  return routes;
}

function parseIpRoute(text) {
  const routes = [];
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^default\s+via\s+(\d+\.\d+\.\d+\.\d+)\s+dev\s+(\S+)/);
    if (m) routes.push({ gateway: m[1], netif: m[2], flags: '', ifscope: false });
  }
  return routes;
}

/** Windows 的 route print：默认路由的 Interface 列是本机地址，不是网卡名 */
function parseRoutePrint(text) {
  const routes = [];
  for (const line of String(text || '').split('\n')) {
    const p = line.trim().split(/\s+/);
    if (p[0] !== '0.0.0.0' || p[1] !== '0.0.0.0' || p.length < 4) continue;
    const gateway = p[2];
    const address = p[3];
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(gateway) || !/^\d+\.\d+\.\d+\.\d+$/.test(address)) continue;
    routes.push({ gateway, netif: '', address, flags: '', ifscope: false });
  }
  return routes;
}

function readDefaultRoutes() {
  try {
    if (process.platform === 'darwin') {
      const out = execFileSync('netstat', ['-rn', '-f', 'inet'], { encoding: 'utf8', timeout: 1500 });
      return parseNetstat(out);
    }
    if (process.platform === 'linux') {
      const out = execFileSync('ip', ['-4', 'route', 'show', 'default'], { encoding: 'utf8', timeout: 1500 });
      return parseIpRoute(out);
    }
    if (process.platform === 'win32') {
      const out = execFileSync('route', ['print', '-4'], { encoding: 'utf8', timeout: 1500, windowsHide: true });
      return parseRoutePrint(out);
    }
  } catch { /* 读不到路由时退回按网卡名挑 */ }
  return [];
}

/**
 * 多张网卡里，手机连得上的是「默认路由的网关就在这块网卡的网段里」的那张。
 * 虚拟网卡（VPN、虚拟机）即使也有地址，只要还有一张真网卡，就不用它。
 * @returns {{address: string, gateway: string|null, name: string}[]}
 */
function pickReachable(ifaces, routes) {
  const v4 = ifaces || [];
  const matched = [];
  for (const route of routes || []) {
    if (!route?.gateway) continue;
    for (const iface of v4) {
      if (route.netif && iface.name !== route.netif) continue;
      // Windows 路由表给的是这块网卡自己的地址
      if (route.address && iface.address !== route.address) continue;
      if (!sameSubnet(route.gateway, iface.address, iface.netmask)) continue;
      matched.push({
        name: iface.name,
        address: iface.address,
        netmask: iface.netmask,
        gateway: route.gateway,
        virtual: !!iface.virtual,
        ifscope: !!route.ifscope,
      });
    }
  }
  let pool = matched.filter((m) => !m.virtual && isRfc1918(m.gateway));
  if (!pool.length) pool = matched.filter((m) => !m.virtual);
  if (!pool.length) {
    // 默认路由被 VPN 拿走时，手机仍要走家里那张真网卡
    const physical = v4.filter((i) => !i.virtual && isRfc1918(i.address));
    pool = physical.length
      ? physical.map((i) => ({ name: i.name, address: i.address, netmask: i.netmask, gateway: null, virtual: false }))
      : matched.filter((m) => isRfc1918(m.address));
  }
  if (!pool.length) {
    const physical = v4.filter((i) => !i.virtual);
    const rest = physical.length ? physical : v4;
    pool = rest.map((i) => ({ name: i.name, address: i.address, netmask: i.netmask, gateway: null, virtual: !!i.virtual }));
  }
  // 同一张真网卡上的全局默认路由优先于只绑定到某张网卡的路由
  const globalPhysical = pool.filter((m) => !m.virtual && !m.ifscope && m.gateway);
  if (globalPhysical.length) pool = globalPhysical;
  const seenAddr = new Set();
  const out = [];
  for (const row of pool) {
    if (seenAddr.has(row.address)) continue;
    seenAddr.add(row.address);
    out.push({ address: row.address, gateway: row.gateway || null, name: row.name, netmask: row.netmask });
  }
  return out;
}

/** 从这块网卡发出去，看网关回不回应。macOS 的 -W 是毫秒，Linux 是秒。 */
function gatewayAlive(source, gateway) {
  const args = process.platform === 'linux'
    ? ['-c', '1', '-W', '1', '-I', source, gateway]
    : process.platform === 'win32'
      ? ['-n', '1', '-w', '800', '-S', source, gateway]
      : ['-c', '1', '-W', '800', '-S', source, gateway];
  try {
    execFileSync('ping', args, { stdio: 'ignore', timeout: 1500 });
    return true;
  } catch {
    return false;
  }
}

const hooks = {
  interfaces: () => os.networkInterfaces(),
  routes: () => readDefaultRoutes(),
  probe: (source, gateway) => gatewayAlive(source, gateway),
};

/** 路由表没写网关时，家用路由器多半是网段第一个地址（192.168.1.87 → 192.168.1.1） */
function guessGateway(address, netmask) {
  const ip = ipv4ToInt(address);
  const mask = ipv4ToInt(netmask || '255.255.255.0');
  if (ip == null || mask == null || mask === 0xffffffff) return null;
  const gw = ((ip & mask) + 1) >>> 0;
  const text = [gw >>> 24, (gw >>> 16) & 255, (gw >>> 8) & 255, gw & 255].join('.');
  return text === address ? null : text;
}

/** 还剩多个候选时，逐个探网关。全探不通（禁了 ICMP）就保留路由选出来的，避免一个地址都不报。 */
function confirmAlive(chosen) {
  if (chosen.length <= 1) return chosen.map((c) => c.address);
  const rows = chosen.map((c) => ({ ...c, gateway: c.gateway || guessGateway(c.address, c.netmask) }));
  const key = rows.map((c) => `${c.address}>${c.gateway || ''}`).join('|');
  const now = Date.now();
  if (probeCache.key === key && now - probeCache.at < 30000 && probeCache.addrs) return probeCache.addrs;
  const alive = [];
  let tested = 0;
  for (const c of rows) {
    if (!c.gateway) { alive.push(c.address); continue; }
    tested += 1;
    try {
      if (hooks.probe(c.address, c.gateway)) alive.push(c.address);
    } catch { /* 这条探失败 */ }
  }
  const addrs = (tested && alive.length) ? alive : chosen.map((c) => c.address);
  const uniq = [];
  for (const a of addrs) if (!uniq.includes(a)) uniq.push(a);
  probeCache = { key, at: now, addrs: uniq };
  return uniq;
}

function lanAddrs(port) {
  const chosen = pickReachable(collectIfaces(hooks.interfaces()), hooks.routes());
  return confirmAlive(chosen).map((address) => `http://${address}:${port}`);
}

/** 报给云端的地址，按好用程度排 */
function list({ port, bindHost } = {}) {
  const out = [];
  const add = (u) => { const s = String(u || '').trim().replace(/\/+$/, ''); if (/^https?:\/\//.test(s) && !out.includes(s)) out.push(s); };
  String(process.env.TOKENBANK_PUBLIC_URL || '').split(',').forEach(add);
  const open = !['127.0.0.1', '::1', 'localhost'].includes(String(bindHost || ''));
  const lan = (open && port && !fs.existsSync('/.dockerenv')) ? lanAddrs(port) : [];
  const reachable = new Set(lan.map(hostOfUrl));
  for (const url of loadSeen()) {
    const host = hostOfUrl(url);
    // 曾经从某块网卡进来过，但那块现在不是手机走得到的，就别再报
    if (lan.length && notForPhone(host) && !reachable.has(host)) continue;
    add(url);
  }
  lan.forEach(add);
  return out.slice(0, 8);
}

module.exports = {
  note,
  list,
  _internal: {
    reset: () => { seen = null; probeCache = { key: '', at: 0, addrs: null }; },
    FILE,
    pickReachable,
    parseNetstat,
    parseIpRoute,
    parseRoutePrint,
    collectIfaces,
    hooks,
  },
};
