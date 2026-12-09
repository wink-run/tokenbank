// 设备通道：密钥、端到端加密、中继（同一份代码跑在 app 里和官方中继）、经中继的一次 HTTP 请求
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

const keys = require('../mesh/keys');
const identity = require('../mesh/identity');
const { startRelayServer } = require('../mesh/relay-server');
const { MeshNode } = require('../mesh/node');

test('设备密钥：签名可验，换了内容或公钥就不通过', () => {
  const k = keys.deviceKey(Buffer.alloc(32, 7));
  assert.match(k.endpointId, /^[0-9a-f]{64}$/);
  const sig = keys.sign(k.privateKey, 'tb-mesh-register|abc');
  assert.ok(keys.verify(k.endpointId, 'tb-mesh-register|abc', sig));
  assert.ok(!keys.verify(k.endpointId, 'tb-mesh-register|abd', sig));
  assert.ok(!keys.verify(keys.deviceKey(Buffer.alloc(32, 8)).endpointId, 'tb-mesh-register|abc', sig));
  assert.ok(!keys.verify('zz', 'x', sig));
});

test('端到端会话：两边算出对应的密钥，改过的密文打不开', () => {
  const a = keys.ephemeral();
  const b = keys.ephemeral();
  const ka = keys.sessionKeys({ privateKey: a.privateKey, myPub: a.pub, peerPub: b.pub, sid: 's1', initiator: true });
  const kb = keys.sessionKeys({ privateKey: b.privateKey, myPub: b.pub, peerPub: a.pub, sid: 's1', initiator: false });
  assert.ok(ka.send.equals(kb.recv) && ka.recv.equals(kb.send));
  assert.ok(!ka.send.equals(ka.recv));
  const box = keys.seal(ka.send, 1, { hi: '你好' });
  assert.ok(!box.c.includes('你好'));
  assert.deepStrictEqual(keys.open(kb.recv, 1, box.c), { hi: '你好' });
  assert.strictEqual(keys.open(kb.recv, 2, box.c), null, '计数器不对');
  const bad = Buffer.from(box.c, 'base64url'); bad[0] ^= 1;
  assert.strictEqual(keys.open(kb.recv, 1, bad.toString('base64url')), null, '被改过');
});

// ── 起一个官方中继和几台只连中继的设备 ────────────────────────────────────────
const issuer = identity.generateIssuer();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-mesh-relay-test-'));

function device(name, deviceId, userId) {
  const dir = path.join(tmp, name);
  const secret = identity.loadOrCreateDeviceSecret(dir);
  const cert = identity.issueCert(issuer, { sub: userId, device_id: deviceId, endpoint_id: keys.endpointIdFromSecret(secret), name });
  return { dir, cert, key: keys.deviceKey(secret), userId };
}

function register(url, dev) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    const seen = [];
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      seen.push(m);
      if (m.type === 'challenge') ws.send(JSON.stringify({ type: 'register', proto: 1, cert: dev.cert, sig: keys.sign(dev.key.privateKey, `tb-mesh-register|${m.nonce}`) }));
      if (m.type === 'registered' || m.type === 'error') resolve({ ws, msg: m, seen });
    });
    ws.on('error', () => resolve({ ws, msg: { type: 'error', message: 'socket' }, seen }));
  });
}

