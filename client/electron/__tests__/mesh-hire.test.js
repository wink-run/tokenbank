// 雇佣走设备通道：凭雇佣票跨账号、端到端加密、出租方只认票上的任务
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const keys = require('../mesh/keys');
const identity = require('../mesh/identity');
const { startRelayServer } = require('../mesh/relay-server');
const { MeshNode } = require('../mesh/node');
const tunnel = require('../mesh/tunnel');

const issuer = identity.generateIssuer();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-mesh-hire-test-'));

function device(name, deviceId, userId) {
  const dir = path.join(tmp, name);
  const secret = identity.loadOrCreateDeviceSecret(dir);
  const endpointId = keys.endpointIdFromSecret(secret);
  const cert = identity.issueCert(issuer, { sub: userId, device_id: deviceId, endpoint_id: endpointId, name });
  return { dir, cert, userId, deviceId, endpointId };
}

const wait = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };

/** 出租方的「本机网关」：记下转进来的请求，按路径回话 */
async function fakeGateway() {
  const http = require('http');
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'at-1', object: 'response', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '完成' }] }] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, seen, close: () => new Promise((r) => server.close(r)) };
}

async function setup() {
  const dump = path.join(tmp, `dump-${Date.now()}`);
  const relay = await startRelayServer({ port: 0, host: '127.0.0.1', issuerKeys: [issuer.publicKey], dumpFile: dump, log: () => {} });
  const gw = await fakeGateway();
  const mk = (dev, gatewayPort) => new MeshNode({
    dir: dev.dir, userId: dev.userId, cert: dev.cert, issuerKeys: [issuer.publicKey], listen: false, lanDiscovery: false,
    relayUrls: [`ws://127.0.0.1:${relay.port}/mesh/ws`], gatewayPort, presenceMs: 300, describeSelf: async () => ({}), log: () => {},
  });
  const H = device(`h${Date.now()}`, 'hirer-dev', '100');
  const W = device(`w${Date.now()}`, 'worker-dev', '200');
  const hirer = mk(H, 1);
  const worker = mk(W, gw.port);
  await hirer.start();
  await worker.start();
  // 个人组网不再自动连官方。雇佣协议仍可用这条临时连接，测试里两边按需连上
  await hirer._ensureOfficial();
  await worker._ensureOfficial();
  await wait(() => hirer.official && worker.official);
  const ticket = (over = {}) => identity.issueHireTicket(issuer, {
    tid: 'at-1', aid: 'claude-code', sub: H.userId, hd: H.deviceId, he: H.endpointId,
    wu: W.userId, wd: W.deviceId, we: W.endpointId, ck: 'u:100', ...over,
  });
  const call = async (key, method, p, body, headers = {}) => {
    const resp = await hirer.hire.proxy(key, { method, path: p, headers: { 'content-type': 'application/json', ...headers }, body: body ? Buffer.from(JSON.stringify(body)) : undefined });
    const text = (await tunnel.readAll(resp)).toString('utf8');
    return { status: resp.status, json: JSON.parse(text) };
  };
  return {
    relay, dump, hirer, worker, H, W, ticket, gw, call,
    close: async () => { await hirer.stop(); await worker.stop(); await relay.close(); await gw.close(); },
  };
}

test('凭票雇佣：和本人设备同一套接口；出租方网关拿到的是本机发给这张票的凭证；中继只看到密文', async () => {
  const t = await setup();
  try {
    const { key, claims } = await t.hirer.hire.connect(t.ticket());
    assert.strictEqual(claims.tid, 'at-1');
    // 雇佣方自己写的 x-tb-hire、鉴权头都不算
    const r = await t.call(key, 'POST', '/v1/agent/responses', { input: 'SECRET-PROMPT 改一下首页', background: true }, { 'x-tb-hire': 'forged', authorization: 'Bearer nope' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.status, 'completed');
    assert.strictEqual(t.gw.seen.length, 1);
    const h = t.gw.seen[0].headers;
    assert.notStrictEqual(h['x-tb-hire'], 'forged');
    assert.strictEqual(h['x-tb-mesh-from'], 'hirer-dev');
    assert.strictEqual(h.authorization, `Bearer ${t.worker.meshKey}`);
    const grant = t.worker.hire.grantFor(h['x-tb-hire']);
    assert.ok(grant);
    assert.deepStrictEqual([grant.claims.tid, grant.claims.aid, grant.claims.ck], ['at-1', 'claude-code', 'u:100']);
    assert.strictEqual(t.worker.hire.grantFor('forged'), null);
    const seen = fs.readFileSync(t.dump, 'utf8');
    assert.ok(seen.length > 0 && !seen.includes('SECRET-PROMPT') && !seen.includes('完成'), '中继看不到明文');
  } finally { await t.close(); }
});

test('雇来的连接上只能动票上这一单：别的接口、别的任务号一律 403，本机网关收不到', async () => {
  const t = await setup();
  try {
    const { key } = await t.hirer.hire.connect(t.ticket());
    for (const [m, p] of [['GET', '/v1/models'], ['POST', '/v1/chat/completions'], ['GET', '/v1/agent/responses/at-other'],
      ['POST', '/v1/agent/responses/at-other/cancel'], ['GET', '/v1/agent/harnesses'], ['PUT', '/v1/devices/self/name']]) {
      const r = await t.call(key, m, p, m === 'GET' ? null : {});
      assert.strictEqual(r.status, 403, `${m} ${p}`);
    }
    assert.strictEqual(t.gw.seen.length, 0);
    const ok = await t.call(key, 'GET', '/v1/agent/responses/at-1');
    assert.strictEqual(ok.status, 200);
    // 雇佣方的设备不会出现在出租方的「我的设备」里
    assert.ok(!t.worker.directory.get('hirer-dev'));
  } finally { await t.close(); }
});

test('票不是签给这台雇佣设备的、对不上的、伪造的：连不上', async () => {
  const t = await setup();
  try {
    await assert.rejects(() => t.hirer.hire.connect(t.ticket({ hd: 'someone-else' })), /不是签给这台设备/);
    // 票上的出租方公钥对不上（比如出租方换过密钥）：中继不放行
    await assert.rejects(() => t.hirer.hire.connect(t.ticket({ tid: 'at-2', we: 'ab'.repeat(32) })), /没有回应|不在线/);
    // 伪造签名的票
    const forged = identity.issueHireTicket(identity.generateIssuer(), { tid: 'at-3', aid: 'a', sub: '100', hd: 'hirer-dev', he: t.H.endpointId, wu: '200', wd: 'worker-dev', we: t.W.endpointId });
    await assert.rejects(() => t.hirer.hire.connect(forged), /雇佣票无效/);
    assert.strictEqual(t.gw.seen.length, 0);
  } finally { await t.close(); }
});

test('过期的票：连上了也不转给本机网关', async () => {
  const t = await setup();
  try {
    const { key } = await t.hirer.hire.connect(t.ticket({ tid: 'at-4' }));
    const s = t.worker.hire.sessions.get(`${t.H.userId}:${t.H.deviceId}`);
    s.claims = { ...s.claims, exp: Math.floor(Date.now() / 1000) - 1 };
    const r = await t.call(key, 'GET', '/v1/agent/responses/at-4');
    assert.strictEqual(r.status, 410);
    assert.strictEqual(t.gw.seen.length, 0);
  } finally { await t.close(); }
});
