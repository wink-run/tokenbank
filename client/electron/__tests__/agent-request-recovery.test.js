'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const stats = require('../local-stats');
const executor = require('../agent-executor');

test('重开 SQLite 后找回原任务，唯一键阻止再次插入', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-request-recovery-'));
  stats.close(); assert.ok(stats.init(dir, { force: true }));
  t.after(() => { stats.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  t.mock.method(executor, '_getDb', () => stats.getDb());
  t.mock.method(executor, '_watchExternalResults', () => {});
  t.mock.method(executor, '_executeAsync', async () => {});
  t.mock.method(executor, 'resolveAgentId', async id => id);
  const options = { workingDir: dir, httpIdempotency: { key: 'stable-request', digest: 'body-digest' } };
  const result = await executor.execute('codex', 'test', options);
  stats.close(); assert.ok(stats.init(dir, { force: true }));
  assert.deepEqual(executor.findHttpRequest('stable-request'), { digest: 'body-digest', taskId: result.taskId, response: null });
  await assert.rejects(executor.execute('codex', 'test', options), /UNIQUE/);
  assert.equal(stats.getDb().prepare('SELECT COUNT(*) n FROM agent_tasks').get().n, 1);
  await new Promise(resolve => setImmediate(resolve));
});

test('已退出本地执行进程标为中断，保留成果；远程与无归属任务不误判', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-task-owner-'));
  stats.close(); assert.ok(stats.init(dir, { force: true }));
  t.after(() => { stats.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  t.mock.method(executor, '_getDb', () => stats.getDb());
  t.mock.method(executor, '_watchExternalResults', () => {});
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }).pid;
  const insert = stats.getDb().prepare("INSERT INTO agent_tasks(id,agent_id,prompt,context,result,status,created_at) VALUES(?,?,?,?,?,'running',?)");
  insert.run('local', 'codex', 'test', JSON.stringify({ executorPid: dead }), JSON.stringify({ output: 'partial result', cliSessionId: 'resume-id' }), Date.now());
  insert.run('legacy', 'codex', 'test', '{}', '{}', Date.now());
  insert.run('mesh:device:task', 'mine:codex@other', 'test', JSON.stringify({ executorPid: dead }), '{}', Date.now());
  const task = await executor.getTaskStatus('local');
  assert.equal(task.status, 'failed'); assert.match(task.error, /中断/);
  assert.equal(task.result.cliSessionId, 'resume-id');
  assert.equal((await executor.getTaskStatus('legacy')).status, 'running');
  assert.equal((await executor.getTaskStatus('mesh:device:task')).status, 'running');
});