test('中继：要设备密钥签名；只在同一账号的设备之间转发', async () => {
  const relay = await startRelayServer({ port: 0, host: '127.0.0.1', issuerKeys: [issuer.publicKey], log: () => {} });
  const url = `ws://127.0.0.1:${relay.port}/mesh/ws`;
  try {
    const a = device('ra', 'r-a', '1');
    const b = device('rb', 'r-b', '1');
    const x = device('rx', 'r-x', '2');
    // 拿别人的证书、自己的密钥签：不通过
    const forged = await register(url, { ...a, key: x.key });
    assert.deepStrictEqual([forged.msg.type, forged.msg.message], ['error', 'bad_signature']);

    const ca = await register(url, a);
    assert.strictEqual(ca.msg.type, 'registered');
    const got = new Promise((r) => ca.ws.on('message', (raw) => { const m = JSON.parse(raw.toString()); if (m.type === 'relay') r(m); }));
    const cb = await register(url, b);
    const cx = await register(url, x);
    cb.ws.send(JSON.stringify({ type: 'relay', to: 'r-a', data: { t: 'box', c: 'xyz' } }));
    const m = await got;
    assert.deepStrictEqual([m.from, m.data.c], ['r-b', 'xyz']);
    const offline = new Promise((r) => cx.ws.on('message', (raw) => { const v = JSON.parse(raw.toString()); if (v.type === 'peer_offline') r(v); }));
    cx.ws.send(JSON.stringify({ type: 'relay', to: 'r-a', data: {} }));
    assert.strictEqual((await offline).to, 'r-a', '别的账号到不了');
    assert.deepStrictEqual(relay.hub.status('1').pairs.map((p) => [p.a, p.b]), [['r-a', 'r-b']]);
    for (const c of [ca, cb, cx, forged]) c.ws.close();
  } finally {
    await relay.close();
  }
});

test('没有自己的中继时才连官方兜底，经它互传且中继只看到密文', async () => {
  const dump = path.join(tmp, 'relay.dump');
  const relay = await startRelayServer({ port: 0, host: '127.0.0.1', issuerKeys: [issuer.publicKey], dumpFile: dump, log: () => {} });
  const gw = http.createServer((req, res) => {
    const parts = [];
    req.on('data', (c) => parts.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ path: req.url, from: req.headers['x-tb-mesh-from'], body: Buffer.concat(parts).toString() }));
    });
  });
  await new Promise((r) => gw.listen(0, '127.0.0.1', r));
  const mk = (dev) => new MeshNode({
    dir: dev.dir, userId: dev.userId, cert: dev.cert, issuerKeys: [issuer.publicKey], listen: false, lanDiscovery: false,
    relayUrls: [`ws://127.0.0.1:${relay.port}/mesh/ws`], gatewayPort: gw.address().port, presenceMs: 300,
    describeSelf: async () => ({ models: ['m1'] }), log: () => {},
  });
  const na = mk(device('na', 'n-a', '7'));
  const nb = mk(device('nb', 'n-b', '7'));
  try {
    await na.start();
    await nb.start();
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !(na.directory.get('n-b')?.online && nb.directory.get('n-a')?.online)) await new Promise((r) => setTimeout(r, 100));
    assert.strictEqual(na.uplinkTarget, 'official');
    assert.ok(na.directory.get('n-b')?.online, '没有自己的中继时经官方兜底看到对方');
    assert.deepStrictEqual(na.directory.get('n-b').path.relay_kind, 'official');
    const secret = 'PLAINTEXT-PROMPT-42';
    const r = await na.proxy('n-b', { method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: Buffer.from(secret) });
    const parts = [];
    for await (const c of r.chunks) parts.push(c);
    const j = JSON.parse(Buffer.concat(parts).toString());
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual([j.path, j.from, j.body], ['/v1/chat/completions', 'n-a', secret]);
    const seen = fs.readFileSync(dump, 'utf8');
    assert.ok(seen.length > 0 && !seen.includes(secret) && !seen.includes('/v1/chat'), '中继看不到明文');
  } finally {
    await na.stop();
    await nb.stop();
    gw.close();
    await relay.close();
  }
});

