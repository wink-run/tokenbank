'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const identity = require('../mesh/identity');
const scheduler = require('../mesh/scheduler');
const { Directory, sanitizeDescriptor } = require('../mesh/directory');
const glue = require('../mesh/glue');


// ── 证书 ──────────────────────────────────────────────────────────────────────

function setup() {
  const issuer = identity.generateIssuer();
  const keys = [issuer.publicKey];
  const cert = identity.issueCert(issuer, { sub: '42', device_id: 'dev-a', endpoint_id: 'EP_A', name: 'mac-mini' });
  return { issuer, keys, cert };
}

test('地址簿按账号里的设备列：同一台的另一个设备号并进去，还没入网的也算', () => {
  const book = glue._internal.buildAddressBook([
    { id: 'dev-self', name: 'macbookair', platform: 'macOS', online: 1 },
    { id: 'dev-cc4da', name: 'macmini', platform: 'macOS', online: 1 },
    { id: 'dev-98e9', name: '49gateway', platform: 'Linux 6.8.0-49-generic · x64', online: 1 },
  ], [
    { device_id: 'dev-e3c7', name: 'macmini', endpoint_id: 'abc' },
  ], { selfId: 'dev-self' });
  assert.deepEqual(book.map((d) => d.device_id).sort(), ['dev-98e9', 'dev-cc4da', 'dev-self']);
  assert.equal(book.find((d) => d.name === 'macmini').device_id, 'dev-cc4da');
});

test('地址簿：账号里没有的设备，即使 mesh 里还有，也不列', () => {
  const book = glue._internal.buildAddressBook([
    { id: 'dev-self', name: 'macbookair', platform: 'macOS', online: 1 },
  ], [
    { device_id: 'dev-cc4da', name: 'macmini', platform: 'macOS' },
    { device_id: 'dev-98e9', name: '49gateway', platform: 'linux' },
  ], { selfId: 'dev-self' });
  assert.deepEqual(book, [{ name: 'macbookair', device_id: 'dev-self' }]);
});

test('云端地址簿：端上原样采用，当前设备也在，重复的设备号只留一条', () => {
  const book = glue._internal.displayAddressBook([
    { device_id: 'dev-self', name: 'macbookair', platform: 'macOS' },
    { device_id: 'dev-mini', name: 'macmini', platform: 'macOS' },
    { device_id: 'dev-mini', name: 'macmini', platform: 'macOS' },
  ]);
  assert.deepEqual(book, [
    { name: 'macbookair', device_id: 'dev-self' },
    { name: 'macmini', device_id: 'dev-mini' },
  ]);
});

test('地址簿：离线超过 7 天的不列，7 天内离线的要列', () => {
  const now = Date.parse('2026-12-10T00:00:00Z');
  const day = 24 * 60 * 60 * 1000;
  const book = glue._internal.buildAddressBook([
    { id: 'dev-self', name: 'macbookair', platform: 'macOS', online: 1 },
    { id: 'dev-mini', name: 'macmini', platform: 'macOS', online: 0, last_seen: new Date(now - 2 * day).toISOString() },
    { id: 'dev-old', name: 'ullymacos', platform: 'macOS', online: 0, last_seen: new Date(now - 126 * day).toISOString() },
    { id: 'dev-cli', name: 'CLI · CLI :11430', platform: 'macOS', online: 1 },
  ], [
    { device_id: 'dev-old', name: 'ullymacos', platform: 'macOS' },
  ], { selfId: 'dev-self', now });
  assert.deepEqual(book.map((d) => d.device_id), ['dev-self', 'dev-mini']);
});

test('地址簿：只有端口没有电脑名的 CLI 不算一台', () => {
  const book = glue._internal.buildAddressBook([
    { id: 'dev-self', name: 'macbookair', platform: 'macOS', online: 1 },
    { id: 'dev-ghost', name: 'CLI :11430', platform: 'macOS', online: 1 },
    { id: 'dev-mini', name: 'macmini', platform: 'macOS', online: 1 },
  ], [
    { device_id: 'dev-ghost', name: 'CLI :11430', endpoint_id: 'ep-ghost' },
  ], { selfId: 'dev-self' });
  assert.deepEqual(book.map((d) => d.device_id), ['dev-self', 'dev-mini']);
});

