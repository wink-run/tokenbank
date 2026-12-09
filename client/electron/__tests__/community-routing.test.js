'use strict';
// 智能体路由里的社区智能体：默认只派最近用过的；打开市场检索后先搜到才能派；走路由时不能靠「雇」绕过范围
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-community-routing-'));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

const Database = require('better-sqlite3');
const db = new Database(':memory:');
db.exec(`CREATE TABLE agent_tasks (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, prompt TEXT NOT NULL, context TEXT,
  status TEXT NOT NULL, result TEXT, error TEXT, created_at INTEGER NOT NULL, started_at INTEGER, completed_at INTEGER)`);
const DAY = 24 * 60 * 60 * 1000;
const used = (id, agent, ago) => db.prepare('INSERT INTO agent_tasks (id, agent_id, prompt, status, created_at) VALUES (?, ?, ?, ?, ?)')
  .run(id, agent, 'x', 'completed', Date.now() - ago);
used('t1', 'community:ppt@ada', 1 * DAY);
used('t2', 'community:ppt@ada', 2 * DAY);
used('t3', 'community:old@bob', 40 * DAY);
used('t4', 'codex', 1 * DAY);
used('t5', 'community:video@a1b2c3d4', 3 * DAY); // 旧写法：@ 后面是设备 id

// 假执行器和云端市场：不连网、不起应用
const dispatched = [];
const fakeExecutor = {
  _getDb: () => db,
  listDispatchTargets: async () => [
    { id: 'codex', name: 'Codex', type: 'cli' },
    { id: 'assistant:review', name: '代码评审', type: 'assistant' },
  ],
  dispatchAndWait: async (agentId) => { dispatched.push(agentId); return { status: 'completed', result: { summary: 'ok' } }; },
};
require.cache[require.resolve('../agent-executor')] = { id: 'agent-executor', loaded: true, exports: fakeExecutor };
const MARKET = [
  { id: 'law', display_name: '合同审阅', description: '审合同 风险条款', owner_nickname: 'kai', success_rate: 0.98 },
  { id: 'poster', display_name: '海报设计', description: '海报', owner_nickname: 'yun' },
];
require.cache[require.resolve('../community-agent-client')] = {
  id: 'community-agent-client', loaded: true,
  exports: { listOnlineCommunityAgents: async () => ({ agents: MARKET, credits_per_task: 5 }) },
};

const routes = require('../agent-routes');
const recent = require('../community-recent');
const tools = require('../tokenbank-tools');

const text = (r) => (r.content || []).map((c) => c.text).join('\n');
const ctxFor = (routeId, parentTaskId) => ({ level: 'full', dispatch: { agentRouteId: routeId, parentTaskId } });

test('recently used: last 30 days only, one id per agent, old device-id spelling folded', () => {
  const ids = recent.recentCommunityAgents({ db, days: 30, max: 10 }).map((a) => a.id);
  assert.deepEqual(ids, ['community:ppt@ada', 'community:video']);
});

test('the default route lists my agents plus recently used community agents', async () => {
  const r = await tools.callTool('tb_list_agents', {}, ctxFor(routes.DEFAULT_ID, 'p1'));
  const t = text(r);
  assert.match(t, /community:ppt@ada/);
  assert.doesNotMatch(t, /community:old@bob/);
  assert.match(t, /codex/);
  // 没用过的派不出去，用过的可以
  assert.match(text(await tools.callTool('tb_dispatch_agent', { agent_id: 'community:law@kai', prompt: 'x' }, ctxFor(routes.DEFAULT_ID, 'p1'))), /名单里没有/);
  assert.match(text(await tools.callTool('tb_dispatch_agent', { agent_id: 'community:ppt@ada', prompt: 'x' }, ctxFor(routes.DEFAULT_ID, 'p1'))), /完成/);
  // 市场检索没打开
  assert.match(text(await tools.callTool('tb_search_community_agents', { query: '合同' }, ctxFor(routes.DEFAULT_ID, 'p1'))), /没有打开市场检索/);
});

test('only-mine route: no community agents at all', async () => {
  const r = routes.save({ name: 'mine', communityScope: 'mine' });
  const t = text(await tools.callTool('tb_list_agents', {}, ctxFor(r.id, 'p2')));
  assert.doesNotMatch(t, /community:/);
  assert.match(text(await tools.callTool('tb_dispatch_agent', { agent_id: 'community:ppt@ada', prompt: 'x' }, ctxFor(r.id, 'p2'))), /名单里没有/);
});

test('market route: search first, then only what was found in this batch can be dispatched', async () => {
  const r = routes.save({ name: 'market', communityScope: 'market', market: { minSuccessRate: 90 } });
  const before = await tools.callTool('tb_dispatch_agent', { agent_id: 'community:law@kai', prompt: 'x' }, ctxFor(r.id, 'p3'));
  assert.match(text(before), /先用 tb_search_community_agents 搜到/);
  const found = text(await tools.callTool('tb_search_community_agents', { query: '合同 审阅' }, ctxFor(r.id, 'p3')));
  assert.match(found, /community:law@kai/);
  assert.match(found, /5 积分/);
  assert.doesNotMatch(found, /poster/);
  const after = await tools.callTool('tb_dispatch_agent', { agent_id: 'community:law@kai', prompt: 'x' }, ctxFor(r.id, 'p3'));
  assert.match(text(after), /完成/);
  assert.ok(dispatched.includes('community:law@kai'));
  // 另一批任务没搜过，不算
  const other = await tools.callTool('tb_dispatch_agent', { agent_id: 'community:law@kai', prompt: 'x' }, ctxFor(r.id, 'p4'));
  assert.match(text(other), /名单里没有/);
});

test('hiring inside a route cannot widen the route', async () => {
  const r = routes.save({ name: 'recent-only', communityScope: 'recent' });
  const res = await tools.callTool('tb_hire_community_agent', { assistant_id: 'poster', owner: 'yun' }, ctxFor(r.id, 'p5'));
  assert.match(text(res), /名单里没有/);
  assert.ok(!require('../hired-community-agents').listHired().some((h) => h.assistant_id === 'poster'));
});