test('自动模式优先个人设备中继，手动指定官方时用官方', () => {
  const dev = device('pick', 'p-a', '3');
  const base = {
    dir: dev.dir, userId: dev.userId, cert: dev.cert, issuerKeys: [issuer.publicKey],
    listen: false, lanDiscovery: false, relayUrls: ['ws://127.0.0.1:1/mesh/ws'], log: () => {},
  };
  const peer = {
    device_id: 'p-b', name: 'b', seq: 1,
    relay: { enabled: true, addrs: ['127.0.0.1:9'], verified: true },
  };
  const auto = new MeshNode({ ...base, relay: { pref: 'auto', prefAt: 1 }, isDesktop: true });
  auto.directory.applyPresence({}, peer);
  assert.strictEqual(auto._pickRelay().target, 'p-b', '自动模式优先个人设备中继（非桌面版）');
  const chosen = new MeshNode({ ...base, relay: { pref: 'official', prefAt: 2 }, isDesktop: true });
  chosen.directory.applyPresence({}, peer);
  assert.strictEqual(chosen._pickRelay().target, 'official', '手动指定官方时使用官方');
  
  // 没有个人设备中继时才用官方兜底
  const noPersonal = new MeshNode({ ...base, relay: { pref: 'auto', prefAt: 1 }, isDesktop: true });
  assert.strictEqual(noPersonal._pickRelay().target, 'official', '没有个人设备中继时用官方兜底');
});

test('对端掉线后仍沿用它同步过来的中继选择，避免一断开就改回自动', () => {
  const dev = device('pref', 'p-a', '3');
  const n = new MeshNode({
    dir: dev.dir, userId: dev.userId, cert: dev.cert, issuerKeys: [issuer.publicKey],
    listen: false, lanDiscovery: false, relayUrls: ['ws://127.0.0.1:1/mesh/ws'], log: () => {},
    relay: { pref: 'auto', prefAt: 1 },
  });
  n.directory.applyPresence({}, {
    device_id: 'p-b', name: 'macbookair', seq: 1,
    relay: { enabled: true, addrs: ['127.0.0.1:9'], verified: true, pref: { value: 'official', at: 50 } },
  });
  n.directory.markOffline('p-b');
  assert.strictEqual(n._relayPref().value, 'official');
  assert.strictEqual(n._pickRelay().target, 'official', '掉线不应把全账号打回自动');
});

test('桌面版不能当中继', () => {
  const dev = device('desktop', 'd-a', '5');
  const desktop = new MeshNode({
    dir: dev.dir, userId: dev.userId, cert: dev.cert, issuerKeys: [issuer.publicKey],
    listen: '0.0.0.0', lanDiscovery: false, relayUrls: ['ws://127.0.0.1:1/mesh/ws'], log: () => {},
    isDesktop: true,
  });
  assert.strictEqual(desktop.relayActive(), false, '桌面版 relayActive 应返回 false');
  const pick = desktop._pickRelay();
  assert.strictEqual(pick.target, 'official', '桌面版只能选官方中继');
});

test('Gateway 可以当中继，桌面版不能', () => {
  const devGw = device('gateway', 'gw-a', '6');
  const devDt = device('desktop', 'dt-a', '6');
  const gateway = new MeshNode({
    dir: devGw.dir, userId: devGw.userId, cert: devGw.cert, issuerKeys: [issuer.publicKey],
    listen: '0.0.0.0', lanDiscovery: false, relayUrls: ['ws://127.0.0.1:1/mesh/ws'], log: () => {},
    isDesktop: false,
    relay: { mode: 'auto' },
  });
  const desktop = new MeshNode({
    dir: devDt.dir, userId: devDt.userId, cert: devDt.cert, issuerKeys: [issuer.publicKey],
    listen: '0.0.0.0', lanDiscovery: false, relayUrls: ['ws://127.0.0.1:1/mesh/ws'], log: () => {},
    isDesktop: true,
    relay: { mode: 'auto' },
  });
  assert.strictEqual(gateway.relayActive(), true, 'Gateway relayActive 应返回 true');
  assert.strictEqual(desktop.relayActive(), false, '桌面版 relayActive 应返回 false');
  gateway.directory.applyPresence({}, {
    device_id: 'dt-a', name: 'desktop', seq: 1,
    relay: { enabled: false, addrs: [] },
  });
  const gwPick = gateway._pickRelay();
  assert.strictEqual(gwPick.target, 'self', 'Gateway 应选择自己当中继');
  desktop.directory.applyPresence({}, {
    device_id: 'gw-a', name: 'gateway', seq: 1,
    relay: { enabled: true, addrs: ['127.0.0.1:9'], verified: true },
  });
  const dtPick = desktop._pickRelay();
  assert.strictEqual(dtPick.target, 'gw-a', '桌面版应选择 Gateway 作为中继');
});

