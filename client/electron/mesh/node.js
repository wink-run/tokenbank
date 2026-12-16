// client/electron/mesh/node.js
// 设备网络节点：每台设备一个。
//
// 设备之间只有一种通道：WebSocket。
//   · 入口挂在网关已有端口的 /mesh/ws 上，不另开端口。开了中继时别的设备连进来，由这台转发。
//   · 本机连出去：能直接连到对方就直连；连不到就经我名下的一台设备中继，消息写上 to。
//   · 两台设备之间端到端加密（keys.js），中继只看到密文。
// 一个账号同一时间用同一个中继：手动指定的以最近一次为准，自动时大家挑同一台。
// 官方中继和自己的设备是同一类通路，只是优先级更低：自动先用自己的设备，转不了才连官方。
// 手动指定官方中转时就走官方。自己的设备通着时不占着官方连接。跨账号雇佣仍可按需连同一条。
// 上层只用 proxy(device, httpRequest)：把一次 HTTP 请求交给那台设备的本机网关，接口和以前一样。
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const EventEmitter = require('events');
const WebSocket = require('ws');

const identity = require('./identity');
const keys = require('./keys');
const tunnel = require('./tunnel');
const { Directory, sanitizeDescriptor, deviceLabel } = require('./directory');
const { RelayHub } = require('./relay');
const { HireChannel } = require('./hire');

const DEFAULT_PORT = 41750;
/** 以前单独开的入口。地址簿里可能还有，不再拨、也不再听 */
function retiredMeshAddr(addr) {
  return /:41750(?=$|\/)/.test(String(addr || ''));
}

/** 直连失败的原因，换成用户看得懂的话 */
function friendlyDialError(e) {
  const code = String(e?.code || e?.cause?.code || '');
  const msg = String(e?.message || e || '');
  if (code === 'ECONNREFUSED' || /ECONNREFUSED/.test(msg)) return '对方没在这个地址等连接（设备网络没开，或端口变了）';
  if (/ETIMEDOUT|timeout|超时/i.test(code + msg)) return '超时：不在同一个网络，或被防火墙挡住了';
  if (/EHOSTUNREACH|ENETUNREACH|EADDRNOTAVAIL/.test(code + msg)) return '网络不通：这个地址从这里到不了';
  if (/ENOTFOUND|EAI_AGAIN/.test(code + msg)) return '地址解析不出来';
  if (/cert|证书|unauthor|401|403|revoked|expired/i.test(msg)) return `对方不认这台的证书（${msg.slice(0, 60)}）`;
  if (/不是另一台设备/.test(msg)) return '这个地址连到的是本机自己';
  if (/socket hang up|ECONNRESET/i.test(code + msg)) return '对方把连接关掉了（这个地址已经变了，或设备网络没接住）';
  return msg.slice(0, 80) || '连不上';
}
const WS_PATH = '/mesh/ws';
const DIAL_RETRY_MS = 10000;
const FALLBACK_DIAL_AFTER_MS = 8000;
const CONNECT_TIMEOUT_MS = 4000;
/** 官方中继往往跨公网，4 秒握手经常差一点点，连上又被掐掉 */
const OFFICIAL_CONNECT_TIMEOUT_MS = 12000;
const HANDSHAKE_TIMEOUT_MS = 8000;
const HEAD_TIMEOUT_MS = 120000;
const RELAY_CHECK_MS = 15000;
const PING_MS = 15000;
/** 会话这么久没收到对方任何消息（两边每 15 秒互相 ping）就当断了，重新握手，不让一边一直显示连着 */
const SESSION_IDLE_MS = 50000;
/** 连接这么久一个字节都没收到（中继每 10 秒推状态、ping 有 pong）就当断了。经代理（TUN）的连接常常半死不活 */
const LINK_IDLE_MS = 45000;
/** 经同一条直连握手连续失败这么多次，就断开重拨：连接看着通，对方却收不到或回不来 */
const HANDSHAKE_FAILS_REDIAL = 2;
/** 云端回拨偶尔失败：上次验证过的地址先留着，这么久都没再验证过才撤掉中继资格，免得全账号来回切 */
const VERIFIED_GRACE_MS = 45 * 60 * 1000;
/** 一台设备这么久还没握上手：重新拉地址、拆掉卡住的连接再拨。平时每 10 秒仍会拨，这一轮是为了换掉已经过期的地址 */
const STUCK_REDIAL_MS = 2 * 60 * 1000;
const HIGH_WATER = 4 * 1024 * 1024;

function stableJson(d) {
  const { seq, ...rest } = d || {};
  return JSON.stringify(rest);
}

function rid() { return crypto.randomBytes(8).toString('hex'); }

/** host:port → ws URL（IPv6 要方括号） */
function wsUrl(addr) {
  const a = String(addr || '');
  if (/^wss?:\/\//.test(a)) return a;
  return `ws://${a}${WS_PATH}`;
}

/** Docker 网桥地址（172.16.0.0/12）出了容器就没人连得上，不能写进地址簿 */
function dockerBridge(ip) {
  return /^172\.(1[6-9]|2\d|3[01])\./.test(String(ip || ''));
}

function inDocker() {
  try { return fs.existsSync('/.dockerenv'); } catch { return false; }
}

/** 本机网卡上的地址（局域网、Tailscale、全局 IPv6），给别的设备直连用 */
function localAddrs(port) {
  const docker = inDocker();
  const out = [];
  let ifaces = {};
  try { ifaces = os.networkInterfaces() || {}; } catch { return out; }
  for (const list of Object.values(ifaces)) {
    for (const a of list || []) {
      if (a.internal) continue;
      if ((a.family === 'IPv4' || a.family === 4) && docker && dockerBridge(a.address)) continue;
      if (a.family === 'IPv4' || a.family === 4) out.push(`${a.address}:${port}`);
      else if ((a.family === 'IPv6' || a.family === 6) && !/^fe80:/i.test(a.address)) out.push(`[${a.address}]:${port}`);
    }
  }
  return out;
}

function hostOf(addr) {
  let s = String(addr || '').replace(/^wss?:\/\//, '').replace(/\/.*$/, '');
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    return end > 0 ? s.slice(1, end) : s;
  }
  return s.replace(/:\d+$/, '');
}

function ipv4ToInt(ip) {
  const p = String(ip || '').split('.').map((x) => Number(x));
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
}

/** 和本机某块网卡在同一个网段（按网卡掩码）。局域网直连用，不经过中继 */
function reachableHere(addr) {
  const host = hostOf(addr);
  const kind = addrKind(addr);
  let ifaces = [];
  try { ifaces = Object.values(os.networkInterfaces() || {}); } catch { return false; }
  if (kind === 'tailscale') {
    return ifaces.some((list) => (list || []).some((a) => !a.internal && (a.family === 'IPv4' || a.family === 4) && addrKind(`${a.address}:1`) === 'tailscale'));
  }
  if (kind !== 'lan') return false;
  if (host.includes(':')) {
    const prefix = host.toLowerCase().split('%')[0].split(':').slice(0, 4).join(':');
    if (!prefix) return false;
    return ifaces.some((list) => (list || []).some((a) => {
      if (a.internal || (a.family !== 'IPv6' && a.family !== 6)) return false;
      return String(a.address).split('%')[0].toLowerCase().split(':').slice(0, 4).join(':') === prefix;
    }));
  }
  const peer = ipv4ToInt(host);
  if (peer == null) return false;
  for (const list of ifaces) {
    for (const a of list || []) {
      if (a.internal || (a.family !== 'IPv4' && a.family !== 4) || dockerBridge(a.address)) continue;
      const mine = ipv4ToInt(a.address);
      const mask = ipv4ToInt(a.netmask || '255.255.255.0');
      if (mine == null || mask == null || mask === 0) continue;
      if ((mine & mask) === (peer & mask)) return true;
    }
  }
  return false;
}

/** 地址的类别，给界面标连接方式 */
function addrKind(addr) {
  const host = String(addr || '').replace(/^wss?:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) return 'tailscale';
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.|169\.254\.)/.test(host) || /^(fc|fd)/i.test(host) || host === '::1') return 'lan';
  if (host.includes(':')) return 'ipv6';
  return 'public';
}

function cleanAddrs(list) {
  const out = [];
  const seen = new Set();
  for (const raw of list || []) {
    const a = String(raw || '');
    if (!a || retiredMeshAddr(a) || seen.has(a)) continue;
    seen.add(a);
    out.push(a);
  }
  return out;
}

/**
 * 合并一台设备的直连地址。
 * 局域网发现到的是对方此刻的来源地址，放在最前。
 * 云端每次给的是一份完整快照：上次云端报过、这次没报的删掉，避免一直拨已经换掉的局域网地址。
 * 刚从局域网发现的地址云端还没跟上时先留着。
 */
