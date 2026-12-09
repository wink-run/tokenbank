// client/electron/mesh/hire.js
// 雇佣走设备通道：和本人设备之间是同一条通道、同一套握手和加密、同一套接口，只是多一张云端签的雇佣票。
//
//   雇佣方  ──官方中继（凭票跨账号放行）──▶  出租方
//   hello {sid, cert, eph, sig, ticket}      出租方核对：票是云端签的、写的是本机、对方证书就是票上的那台设备
//   hello_ack {sid, cert, eph, sig}          雇佣方核对：对方证书就是票上的出租方设备
//   box: http_request / cancel            → 和本人设备之间一样（mesh/tunnel.js），转给出租方本机网关
//   box: http_head / chunk / done / error ←
//
// 接口和本人设备完全一样（POST /v1/agent/responses、GET 查进度、/cancel、GET /v1/mesh/files/<凭证>），
// 区别只在权限：雇来的连接只能建票上这一单、查它、停它、拉它的成品；别的路径一律 403。
// 本机网关看到请求带着这张票的凭证（x-tb-hire），就按雇佣的规矩办（hire-order.js）：只跑出租的智能体、
// 隔离目录、安全审查、脱敏、先结算再交结果。云端只签票、记账，看不到提示词和结果。
'use strict';

const crypto = require('crypto');
const EventEmitter = require('events');
const identity = require('./identity');
const keys = require('./keys');
const tunnel = require('./tunnel');

const HANDSHAKE_TIMEOUT_MS = 10000;
const HEAD_TIMEOUT_MS = 120000;

function rid() { return crypto.randomBytes(16).toString('hex'); }

/**
 * 雇来的连接上允许的请求：只有票上这一单。
 * @returns {boolean}
 */
function hireAllowed(method, rawPath, tid) {
  const m = String(method || '').toUpperCase();
  const p = String(rawPath || '').split('?')[0];
  if (p.includes('..') || p.includes('//')) return false;
  const id = encodeURIComponent(String(tid || ''));
  if (m === 'POST' && p === '/v1/agent/responses') return true;
  if (m === 'GET' && p === `/v1/agent/responses/${id}`) return true;
  if (m === 'POST' && p === `/v1/agent/responses/${id}/cancel`) return true;
  // 成品凭证本身是随机的；网关另外核对它属于这一单
  if (m === 'GET' && /^\/v1\/mesh\/files\/[A-Za-z0-9_-]{8,64}$/.test(p)) return true;
  return false;
}

class HireChannel extends EventEmitter {
  /** @param {import('./node').MeshNode} node */
  constructor(node) {
    super();
    this.node = node;
    this.sessions = new Map();   // `${user}:${device}` → 会话
    this.pending = new Map();    // 雇佣方：req_id → 等出租方响应
    this.serving = new Map();    // 出租方：`${会话}:${req_id}` → 正在处理
    this.grants = new Map();     // 出租方：本机发给这张票的凭证 → { claims, hirerName }
  }

  get log() { return this.node.log; }

  _official() {
    const l = this.node.official;
    return l && !l.closed ? l : null;
  }

  _sendRaw(user, device, data, ticket) {
    const l = this._official();
    if (!l) return false;
    return l.send(device, data, { to_user: user, ...(ticket ? { ticket } : {}) });
  }

  async _sendBox(key, obj) {
    const s = this.sessions.get(key);
    if (!s || !s.ready) throw Object.assign(new Error('雇佣连接断了'), { code: 'unreachable' });
    s.n += 1;
    if (!this._sendRaw(s.user, s.device, { t: 'box', sid: s.sid, ...keys.seal(s.send, s.n, obj) }, s.ticket)) {
      throw Object.assign(new Error('连不上官方中继'), { code: 'unreachable' });
    }
  }

  // ── 雇佣方 ────────────────────────────────────────────────────────────────

  /**
   * 凭票连上出租方的设备（握手）。
   * @returns {Promise<{ key: string, claims: object }>} key 交给 proxy
   */
  async connect(ticket) {
    const v = identity.verifyHireTicket(ticket, this.node.opts.issuerKeys);
    if (!v.ok) throw new Error(`雇佣票无效：${v.reason}`);
    const c = v.claims;
    if (String(c.hd) !== this.node.deviceId || String(c.he) !== this.node.key.endpointId) throw new Error('雇佣票不是签给这台设备的');
    if (!this._official()) await this.node._ensureOfficial();
    if (!this._official()) throw Object.assign(new Error('连不上官方中继'), { code: 'unreachable' });
    const key = `${c.wu}:${c.wd}`;
    await this._handshake(key, c, ticket);
    return { key, claims: c };
  }