test('设备中继协调：自动模式下所有设备选择同一个中继', () => {
  // 模拟两个桌面设备和一个 Gateway
  const devDt1 = device('desktop1', 'dt-1', '7');
  const devDt2 = device('desktop2', 'dt-2', '7');
  const devGw = device('gateway', 'gw-1', '7');
  
  const dt1 = new MeshNode({
    dir: devDt1.dir, userId: devDt1.userId, cert: devDt1.cert, issuerKeys: [issuer.publicKey],
    listen: false, lanDiscovery: false, relayUrls: ['ws://127.0.0.1:1/mesh/ws'], log: () => {},
    isDesktop: true,
    relay: { pref: 'auto', prefAt: 1 },
  });
  const dt2 = new MeshNode({
    dir: devDt2.dir, userId: devDt2.userId, cert: devDt2.cert, issuerKeys: [issuer.publicKey],
    listen: false, lanDiscovery: false, relayUrls: ['ws://127.0.0.1:1/mesh/ws'], log: () => {},
    isDesktop: true,
    relay: { pref: 'auto', prefAt: 1 },
  });
  const gw = new MeshNode({
    dir: devGw.dir, userId: devGw.userId, cert: devGw.cert, issuerKeys: [issuer.publicKey],
    listen: false, lanDiscovery: false, relayUrls: ['ws://127.0.0.1:1/mesh/ws'], log: () => {},
    isDesktop: false,
    relay: { pref: 'auto', prefAt: 1 },
  });
  
  // 手动设置 deviceId，模拟已启动状态
  dt1.deviceId = 'dt-1';
  dt2.deviceId = 'dt-2';
  gw.deviceId = 'gw-1';
  
  // dt1 看到 Gateway 的中继信息
  dt1.directory.applyPresence({ endpoint_id: devGw.key.endpointId }, {
    device_id: 'gw-1', name: 'gateway', seq: 1,
    relay: { enabled: true, addrs: ['127.0.0.1:9'], verified: true },
  });
  // dt2 看到 Gateway 的中继信息
  dt2.directory.applyPresence({ endpoint_id: devGw.key.endpointId }, {
    device_id: 'gw-1', name: 'gateway', seq: 1,
    relay: { enabled: true, addrs: ['127.0.0.1:9'], verified: true },
  });
  
  const pickDt1 = dt1._pickRelay();
  const pickDt2 = dt2._pickRelay();
  
  // 两个桌面设备应该都选择 Gateway 作为中继
  assert.strictEqual(pickDt1.target, pickDt2.target, '两个桌面设备应选择同一个中继');
  assert.strictEqual(pickDt1.target, 'gw-1', '应选择 Gateway 作为中继');
});