function mergePeerAddrs(prev, incoming, source, now = Date.now()) {
  const prevList = cleanAddrs(prev?.direct_addrs);
  const next = cleanAddrs(incoming);
  const prevLan = cleanAddrs(prev?.lanAddrs);
  const prevCloud = cleanAddrs(prev?.cloudAddrs);
  if (source === 'lan') {
    const lanAddrs = cleanAddrs([...next, ...prevLan]).slice(0, 8);
    return {
      direct_addrs: cleanAddrs([...next, ...prevList]),
      lanAddrs,
      cloudAddrs: prevCloud,
      lanAt: now,
    };
  }
  if (source === 'cloud') {
    // 只删「上次云端有、这次没有」的。手写地址和局域网刚发现的不在这份快照里，留着
    const stale = new Set(prevCloud.filter((a) => !next.includes(a)));
    const kept = prevList.filter((a) => !stale.has(a));
    return {
      direct_addrs: cleanAddrs([...kept, ...next]),
      lanAddrs: prevLan,
      cloudAddrs: next,
      lanAt: prev?.lanAt || 0,
    };
  }
  return {
    direct_addrs: cleanAddrs([...prevList, ...next]),
    lanAddrs: prevLan,
    cloudAddrs: prevCloud,
    lanAt: prev?.lanAt || 0,
  };
}

/** 同一局域网、Tailscale 先拨，公网放后面。同一档保持原顺序，所以新发现的地址排在旧地址前面。 */
function orderDialAddrs(addrs, { relaySelf = false, reachable = reachableHere } = {}) {
  const list = [];
  for (const addr of cleanAddrs(addrs)) {
    const kind = addrKind(addr);
    const onThisNet = kind === 'lan' || kind === 'tailscale';
    const here = onThisNet ? !!reachable(addr) : false;
    if (relaySelf && !here) continue;
    if (!relaySelf && onThisNet && !here) continue;
    list.push(addr);
  }
  const rank = (addr) => {
    const kind = addrKind(addr);
    if (kind === 'lan') return 0;
    if (kind === 'tailscale') return 1;
    return 2;
  };
  return list.sort((a, b) => rank(a) - rank(b));
}

// ── 连出去的一条 WebSocket ──────────────────────────────────────────────────

class Link {
  constructor(node, addr) {
    this.node = node;
    this.addr = addr;
    this.url = wsUrl(addr);
    this.ws = null;
    this.info = null;        // registered：{ kind, device_id, relay }
    this.peers = new Set();  // 经这条连接能到的设备（中继推来的 peers）
    this.rttMs = null;
    this.closed = false;
    this.lastRecv = Date.now();
    this.hsFails = 0;
  }

  open(timeoutMs = CONNECT_TIMEOUT_MS) {
    const limit = timeoutMs;
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url, {
        handshakeTimeout: limit,
        maxPayload: 16 * 1024 * 1024,
        // 死掉的 IPv6 不要占满握手时间
        autoSelectFamily: true,
        autoSelectFamilyAttemptTimeout: 300,
      });
      this.ws = ws;
      let settled = false;
      const done = (err, v) => { if (settled) return; settled = true; clearTimeout(t); err ? reject(err) : resolve(v); };
      const t = setTimeout(() => { done(new Error('连接超时')); try { ws.terminate(); } catch { /* 已断 */ } }, limit + 2000);
      ws.on('message', (raw) => {
        this.lastRecv = Date.now();
        let msg;
        try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
        if (msg.type === 'challenge') {
          ws.send(JSON.stringify({ type: 'register', proto: 1, cert: this.node.opts.cert, sig: keys.sign(this.node.key.privateKey, `tb-mesh-register|${msg.nonce}`) }));
          return;
        }
        if (msg.type === 'registered') { this.info = msg; done(null, msg); return; }
        if (msg.type === 'error') { done(new Error(msg.message || '被拒绝')); return; }
        this.node._onLinkMessage(this, msg);
      });
      ws.on('close', () => { done(new Error('连接断开')); this.closed = true; this.node._onLinkClose(this); });
      ws.on('error', (e) => done(e));
    });
  }

  send(to, data, extra) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify({ type: 'relay', to, data, ...(extra || {}) }));
    return true;
  }

  ping() { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'ping', t: Date.now() })); }
  get buffered() { return this.ws ? this.ws.bufferedAmount : 0; }
  close() { this.closed = true; try { this.ws?.close(1000, 'bye'); } catch { /* 已断 */ } }
  /** 半死的连接 close 握手也走不完，直接断 */
  terminate() { this.closed = true; try { this.ws?.terminate(); } catch { /* 已断 */ } }
}

// ── 节点 ────────────────────────────────────────────────────────────────────

class MeshNode extends EventEmitter {
  /**
   * @param {{
   *   dir: string, userId: string|number, cert: string, issuerKeys: Array<{kid, x}>,
   *   peers?: Array<{ endpoint_id?, direct_addrs?: string[] }>, revoked?: string[],
   *   relayUrls?: string[],           官方中继（wss://…/mesh/ws）
   *   listen?: string|false,          入口监听的地址，默认 '::'（IPv4 和 IPv6）；false 表示不开入口、也不直连（只走中继）
   *   port?: number,                  入口端口，用网关已有端口，不另开
   *   publicAddr?: string,            手动填的公网地址 host:port
   *   relay?: { mode?: 'auto'|'on'|'off', pref?: 'auto'|'official'|string, prefAt?: number },
   *   gatewayPort: number, describeSelf: () => Promise<object>, presenceMs?: number,
   *   lanDiscovery?: boolean, lanPort?: number, relayDumpFile?: string, log?: Function,
   *   isDesktop?: boolean,            是否为桌面版（桌面版不能当中继）
   *   deferRelay?: boolean,          为真时不等官方中继连上就返回。云端同步要先拉地址簿，不能被这条连接挡住
   * }} opts
   */
  constructor(opts) {
    super();
    this.opts = opts;
    this.log = opts.log || ((m) => console.log(m));
    this.meshKey = `tbm_${crypto.randomBytes(24).toString('hex')}`;
    this.directory = new Directory();
    this.revoked = new Set(opts.revoked || []);
    this.sessions = new Map();     // device_id → 会话
    this.links = new Map();        // device_id → 连出去的 Link（直连，也可能同时是中继）
    this.inbound = new Map();      // device_id → 连进来的连接（RelayHub 的 conn）
    this.uplink = null;            // 经我的哪台设备中继（Link）；用官方中继时为空
    this.uplinkTarget = null;      // 'official' | device_id | 'self'
    this.official = null;          // 跨账号雇佣临时用。个人设备的数据不走这里，官方只做注册中心
    this.pending = new Map();      // req_id → 等对端响应
    this.serving = new Map();      // `${from}:${req_id}` → 本机正在处理
    this.knownPeers = new Map();   // 直连候选地址
    this._bookReady = false;       // 云端地址簿拉到之后，只认这份名单里的设备
    this._book = new Set();
    this.verifiedAddrs = [];       // 云端回拨验证过的本机地址
    this.relayStatus = null;       // 中继推来的状态
    this.seq = 0;
    this.lastSelf = '';
    this.timers = [];
    this.stopped = false;
    this.hire = new HireChannel(this);   // 雇佣：同一条通道，凭云端签的雇佣票跨账号
  }

  get selfClaims() {
    const v = identity.verifyCert(this.opts.cert, this.opts.issuerKeys);
    return v.ok ? v.claims : null;
  }

  get port() {
    if (this.server) {
      const a = this.server.address();
      if (a && typeof a === 'object') return a.port;
    }
    return this.sharedPort || 0;
  }

  async start() {
    const claims = this.selfClaims;
    if (!claims) throw new Error('本机设备证书无效或已过期');
    this.deviceId = String(claims.device_id);
    this.deviceName = claims.name || claims.device_id;
    this.key = keys.deviceKey(identity.loadOrCreateDeviceSecret(this.opts.dir));
    if (this.key.endpointId !== claims.endpoint_id) throw new Error('本机设备证书不是签给这把设备密钥的');
    this.hub = new RelayHub({
      kind: 'device',
      issuerKeys: () => this.opts.issuerKeys,
      isRevoked: (id) => this.revoked.has(id),
      selfUserId: String(this.opts.userId),
      relayEnabled: () => this.relayActive(),
      allowDevice: (id) => this.allowedPeer(id),
      dumpFile: this.opts.relayDumpFile,
      log: this.log,
      self: {
        deviceId: this.deviceId,
        name: this.deviceName,
        deliver: (from, data, conn) => this._onEnvelope(from, data, conn),
        onConnect: (conn) => this._onInbound(conn),
        onDisconnect: (conn) => this._onInboundClose(conn),
      },
    });
    if (this.opts.listen !== false) {
      try {
        await this._listen();
      } catch (e) {
        // 入口绑不上（Docker 没开 IPv6、端口被占）不能把整网停掉，改成只走中继
        this.log(`[mesh] 入口开不了（${e.message}），改为只走中继`);
        try { this.server?.close(); } catch { /* 没听上 */ }
        this.server = null;
        this.wss = null;
        this.opts.listen = false;
      }
    }
    await this.refreshSelf();
    for (const p of this.opts.peers || []) this.ensurePeer(p, 'config');
    if (this.opts.listen !== false && this.opts.lanDiscovery !== false) {
      try {
        await this._startLanDiscovery();
      } catch (e) {
        this.log(`[mesh] 局域网发现没开起来：${e.message}`);
        try { this.lan?.stop(); } catch { /* 没开起来 */ }
        this.lan = null;
      }
    }
    const every = (ms, fn) => { const t = setInterval(() => { Promise.resolve(fn()).catch((e) => this.log(`[mesh] ${e.message}`)); }, ms); t.unref?.(); this.timers.push(t); };
    every(this.opts.presenceMs || 5000, () => this.tick());
    every(RELAY_CHECK_MS, () => this._evaluateRelay());
    every(PING_MS, () => this._pingAll());
    // 官方中继连不上要等满 12 秒。云端同步只是拉地址簿，不必等这条连接
    const relayReady = this._evaluateRelay();
    if (this.opts.deferRelay) relayReady.catch((e) => this.log(`[mesh] ${e.message}`));
    else await relayReady;
    this.log(`[mesh] 已启动 device=${this.deviceName} endpoint=${this.key.endpointId.slice(0, 10)} 入口=${this.opts.listen === false ? '关' : localAddrs(this.port).join(',')}`);
    return this;
  }

