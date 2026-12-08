// 我的其他设备派来、在本机执行的任务：执行端记下会话号和派来的设备，本机游乐场按智能体能查回来
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const inbound = require('../mesh-inbound');
const executor = require('../agent-executor');

function memoryDb() {
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE agent_tasks (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, prompt TEXT NOT NULL, context TEXT,
      status TEXT NOT NULL, result TEXT, error TEXT, created_at INTEGER NOT NULL, started_at INTEGER, completed_at INTEGER);
    CREATE TABLE agent_task_steps (id TEXT PRIMARY KEY, task_id TEXT, step_number INTEGER, step_type TEXT, content TEXT,
      tool_name TEXT, tool_use_id TEXT, is_error INTEGER, created_at INTEGER);
    CREATE TABLE agent_modified_files (task_id TEXT, path TEXT);
  `);
  return db;
}

/** 内存库 + 不真的起进程 */
function withExecutor(fn) {
  const db = memoryDb();
  const origDb = executor._getDb;
  const origRun = executor._executeAsync;
  executor._getDb = () => db;
  executor._executeAsync = async () => {};
  return Promise.resolve(fn(db)).finally(() => {
    executor._getDb = origDb;
    executor._executeAsync = origRun;
    db.close();
  });
}

test('会话号：新开的单独成一场；续上一轮沿用；上一轮不是派来的就以它起头', () => {
  const a = inbound.inboundSessionKey();
  const b = inbound.inboundSessionKey();
  assert.ok(inbound.isInboundSessionKey(a));
  assert.notStrictEqual(a, b);
  assert.strictEqual(
    inbound.inboundSessionKey({ previousTaskId: 't2', previousContext: { sessionKey: 'mesh-in:x' } }),
    'mesh-in:x',
  );
  assert.strictEqual(
    inbound.inboundSessionKey({ previousTaskId: 't1', previousContext: { sessionKey: 'claude-code' } }),
    'mesh-in:t1',
  );
  assert.strictEqual(inbound.isInboundSessionKey('claude-code'), false);
  assert.strictEqual(inbound.isInboundSessionKey(null), false);
});

test('派来的设备名：这次没认出来时沿用上一轮记下的', () => {
  assert.strictEqual(inbound.inboundTaskOptions({ fromLabel: 'macbookair' }).meshFrom, 'macbookair');
  assert.strictEqual(
    inbound.inboundTaskOptions({ previousTaskId: 't1', previousContext: { sessionKey: 'mesh-in:s', meshFrom: 'macbookair' } }).meshFrom,
    'macbookair',
  );
  assert.strictEqual(inbound.inboundTaskOptions({}).meshFrom, null);
});

test('执行端落库：派来的任务带会话号和设备名，按智能体查最近任务能查回来，续的一轮归到同一场', () => withExecutor(async () => {
  const first = inbound.inboundTaskOptions({ fromLabel: 'macbookair' });
  const { taskId: t1 } = await executor.execute('claude-code', 'hi', { callContext: 'owner', ...first });
  const s1 = await executor.getTaskStatus(t1);
  assert.strictEqual(s1.agent_id, 'claude-code');
  assert.strictEqual(s1.context.sessionKey, first.sessionKey);
  assert.strictEqual(s1.context.meshFrom, 'macbookair');
  executor._getDb().prepare("UPDATE agent_tasks SET status = 'completed', completed_at = ? WHERE id = ?").run(Date.now(), t1);

  // 对方接着聊：previous_response_id 是上一轮
  const next = inbound.inboundTaskOptions({ fromLabel: '', previousTaskId: t1, previousContext: s1.context });
  const { taskId: t2 } = await executor.execute('claude-code', '再写一首', {
    callContext: 'owner', previousTaskId: t1, ...next,
  });
  // 本机自己发起的一轮：照旧归到智能体自己的标签
  const { taskId: t3 } = await executor.execute('claude-code', '本机的活', {});

  const recent = await executor.listRecentTasksForAgent('claude-code', 10);
  const ids = recent.map((t) => t.id);
  assert.ok(ids.includes(t1) && ids.includes(t2) && ids.includes(t3));
  const r2 = recent.find((t) => t.id === t2);
  assert.strictEqual(r2.context.sessionKey, first.sessionKey);
  assert.strictEqual(r2.context.meshFrom, 'macbookair');
  assert.strictEqual(r2.status, 'pending');
  assert.strictEqual(recent.find((t) => t.id === t3).context.sessionKey, 'claude-code');
  assert.strictEqual(recent.find((t) => t.id === t3).context.meshFrom, null);
}));

test('本机点「停止」：只停本机发起的；其他设备派来的（含它派出的子任务）、手机发的、社区接单接着跑', () => withExecutor(async (db) => {
  const killed = [];
  const origKill = executor._killProcess;
  executor._killProcess = (p) => { killed.push(p.name); };
  try {
    const from = inbound.inboundTaskOptions({ fromLabel: 'macbookair' });
    const { taskId: remote } = await executor.execute('claude-code', '派来的', { callContext: 'owner', ...from });
    const { taskId: remoteChild } = await executor.execute('codex', '它派出的子任务', { sessionKey: from.sessionKey, parentTaskId: remote });
    const { taskId: hired } = await executor.execute('claude-code', '社区接单', { clientId: 'contribute' });
    const { taskId: phone } = await executor.execute('claude-code', '手机发的', { sessionKey: 'ios:claude-code:s_1' });
    const { taskId: local } = await executor.execute('claude-code', '本机的活', {});
    db.prepare("UPDATE agent_tasks SET status = 'running'").run();
    for (const id of [remote, remoteChild, hired, phone, local]) {
      executor.runningTasks.set(id, { process: { name: id } });
    }
    try {
      const r = await executor.cancelAllActive();
      assert.strictEqual(r.count, 1);
      assert.deepStrictEqual(killed, [local]);
      assert.strictEqual((await executor.getTaskStatus(local)).status, 'cancelled');
      for (const id of [remote, remoteChild, hired, phone]) {
        assert.strictEqual((await executor.getTaskStatus(id)).status, 'running', id);
        assert.ok(executor.runningTasks.has(id), id);
      }
    } finally {
      for (const id of [remote, remoteChild, hired, phone, local]) executor.runningTasks.delete(id);
    }
  } finally {
    executor._killProcess = origKill;
  }
}));