test('Gateway 选 self 作中继时，没有对等设备前不释放官方连接', () => {
  const dev = device('selfcheck', 'sc-1', '8');
  const { RelayHub } = require('../mesh/relay');
  const node = new MeshNode({
    dir: dev.dir, userId: dev.userId, cert: dev.cert, issuerKeys: [issuer.publicKey],
    listen: '127.0.0.1', port: 0, lanDiscovery: false, relayUrls: ['ws://127.0.0.1:1/mesh/ws'],
    gatewayPort: 11430, describeSelf: async () => ({ models: [] }), log: () => {},
    isDesktop: false,
    relay: { pref: 'auto', prefAt: 1 },
  });
  // 手动设置状态模拟已启动并连接到官方中继
  node.deviceId = 'sc-1';
  node.official = { closed: false, url: 'ws://127.0.0.1:1/mesh/ws' };
  node.uplinkTarget = null;
  // 初始化 hub
  node.hub = new RelayHub({
    kind: 'device',
    issuerKeys: () => [issuer.publicKey],
    selfUserId: dev.userId,
    relayEnabled: () => true,
    log: () => {},
    self: { deviceId: 'sc-1', name: 'test', deliver: () => {} },
  });
  
  // 检查：没有对等设备连接时 _selfRelayHasPeers 应返回 false
  assert.strictEqual(node._selfRelayHasPeers(), false, '没有对等设备时应返回 false');
  
  // 模拟有一个入站连接
  node.inbound.set('peer-1', { deviceId: 'peer-1', ws: {} });
  assert.strictEqual(node._selfRelayHasPeers(), true, '有对等设备连接时应返回 true');
});

test('_selfRelayHasPeers 和 _deviceRelayUsable 检查本机中继是否有对等设备', () => {
  const dev = device('usablecheck', 'uc-1', '9');
  const { RelayHub } = require('../mesh/relay');
  const node = new MeshNode({
    dir: dev.dir, userId: dev.userId, cert: dev.cert, issuerKeys: [issuer.publicKey],
    listen: '127.0.0.1', port: 0, lanDiscovery: false, relayUrls: ['ws://127.0.0.1:1/mesh/ws'],
    gatewayPort: 11430, describeSelf: async () => ({ models: [] }), log: () => {},
    isDesktop: false,
  });
  node.deviceId = 'uc-1';
  // 初始化 hub（需要 _selfRelayHasPeers 检查）
  node.hub = new RelayHub({
    kind: 'device',
    issuerKeys: () => [issuer.publicKey],
    selfUserId: dev.userId,
    relayEnabled: () => true,
    log: () => {},
    self: { deviceId: 'uc-1', name: 'test', deliver: () => {} },
  });
  
  // 没有对等设备时不可用
  assert.strictEqual(node._selfRelayHasPeers(), false, '没有对等设备时 _selfRelayHasPeers 返回 false');
  assert.strictEqual(node._deviceRelayUsable('self'), false, '没有对等设备时 self 不可用');
  assert.strictEqual(node._deviceRelayUsable('uc-1'), false, '没有对等设备时本机不可用');
  
  // 有对等设备连接后可用
  node.inbound.set('peer-1', { deviceId: 'peer-1', ws: {} });
  assert.strictEqual(node._selfRelayHasPeers(), true, '有对等设备后 _selfRelayHasPeers 返回 true');
  assert.strictEqual(node._deviceRelayUsable('self'), true, '有对等设备后 self 可用');
  assert.strictEqual(node._deviceRelayUsable('uc-1'), true, '有对等设备后本机可用');
});

test('Gateway 选择 self 且没有 Peer 时仍保持官方兜底，但不把 uplinkTarget 切到 official', async () => {
  const relay = await startRelayServer({ port: 0, host: '127.0.0.1', issuerKeys: [issuer.publicKey], log: () => {} });
  const url = `ws://127.0.0.1:${relay.port}/mesh/ws`;
  const gwHttp = http.createServer((req, res) => { res.writeHead(200); res.end(); });
  await new Promise((r) => gwHttp.listen(0, '127.0.0.1', r));
  const dev = device('selfkeep', 'sk-1', '10');
  const node = new MeshNode({
    dir: dev.dir, userId: dev.userId, cert: dev.cert, issuerKeys: [issuer.publicKey],
    listen: '127.0.0.1', port: 0, lanDiscovery: false, relayUrls: [url],
    gatewayPort: gwHttp.address().port, describeSelf: async () => ({ models: [] }), log: () => {},
    isDesktop: false, relay: { pref: 'auto', prefAt: 1 },
  });
  try {
    await node.start();
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !(node.uplinkTarget === 'self' && node.official && !node.official.closed)) await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(node.uplinkTarget, 'self', '应把自己当中继目标');
    assert.ok(node.official && !node.official.closed, '没有 peer 时应保持官方连接兜底');
  } finally {
    await node.stop();
    gwHttp.close();
    await relay.close();
  }
});