  async stop() {
    this.stopped = true;
    for (const t of this.timers) { clearInterval(t); clearTimeout(t); }
    this.lan?.stop();
    for (const l of this.links.values()) l.close();
    this.uplink?.close();
    this.official?.close();
    this.hub?.close();
    for (const p of this.pending.values()) p.fail(new Error('设备网络已停止'));
    if (this.wss) { try { this.wss.close(); } catch { /* 已经关了 */ } }
    // 挂在网关端口上时，这个 server 是网关的，不能关
    if (this.server && !this.opts.shareHttp) {
      await new Promise((r) => this.server.close(() => r()));
    }
  }

  /** 云端回拨、局域网探活：这个地址后面确实是这台设备 */
  _pong(req, res) {
    const path = String(req.url || '').split('?')[0];
    if (req.method !== 'GET' || path !== '/mesh/ping') return false;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ endpoint_id: this.key.endpointId, device_id: this.deviceId }));
    return true;
  }

  /** 容器把探活挂在网关已有端口上 */
  handleHttp(req, res) {
    if (!this.opts.shareHttp || this.stopped) return false;
    return this._pong(req, res);
  }

  /** 容器把 /mesh/ws 挂在网关已有端口上。接住了返回 true */
  handleUpgrade(req, socket, head) {
    if (!this.opts.shareHttp || !this.wss || this.stopped) return false;
    if (String(req.url || '').split('?')[0] !== WS_PATH) return false;
    this.wss.handleUpgrade(req, socket, head, (ws) => this.hub.handle(ws, req));
    return true;
  }

  async _listen() {
    this.wss = new WebSocket.Server({ noServer: true, maxPayload: 16 * 1024 * 1024 });
    // 容器：不另开端口，探活和 WebSocket 由网关转过来
    if (this.opts.shareHttp) {
      this.sharedPort = this.opts.port;
      this.log(`[mesh] 入口挂在网关端口 ${this.sharedPort}，不再另开端口`);
      return;
    }
    this.server = http.createServer((req, res) => {
      if (this._pong(req, res)) return;
      res.writeHead(404); res.end();
    });
    this.server.on('upgrade', (req, socket, head) => {
      if (String(req.url || '').split('?')[0] !== WS_PATH) { socket.destroy(); return; }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.hub.handle(ws, req));
    });
    const host = this.opts.listen || '::';
    const listenOn = (h) => new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen({ host: h, port: this.opts.port ?? DEFAULT_PORT, ipv6Only: false }, () => { this.server.removeListener('error', reject); resolve(); });
    });
    try {
      await listenOn(host);
    } catch (e) {
      // 系统没开 IPv6：退回只听 IPv4
      if (host !== '::' || !['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(e.code)) throw e;
      await listenOn('0.0.0.0');
    }
  }

  /** 发给别的设备、写进地址簿的地址（host:port） */
  addrInfo() {
    if (this.opts.listen === false) return { endpoint_id: this.key.endpointId, relay_url: this.official?.url || null, direct_addrs: [] };
    // 不对外听时仍报局域网地址，同一网里的设备直连，不绕中继。公网地址只在网关对外开着时才报
    const addrs = new Set();
    // 手动或访问时记下的公网地址放最前，网卡上别的公网地址不要抢卡片上的位置
    if (this.opts.publicAddr) addrs.add(this.opts.publicAddr);
    for (const a of localAddrs(this.port)) {
      const kind = addrKind(a);
      if (this.opts.publicListen === false && kind !== 'lan' && kind !== 'tailscale') continue;
      addrs.add(a);
    }
    if (this.opts.publicListen !== false && this.observedIp) {
      addrs.add(this.observedIp.includes(':') ? `[${this.observedIp}]:${this.port}` : `${this.observedIp}:${this.port}`);
    }
    return { endpoint_id: this.key.endpointId, relay_url: this.official?.url || null, direct_addrs: [...addrs] };
  }

  /** 云端回拨验证的结果：哪些地址从外面真的连得到 */
  setVerified(addrs = [], observedIp = '') {
    const next = (addrs || []).map(String);
    const now = Date.now();
    if (next.length) {
      this.verifiedAddrs = next;
      this._verifiedAt = now;
    } else if (!this.verifiedAddrs.length || !this._verifiedAt || now - this._verifiedAt > VERIFIED_GRACE_MS) {
      this.verifiedAddrs = [];
    }
    if (observedIp) this.observedIp = String(observedIp);
  }

  // ── 中继：本机能不能当、用哪个 ──────────────────────────────────────────────

  get cloudMode() { return !!this.opts.cloud; }

  /** 本机现在替别人转发吗 */
  relayActive() {
    // 桌面版不能当中继
    if (this.opts.isDesktop) return false;
    const mode = this.opts.relay?.mode || 'auto';
    if (mode === 'off' || this.opts.listen === false) return false;
    if (mode === 'on') return true;
    // 自动：登录时要云端验证过能被连到；只在局域网里用时，开着入口就行
    return this.cloudMode ? this.verifiedAddrs.length > 0 : true;
  }

  _relayAddrs() {
    if (!this.relayActive()) return [];
    const base = this.cloudMode && this.verifiedAddrs.length ? this.verifiedAddrs : this.addrInfo().direct_addrs;
    if (!this.opts.publicAddr) return base;
    return [this.opts.publicAddr, ...base.filter((a) => a !== this.opts.publicAddr)];
  }

  /** 手动指定的中继：本机和其他设备里最近一次的为准，大家用同一个。掉线也算，否则一对端断开就把全账号打回自动，中继来回切。 */
  _relayPref() {
    let best = { value: this.opts.relay?.pref || 'auto', at: Number(this.opts.relay?.prefAt) || 0 };
    for (const d of this.directory.list()) {
      if (d.self) continue;
      const p = d.descriptor?.relay?.pref;
      if (p && Number(p.at) > best.at) best = { value: String(p.value), at: Number(p.at) };
    }
    return best;
  }

  /**
   * 选中继：手动指定的那台（含官方）；自动时优先个人设备中继，官方只做兜底。
   * 
   * 优先级（自动模式）：
   * 1. 可以当中继的个人设备（Gateway/非桌面版）- 按 device_id 排序确保所有设备选择一致
   * 2. 官方中继 - 仅当没有可用的个人中继时
   * 
   * 桌面版客户端不能当中继，不进入候选池。
   */
  _pickRelay() {
    const cands = [];
    // 桌面版不能进入候选池
    if (this.relayActive() && !this.opts.isDesktop) cands.push({ device_id: this.deviceId, self: true, addrs: [] });
    for (const d of this.directory.list()) {
      if (d.self || !d.online || !this.allowedPeer(d.device_id)) continue;
      const r = d.descriptor?.relay;
      if (r?.enabled && Array.isArray(r.addrs) && r.addrs.length) cands.push({ device_id: d.device_id, addrs: r.addrs, verified: !!r.verified });
    }
    const pref = this._relayPref();
    if (pref.value === 'official') return { target: 'official', pref };
    let missed = null;
    if (pref.value && pref.value !== 'auto') {
      const hit = cands.find((c) => c.device_id === pref.value);
      if (hit) return { target: hit.self ? 'self' : hit.device_id, addrs: hit.addrs, pref };
      missed = pref.value;
    }
    // 自动模式：优先个人设备，没有才用官方
    const pool = this.cloudMode ? cands.filter((c) => c.self || c.verified) : cands;
    pool.sort((a, b) => (a.device_id < b.device_id ? -1 : a.device_id > b.device_id ? 1 : 0));
    const hit = pool[0];
    if (!hit) return { target: 'official', pref, unavailable: missed };
    return { target: hit.self ? 'self' : hit.device_id, addrs: hit.addrs, pref, unavailable: missed };
  }

  async _evaluateRelay() {
    if (this.stopped) return;
    // 定时检查和断线重连会叠在一起。叠上时等这一轮结束再补一次，避免同时拨出两条
    if (this._relayBusy) { this._relayAgain = true; return; }
    this._relayBusy = true;
    try {
      do {
        this._relayAgain = false;
        await this._evaluateRelayOnce();
      } while (this._relayAgain && !this.stopped);
    } finally {
      this._relayBusy = false;
    }
  }

  async _evaluateRelayOnce() {
    if (this.stopped) return;
    const pick = this._pickRelay();
    this.relayPick = pick;
    if (pick.target === 'self') {
      // 本机当中继。还有设备连不上本机（只能经官方）时，官方连接留着当碰头点
      this.uplinkTarget = 'self';
      this._dropUplink();
      await this._syncOfficial();
      return;
    }
    if (pick.target === 'official') {
      // 官方中继仅作兜底：手动指定官方，或自动时没有可用的个人设备中继
      await this._useOfficialFallback(pick.pref?.value === 'official' ? 'chosen' : 'fallback');
      return;
    }
    if (this.uplink && !this.uplink.closed && this.uplinkTarget === pick.target) {
      await this._syncOfficial();
      return;
    }
    // 已经直连着那台：直接把这条当中继用（同一台设备上不能有两条连接）
    const existing = this.links.get(pick.target);
    if (existing && !existing.closed) {
      this._relayHoldUntil = 0;
      this._setUplink(existing, pick.target);
      await this._syncOfficial();
      return;
    }
    // 官方兜底还通着，手里又没有到这台的连接：先别拨。每几秒拨一次会把对端上现有的连接挤掉，人就反复掉线。
    if (this.uplinkTarget === 'official' && this.official && !this.official.closed && this._relayHoldUntil > Date.now()) return;
    // 尝试连接到设备中继前，确保官方连接可用作兜底
    if (!this.official || this.official.closed) {
      await this._ensureOfficial();
    }
    for (const addr of pick.addrs || []) {
      const link = await this._dial(addr).catch(() => null);
      if (link && link.info?.device_id === pick.target) {
        this._relayHoldUntil = 0;
        this._setUplink(link, pick.target);
        await this._syncOfficial();
        return;
      }
      if (link && !this.links.has(link.info?.device_id)) link.close();
    }
    // 自己的中继暂时连不上：已经在用官方兜底就先留着，过一会儿再试，否则才去连
    if (this.uplinkTarget === 'official' && this.official && !this.official.closed) {
      this._relayHoldUntil = Date.now() + RELAY_CHECK_MS * 2;
      return;
    }
    this._dropUplink();
    const ok = await this._useOfficialFallback();
    if (!ok) {
      this.log(`[mesh] 连不上中继 ${this._label(pick.target)}，过一会儿再试`);
      this.uplinkTarget = null;
    }
  }

  /**
   * 连官方中继（仅作兜底）。
   * reason=chosen 是手动指定官方；fallback 是自动模式下没有可用的个人设备中继。
   * 优先级：个人设备中继 > 官方中继
   */
  async _useOfficialFallback(reason = 'fallback') {
    if (this.uplinkTarget === 'official' && this.official && !this.official.closed) return true;
    this._dropUplink();
    await this._ensureOfficial();
    if (!this.official || this.official.closed) {
      this.uplinkTarget = null;
      return false;
    }
    this.log(reason === 'chosen' ? '[mesh] 中继：官方中继' : '[mesh] 个人设备中继不可用，使用官方中继兜底');
    this.uplinkTarget = 'official';
    for (const id of this.official.peers) this._greet(id);
    return true;
  }

  /** 检查本机作为中继时是否有对等设备连接 */
  _selfRelayHasPeers() {
    if (!this.hub) return false;
    // 检查是否有入站连接（对等设备连到本机）
    if (this.inbound.size > 0) return true;
    // 检查中继服务器状态：是否正在转发任何设备对
    const status = this.hub.status(String(this.opts.userId));
    if (status && status.pairs && status.pairs.length > 0) return true;
    return false;
  }

  /** 检查设备中继是否真正可用（即对等设备能通过它连接） */
  _deviceRelayUsable(deviceId) {
    if (!deviceId || deviceId === 'official') return false;
    // 本机当中继：检查是否有对等设备连接
    if (deviceId === this.deviceId || deviceId === 'self') {
      return this._selfRelayHasPeers();
    }
    // 检查到目标设备的连接是否建立
    const link = this.links.get(deviceId);
    if (!link || link.closed) return false;
    // 检查其他设备是否也能看到这个中继（通过目录）
    const d = this.directory.get(deviceId);
    if (!d || !d.online) return false;
    // 确认中继地址对其他设备可达（有验证过的地址或在局域网）
    const r = d.descriptor?.relay;
    return !!(r?.enabled && r.addrs && r.addrs.length > 0);
  }

  /**
   * 还有哪台本账号设备只能经官方到。有就把官方连接留着当碰头点：
   * 以前本机当中继时，只要有一台连上来就断开官方，只能经官方到本机的设备就一直显示「没连上」。
   * 一台都不认识时也留着，好让别的设备找到这台。
   */
  _officialNeeded() {
    if (this.uplinkTarget === 'official' || this.hire?.sessions?.size) return true;
    const ids = new Set();
    for (const d of this.directory.list()) if (!d.self) ids.add(String(d.device_id));
    for (const e of this.knownPeers.values()) if (e.device_id) ids.add(String(e.device_id));
    for (const id of this.links.keys()) ids.add(String(id));
    for (const id of this.inbound.keys()) ids.add(String(id));
    ids.delete(this.deviceId);
    if (!ids.size) return true;
    for (const id of ids) if (!this._route(id, { official: false })) return true;
    return false;
  }

  /** 按需开着或断开官方连接 */
  async _syncOfficial() {
    if (this.stopped) return;
    if (this._officialNeeded()) await this._ensureOfficial();
    else this._releaseOfficial();
  }

  /** 自己的路通了就断开官方，避免一直占着、也避免私人数据从那里过。雇佣还在进行时先留着 */
  _releaseOfficial() {
    if (this.hire?.sessions?.size) return;
    const link = this.official;
    if (!link || link.closed) { this.official = null; return; }
    this._droppingOfficial = true;
    try { link.close(); } catch { /* 已经断了 */ }
    this.official = null;
    this._droppingOfficial = false;
  }

  /** 不再经我的设备中继；那条连接要是同时是直连就留着 */
  _dropUplink() {
    const old = this.uplink;
    this.uplink = null;
    this.relayStatus = null;
    if (old) {
      old.isUplink = false;
      if (![...this.links.values()].includes(old)) old.close();
    }
  }

  /** 到官方中继的连接。个人组网只在兜底时打开；雇佣也会按需打开同一条 */
  async _ensureOfficial() {
    if (this.official && !this.official.closed) return;
    if (this._officialBusy) return;
    this._officialBusy = true;
    try {
      for (const url of this.opts.relayUrls || []) {
        const link = new Link(this, url);
        try {
          await link.open(OFFICIAL_CONNECT_TIMEOUT_MS);
          link.isOfficial = true;
          this.official = link;
          this._officialRetryMs = 2000;
          return;
        } catch (e) {
          // 连不上时一分钟内不重复记
          const now = Date.now();
          if (this._officialFailLogAt && now - this._officialFailLogAt < 60000) continue;
          this._officialFailLogAt = now;
          this.log(`[mesh] 官方中继连不上：${e.message}`);
        }
      }
    } finally { this._officialBusy = false; }
  }

  _setUplink(link, target) {
    if (this.uplink !== link) this._dropUplink();
    this.uplink = link;
    this.uplinkTarget = target;
    link.isUplink = true;
    this.log(`[mesh] 中继：${this._label(target)}`);
    // 经这个中继能到的设备：握手、交换描述
    for (const id of link.peers) this._greet(id);
  }

  _label(id) {
    const d = this.directory.get(id);
    return d ? deviceLabel(d) : id;
  }

  // ── 直连 ───────────────────────────────────────────────────────────────────

  /** 记下一个直连候选（配置、云端地址簿、局域网发现、对方描述里的地址），没连着就去连 */
  /** 云端地址簿。null 表示还没拉到，先不拦。拉到之后，不在名单里的设备不连、不给它当中继。 */
  setAddressBook(ids) {
    if (ids == null) {
      this._bookReady = false;
      this._book = new Set();
      return;
    }
    this._book = new Set((ids || []).map((id) => String(id || '')).filter(Boolean));
    this._bookReady = true;
    this._dropOutsideBook();
    this._evaluateRelay().catch(() => {});
  }

  /** 本机，或地址簿还没到，或这份名单里有它 */
  allowedPeer(id) {
    if (!this._bookReady) return true;
    if (!id || String(id) === String(this.deviceId)) return true;
    return this._book.has(String(id));
  }

  _dropOutsideBook() {
    if (!this._bookReady) return;
    for (const [id, link] of [...this.links]) {
      if (this.allowedPeer(id)) continue;
      try { (link.terminate || link.close).call(link); } catch { /* 已经断了 */ }
    }
    for (const [id, conn] of [...this.inbound]) {
      if (this.allowedPeer(id)) continue;
      try { conn.ws.close(4003, 'not in address book'); } catch { /* 已经断了 */ }
      this.inbound.delete(id);
    }
    for (const id of [...this.sessions.keys()]) {
      if (!this.allowedPeer(id)) this.sessions.delete(id);
    }
    this.hub?.dropExcept?.(this._book, this.deviceId);
  }

  ensurePeer(peer, source = 'config') {
    if (!peer || this.stopped) return;
    if (peer.device_id && !this.allowedPeer(peer.device_id)) return;
    const key = peer.endpoint_id || peer.device_id || (peer.direct_addrs || []).join(',');
    if (!key || peer.endpoint_id === this.key?.endpointId || peer.device_id === this.deviceId) return;
    const known = this.knownPeers.get(key);
    if (known) {
      const incoming = (peer.direct_addrs || []).filter((a) => a && !(known.direct_addrs || []).includes(a));
      const merged = mergePeerAddrs(known, peer.direct_addrs, source);
      const changed = merged.direct_addrs.join('\n') !== (known.direct_addrs || []).join('\n');
      Object.assign(known, merged);
      if (peer.device_id) known.device_id = peer.device_id;
      if (peer.name && !known.name) known.name = peer.name;
      if (source === 'lan' && incoming.length) this.log(`[mesh] 局域网发现 ${peer.name || known.name || key.slice(0, 10)}（${incoming.join(',')}）`);
      // 地址变了但握手还没成：马上按新地址再拨，不要守着已经换掉的旧 IP
      const ready = known.device_id && this.sessions.get(known.device_id)?.ready;
      if (changed && !ready && known.nudge) known.nudge();
      return;
    }
    const merged = mergePeerAddrs(null, peer.direct_addrs, source);
    const entry = { ...peer, ...merged, source, firstSeen: Date.now() };
    this.knownPeers.set(key, entry);
    // 没开入口（或容器没听上）也要记住地址，卡片才能和桌面版一样显示 IP；只是不去拨
    if (this.opts.listen === false) return;
    if (source === 'lan') this.log(`[mesh] 局域网发现 ${peer.name || key.slice(0, 10)}（${entry.direct_addrs.join(',')}）`);
    let dialing = false;
    let pending = false;
    let timer = null;
    const attempt = async () => {
      if (this.stopped) return;
      if (entry.device_id && !this.allowedPeer(entry.device_id)) return;
      if (dialing) { pending = true; return; }
      if (timer) { clearTimeout(timer); timer = null; }
      dialing = true;
      try {
        do {
          pending = false;
          await this._dialKnown(entry);
        } while (pending && !this.stopped);
      } finally {
        dialing = false;
      }
      if (this.stopped) return;
      timer = setTimeout(attempt, DIAL_RETRY_MS);
      timer.unref?.();
      this.timers.push(timer);
    };
    entry.nudge = () => attempt();
    attempt();
  }

  /**
   * 拨这台设备的候选地址，直到端到端握手完成。
   * WebSocket 连上但握手没回音不算成功：那条路放下，换下一个地址。
   * 这样对方局域网地址从 192.168.1.175 换成 192.168.1.212 时，不会一直守着旧地址。
   */
  async _dialKnown(entry) {
    const id = entry.device_id;
    // 直连或对方连入才停。只走官方中继时继续试直连，但不拆已经握上的会话（_abandonDirect 会看 ready）。
    const sessionReady = this._sessionReady(id) && (this.links.has(id) || this.inbound.has(id));
    // 本机是中继：别人连到这台已有的网关端口，这里不去拨对方的入口
    const relaySelf = this._pickRelay().target === 'self';
    // 两边同时连会建两条：约定 endpoint_id 小的一方连；对方迟迟不来时再自己连
    const mine = !entry.endpoint_id || this.key.endpointId < entry.endpoint_id || Date.now() - entry.firstSeen > FALLBACK_DIAL_AFTER_MS;
    entry.attempts = entry.attempts || {};
    if (sessionReady) {
      entry.waiting = false;
      entry.relayWait = false;
      return;
    }
    // 对方已经连到这台：先走这条，别让一条拨出去的旧地址把回程挡住
    if (id && this.inbound.has(id)) {
      const bad = this.links.get(id);
      if (bad && !bad.closed) this._abandonDirect(id, bad);
      this._ensureSession(id).catch(() => {});
      if (await this._waitSession(id, this.opts.handshakeTimeoutMs || HANDSHAKE_TIMEOUT_MS)) {
        entry.waiting = false;
        entry.relayWait = false;
        return;
      }
    }
    const targets = orderDialAddrs(entry.direct_addrs, { relaySelf });
    if (relaySelf && !targets.length) {
      // 不在同一个局域网：等对方连到这台中继，不去拨它家里的地址
      entry.waiting = true;
      entry.relayWait = true;
      return;
    }
    if (!(relaySelf || mine)) {
      entry.waiting = true;
      entry.relayWait = false;
      return;
    }
    entry.waiting = false;
    entry.relayWait = false;
    for (const addr of targets) {
      if (this._sessionReady(entry.device_id)) return;
      const cur = entry.device_id && this.links.get(entry.device_id);
      if (cur && !cur.closed && cur.url !== wsUrl(addr)) this._abandonDirect(entry.device_id, cur);
      try {
        const link = await this._dial(addr);
        const dev = link.info.device_id;
        entry.device_id = dev;
        if (!this.allowedPeer(dev)) {
          try { link.terminate(); } catch { /* 已经断了 */ }
          return;
        }
        if (await this._waitSession(dev, this.opts.handshakeTimeoutMs || HANDSHAKE_TIMEOUT_MS)) {
          entry.attempts[addr] = { ok: true, at: Date.now() };
          return;
        }
        entry.attempts[addr] = { ok: false, error: '连上了，但握手没有回音', at: Date.now() };
        this._abandonDirect(dev, link);
      } catch (e) {
        entry.attempts[addr] = { ok: false, error: friendlyDialError(e), at: Date.now() };
      }
    }
    // 这一轮没握上手：马上让上层拉一次地址簿，不必等每分钟的定时拉取。
    // 公网地址失败也要拉；只在局域网失败时拉，会把换了公网地址的设备一直漏掉。
    // 限流在 refreshPeerBook（20 秒），拨号每 10 秒重试不会把云端打满。
    if (!this._sessionReady(entry.device_id)) this.emit('need-peers');
  }

  /** 等这台设备的端到端会话就绪。握手完成时 MeshNode 会发出 peer。 */
  _waitSession(id, ms) {
    if (this.sessions.get(id)?.ready) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.off('peer', onPeer);
        resolve(ok);
      };
      const onPeer = (p) => { if (String(p?.device_id) === String(id)) finish(true); };
      this.on('peer', onPeer);
      const timer = setTimeout(() => finish(!!this.sessions.get(id)?.ready), ms);
      timer.unref?.();
    });
  }

  /** 这条直连握手没成：清掉未完成的会话，断开它，好让下一个地址重新握手 */
  _abandonDirect(id, link) {
    const s = this.sessions.get(id);
    if (s && !s.ready) {
      clearTimeout(s.timer);
      this.sessions.delete(id);
      try { s.reject(new Error('换一条路再握手')); } catch { /* 已经结束 */ }
    }
    if (link && !link.closed && this.links.get(id) === link && !this.sessions.get(id)?.ready) link.terminate();
  }

  /**
   * 连不上时的诊断：每台已知设备试过哪些直连地址、各自的结果，和官方中继的情况。
   * @returns {{ official: { configured: boolean, connected: boolean, peers: string[] }, peers: object[] }}
   */
  diagnose() {
    const official = {
      configured: (this.opts.relayUrls || []).length > 0,
      connected: !!(this.official && !this.official.closed),
      peers: this.official ? [...this.official.peers] : [],
    };
    const peers = [];
    for (const [key, e] of this.knownPeers) {
      peers.push({
        key,
        device_id: e.device_id || null,
        endpoint_id: e.endpoint_id || null,
        name: e.name || '',
        source: e.source,
        waiting: !!e.waiting,
        relay_wait: !!e.relayWait,
        attempts: e.relayWait ? [] : Object.entries(e.attempts || {}).map(([addr, a]) => ({ addr, ...a })),
        addrs: [...(e.direct_addrs || [])],
      });
    }
    return { official, peers };
  }

  /** 直连一个地址；连上的是本账号的另一台设备才留下。同一地址只拨一次，避免后一条把前一条挤掉 */
  _dial(addr) {
    const key = wsUrl(addr);
    for (const link of this.links.values()) {
      if (!link.closed && link.url === key) return Promise.resolve(link);
    }
    if (!this._dialing) this._dialing = new Map();
    const inflight = this._dialing.get(key);
    if (inflight) return inflight;
    const p = this._dialOnce(addr).finally(() => { this._dialing.delete(key); });
    this._dialing.set(key, p);
    return p;
  }

  async _dialOnce(addr) {
    const link = new Link(this, addr);
    const info = await link.open();
    const id = info.device_id;
    if (!id || id === this.deviceId) { link.close(); throw new Error('不是另一台设备'); }
    const prev = this.links.get(id);
    // 先占住这条新连接。后拨通的会把对端上一条挤掉，这时关掉新的、留旧的，两条就都没了。
    link.direct = true;
    this.links.set(id, link);
    link.peers.add(id);
    if (prev && prev !== link && !prev.closed) {
      prev.replaced = true;
      try { prev.close(); } catch { /* 已经断了 */ }
    }
    this.log(`[mesh] 直连 ${this._label(id)}（${addr}）`);
    this._greet(id);
    return link;
  }

  _onInbound(conn) {
    if (!this.allowedPeer(conn.deviceId)) {
      try { conn.ws.close(4003, 'not in address book'); } catch { /* 已经断了 */ }
      return;
    }
    this.inbound.set(conn.deviceId, conn);
    this._greet(conn.deviceId);
    // 这台连上来了：要是所有设备都有自己的路了，官方连接可以断开
    if (this.uplinkTarget !== 'official') this._syncOfficial().catch(() => {});
  }

  _onInboundClose(conn) {
    if (this.inbound.get(conn.deviceId)?.ws === conn.ws) this.inbound.delete(conn.deviceId);
    this._refreshOnline(conn.deviceId);
    // 这台没别的路了：马上把官方连接接回来当兜底
    if (this.uplinkTarget !== 'official') this._syncOfficial().catch(() => {});
  }

  _onLinkMessage(link, msg) {
    if (msg.type === 'relay') {
      // 跨账号（雇佣）的只会从官方中继来
      if (msg.from_user && String(msg.from_user) !== String(this.opts.userId)) {
        if (link === this.official) this.hire.onEnvelope(String(msg.from_user), String(msg.from), msg.data);
        return;
      }
      this._onEnvelope(String(msg.from), msg.data, link);
      return;
    }
    if (msg.type === 'peers') {
      link.peers = new Set((msg.devices || []).map((d) => String(d.device_id)));
      if (link.direct && link.info?.device_id) link.peers.add(link.info.device_id);
      // 官方连接上的设备也打招呼：_route 先走直连和自己的中继，只有别的路都不通才用官方
      for (const id of link.peers) if (this.allowedPeer(id)) this._greet(id);
      for (const d of this.directory.list()) if (!d.self) this._refreshOnline(d.device_id);
      return;
    }
    if (msg.type === 'peer_offline') {
      if (msg.to_user && String(msg.to_user) !== String(this.opts.userId)) { this.hire.onPeerOffline(String(msg.to_user), String(msg.to)); return; }
      this._refreshOnline(String(msg.to));
      return;
    }
    if (msg.type === 'relay_status') { if (link === this.uplink || (link === this.official && this.uplinkTarget === 'official')) this.relayStatus = msg; return; }
    if (msg.type === 'pong') { link.rttMs = Date.now() - Number(msg.t); }
  }

  _onLinkClose(link) {
    const id = link.info?.device_id;
    for (const [k, l] of this.links) if (l === link) this.links.delete(k);
    const official = this.official === link;
    if (official) this.official = null;
    if (this.uplink === link) {
      // 同一台已经有新连接：沿用它，不要清掉中继再拨一次
      const live = id && this.links.get(id);
      if (live && !live.closed) {
        this.uplink = live;
        live.isUplink = true;
        this.uplinkTarget = id;
      } else {
        this.uplink = null;
        this.uplinkTarget = null;
        this.relayStatus = null;
      }
    }
    const uplinkGone = !this.uplink || this.uplink.closed;
    if (!this.stopped && !this._droppingOfficial) {
      // 官方连接断开：总是尝试重连（可能是网络抖动或临时不可达）
      if (official) {
        const wait = this._officialRetryMs || 2000;
        this._officialRetryMs = Math.min(wait * 2, 30000);
        this.log(`[mesh] 官方中继断开，${wait}ms 后重连`);
        setTimeout(() => this._evaluateRelay().catch(() => {}), wait).unref?.();
      } else if (link.isUplink && uplinkGone) {
        setTimeout(() => this._evaluateRelay().catch(() => {}), 500).unref?.();
      }
    }
    for (const d of this.directory.list()) if (!d.self) this._refreshOnline(d.device_id);
  }

  /**
   * 到某台设备怎么走：直连 → 经我的设备中继 → 官方中继。
   * 官方只要连着、对方也在上面就能用（端到端加密，中继只看到密文）。以前只有本机选了官方才肯用，
   * 两边选的中继不一样时，一边经官方发过来，另一边回不去，就成了一边连着、一边没连上。
   * @param {{ official?: boolean }} [opts] official=false：不算官方，判断还要不要留着官方连接时用
   */
  _route(id, opts = {}) {
    // 不在云端地址簿里的，是别的账号。不直连，也不经别人的中继去找它。
    if (!this.allowedPeer(id)) return null;
    const link = this.links.get(id);
    if (link && !link.closed) return { kind: 'direct', addr: link.addr, send: (data) => link.send(id, data), buffered: () => link.buffered, link };
    const conn = this.inbound.get(id);
    if (conn && conn.ws.readyState === 1) {
      return { kind: 'direct', addr: conn.remote, send: (data) => this.hub.sendTo(String(this.opts.userId), id, data), buffered: () => conn.ws.bufferedAmount };
    }
    const up = this.uplink;
    if (up && !up.closed && this.allowedPeer(this.uplinkTarget) && up.peers.has(id)) return { kind: 'relay', send: (data) => up.send(id, data), buffered: () => up.buffered, link: up };
    const of = this.official;
    const viaOfficial = () => ((of && !of.closed && of.peers.has(id))
      ? { kind: 'relay', official: true, send: (data) => of.send(id, data), buffered: () => of.buffered, link: of }
      : null);
    // 手动指定了官方中继：对方在官方上就走官方，哪怕它还挂在别的设备上。
    // 不在官方上（还没收到这个设置）时仍经别的设备转，设置才传得过去
    if (opts.official !== false && this._relayPref().value === 'official') {
      const r = viaOfficial();
      if (r) return r;
    }
    // 直连着的另一台设备开着中继、对方也连在它上面：经它转，不必绕官方
    for (const l of this.links.values()) {
      if (l === up || l.closed || !l.info?.relay || !l.peers.has(id)) continue;
      // 中继必须是地址簿里的自己人。别的账号的设备不能拿来转。
      if (!this.allowedPeer(l.info.device_id)) continue;
      return { kind: 'relay', send: (data) => l.send(id, data), buffered: () => l.buffered, link: l };
    }
    if (opts.official === false) return null;
    return viaOfficial();
  }

  // ── 端到端会话 ─────────────────────────────────────────────────────────────

  /** 有通路了：跟它握手、交换描述（只由 device_id 小的一方主动，免得两边同时发起） */
  _greet(id) {
    if (!id || id === this.deviceId || !this.allowedPeer(id) || this.sessions.get(id)?.ready) return;
    if (this.deviceId < id || this.links.has(id)) this._ensureSession(id).catch(() => {});
  }

  _ensureSession(id) {
    const cur = this.sessions.get(id);
    if (cur?.ready) return Promise.resolve(cur);
    if (cur?.promise) return cur.promise;
    const route = this._route(id);
    if (!route) return Promise.reject(Object.assign(new Error(`${this._label(id)} 离线`), { status: 404 }));
    const sid = rid() + rid();
    const eph = keys.ephemeral();
    const s = { sid, eph, initiator: true, ready: false, n: 0, seen: new Set(), link: route.link || null };
    s.hello = { t: 'hello', sid, cert: this.opts.cert, eph: eph.pub, sig: keys.sign(this.key.privateKey, `tb-mesh-hello|${sid}|${eph.pub}|${id}`) };
    s.promise = new Promise((resolve, reject) => {
      s.resolve = resolve;
      s.reject = reject;
      s.timer = setTimeout(() => {
        if (s.ready) return;
        if (this.sessions.get(id) === s) this.sessions.delete(id);
        this._onHandshakeTimeout(id, s, route);
        reject(new Error(`和 ${this._label(id)} 握手超时`));
      }, this.opts.handshakeTimeoutMs || HANDSHAKE_TIMEOUT_MS);
      s.timer.unref?.();
    });
    s.promise.catch(() => {});
    this.sessions.set(id, s);
    route.send(s.hello);
    return s.promise;
  }

  /** 握手没回音：记一笔；经同一条直连连续失败就断开重拨（连接看着通，对方那头已经不认这条了） */
  _onHandshakeTimeout(id, s, route) {
    const now = Date.now();
    const via = route.official ? '经官方中继' : route.kind === 'relay' ? '经设备中继' : `直连 ${route.addr || ''}`.trim();
    if (!this._hsLogAt) this._hsLogAt = new Map();
    if (now - (this._hsLogAt.get(id) || 0) > 60000) {
      this._hsLogAt.set(id, now);
      this.log(`[mesh] 和 ${this._label(id)} 握手没有回音（${via}）`);
    }
    const link = s.link;
    if (!link || link.closed || route.kind !== 'direct' || this.links.get(id) !== link) return;
    link.hsFails = (link.hsFails || 0) + 1;
    if (link.hsFails >= HANDSHAKE_FAILS_REDIAL) {
      this.log(`[mesh] 到 ${this._label(id)} 的直连握手连续 ${link.hsFails} 次没回音，断开重拨`);
      link.terminate();
    }
  }

  /** 对方的证书：本账号、没被吊销、确实是那台设备；返回 claims 或 null */
  _checkPeerCert(cert, from) {
    const v = identity.verifyCert(cert, this.opts.issuerKeys);
    if (!v.ok) return null;
    const check = identity.checkPeer(cert, { issuerKeys: this.opts.issuerKeys, remoteEndpointId: v.claims.endpoint_id, selfUserId: this.opts.userId, revoked: this.revoked });
    if (!check.ok) { this.log(`[mesh] 拒绝 ${String(v.claims.device_id).slice(0, 10)}：${check.reason}`); this.emit('rejected', { device_id: v.claims.device_id, reason: check.reason }); return null; }
    if (String(check.claims.device_id) !== String(from)) return null;
    return check.claims;
  }

  /** 握手应答、nosession 从消息来的那条路回去：本机选的路对方可能收不到 */
  _reply(from, via, data) {
    if (via instanceof Link) { if (!via.closed && via.send(from, data)) return true; }
    else if (via?.ws && this.hub?.sendTo(String(this.opts.userId), from, data)) return true;
    return !!this._route(from)?.send(data);
  }

  _onEnvelope(from, data, via) {
    if (!data || typeof data !== 'object' || !from) return;
    if (data.t === 'hello') {
      const claims = this._checkPeerCert(data.cert, from);
      if (!claims || !keys.verify(claims.endpoint_id, `tb-mesh-hello|${data.sid}|${data.eph}|${this.deviceId}`, data.sig)) return;
      const cur = this.sessions.get(from);
      // 两边同时发起：endpoint_id 小的一方当发起方，另一方让开。
      // 把自己的 hello 从对方来的这条路再发一遍：先前那份可能走了对方收不到的路，两边就会一直互相等
      if (cur && !cur.ready && cur.initiator && this.key.endpointId < claims.endpoint_id) {
        if (cur.hello) this._reply(from, via, cur.hello);
        return;
      }
      const eph = keys.ephemeral();
      const k = keys.sessionKeys({ privateKey: eph.privateKey, myPub: eph.pub, peerPub: data.eph, sid: data.sid, initiator: false });
      const s = { sid: data.sid, initiator: false, ready: true, send: k.send, recv: k.recv, n: 0, seen: new Set(), endpointId: claims.endpoint_id, claims, lastRecv: Date.now() };
      if (cur?.resolve) { clearTimeout(cur.timer); s.promise = Promise.resolve(s); cur.resolve(s); }
      this.sessions.set(from, s);
      this._reply(from, via, { t: 'hello_ack', sid: data.sid, cert: this.opts.cert, eph: eph.pub, sig: keys.sign(this.key.privateKey, `tb-mesh-ack|${data.sid}|${data.eph}|${eph.pub}|${from}`) });
      this._onSessionReady(from, claims);
      return;
    }
    if (data.t === 'hello_ack') {
      const s = this.sessions.get(from);
      if (!s || s.ready || s.sid !== data.sid) return;
      const claims = this._checkPeerCert(data.cert, from);
      if (!claims || !keys.verify(claims.endpoint_id, `tb-mesh-ack|${data.sid}|${s.eph.pub}|${data.eph}|${this.deviceId}`, data.sig)) return;
      const k = keys.sessionKeys({ privateKey: s.eph.privateKey, myPub: s.eph.pub, peerPub: data.eph, sid: s.sid, initiator: true });
      Object.assign(s, { ready: true, send: k.send, recv: k.recv, endpointId: claims.endpoint_id, claims, lastRecv: Date.now() });
      if (s.link) s.link.hsFails = 0;
      clearTimeout(s.timer);
      s.resolve(s);
      this._onSessionReady(from, claims);
      return;
    }
    if (data.t === 'nosession') {
      const s = this.sessions.get(from);
      if (s && s.sid === data.sid) {
        this.sessions.delete(from);
        for (const p of this.pending.values()) if (p.device === from) p.fail(new Error(`${this._label(from)} 重启过，请重试`));
        this._refreshOnline(from);
        // 对方已经没有这个会话：马上重新握手，不等哪边先发起
        this._ensureSession(from).catch(() => {});
      }
      return;
    }
    if (data.t === 'box') {
      const s = this.sessions.get(from);
      if (!s || !s.ready || s.sid !== data.sid) { this._reply(from, via, { t: 'nosession', sid: data.sid }); return; }
      if (s.seen.has(data.n)) return;
      const msg = keys.open(s.recv, data.n, data.c);
      if (!msg) return;
      s.seen.add(data.n);
      s.lastRecv = Date.now();
      if (s.seen.size > 4096) s.seen = new Set([...s.seen].slice(-2048));
      this._dispatch(from, msg).catch((e) => this.log(`[mesh] 处理 ${msg.type} 出错：${e.message}`));
    }
  }

  _onSessionReady(id, claims) {
    if (this.revoked.has(claims.endpoint_id)) return;
    this.log(`[mesh] 已连上 ${claims.name || id}（${this._route(id)?.kind === 'relay' ? '经中继' : '直连'}）`);
    this._send(id, { type: 'presence', descriptor: this.directory.self }).catch(() => {});
    this.emit('peer', { device_id: id, name: claims.name });
  }

  async _send(id, obj) {
    const s = await this._ensureSession(id);
    const route = this._route(id);
    if (!route) throw Object.assign(new Error(`${this._label(id)} 离线`), { status: 404 });
    s.n += 1;
    if (route.send({ t: 'box', sid: s.sid, ...keys.seal(s.send, s.n, obj) }) === false) throw new Error('设备连接已断开');
    // 对方读得慢：等缓冲降下来再发，免得内存堆积
    const deadline = Date.now() + 30000;
    while (route.buffered() > HIGH_WATER) {
      if (this.stopped || route.link?.closed || Date.now() > deadline) throw new Error('设备传输阻塞，请查询任务状态');
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  async _dispatch(from, m) {
    if (m.type === 'presence' && m.descriptor) {
      const s = this.sessions.get(from);
      let d;
      try { d = sanitizeDescriptor({ ...m.descriptor, device_id: from }); } catch { return; }
      this.directory.applyPresence({ endpoint_id: s?.endpointId, device_id: from }, d);
      for (const a of d.relay?.addrs || []) this.ensurePeer({ device_id: from, endpoint_id: s?.endpointId, direct_addrs: [a] }, 'presence');
      this._refreshOnline(from);
      return;
    }
    if (m.type === 'ping') { await this._send(from, { type: 'pong', t: m.t }); return; }
    if (m.type === 'pong') { const s = this.sessions.get(from); if (s) s.rttMs = Date.now() - Number(m.t); return; }
    if (m.type === 'http_request') { this._serve(from, m); return; }
    if (m.type === 'cancel') { this.serving.get(`${from}:${m.req_id}`)?.cancel(); return; }
    tunnel.deliverResponse(this.pending, from, m);
  }

  // ── HTTP 请求 ──────────────────────────────────────────────────────────────

  /**
   * 把一次 HTTP 请求交给某台设备的本机网关。
   * @returns {Promise<{ status, headers, chunks: AsyncIterable<Buffer> }>}
   */
  async proxy(deviceId, req) {
    const id = String(deviceId);
    const reqId = rid();
    const method = String(req.method || 'GET').toUpperCase();
    const pathOnly = String(req.path || '').split('?')[0];
    // 只详细记「派一个智能体任务」。后面每秒查进度不在这里打，避免刷屏
    const agentPost = method === 'POST' && pathOnly === '/v1/agent/responses';
    const route = this._route(id);
    const via = !route ? '没有通路' : route.official ? '经官方中继' : route.kind === 'relay' ? '经设备中继' : '直连';
    if (agentPost) this.log(`[mesh] 发出智能体任务 → ${this._label(id)}（${via}）`);
    const started = Date.now();
    let p;
    try {
      p = await tunnel.openRequest(this.pending, {
        peer: id, reqId, req, timeoutMs: HEAD_TIMEOUT_MS, label: this._label(id), send: (obj) => this._send(id, obj),
      });
    } catch (e) {
      // 查询进度失败由跟任务的那一侧记「状态变了才打」；派任务失败在这里记一次
      if (agentPost) this.log(`[mesh] 智能体任务没送到 ${this._label(id)}（${Date.now() - started}ms，${via}）：${e.message}`);
      throw e;
    }
    if (agentPost) this.log(`[mesh] ${this._label(id)} 已应答 HTTP ${p.status}（${Date.now() - started}ms，${via}）`);
    return p;
  }

  _serve(from, m) {
    tunnel.serveRequest(this.serving, {
      peer: from, m, send: (obj) => this._send(from, obj),
      ctx: { gatewayPort: this.opts.gatewayPort, meshKey: this.meshKey, fromDeviceId: from, log: this.log },
    });
  }

  // ── 描述、在线状态 ─────────────────────────────────────────────────────────

  async refreshSelf() {
    const raw = await this.opts.describeSelf();
    const hubStatus = this.hub ? this.hub.status(String(this.opts.userId)) : null;
    const relay = {
      enabled: this.relayActive(),
      addrs: this._relayAddrs(),
      verified: this.cloudMode ? this.verifiedAddrs.length > 0 : false,
      sessions: hubStatus ? hubStatus.pairs.length : 0,
      serving: hubStatus ? hubStatus.pairs.map((p) => [p.a, p.b]) : [],
    };
    if (this.opts.relay?.prefAt) relay.pref = { value: this.opts.relay.pref || 'auto', at: Number(this.opts.relay.prefAt) };
    const draft = sanitizeDescriptor({ ...raw, device_id: this.deviceId, name: this.deviceName, seq: this.seq, relay });
    if (stableJson(draft) !== this.lastSelf) {
      this.seq += 1;
      this.lastSelf = stableJson(draft);
      draft.seq = this.seq;
      this.directory.setSelf(draft);
      return true;
    }
    return false;
  }

  async tick() {
    if (this.stopped) return;
    const changed = await this.refreshSelf();
    // 网卡地址变了（换了 Wi-Fi、DHCP 换了 IP）马上报出去，别的设备不用干等半小时
    const addrSig = (this.addrInfo().direct_addrs || []).join('\n');
    if (this._addrSig == null) this._addrSig = addrSig;
    else if (this._addrSig !== addrSig) {
      this._addrSig = addrSig;
      this.log('[mesh] 本机网卡地址变了');
      this.emit('addrs');
    }
    const now = Date.now();
    for (const [id, s] of [...this.sessions]) {
      if (!s.ready) continue;
      // 对方早就不回了（重启、换了会话、回包的路断了）：这边也不能一直当连着
      if (s.lastRecv && now - s.lastRecv > SESSION_IDLE_MS) {
        this.log(`[mesh] ${this._label(id)} ${Math.round((now - s.lastRecv) / 1000)} 秒没有回应，重新握手`);
        this.sessions.delete(id);
        this._refreshOnline(id);
        continue;
      }
      if (changed) this._send(id, { type: 'presence', descriptor: this.directory.self }).catch(() => {});
      this._refreshOnline(id);
    }
    this._regreet();
    this._noteStuck(now);
    // 中继选择跟着描述变（谁开了中继、谁改了手动指定）
    const pick = this._pickRelay();
    if (pick.target !== this.uplinkTarget) await this._evaluateRelay();
    else if (this.uplinkTarget !== 'official') await this._syncOfficial();
  }

  /**
   * 端到端会话已经就绪。走官方中继时没有直连 link，也算连上。
   * 不能只认直连或对方连入，否则中继上已经握上手的会被当成没连上，拆掉重拨。
   */
  _sessionReady(id) {
    return !!(id && this.sessions.get(id)?.ready);
  }

  /**
   * 还没握上手的记一笔。超过两分钟仍没连上就喊一次，让上层重新拉地址簿再拨。
   * 已经连上的（含只走官方中继）清掉计时。同一台两分钟内只喊一次，避免每 5 秒都重来一遍。
   */
  _noteStuck(now = Date.now()) {
    const wait = this.opts.stuckRedialMs || STUCK_REDIAL_MS;
    let stuck = false;
    for (const entry of this.knownPeers.values()) {
      if (this._sessionReady(entry.device_id)) { entry.downSince = 0; continue; }
      if (!entry.downSince) { entry.downSince = now; continue; }
      if (now - entry.downSince < wait) continue;
      if (now - (entry.stuckNoted || 0) < wait) continue;
      entry.stuckNoted = now;
      stuck = true;
    }
    if (stuck) this.emit('stuck');
  }

  /**
   * 刷新前清掉云端地址簿留下的直连地址。已经握上手的不拆。
   * 局域网刚发现的地址留着。下一轮登记到的地址再写回来。
   */
  forgetCloudAddrs() {
    for (const entry of this.knownPeers.values()) {
      const lan = cleanAddrs(entry.lanAddrs);
      entry.cloudAddrs = [];
      entry.direct_addrs = lan;
      entry.attempts = {};
      const id = entry.device_id;
      // 已经握上手的不拆，含只走官方中继、没有直连 link 的。
      if (this._sessionReady(id)) continue;
      const link = id && this.links.get(id);
      if (link && !link.closed) this._abandonDirect(id, link);
    }
  }

  /**
   * 手动刷新或长时间连不上：拆掉已经失败的连接，马上再拨。
   * 已经握上手的不动（含官方中继）。正在等回音的也不拆，拆掉再拨会把快成的握手回退掉。
   * @returns {number} 重新拨了几台
   */
  reconnectStuck() {
    const now = Date.now();
    let n = 0;
    for (const entry of this.knownPeers.values()) {
      const id = entry.device_id;
      const s = id ? this.sessions.get(id) : null;
      if (s?.ready) { entry.downSince = 0; continue; }
      // 握手计时还在：这条路还没超时，留着等回音。
      if (s?.timer) continue;
      if (id) {
        const link = this.links.get(id);
        if (s) this._abandonDirect(id, link);
        else if (link && !link.closed) link.terminate();
      }
      entry.waiting = false;
      entry.stuckNoted = now;
      if (!entry.downSince) entry.downSince = now;
      if (typeof entry.nudge === 'function') entry.nudge();
      n += 1;
    }
    if (n) this.log(`[mesh] 重新连接 ${n} 台还没握上手的设备`);
    return n;
  }

  /** 有路但没会话的设备：重新握手。以前只在连接或设备列表变化时打一次招呼，失败一次就一直连不上 */
  _regreet() {
    const ids = new Set();
    for (const d of this.directory.list()) if (!d.self) ids.add(String(d.device_id));
    for (const e of this.knownPeers.values()) if (e.device_id) ids.add(String(e.device_id));
    for (const l of [...this.links.values(), this.uplink, this.official]) for (const id of l?.peers || []) ids.add(String(id));
    for (const id of this.inbound.keys()) ids.add(String(id));
    ids.delete(this.deviceId);
    for (const id of ids) {
      if (this.sessions.has(id) || !this._route(id)) continue;
      this._ensureSession(id).catch(() => {});
    }
  }

  _pathFor(id) {
    const r = this._route(id);
    const s = this.sessions.get(id);
    if (!r) return null;
    if (r.kind === 'direct') return { kind: 'direct', addr: r.addr, addr_kind: addrKind(r.addr), rttMs: s?.rttMs ?? r.link?.rttMs ?? null };
    const official = !!r.official;
    const dev = official ? null : r.link?.info?.device_id || this.uplinkTarget;
    return {
      kind: 'relay', relay_kind: official ? 'official' : 'device',
      relay_device: dev, via: official ? '官方中继' : this._label(dev), rttMs: s?.rttMs ?? null,
    };
  }

  _refreshOnline(id) {
    const d = this.directory.get(id);
    if (!d) return;
    const path = this._pathFor(id);
    if (path && this.sessions.get(id)?.ready) {
      if (!d.online) { d.online = true; d.lastSeen = Date.now(); }
      this.directory.setPath(id, path);
    } else if (d.online) {
      for (const p of this.pending.values()) if (p.device === id) p.fail(Object.assign(new Error(`${this._label(id)} 连接已断开，请确认远端任务状态`), { status: 502 }));
      this.directory.markOffline(id);
      this.log(`[mesh] ${deviceLabel(d)} 断开`);
      this.emit('peer-offline', { device_id: id });
    }
  }

  _pingAll() {
    const now = Date.now();
    for (const l of new Set([this.uplink, this.official, ...this.links.values()])) {
      if (!l || l.closed) continue;
      if (now - l.lastRecv > (this.opts.linkIdleMs || LINK_IDLE_MS)) {
        this.log(`[mesh] 到 ${l.isOfficial ? '官方中继' : this._label(l.info?.device_id || l.addr)} 的连接 ${Math.round((now - l.lastRecv) / 1000)} 秒没收到任何消息，断开重连`);
        l.terminate();
        continue;
      }
      l.ping();
    }
    for (const [id, s] of this.sessions) if (s.ready) this._send(id, { type: 'ping', t: Date.now() }).catch(() => {});
  }

  /** 本机作为中继，正在转发哪些设备之间的连接；本机用的中继是哪台 */
  relayInfo() {
    const hub = this.hub ? this.hub.status(String(this.opts.userId)) : { pairs: [] };
    return {
      active: this.relayActive(),
      serving: hub.pairs.map((p) => [p.a, p.b]),
      using: this.uplinkTarget,
      using_label: this.uplinkTarget === 'official' ? '官方中继' : this.uplinkTarget === 'self' ? '本机' : this.uplinkTarget ? this._label(this.uplinkTarget) : null,
      pref: this._relayPref(),
      unavailable: this.relayPick?.unavailable || null,
    };
  }

  /** 改手动指定的中继：记下时间，经描述发给其他设备，大家都换过去 */
  setRelayPref(value) {
    this.opts.relay = { ...(this.opts.relay || {}), pref: value || 'auto', prefAt: Date.now() };
    this._relayHoldUntil = 0;
    return this.tick();
  }

  setRelayMode(mode) {
    this.opts.relay = { ...(this.opts.relay || {}), mode: ['on', 'off'].includes(mode) ? mode : 'auto' };
    return this.tick();
  }

  // ── 证书、吊销、鉴权 ───────────────────────────────────────────────────────

  setRevoked(ids = []) {
    this.revoked = new Set((ids || []).map(String).filter(Boolean));
    for (const [id, s] of [...this.sessions]) {
      if (s.endpointId && this.revoked.has(s.endpointId)) {
        this.log(`[mesh] ${this._label(id)} 已被吊销，断开`);
        this.sessions.delete(id);
        this.links.get(id)?.close();
        try { this.inbound.get(id)?.ws.close(4003, 'revoked'); } catch { /* 已断 */ }
        for (const p of this.pending.values()) if (p.device === id) p.fail(Object.assign(new Error(`${this._label(id)} 连接已断开，请确认远端任务状态`), { status: 502 }));
        this.directory.markOffline(id);
      }
    }
  }

  updateCert(cert, issuerKeys) {
    this.opts.cert = cert;
    if (Array.isArray(issuerKeys) && issuerKeys.length) this.opts.issuerKeys = issuerKeys;
  }

  /** 只有设备网络转进来的请求才带这把 Key；外部调用方拿不到 */
  isMeshKey(key) {
    const k = String(key || '');
    return k.length === this.meshKey.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(this.meshKey));
  }

  isMeshRequest(headers = {}) {
    const auth = String(headers.authorization || '');
    const key = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    return !!headers['x-tb-mesh-from'] && this.isMeshKey(key);
  }

  async _startLanDiscovery() {
    const { LanDiscovery } = require('./lan-discovery');
    this.lan = new LanDiscovery({
      endpointId: this.key.endpointId,
      meshPort: this.port,
      cert: this.opts.cert,
      selfUserId: this.opts.userId,
      issuerKeys: this.opts.issuerKeys,
      revoked: this.revoked,
      port: this.opts.lanPort,
      onPeer: (peer) => this.ensurePeer(peer, 'lan'),
      log: this.log,
    });
    await this.lan.start();
  }
}

module.exports = { MeshNode, Link, localAddrs, addrKind, reachableHere, wsUrl, DEFAULT_PORT, friendlyDialError, mergePeerAddrs, orderDialAddrs };
