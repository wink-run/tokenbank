'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

// 不启动真实智能体：保留任务记录，重载 HTTP 模块模拟进程内缓存丢失。
test('并发重试、HTTP 模块重启和键冲突不会重复执行任务', async t => {
  const executorPath = require.resolve('../agent-executor');
  const old = require.cache[executorPath];
  const records = new Map();
  let executions = 0;
  let release;
  const barrier = new Promise(r => { release = r; });
  t.after(() => release());
  const executor = {
    findHttpRequest: key => records.get(key),
    execute: async (_agent, _prompt, options) => {
      executions++;
      await barrier;
      records.set(options.httpIdempotency.key, { digest: options.httpIdempotency.digest, taskId: 'task-test' });
      return { taskId: 'task-test' };
    },
    getTaskStatus: async () => ({ id: 'task-test', status: 'completed', agent_id: 'test-agent', result: { summary: 'done' } }),
  };
  require.cache[executorPath] = { id: executorPath, filename: executorPath, loaded: true, exports: executor };
  t.after(() => { if (old) require.cache[executorPath] = old; else delete require.cache[executorPath]; });
  const makeRes = () => ({ headersSent: false, writableEnded: false, status: 0, body: '', writeHead(s) { this.status = s; this.headersSent = true; }, end(text) { this.body = text; this.writableEnded = true; } });
  const invoke = async (handler, input = 'test', key = 'same-key') => {
    const req = Readable.from([Buffer.from(JSON.stringify({ input, background: true, metadata: { harness_id: 'test-agent' } }))]);
    req.url = '/v1/agent/responses';
    req.headers = { authorization: 'Bearer test-key', 'idempotency-key': key };
    const res = makeRes();
    await handler(req, res, { method: 'POST', cleanPath: '/v1/agent/responses', knownKey: () => true });
    return res;
  };
  const handler = require('../agent-http').handle;
  const first = invoke(handler);
  while (!executions) await new Promise(r => setImmediate(r));
  const concurrent = await invoke(handler);
  assert.equal(concurrent.status, 409, concurrent.body);
  assert.equal(executions, 1);
  release();
  assert.equal((await first).status, 200);
  delete require.cache[require.resolve('../agent-http')];
  const reloaded = require('../agent-http').handle;
  const replay = await invoke(reloaded);
  assert.equal(replay.status, 200);
  assert.equal(JSON.parse(replay.body).id, 'task-test');
  assert.equal(executions, 1);
  assert.equal((await invoke(reloaded, 'different input')).status, 409);
  assert.equal((await invoke(reloaded, 'test', 'x'.repeat(513))).status, 400);
});