test('地址簿：没报系统的同名设备并进报了 macOS 的那条，本机的另一个号不另列', () => {
  const book = glue._internal.buildAddressBook([
    { id: 'dev-e3c7', name: 'macmini', platform: '', online: 1 },
    { id: 'dev-04b4', name: 'macbookair', platform: '', online: 1 },
    { id: 'dev-self', name: 'macbookair', platform: 'macOS', online: 1 },
    { id: 'dev-cc4da', name: 'macmini', platform: 'macOS', online: 1 },
  ], [], { selfId: 'dev-self' });
  assert.deepEqual(book.map((d) => d.device_id), ['dev-cc4da', 'dev-self']);
});

test('identity: 吊销后换一把密钥，旧的留底，下次读到的是新的', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-secret-'));
  const first = identity.loadOrCreateDeviceSecret(dir);
  const next = identity.rotateDeviceSecret(dir);
  assert.notEqual(next.toString('hex'), first.toString('hex'));
  assert.equal(identity.loadOrCreateDeviceSecret(dir).toString('hex'), next.toString('hex'));
  assert.equal(fs.readFileSync(path.join(dir, 'secret.key.revoked'), 'utf8').trim(), first.toString('hex'));
});

test('identity: 本人、签名正确、endpoint 对得上才放行', () => {
  const { keys, cert } = setup();
  const ok = identity.checkPeer(cert, { issuerKeys: keys, remoteEndpointId: 'EP_A', selfUserId: '42' });
  assert.equal(ok.ok, true);
  assert.equal(ok.claims.device_id, 'dev-a');
  assert.equal(ok.claims.scope, 'self');
  assert.deepEqual(ok.claims.circles, []);
});

test('identity: 各种不该放行的情况', () => {
  const { issuer, keys, cert } = setup();
  const base = { issuerKeys: keys, remoteEndpointId: 'EP_A', selfUserId: '42' };
  assert.equal(identity.checkPeer(cert, { ...base, selfUserId: '43' }).reason, 'other_user');
  assert.equal(identity.checkPeer(cert, { ...base, remoteEndpointId: 'EP_B' }).reason, 'endpoint_mismatch');
  assert.equal(identity.checkPeer(cert, { ...base, revoked: new Set(['dev-a']) }).reason, 'revoked');
  assert.equal(identity.checkPeer(cert, { ...base, issuerKeys: [identity.generateIssuer().publicKey] }).reason, 'unknown_issuer');
  const expired = identity.issueCert(issuer, { sub: '42', device_id: 'dev-a', endpoint_id: 'EP_A', ttlSec: 1 }, 1000);
  assert.equal(identity.checkPeer(expired, base).reason, 'expired');
  const circle = identity.issueCert(issuer, { sub: '42', device_id: 'dev-a', endpoint_id: 'EP_A', scope: 'circle', circles: [7] });
  assert.equal(identity.checkPeer(circle, base).reason, 'unknown_scope');
  const parts = cert.split('.');
  const forged = `${parts[0]}.${identity._internal.b64url(JSON.stringify({ ...JSON.parse(identity._internal.fromB64url(parts[1])), sub: '99' }))}.${parts[2]}`;
  assert.equal(identity.checkPeer(forged, { ...base, selfUserId: '99' }).reason, 'bad_signature');
  assert.equal(identity.checkPeer('garbage', base).reason, 'malformed');
});

// ── 调度 ──────────────────────────────────────────────────────────────────────

