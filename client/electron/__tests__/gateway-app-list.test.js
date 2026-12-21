'use strict';
// 网关页应用列表要的数据：每个智能体今天的任务、应用今天的花费和用到的来源、要用户处理的来源问题
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-gw-app-list-'));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.LLM_AGENT_CONFIG_DIR = path.join(HOME, '.llm-agent');
fs.mkdirSync(process.env.LLM_AGENT_CONFIG_DIR, { recursive: true });

const localStats = require('../local-stats');
assert.ok(localStats.init(path.join(HOME, '.tokenbank'), { force: true }));
require('../../cli/ipc-bridge').installElectronStub();
const executor = require('../agent-executor');
const gw = require('../guardian/gateway-watch');

test('today task stats are also split per agent: tasks, succeeded, average time', () => {
  const db = localStats.getDb();
  const now = Date.now();
  const ins = db.prepare('INSERT INTO agent_tasks (id, agent_id, prompt, status, created_at, completed_at) VALUES (?, ?, ?, ?, ?, ?)');
  ins.run('t1', 'assistant:weekly', 'p', 'completed', now - 5000, now - 1000);
  ins.run('t2', 'assistant:weekly', 'p', 'failed', now - 4000, now - 2000);
  ins.run('t3', 'codex', 'p', 'running', now - 3000, null);
  ins.run('t0', 'codex', 'p', 'completed', now - 3 * 86400 * 1000, now - 3 * 86400 * 1000 + 10);   // 不是今天
  const st = executor.todayTaskStats();
  assert.equal(st.tasks, 3);
  assert.equal(st.failed, 1);
  assert.equal(st.failedToday, 1);
  assert.deepEqual(executor.listFailedToday().tasks.map(r => r.id), ['t2']);
  try {
    ins.run('work-cancel', 'codex', 'cancel', 'cancelled', now, now);
    assert.equal(executor.todayTaskStats().failedToday, 1);
    assert.deepEqual(executor.listFailedToday().tasks.map(r => r.id), ['t2']);
  } finally {
    db.prepare("DELETE FROM agent_tasks WHERE id = 'work-cancel'").run();
  }
  assert.deepEqual(st.by_agent['assistant:weekly'], { tasks: 2, ok: 1, running: 0, failed: 1, avg_duration_ms: 4000 });
  assert.equal(st.by_agent.codex.tasks, 1);
  assert.equal(st.by_agent.codex.running, 1);
  // 点开「今天」看到的列表，和上面的数字是同一批（昨天的不算）
  assert.equal(executor.listTodayTasks('assistant:weekly').length, 2);
  assert.equal(executor.listTodayTasks('codex').length, 1);
  assert.equal(executor.listTodayTasks('codex')[0].status, 'running');
  // 近 7 天把三天前那条也算进来
  assert.equal(executor.listTodayTasks('codex', 50, 7).length, 2);
});

test("an app's today stats carry its cost and the sources it used", () => {
  localStats.record({ api_key: 'k1', app_id: 'app-a', model: 'm1', provider_id: 'deepseek', tier: 'free', tokens: 10, input_tokens: 6, output_tokens: 4, data_source: 'proxy' });
  localStats.record({ api_key: 'k1', app_id: 'app-a', model: 'm1', provider_id: 'silicon', tier: 'free', tokens: 10, input_tokens: 6, output_tokens: 4, data_source: 'proxy' });
  const s = localStats.queryAppStatsToday({ appId: 'app-a', apiKey: 'k1' });
  assert.equal(s.calls, 2);
  assert.deepEqual(s.providers.sort(), ['deepseek', 'silicon']);
  assert.deepEqual(s.models, ['m1']);
  assert.equal(typeof s.cost, 'number');
});