test('Gateway 作为中继最后一个 Peer 离开后恢复官方兜底', async () => {
  const relay = await startRelayServer({ port: 0, host: '127.0.0.1', issuerKeys: [issuer.publicKey], log: () => {} });
  const url = `ws://127.0.0.1:${relay.port}/mesh/ws`;
  const gwHttp = http.createServer((req, res) => { res.writeHead(200); res.end(); });
  await new Promise((r) => gwHttp.listen(0, '127.0.0.1', r));
  const gwDev = device('gwback', 'gb-1', '11');
  const gw = new MeshNode({
    dir: gwDev.dir, userId: gwDev.userId, cert: gwDev.cert, issuerKeys: [issuer.publicKey],
    listen: '127.0.0.1', port: 0, lanDiscovery: false, relayUrls: [url],
    gatewayPort: gwHttp.address().port, describeSelf: async () => ({ models: [] }), log: () => {},
    isDesktop: false, relay: { pref: 'auto', prefAt: 1 },
  });
  await gw.start();
  try {
    const d1 = Date.now() + 5000;
    while (Date.now() < d1 && !(gw.uplinkTarget === 'self' && gw.official && !gw.official.closed)) await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(gw.uplinkTarget, 'self', '初始应选自己当中继');

    // 直接连到 gateway 的入口模拟对端设备，避开 loopback 在 reachableHere 里的可达性过滤
    const peerDev = device('peerback', 'pb-1', '11');
    const peerConn = await register(`ws://127.0.0.1:${gw.port}/mesh/ws`, peerDev);
    assert.strictEqual(peerConn.msg.type, 'registered', 'peer 应注册到 gateway');
    try {
      const d2 = Date.now() + 5000;
      while (Date.now() < d2 && !gw._selfRelayHasPeers()) await new Promise((r) => setTimeout(r, 50));
      assert.ok(gw._selfRelayHasPeers(), 'peer 应连到 gateway');
      const d3 = Date.now() + 5000;
      while (Date.now() < d3 && gw.official && !gw.official.closed) await new Promise((r) => setTimeout(r, 50));
      assert.ok(!gw.official || gw.official.closed, '有 peer 后应释放官方连接');
    } finally {
      peerConn.ws.close();
    }

    const d4 = Date.now() + 5000;
    while (Date.now() < d4 && !(gw.official && !gw.official.closed)) await new Promise((r) => setTimeout(r, 50));
    assert.ok(gw.official && !gw.official.closed, '最后一个 peer 离开后应恢复官方兜底');
    assert.strictEqual(gw.uplinkTarget, 'self', '恢复官方兜底后仍保持 self 目标');
  } finally {
    await gw.stop();
    gwHttp.close();
    await relay.close();
  }
});

const waitFor = async (cond, ms = 6000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !cond()) await new Promise((r) => setTimeout(r, 50));
  return cond();
};