test('scheduler: 解析 @mine 写法', () => {
  assert.deepEqual(scheduler.parseMineHarness('codex@mine'), { kind: 'app', id: 'codex', device: null });
  assert.deepEqual(scheduler.parseMineHarness('codex@mine/mac-mini'), { kind: 'app', id: 'codex', device: 'mac-mini' });
  assert.deepEqual(scheduler.parseMineHarness('assistant:res-1@mine/mini'), { kind: 'assistant', id: 'assistant:res-1', device: 'mini' });
  assert.equal(scheduler.formatMineHarness('codex', 'mac-mini'), 'codex@mine/mac-mini');
  assert.equal(scheduler.parseMineHarness('codex'), null);
  assert.equal(scheduler.parseMineHarness('mine:codex'), null);
  assert.equal(scheduler.parseMineHarness('mine:codex@mac-mini'), null);
  assert.equal(scheduler.parseMineHarness('community:app:claude-code@ada'), null);
  assert.deepEqual(scheduler.parseMineModel('mine:mac-mini/qwen3-32b'), { device: 'mac-mini', model: 'qwen3-32b' });
  assert.equal(scheduler.parseMineModel('qwen3-32b'), null);
});

function dev(id, extra = {}) {
  return {
    device_id: id, name: id, online: true, self: false,
    descriptor: { apps: [{ id: 'codex' }], workspaces: [{ name: 'tb' }], load: { running: 0, max: 2 }, models: [] },
    path: { kind: 'direct', rttMs: 5 },
    ...extra,
  };
}

test('scheduler: 排序 本机 > 优先级 > 负载 > 直连 > 延迟', () => {
  const target = { kind: 'app', id: 'codex' };
  const self = dev('self', { self: true });
  const a = dev('a');
  const b = dev('b', { path: { kind: 'relay', rttMs: 1 } });
  assert.equal(scheduler.pickDevice({ target, devices: [a, b, self] }).device.device_id, 'self');
  assert.equal(scheduler.pickDevice({ target, devices: [b, a] }).device.device_id, 'a');           // 直连优先
  assert.equal(scheduler.pickDevice({ target, devices: [a, b], priorities: { b: 5 } }).device.device_id, 'b');
  const busyA = dev('a', { descriptor: { ...a.descriptor, load: { running: 1, max: 2 } } });
  const c = dev('c', { path: { kind: 'direct', rttMs: 50 } });
  assert.equal(scheduler.pickDevice({ target, devices: [busyA, c] }).device.device_id, 'c');      // 负载低的
});

test('scheduler: 失败时给出原因', () => {
  const target = { kind: 'app', id: 'codex' };
  assert.match(scheduler.pickDevice({ target: { ...target, device: 'x' }, devices: [dev('a')] }).reason, /没有叫 x/);
  assert.match(scheduler.pickDevice({ target: { ...target, device: 'a' }, devices: [dev('a', { online: false })] }).reason, /离线/);
  assert.match(scheduler.pickDevice({ target: { kind: 'app', id: 'cursor' }, devices: [dev('a')] }).reason, /没有在线设备装了 cursor/);
  assert.match(scheduler.pickDevice({ target, workspace: 'nope', devices: [dev('a')] }).reason, /没有设备配了工作区 nope/);
  const full = dev('a', { descriptor: { ...dev('a').descriptor, load: { running: 2, max: 2 } } });
  assert.match(scheduler.pickDevice({ target, devices: [full] }).reason, /满负载/);
});

// ── 目录 ──────────────────────────────────────────────────────────────────────

test('directory: 描述里不能出现本机路径', () => {
  assert.throws(() => sanitizeDescriptor({ device_id: 'd', workspaces: [{ name: '/Users/me/code' }] }), /本机路径/);
  assert.throws(() => sanitizeDescriptor({ device_id: 'd', sessions: [{ title: 'fix ~/code/x' }] }), /本机路径/);
  const ok = sanitizeDescriptor({ device_id: 'd', name: 'mini', secret: 'x', workspaces: [{ name: 'tb', path: 'ignored' }] });
  assert.equal(ok.secret, undefined);
  assert.equal(ok.workspaces[0].path, undefined);
});

test('directory: 旧 seq 丢弃，断线保留最后一次描述', () => {
  const d = new Directory();
  assert.equal(d.applyPresence({ endpoint_id: 'E' }, { device_id: 'x', name: 'x', seq: 2 }), true);
  assert.equal(d.applyPresence({ endpoint_id: 'E' }, { device_id: 'x', name: 'x', seq: 1 }), false);
  d.markOffline('x');
  assert.equal(d.get('x').online, false);
  assert.equal(d.get('x').descriptor.seq, 2);
  // 重连后同样的 seq 也接受
  assert.equal(d.applyPresence({ endpoint_id: 'E' }, { device_id: 'x', name: 'x', seq: 2 }), true);
});

