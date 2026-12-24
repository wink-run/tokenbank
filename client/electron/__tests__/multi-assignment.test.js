const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { start } = require('../multi-assignment');

function setup(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE agent_tasks(id TEXT PRIMARY KEY, agent_id TEXT, prompt TEXT, context TEXT, status TEXT, created_at INTEGER, started_at INTEGER, result TEXT, error TEXT, completed_at INTEGER)');
  const calls = [];
  const terminal = Promise.withResolvers();
  const executor = {
    _getDb: () => db,
    listAvailableAgents: async () => [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }],
    _startDispatch: async (id, prompt, opts) => {
      calls.push({ id, prompt, opts });
      return { taskId: id };
    },
    _waitDispatch: async ({ taskId }) => ({ status: 'completed', result: { summary: taskId, artifacts: [taskId] } }),
    _notifyTaskTerminal: (_, status) => terminal.resolve(status),
  };
  return { db, executor, calls, done: terminal.promise };
}

test('recipients start together instead of waiting for the previous one', async t => {
  const { executor, done } = setup(t);
  const started = [];
  const bothStarted = Promise.withResolvers();
  executor._startDispatch = async id => {
    started.push(id);
    // 两个都进来才放行：如果是串行，第一个会一直等第二个，测试会超时
    if (started.length === 2) bothStarted.resolve();
    await bothStarted.promise;
    return { taskId: id };
  };
  await start(executor, 'work', { assignedIds: ['a', 'b'] });
  await Promise.race([
    done,
    new Promise((_, reject) => setTimeout(() => reject(new Error('not parallel')), 1000)),
  ]);
  assert.deepEqual(started.sort(), ['a', 'b']);
});
test('explicit recipients run once each and return in selection order', async t => {
  const { db, executor, calls, done } = setup(t);
  const { taskId } = await start(executor, 'work', { assignedIds: ['b','a','b'], files: ['file'], sessionKey: 'chat' });
  const { result, status } = await done;
  assert.equal(status, 'completed');
  assert.deepEqual(calls.map(c => c.id), ['b','a']);
  assert.ok(calls.every(c => c.prompt === 'work' && c.opts.parentTaskId === taskId && c.opts.files[0] === 'file'));
  assert.deepEqual(result.artifacts, ['b','a']);
  assert.match(result.summary, /乙.*甲/s);
  assert.equal(db.prepare('SELECT status FROM agent_tasks').get().status, 'completed');
});
test('one launch failure retains the other result and reports the failing agent', async t => {
  const { executor, done } = setup(t);
  const run = executor._startDispatch;
  executor._startDispatch = async (...args) => {
    if (args[0] === 'b') throw new Error('offline');
    return run(...args);
  };
  await start(executor, 'work', { assignedIds: ['a','b'] });
  const outcome = await done;
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.result.summary, /甲.*a.*乙.*offline/s);
});
test('stale selection fails before any recipient runs', async t => {
  const { executor, calls } = setup(t);
  await assert.rejects(start(executor, 'work', { assignedIds: ['a', 'gone'] }), /不可用/);
  assert.equal(calls.length, 0);
});
test('stopping a group cancels its children only and late results cannot overwrite cancellation', async t => {
  const { executor, db } = setup(t);
  const base = require('../agent-executor');
  const release = Promise.withResolvers();
  const cancelled = [];
  executor._waitDispatch = () => release.promise;
  executor._persistCancelledTask = id => db.prepare("UPDATE agent_tasks SET status='cancelled' WHERE id=?").run(id);
  executor.cancel = async id => { cancelled.push(id); return { success: true }; };
  const { taskId } = await start(executor, 'work', { assignedIds: ['a','b'] });
  for (const id of ['a','b','unrelated']) {
    db.prepare("INSERT INTO agent_tasks(id,context,status) VALUES (?,?,'running')")
      .run(id, JSON.stringify({ parentTaskId: id === 'unrelated' ? 'other' : taskId }));
  }
  assert.ok((await base.cancel.call(executor, taskId)).success);
  assert.deepEqual(cancelled.sort(), ['a','b']);
  release.resolve({ status: 'completed' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(db.prepare('SELECT status FROM agent_tasks WHERE id=?').get(taskId).status, 'cancelled');
});