test('Gateway 当中继、有一台直连上来后，只能经官方到它的设备仍连着（两边都显示连上）', async () => {
  const relay = await startRelayServer({ port: 0, host: '127.0.0.1', issuerKeys: [issuer.publicKey], log: () => {} });
  const url = `ws://127.0.0.1:${relay.port}/mesh/ws`;
  const gwHttp = http.createServer((req, res) => { res.writeHead(200); res.end(); });
  await new Promise((r) => gwHttp.listen(0, '127.0.0.1', r));
  const common = { issuerKeys: [issuer.publicKey], lanDiscovery: false, relayUrls: [url], gatewayPort: gwHttp.address().port, presenceMs: 300, describeSelf: async () => ({ models: [] }), log: () => {} };
  const gDev = device('asym-gw', 'z-gw', '21');
  const bDev = device('asym-b', 'a-b', '21');
  const gw = new MeshNode({ ...common, dir: gDev.dir, userId: '21', cert: gDev.cert, listen: '127.0.0.1', port: 0, isDesktop: false });
  const b = new MeshNode({ ...common, dir: bDev.dir, userId: '21', cert: bDev.cert, listen: false, isDesktop: true });
  let a = null;
  try {
    await gw.start();
    await b.start();
    assert.ok(await waitFor(() => gw.directory.get('a-b')?.online && b.directory.get('z-gw')?.online), '先经官方互相连上');
    // 另一台直连到 Gateway 的入口：以前这时 Gateway 就断开官方，b 再也到不了它
    a = await register(`ws://127.0.0.1:${gw.port}/mesh/ws`, device('asym-a', 'm-a', '21'));
    assert.strictEqual(a.msg.type, 'registered');
    await waitFor(() => gw.inbound.has('m-a'));
    await new Promise((r) => setTimeout(r, 1500));
    assert.ok(gw.official && !gw.official.closed, 'b 只能经官方到 Gateway，官方连接要留着');
    assert.ok(gw.directory.get('a-b')?.online, 'Gateway 看 b 连着');
    assert.ok(b.directory.get('z-gw')?.online, 'b 看 Gateway 也连着');
    assert.strictEqual(b.directory.get('z-gw').path.relay_kind, 'official');
  } finally {
    a?.ws.close();
    await b.stop();
    await gw.stop();
    gwHttp.close();
    await relay.close();
  }
});

test('一边丢了会话（另一边还以为连着）：自动重新握手，两边会话一致', async () => {
  const relay = await startRelayServer({ port: 0, host: '127.0.0.1', issuerKeys: [issuer.publicKey], log: () => {} });
  const url = `ws://127.0.0.1:${relay.port}/mesh/ws`;
  const gwHttp = http.createServer((req, res) => { res.writeHead(200); res.end(); });
  await new Promise((r) => gwHttp.listen(0, '127.0.0.1', r));
  const common = { issuerKeys: [issuer.publicKey], lanDiscovery: false, listen: false, relayUrls: [url], gatewayPort: gwHttp.address().port, presenceMs: 300, describeSelf: async () => ({ models: [] }), log: () => {} };
  const xDev = device('half-x', 'h-x', '22');
  const yDev = device('half-y', 'h-y', '22');
  const x = new MeshNode({ ...common, dir: xDev.dir, userId: '22', cert: xDev.cert });
  const y = new MeshNode({ ...common, dir: yDev.dir, userId: '22', cert: yDev.cert });
  try {
    await x.start();
    await y.start();
    assert.ok(await waitFor(() => x.sessions.get('h-y')?.ready && y.sessions.get('h-x')?.ready));
    // device_id 大的一边丢了会话：以前它不会主动握手，小的一边一直以为连着
    const before = x.sessions.get('h-y').sid;
    y.sessions.delete('h-x');
    y._refreshOnline('h-x');
    assert.ok(await waitFor(() => y.sessions.get('h-x')?.ready && x.sessions.get('h-y')?.ready
      && x.sessions.get('h-y').sid === y.sessions.get('h-x').sid && x.sessions.get('h-y').sid !== before), '重新握手');
    assert.ok(y.directory.get('h-x')?.online && x.directory.get('h-y')?.online);
  } finally {
    await x.stop();
    await y.stop();
    gwHttp.close();
    await relay.close();
  }
});