// ── 任务号改写 ───────────────────────────────────────────────────────────────

test('glue: 远端任务号改写成 mesh:<设备>:<任务号>，SSE 跨块也能改', () => {
  const { sseRewriter, parseMeshTaskId } = glue._internal;
  const rw = sseRewriter('dev-b', 'mini');
  const line = `event: response.completed\ndata: ${JSON.stringify({ id: 't1', object: 'response', metadata: {} })}\n\n`;
  const out = Buffer.concat([rw(Buffer.from(line.slice(0, 30))), rw(Buffer.from(line.slice(30))), rw.flush() || Buffer.alloc(0)]).toString();
  const data = JSON.parse(out.split('\n').find((l) => l.startsWith('data: ')).slice(6));
  assert.equal(data.id, 'mesh:dev-b:t1');
  assert.equal(data.metadata.mesh_device, 'mini');
  assert.deepEqual(parseMeshTaskId('mesh:dev-b:t1'), { deviceId: 'dev-b', id: 't1' });
  assert.equal(parseMeshTaskId('t1'), null);
});

// ── 局域网发现 ───────────────────────────────────────────────────────────────

const lan = require('../mesh/lan-discovery');

test('lan: 本账号设备的广播被接受，地址取来源 IP + 广播里的端口', () => {
  const { keys, cert } = setup();
  const pkt = lan.buildAnnouncement({ endpointId: 'EP_A', port: 41641, cert });
  const peer = lan.parseAnnouncement(pkt, { address: '192.168.1.20', port: 41700 }, { selfEndpointId: 'EP_SELF', selfUserId: '42', issuerKeys: keys });
  assert.deepEqual(peer, { endpoint_id: 'EP_A', device_id: 'dev-a', name: 'mac-mini', direct_addrs: ['192.168.1.20:41641'] });
});

test('地址簿：云端不再报的旧局域网地址会删掉，刚发现的新地址留在最前', () => {
  const { mergePeerAddrs, orderDialAddrs, friendlyDialError } = require('../mesh/node');
  const first = mergePeerAddrs(null, ['192.168.1.175:11430', '49.232.47.216:11430'], 'cloud');
  const seen = mergePeerAddrs(first, ['192.168.1.212:11430'], 'lan', 1000);
  assert.equal(seen.direct_addrs[0], '192.168.1.212:11430');
  assert.ok(seen.direct_addrs.includes('192.168.1.175:11430'));
  const next = mergePeerAddrs(seen, ['192.168.1.212:11430', '49.232.47.216:11430'], 'cloud', 2000);
  assert.equal(next.direct_addrs.includes('192.168.1.175:11430'), false);
  assert.equal(next.direct_addrs[0], '192.168.1.212:11430');
  const reachable = (a) => String(a).startsWith('192.168.1.');
  assert.deepEqual(
    orderDialAddrs(['49.232.47.216:11430', '192.168.1.212:11430', '192.168.1.175:11430'], { reachable }),
    ['192.168.1.212:11430', '192.168.1.175:11430', '49.232.47.216:11430'],
  );
  assert.deepEqual(orderDialAddrs(['192.168.1.175:11430', '203.0.113.8:11430'], { reachable: () => false }), ['203.0.113.8:11430']);
  assert.match(friendlyDialError(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })), /地址已经变了/);
});