  /** 和 node.proxy 一样：一次 HTTP 请求交给出租方的本机网关 */
  proxy(key, req) {
    const s = this.sessions.get(key);
    return tunnel.openRequest(this.pending, {
      peer: key, reqId: rid(), req, timeoutMs: HEAD_TIMEOUT_MS, label: s?.name || '出租方设备',
      send: (obj) => this._sendBox(key, obj),
    });
  }

  _handshake(key, c, ticket) {
    const cur = this.sessions.get(key);
    if (cur?.ready && cur.ticket === ticket) return Promise.resolve(cur);
    const sid = rid();
    const eph = keys.ephemeral();
    const s = { key, user: String(c.wu), device: String(c.wd), endpoint: String(c.we), sid, eph, ticket, initiator: true, ready: false, n: 0, seen: new Set(), claims: c };
    const promise = new Promise((resolve, reject) => {
      s.resolve = resolve;
      s.timer = setTimeout(() => { if (!s.ready) { this.sessions.delete(key); reject(Object.assign(new Error('出租方设备没有回应（可能不在线或没开设备网络）'), { code: 'unreachable' })); } }, HANDSHAKE_TIMEOUT_MS);
      s.timer.unref?.();
      s.reject = reject;
    });
    this.sessions.set(key, s);
    this._sendRaw(s.user, s.device, {
      t: 'hello', sid, cert: this.node.opts.cert, eph: eph.pub, ticket,
      sig: keys.sign(this.node.key.privateKey, `tb-mesh-hello|${sid}|${eph.pub}|${s.device}`),
    }, ticket);
    return promise;
  }

  // ── 收到跨账号的消息 ───────────────────────────────────────────────────────

  onEnvelope(fromUser, from, data) {
    if (!data || typeof data !== 'object') return;
    const key = `${fromUser}:${from}`;
    if (data.t === 'hello') return this._onHello(fromUser, from, key, data);
    if (data.t === 'hello_ack') return this._onAck(key, data);
    if (data.t === 'box') {
      const s = this.sessions.get(key);
      if (!s || !s.ready || s.sid !== data.sid || s.seen.has(data.n)) return;
      const msg = keys.open(s.recv, data.n, data.c);
      if (!msg) return;
      s.seen.add(data.n);
      if (s.role === 'worker') this._onWorkerMessage(key, s, msg);
      else tunnel.deliverResponse(this.pending, key, msg);
    }
  }

  /** 对方断了（中继说对方不在） */
  onPeerOffline(user, device) {
    const key = `${user}:${device}`;
    const s = this.sessions.get(key);
    if (s && !s.ready) { clearTimeout(s.timer); this.sessions.delete(key); s.reject?.(Object.assign(new Error('出租方设备不在线'), { code: 'unreachable' })); }
    for (const p of [...this.pending.values()]) if (p.device === key) p.fail(Object.assign(new Error('出租方设备断开了'), { code: 'unreachable' }));
  }