test('直连看着通、对方却不回握手：连续两次没回音就断开这条，重拨后连上', async () => {
  const gwHttp = http.createServer((req, res) => { res.writeHead(200); res.end(); });
  await new Promise((r) => gwHttp.listen(0, '127.0.0.1', r));
  const common = { issuerKeys: [issuer.publicKey], lanDiscovery: false, relayUrls: [], gatewayPort: gwHttp.address().port, presenceMs: 200, handshakeTimeoutMs: 400, describeSelf: async () => ({ models: [] }), log: () => {} };
  const gDev = device('zombie-gw', 'z-gw2', '23');
  const xDev = device('zombie-x', 'a-x2', '23');
  const gw = new MeshNode({ ...common, dir: gDev.dir, userId: '23', cert: gDev.cert, listen: '127.0.0.1', port: 0, isDesktop: false });
  const x = new MeshNode({ ...common, dir: xDev.dir, userId: '23', cert: xDev.cert, listen: false, isDesktop: true });
  try {
    await gw.start();
    await x.start();
    const first = await x._dial(`127.0.0.1:${gw.port}`);
    assert.ok(await waitFor(() => x.sessions.get('z-gw2')?.ready));
    // 对方那头不再理这条连接上来的东西（连接本身还开着）
    const real = gw._onEnvelope.bind(gw);
    gw._onEnvelope = () => {};
    x.sessions.delete('z-gw2');
    assert.ok(await waitFor(() => first.closed, 5000), '握手两次没回音后断开这条直连');
    gw._onEnvelope = real;
    const second = await x._dial(`127.0.0.1:${gw.port}`);
    assert.notStrictEqual(second, first);
    assert.ok(await waitFor(() => x.sessions.get('z-gw2')?.ready && gw.sessions.get('a-x2')?.ready), '重拨后两边都连上');
  } finally {
    await x.stop();
    await gw.stop();
    gwHttp.close();
  }
});

test('连接很久没收到任何消息：当断了，主动断开', () => {
  const dev = device('idle-link', 'il-1', '24');
  const node = new MeshNode({ dir: dev.dir, userId: '24', cert: dev.cert, issuerKeys: [issuer.publicKey], listen: false, lanDiscovery: false, gatewayPort: 1, describeSelf: async () => ({}), log: () => {} });
  node.deviceId = 'il-1';
  const mk = (ago) => ({ closed: false, lastRecv: Date.now() - ago, info: { device_id: 'p' }, pinged: 0, terminated: 0, ping() { this.pinged += 1; }, terminate() { this.terminated += 1; this.closed = true; } });
  const alive = mk(1000);
  const dead = mk(60000);
  node.links.set('p1', alive);
  node.links.set('p2', dead);
  node._pingAll();
  assert.deepStrictEqual([alive.pinged, alive.terminated, dead.pinged, dead.terminated], [1, 0, 0, 1]);
});

test('手动指定官方中继：对方在官方上就走官方，不在时仍经别的设备转（设置才传得过去）', () => {
  const dev = device('route-pref', 'r-a', '7');
  const n = new MeshNode({
    dir: dev.dir, userId: dev.userId, cert: dev.cert, issuerKeys: [issuer.publicKey],
    listen: false, lanDiscovery: false, relayUrls: ['ws://127.0.0.1:1/mesh/ws'], log: () => {},
    relay: { pref: 'official', prefAt: 5 },
  });
  // 直连着 r-b，它开着中继、r-c 也挂在它上面
  const viaB = { closed: false, info: { device_id: 'r-b', relay: true }, peers: new Set(['r-b', 'r-c']), send: () => {}, buffered: 0 };
  n.links.set('r-b', viaB);
  assert.strictEqual(n._route('r-c').link, viaB, 'r-c 还不在官方上：经 r-b 转');
  const official = { closed: false, peers: new Set(['r-c']), send: () => {}, buffered: 0 };
  n.official = official;
  const r = n._route('r-c');
  assert.ok(r.official && r.link === official, 'r-c 到了官方上：走官方');
  // 自动模式下照旧优先经自己的设备转
  n.opts.relay = { pref: 'auto', prefAt: 6 };
  assert.strictEqual(n._route('r-c').link, viaB);
});