test('局域网广播按每张网卡的网段发，不只有 255.255.255.255', () => {
  const b = lan.lanBroadcasts({
    en0: [{ address: '192.168.1.175', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
  });
  assert.deepEqual(b, [{ address: '192.168.1.175', broadcast: '192.168.1.255' }]);
  assert.equal(lan.ipv4Broadcast('10.1.2.3', '255.255.0.0'), '10.1.255.255');
});

test('lan: 自己的、别人账号的、乱写的广播都不理', () => {
  const { keys, cert } = setup();
  const opts = { selfEndpointId: 'EP_SELF', selfUserId: '42', issuerKeys: keys };
  const rinfo = { address: '192.168.1.20', port: 41700 };
  assert.equal(lan.parseAnnouncement(lan.buildAnnouncement({ endpointId: 'EP_SELF', port: 1, cert }), rinfo, opts), null);
  assert.equal(lan.parseAnnouncement(lan.buildAnnouncement({ endpointId: 'EP_A', port: 1, cert }), rinfo, { ...opts, selfUserId: '43' }).rejected, 'other_user');
  // 拿别人的证书配上自己的 endpoint_id：证书对不上
  assert.equal(lan.parseAnnouncement(lan.buildAnnouncement({ endpointId: 'EP_EVIL', port: 1, cert }), rinfo, opts).rejected, 'endpoint_mismatch');
  assert.equal(lan.parseAnnouncement(lan.buildAnnouncement({ endpointId: 'EP_A', port: 70000, cert }), rinfo, opts), null);
  assert.equal(lan.parseAnnouncement(Buffer.from('not json'), rinfo, opts), null);
  assert.equal(lan.parseAnnouncement(Buffer.from('{"t":"other"}'), rinfo, opts), null);
});

// ── 点名执行者（/codex@设备）───────────────────────────────────────────────

const designation = require('../agent-designation');

test('designation: 拆出 /名字@设备 和任务', () => {
  assert.deepEqual(designation.parseDesignation('/codex@mini 修一下登录页'), { name: 'codex', device: 'mini', text: '修一下登录页', raw: '/codex@mini' });
  assert.deepEqual(designation.parseDesignation('/写诗专家 写一首秋天'), { name: '写诗专家', device: null, text: '写一首秋天', raw: '/写诗专家' });
  assert.equal(designation.parseDesignation('/codex'), null);            // 没有任务内容
  assert.equal(designation.parseDesignation('修一下 /codex'), null);     // 不在开头
  assert.equal(designation.parseDesignation('/usr/bin/env node 跑一下'), null);
});

const AGENTS = [
  { id: 'claude-code', name: 'Claude Code', type: 'cli', installed: true },
  { id: 'cursor', name: 'Cursor', type: 'cli', installed: false },
  { id: 'assistant:res-poem', name: '写诗专家', type: 'assistant' },
];
const DEVICES = [
  { device_id: 'dev-a', name: 'macbook', self: true, online: true, descriptor: { apps: [{ id: 'claude-code' }] } },
  { device_id: 'dev-b', name: 'mini', online: true, descriptor: { apps: [{ id: 'codex' }, { id: 'claude-code' }] } },
];

test('designation: 本机有就本机，本机没有去我的设备，带 @ 就钉设备', () => {
  const r = (p) => designation.resolveDesignation(p, { agents: AGENTS, devices: DEVICES });
  assert.equal(r('/claude 看看').harnessId, 'claude-code');                 // 简称
  assert.equal(r('/写诗专家 写一首').harnessId, 'assistant:res-poem');        // 专业智能体按名字
  assert.equal(r('/codex 修一下').harnessId, 'codex@mine');                  // 本机没有，其他设备有
  assert.equal(r('/claude-code@mini 修一下').harnessId, 'claude-code@mine/mini');
  assert.equal(r('/claude-code@本机 修一下').harnessId, 'claude-code');
  assert.equal(r('/cursor 改一下'), null);                                   // 本机没装，也没有设备有：不算点名
  assert.equal(r('/nobody 你好'), null);
  assert.equal(r('/codex 修一下').text, '修一下');
});

// ── 设备别名 ─────────────────────────────────────────────────────────────────

const { normalizeAliases, deviceLabel } = require('../mesh/directory');

test('aliases: 校验和去重', () => {
  assert.deepEqual(normalizeAliases([' studio ', 'Studio', '公司']), ['studio', '公司']);
  assert.throws(() => normalizeAliases(['my mini']), /不能有空格/);
  assert.throws(() => normalizeAliases(['a@b']), /不能用/);
  assert.throws(() => normalizeAliases(['本机']), /不能用/);
  assert.equal(deviceLabel({ name: '172.18.0.2 · bf54', descriptor: { aliases: ['studio'] } }), 'studio');
  assert.equal(deviceLabel({ name: 'mini', descriptor: { aliases: [] } }), 'mini');
});

test('aliases: 别名能指定设备，重名时给出原因', () => {
  const target = { kind: 'app', id: 'codex', device: 'studio' };
  const b = dev('b', { name: '172.18.0.2 · bf54', descriptor: { ...dev('b').descriptor, aliases: ['studio'] } });
  assert.equal(scheduler.pickDevice({ target, devices: [dev('a'), b] }).device.device_id, 'b');
  const c = dev('c', { descriptor: { ...dev('c').descriptor, aliases: ['studio'] } });
  assert.match(scheduler.pickDevice({ target, devices: [b, c] }).reason, /2 台设备都叫 studio/);
  const r = designation.resolveDesignation('/codex@studio 修一下', { agents: AGENTS, devices: [{ ...b, descriptor: { ...b.descriptor, apps: [{ id: 'codex' }] } }] });
  assert.equal(r.harnessId, 'codex@mine/studio');
});

test('刷新重连：没握上手的拆掉再拨，已经连上的不动；刚发现的先计时，满两分钟才再喊一次', () => {
  const { MeshNode } = require('../mesh/node');
  const node = new MeshNode({ log() {}, stuckRedialMs: 1000 });
  let stuck = 0;
  node.on('stuck', () => { stuck += 1; });
  let terminated = 0;
  const live = { device_id: 'dev-live', nudge() { throw new Error('不该重拨已经连上的'); } };
  const dead = {
    device_id: 'dev-dead',
    downSince: Date.now() - 5000,
    waiting: true,
    nudge() { this.nudged = (this.nudged || 0) + 1; },
  };
  node.knownPeers.set('live', live);
  node.knownPeers.set('dead', dead);
  node.sessions.set('dev-live', { ready: true });
  node.links.set('dev-live', { closed: false });
  node.sessions.set('dev-dead', { ready: false, timer: null, reject() {} });
  node.links.set('dev-dead', { closed: false, terminate() { terminated += 1; } });
  const now = Date.now();
  node._noteStuck(now);
  assert.equal(stuck, 1);
  node._noteStuck(now);
  assert.equal(stuck, 1, '同一轮不要连着喊');
  const fresh = { device_id: 'dev-new' };
  node.knownPeers.set('new', fresh);
  node._noteStuck(now);
  assert.ok(fresh.downSince, '刚发现的先记时间');
  assert.equal(stuck, 1, '刚发现的还不到两分钟');
  // 只走官方中继、没有直连 link：会话已经就绪，不能当成没握上手再拨。
  const relayed = { device_id: 'dev-relay', nudge() { throw new Error('经中继已经握上手，不该重拨'); } };
  node.knownPeers.set('relay', relayed);
  node.sessions.set('dev-relay', { ready: true });
  // 握手还在等回音：拆掉会把这条连接回退掉。
  const inflightTimer = setTimeout(() => {}, 60_000);
  inflightTimer.unref?.();
  const inflight = { device_id: 'dev-go', nudge() { throw new Error('正在握手，不该拆掉重拨'); } };
  node.knownPeers.set('go', inflight);
  node.sessions.set('dev-go', { ready: false, timer: inflightTimer, reject() {} });
  node.links.set('dev-go', { closed: false, terminate() { throw new Error('不该拆正在握手的连接'); } });
  assert.equal(node.reconnectStuck(), 2);
  assert.equal(dead.nudged, 1);
  assert.equal(dead.waiting, false);
  assert.equal(terminated, 1);
  assert.equal(node.sessions.has('dev-live'), true);
  assert.equal(node.links.get('dev-live').closed, false);
  assert.equal(node.sessions.has('dev-relay'), true);
  assert.equal(node.sessions.has('dev-go'), true);
  assert.equal(node.links.get('dev-go').closed, false);
  clearTimeout(inflightTimer);
});