  /** 出租方：有人凭票来找本机 */
  _onHello(fromUser, from, key, data) {
    const node = this.node;
    const v = identity.verifyHireTicket(data.ticket, node.opts.issuerKeys);
    if (!v.ok) { this.log(`[mesh] 拒绝雇佣连接：票无效（${v.reason}）`); return; }
    const c = v.claims;
    const cert = identity.verifyCert(data.cert, node.opts.issuerKeys);
    const h = cert.ok ? cert.claims : null;
    const fits = h && String(c.wu) === String(node.opts.userId) && String(c.wd) === node.deviceId && String(c.we) === node.key.endpointId
      && String(c.sub) === String(fromUser) && String(c.hd) === String(from)
      && String(h.sub) === String(c.sub) && String(h.device_id) === String(c.hd) && String(h.endpoint_id) === String(c.he)
      && !node.revoked.has(c.he);
    if (!fits || !keys.verify(c.he, `tb-mesh-hello|${data.sid}|${data.eph}|${node.deviceId}`, data.sig)) {
      this.log('[mesh] 拒绝雇佣连接：票和对方设备对不上');
      return;
    }
    const eph = keys.ephemeral();
    const k = keys.sessionKeys({ privateKey: eph.privateKey, myPub: eph.pub, peerPub: data.eph, sid: data.sid, initiator: false });
    const old = this.sessions.get(key);
    if (old?.grant) this.grants.delete(old.grant);
    for (const [g, v] of this.grants) if (v.claims.exp * 1000 < Date.now()) this.grants.delete(g);
    const grant = rid();
    this.grants.set(grant, { claims: c, hirerName: h.name || '' });
    const s = { key, user: String(fromUser), device: String(from), sid: data.sid, role: 'worker', ready: true, send: k.send, recv: k.recv, n: 0, seen: new Set(), claims: c, name: h.name || '', grant };
    this.sessions.set(key, s);
    this._sendRaw(s.user, s.device, {
      t: 'hello_ack', sid: data.sid, cert: node.opts.cert, eph: eph.pub,
      sig: keys.sign(node.key.privateKey, `tb-mesh-ack|${data.sid}|${data.eph}|${eph.pub}|${from}`),
    });
  }

  /** 雇佣方：出租方回了握手 */
  _onAck(key, data) {
    const s = this.sessions.get(key);
    if (!s || s.ready || s.sid !== data.sid) return;
    const cert = identity.verifyCert(data.cert, this.node.opts.issuerKeys);
    const w = cert.ok ? cert.claims : null;
    if (!w || String(w.sub) !== s.user || String(w.device_id) !== s.device || String(w.endpoint_id) !== s.endpoint) return;
    if (!keys.verify(s.endpoint, `tb-mesh-ack|${s.sid}|${s.eph.pub}|${data.eph}|${this.node.deviceId}`, data.sig)) return;
    const k = keys.sessionKeys({ privateKey: s.eph.privateKey, myPub: s.eph.pub, peerPub: data.eph, sid: s.sid, initiator: true });
    Object.assign(s, { ready: true, send: k.send, recv: k.recv, role: 'hirer', name: w.name || '' });
    clearTimeout(s.timer);
    s.resolve(s);
  }

  /** 出租方：只接票上这一单的请求，转给本机网关（带上这张票的凭证）；别的一律 403 */
  _onWorkerMessage(key, s, msg) {
    const c = s.claims;
    if (msg.type === 'cancel') { this.serving.get(`${key}:${msg.req_id}`)?.cancel(); return; }
    if (msg.type !== 'http_request') return;
    const send = (obj) => this._sendBox(key, obj);
    const deny = (status, message) => {
      send({ type: 'http_head', req_id: msg.req_id, status, headers: { 'content-type': 'application/json' } })
        .then(() => send({ type: 'chunk', req_id: msg.req_id, d: Buffer.from(JSON.stringify({ error: { message, type: 'forbidden' } })).toString('base64url') }))
        .then(() => send({ type: 'done', req_id: msg.req_id }))
        .catch(() => {});
    };
    if (c.exp * 1000 < Date.now()) { deny(410, '雇佣票已过期'); return; }
    if (!hireAllowed(msg.method, msg.path, c.tid)) {
      this.log(`[mesh] 拒绝雇佣连接上的 ${msg.method} ${msg.path}（只能操作这一单）`);
      deny(403, 'only this hire is allowed on a hire connection');
      return;
    }
    tunnel.serveRequest(this.serving, {
      peer: key, m: msg, send,
      ctx: { gatewayPort: this.node.opts.gatewayPort, meshKey: this.node.meshKey, fromDeviceId: s.device, log: this.log, hireKey: s.grant },
    });
  }

  /**
   * 本机网关核对：请求带的凭证是不是本机发给某张没过期的票的。
   * @returns {{ claims: object, hirerName: string } | null}
   */
  grantFor(hireKey) {
    const g = this.grants.get(String(hireKey || ''));
    if (!g) return null;
    if (g.claims.exp * 1000 < Date.now()) { this.grants.delete(String(hireKey)); return null; }
    return g;
  }
}

module.exports = { HireChannel, hireAllowed };
