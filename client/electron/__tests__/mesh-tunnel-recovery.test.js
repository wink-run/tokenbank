'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const tunnel = require('../mesh/tunnel');

function request(extra = {}) {
  const pending = new Map(), sent = [];
  const response = tunnel.openRequest(pending, {
    peer: 'peer', reqId: 'r', label: 'test device', req: { method: 'GET', path: '/v1/models' },
    timeoutMs: 100, send: async m => sent.push(m), ...extra,
  });
  return { pending, sent, response };
}

test('响应头已到但正文失联：超时结束、释放请求并通知对方取消传输', async () => {
  const r = request({ idleTimeoutMs: 15 });
  r.pending.get('r').head(200, {});
  const resp = await r.response;
  const hold = setTimeout(() => {}, 1000);
  try {
    await assert.rejects(tunnel.readAll(resp), /响应中断/);
    assert.equal(r.pending.size, 0);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(r.sent.some(m => m.type === 'cancel'));
  } finally { clearTimeout(hold); }
});

test('响应体期间断线：迭代器抛错而非正常完成', async () => {
  const r = request();
  r.pending.get('r').head(200, {});
  const resp = await r.response;
  const body = tunnel.readAll(resp);
  r.pending.get('r').fail(new Error('连接断开'));
  await assert.rejects(body, /连接断开/);
  assert.equal(r.pending.size, 0);
});

test('慢消费者不能让接收队列无限增长', async () => {
  const r = request({ maxBufferedBytes: 4 });
  const entry = r.pending.get('r');
  entry.head(200, {});
  entry.push(Buffer.from('12345'));
  await assert.rejects(tunnel.readAll(await r.response), /积压/);
  assert.equal(r.pending.size, 0);
});

test('客户端断开后取消上游，不将残缺流正常结束', async () => {
  const r = request();
  r.pending.get('r').head(200, {});
  const res = new EventEmitter();
  res.headersSent = false;
  res.writeHead = () => { res.headersSent = true; };
  res.end = () => { throw new Error('不应正常完成'); };
  res.destroy = () => { res.destroyed = true; };
  const piping = tunnel.pipeTo(await r.response, res);
  res.emit('close');
  await assert.rejects(piping, /取消/);
  assert.equal(r.pending.size, 0);
});

test('正常响应完整保留，提前结束与发送失败及时清理', async () => {
  const r = request();
  const entry = r.pending.get('r');
  entry.head(200, {}); entry.push(Buffer.from('hello')); entry.end();
  assert.equal((await tunnel.readAll(await r.response)).toString(), 'hello');
  assert.equal(r.pending.size, 0);
  const failed = request({ send: async () => { throw new Error('offline'); } });
  await assert.rejects(failed.response, /offline/);
  assert.equal(failed.pending.size, 0);
});

test('接收端拒绝同步请求不会遗留 serving 条目', async () => {
  const serving = new Map();
  tunnel.serveRequest(serving, { peer: 'peer', m: { req_id: 'r', method: 'DELETE', path: '/forbidden' }, send: async () => {}, ctx: {} });
  assert.equal(serving.size, 0);
});

test('真实本机网关中途断流会向调用端报告错误并清理', async () => {
  const server = http.createServer((_req, res) => { res.writeHead(200); res.write('partial'); setImmediate(() => res.destroy()); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const serving = new Map();
  try {
    const error = await new Promise((resolve, reject) => {
      const guard = setTimeout(() => reject(new Error('未收到错误')), 1000);
      tunnel.serveRequest(serving, {
        peer: 'peer', m: { req_id: 'r', method: 'GET', path: '/v1/models' },
        send: async m => { if (m.type === 'error') { clearTimeout(guard); resolve(m); } },
        ctx: { gatewayPort: server.address().port, meshKey: 'test', fromDeviceId: 'peer' },
      });
    });
    assert.match(error.message, /中断|aborted|未完成/);
    assert.equal(serving.size, 0);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('资产安装只放行这一条路径', () => {
  assert.equal(tunnel.isAllowed('POST', '/v1/devices/self/resources'), true);
  assert.equal(tunnel.isAllowed('GET', '/v1/devices/self/resources'), false);
  assert.equal(tunnel.isAllowed('POST', '/v1/devices/self/resources/extra'), false);
  assert.equal(tunnel.isAllowed('POST', '/v1/devices/self/externals/remove'), true);
  assert.equal(tunnel.isAllowed('GET', '/v1/devices/self/externals/remove'), false);
});