test('a source with a bad key is remembered for the app list until it succeeds again', async () => {
  await gw.handleFailure('cooldown', { providerId: 'deepseek', providerLabel: 'DeepSeek', model: 'm1', status: 401, message: 'invalid api key' });
  const issues = gw.providerIssues();
  assert.equal(issues.deepseek.kind, 'auth');
  assert.deepEqual(issues.deepseek.models, ['m1']);
  assert.match(issues.deepseek.text, /DeepSeek.*Key 失效/);
  await gw.handleFailure('cooldown', { providerId: 'silicon', providerLabel: '硅基', model: 'm1', status: 402, message: 'insufficient quota' });
  assert.equal(gw.providerIssues().silicon.kind, 'quota');
  // 不需要用户动手的报错不记
  await gw.handleFailure('cooldown', { providerId: 'other', model: 'm1', status: 500, message: 'internal error' });
  assert.equal(gw.providerIssues().other, undefined);
  gw.noteSuccess({ providerId: 'deepseek', model: 'm1' });
  assert.equal(gw.providerIssues().deepseek, undefined);
  assert.ok(gw.providerIssues().silicon);
});

test("agents projected onto an app that can't run are listed with the reason", () => {
  const rm = require('../resource-manager');
  rm.init();
  const orig = rm.listResources.bind(rm);
  rm.listResources = ({ type } = {}) => {
    if (type === 'skill') return [{ id: 'res-skill-weekly', name: 'weekly-digest' }];
    if (type === 'assistant') return [
      { id: 'a-ok', name: 'ok', projections: [{ agentId: 'codex' }], content: JSON.stringify({ skills: ['weekly-digest'], runtime_agent: 'codex' }) },
      { id: 'a-lost', name: 'db-check', projections: [{ agentId: 'codex' }], content: JSON.stringify({ skills: ['weekly-digest', 'sql-check'], runtime_agent: 'codex' }) },
      { id: 'a-noapp', name: 'reviewer', projections: [{ agentId: 'claude-code' }], content: JSON.stringify({ runtime_agent: 'claude-code' }) },
      { id: 'a-none', name: 'not-projected', projections: [], content: '{}' },
    ];
    return [];
  };
  try {
    executor._launchableCliIds = new Set(['codex']);
    const out = executor.listBlockedAssistants();
    const byId = Object.fromEntries(out.map(x => [x.resourceId, x]));
    assert.equal(byId['a-ok'], undefined);
    assert.equal(byId['a-none'], undefined);
    assert.equal(byId['a-lost'].reason, 'skills');
    assert.deepEqual(byId['a-lost'].missing, ['sql-check']);
    assert.equal(byId['a-lost'].runtimeAgentId, 'codex');
    // 只投射到现在跑不了的应用：不换到没投射过的命令行，算跑不起来
    assert.equal(byId['a-noapp'].reason, 'runtime');
    assert.equal(byId['a-noapp'].runtimeAgentId, 'claude-code');
    executor._launchableCliIds = new Set();
    const none = Object.fromEntries(executor.listBlockedAssistants().map(x => [x.resourceId, x]));
    assert.equal(none['a-noapp'].reason, 'runtime');
    assert.equal(none['a-noapp'].runtimeAgentId, 'claude-code');
    assert.equal(none['a-lost'].reason, 'runtime');
  } finally {
    rm.listResources = orig;
  }
});

test('per-app usage for one day starts at local midnight, like the dashboard total', () => {
  const db = localStats.getDb();
  const now = Math.floor(Date.now() / 1000);
  const midnight = (() => { const d = new Date(); d.setHours(0, 0, 0, 0); return Math.floor(d.getTime() / 1000); })();
  const ins = db.prepare("INSERT INTO requests (ts, model, app_id, data_source, input_tokens, output_tokens, cache_create_tokens, cache_read_tokens, status_code) VALUES (?, 'm', 'app-day', 'proxy', 1, 1, 0, 0, 200)");
  ins.run(now - 10);
  ins.run(midnight - 60); // 昨天最后一分钟：今天不该算进来
  const st = localStats.queryAppStatsInPeriod({ appId: 'app-day', days: 1 });
  assert.equal(st.calls, 1);
  const wide = localStats.queryAppStatsInPeriod({ appId: 'app-day', days: 2 });
  assert.equal(wide.calls, 2);
});

