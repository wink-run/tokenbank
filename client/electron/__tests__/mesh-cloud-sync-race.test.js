'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const filename = require.resolve('../mesh/glue');
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

// Execute the production module in isolation, without real accounts, disk writes or sockets.
function fixture() {
  const logs = [], applied = [];
  const localRequire = createRequire(filename);
  const context = { require: id => id === '../agent-worker' ? { refreshMeshHireCap() {} } : localRequire(id), module: { exports: {} }, console, Buffer, process, setTimeout, clearTimeout, setInterval, clearInterval, logs, applied };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8') + `
    logLine = s => logs.push(s);
    ensureCloudCert = async () => {};
    syncAddressBook = async () => true;
    adoptPeers = rows => applied.push(rows);
    rememberAddrs = () => {};
    module.exports.testSync = { submit: submitAgentTask, run: cloudSync, set(c, n) { cloud = c; node = n; }, state: cloudState, lock: () => cloudSyncing };
  `, context, { filename });
  const pair = () => ({
    n: { opts: {}, addrInfo: () => ({ endpoint_id: 'test', direct_addrs: [] }), setRevoked() {}, setVerified() {} },
    c: { ready: true, revocationsAndKeys: async () => ({ revoked: [], issuerKeys: [] }), peers: async () => [], publishAddress: async () => ({}) },
  });
  return { sync: context.module.exports.testSync, logs, applied, pair };
}

test('logout during revocation fetch does not read null peers or publish an error', async () => {
  const f = fixture(), { c, n } = f.pair(), pending = deferred();
  c.revocationsAndKeys = () => pending.promise;
  f.sync.set(c, n);
  const run = f.sync.run();
  await Promise.resolve();
  f.sync.set(null, n);
  pending.resolve({ revoked: [], issuerKeys: [] });
  await run;
  assert.equal(f.sync.state.error, '');
  assert.equal(f.applied.length, 0);
  assert.equal(f.logs.length, 0);
});

test('old peers cannot update a replacement node or release its sync lock', async () => {
  const f = fixture(), old = f.pair(), next = f.pair();
  const peers = deferred(), entered = deferred(), newer = deferred(), newEntered = deferred();
  old.c.peers = () => { entered.resolve(); return peers.promise; };
  f.sync.set(old.c, old.n);
  const first = f.sync.run();
  await entered.promise;
  next.c.revocationsAndKeys = () => { newEntered.resolve(); return newer.promise; };
  f.sync.set(next.c, next.n);
  const second = f.sync.run();
  let timer;
  try {
    await Promise.race([newEntered.promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('replacement sync was blocked')), 200); })]);
    const secondLock = f.sync.lock();
    peers.resolve([{ device_id: 'old-account' }]);
    await first;
    assert.equal(f.applied.length, 0);
    assert.equal(f.sync.lock(), secondLock);
  } finally {
    clearTimeout(timer);
    peers.resolve([]);
    newer.resolve({ revoked: [], issuerKeys: [] });
    await Promise.all([first, second]);
  }
  assert.equal(f.applied.length, 1);
  assert.equal(f.sync.state.error, '');
});

test('late address verification is ignored after stop', async () => {
  const f = fixture(), { c, n } = f.pair(), pub = deferred(), entered = deferred();
  let verified = 0;
  n.setVerified = () => verified++;
  c.publishAddress = () => { entered.resolve(); return pub.promise; };
  f.sync.set(c, n);
  const run = f.sync.run();
  await entered.promise;
  f.sync.set(c, null);
  pub.resolve({ verified: ['old-address'] });
  await run;
  assert.equal(verified, 0);
  assert.equal(f.logs.length, 0);
});

for (const change of ['account', 'node']) {
  test(`late revocations cannot mutate replacement ${change}`, async () => {
    const f = fixture(), old = f.pair(), next = f.pair(), pending = deferred();
    let revoked = 0;
    old.c.revocationsAndKeys = () => pending.promise;
    next.n.setRevoked = () => revoked++;
    f.sync.set(old.c, old.n);
    const run = f.sync.run();
    await Promise.resolve();
    f.sync.set(change === 'account' ? next.c : old.c, next.n);
    pending.resolve({ revoked: [{ endpoint_id: 'old-account' }], issuerKeys: [] });
    await run;
    assert.equal(revoked, 0);
    assert.equal(f.applied.length, 0);
    assert.equal(f.sync.state.lastSync, 0);
    assert.equal(f.sync.state.error, '');
  });
}

test('current session still reports a real peers request failure', async () => {
  const f = fixture(), { c, n } = f.pair();
  c.peers = async () => { throw new Error('HTTP 503'); };
  f.sync.set(c, n);
  await f.sync.run();
  assert.match(f.sync.state.error, /在线设备：HTTP 503/);
  assert.ok(f.sync.state.lastSync > 0);
  assert.equal(f.sync.lock(), false);
});

test('提交响应丢失后，负载变化或设备离线都不能把重试转给另一台设备',async()=>{
  const {sync}=fixture();
  const devices=['a','b'].map((id,i)=>({device_id:id,name:id,online:true,
    descriptor:{apps:[{id:'codex'}],load:{running:i,max:5}}}));
  const sent=[];
  sync.set(null,{directory:{list:()=>devices},proxy:async id=>{sent.push(id);throw new Error('lost reply');}});
  let binding;
  const submit=()=>sync.submit({harnessId:'codex@mine',input:'test',idempotencyKey:'stable',
    pinDevice:candidate=>binding ||= candidate});
  await assert.rejects(submit(),/lost reply/);
  devices[0].descriptor.load.running=4;
  await assert.rejects(submit(),/lost reply/);
  devices[0].online=false;
  await assert.rejects(submit(),/原执行设备离线/);
  assert.deepEqual(sent,['a','a']);
});