test('purge drops usage and finished tasks older than N days, and keeps a running one', () => {
  const db = localStats.getDb();
  const now = Date.now();
  const oldSec = Math.floor((now - 10 * 86400000) / 1000);
  const newSec = Math.floor(now / 1000);
  db.prepare("INSERT INTO requests (ts, model, tokens) VALUES (?, 'purge-old', 1)").run(oldSec);
  db.prepare("INSERT INTO requests (ts, model, tokens) VALUES (?, 'purge-new', 1)").run(newSec);
  const ins = db.prepare('INSERT INTO agent_tasks (id, agent_id, prompt, status, created_at) VALUES (?, ?, ?, ?, ?)');
  ins.run('purge-old-done', 'codex', 'old', 'completed', now - 10 * 86400000);
  ins.run('purge-old-run', 'codex', 'run', 'running', now - 10 * 86400000);
  ins.run('purge-new-done', 'codex', 'new', 'completed', now - 1000);
  const r = localStats.purgeOlderThan(7);
  assert.equal(r.ok, true);
  assert.equal(r.tasks, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM requests WHERE model = 'purge-old'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM requests WHERE model = 'purge-new'").get().n, 1);
  assert.equal(db.prepare("SELECT id FROM agent_tasks WHERE id = 'purge-old-done'").get(), undefined);
  assert.equal(db.prepare("SELECT status FROM agent_tasks WHERE id = 'purge-old-run'").get().status, 'running');
  assert.ok(db.prepare("SELECT id FROM agent_tasks WHERE id = 'purge-new-done'").get());
});

test("the butler's own model calls stay on the user's own sources", () => {
  // 后台自己判断时不能花社区积分：默认路由只走个人来源
  assert.equal(require('../guardian/model-call').DEFAULT_MODEL, 'auto:personal');
});

test('codex exit message skips the start event and config warnings and shows the real error', () => {
  const { formatAgentExitError } = require('../agent-output-parser');
  const warn = '{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Codex is ignoring 1 unrecognized configuration setting. Check for typos or deprecated settings."}}';
  const stdout = ['{"type":"thread.started","thread_id":"x"}', warn, '{"type":"error","message":"stream disconnected before completion: model gpt-9 not found"}'].join('\n');
  const msg = formatAgentExitError('', stdout, 1, 'codex');
  assert.match(msg, /model gpt-9 not found/);
  assert.doesNotMatch(msg, /thread\.started|unrecognized configuration/);
});

test('active view includes earlier tasks, separates device targets and only exposes source metadata', () => {
  const db = localStats.getDb();
  const insert = db.prepare("INSERT INTO agent_tasks (id,agent_id,prompt,status,created_at,context) VALUES (?,?,?,'running',?,?)");
  try {
    insert.run('chain-a','chain_test@mine/Studio','p',Date.now()-2*86400000,JSON.stringify({loopId:'loop1',sessionKey:'private'}));
    insert.run('chain-b','chainXtest@mine/Studio','p',Date.now(),JSON.stringify({taskOrigin:'api'}));
    assert.equal(executor.listTodayTasks('chain_test').length,0);
    const list = executor.listTodayTasks('chain_test',50,0);
    assert.equal(list.length,1);
    assert.equal(list[0].source,'loop');
    assert.equal(list[0].loopId,'loop1');
    assert.equal('context' in list[0],false);
    assert.equal(executor.listTodayTasks('chainXtest',50,0)[0].source,'api');
    assert.equal(executor.todayTaskStats().active_targets.find(r=>r.agent_id==='chain_test@mine/Studio').n,1);
  } finally {
    db.prepare("DELETE FROM agent_tasks WHERE id IN ('chain-a','chain-b')").run();
  }
});
