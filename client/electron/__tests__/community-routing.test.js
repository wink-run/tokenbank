'use strict';
// 社区智能体：没有雇佣，最近用过的直接能用；路由默认只派最近用过的，打开市场检索后先搜到才能派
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

test('the old hire tool inside a route cannot widen the route', async () => {
  const r = routes.save({ name: 'recent-only', communityScope: 'recent' });
  const res = await tools.callTool('tb_hire_community_agent', { assistant_id: 'poster', owner: 'yun', prompt: 'x' }, ctxFor(r.id, 'p5'));
  assert.match(text(res), /名单里没有/);
  assert.ok(!dispatched.includes('community:poster@yun'));
});

test('outside a route: recently used ones need dispatch rights, new ones need full control', async () => {
  const operate = { level: 'operate' };
  assert.match(text(await tools.callTool('tb_dispatch_agent', { agent_id: 'community:ppt@ada', prompt: 'x' }, operate)), /完成/);
  const blocked = await tools.callTool('tb_dispatch_agent', { agent_id: 'community:poster@yun', prompt: 'x' }, operate);
  assert.match(text(blocked), /没用过的社区智能体/);
  assert.match(text(await tools.callTool('tb_dispatch_agent', { agent_id: 'community:poster@yun', prompt: 'x' }, { level: 'full' })), /完成/);
  // 没写用户名也认得出是用过的那个
  assert.match(text(await tools.callTool('tb_dispatch_agent', { agent_id: 'community:ppt', prompt: 'x' }, operate)), /完成/);
});

test('the local store: old hire list moves over, opening remembers, removing hides until used again', () => {
  const store = require('../community-agents');
  const dir = path.join(HOME, '.llm-agent');
  fs.mkdirSync(dir, { recursive: true });
  try { fs.unlinkSync(store.storePath()); } catch { /* 没有 */ }
  fs.writeFileSync(path.join(dir, 'hired-community-agents.json'), JSON.stringify({ hired: [
    { id: 'community:law@kai', assistant_id: 'law', owner: 'kai', display_name: '合同审阅', hired_at: new Date(Date.now() - 90 * DAY).toISOString() },
  ] }));
  assert.deepEqual(store.listVisible().map((h) => h.id), ['community:law@kai']);
  // 三个月前雇的，升级后还在「最近用过」里
  assert.ok(recent.recentCommunityAgents({ db, days: 30, max: 10 }).some((a) => a.id === 'community:law@kai'));
  store.remember({ assistant_id: 'poster', owner_nickname: 'yun', display_name: '海报设计' }, { at: Date.now() + 1000 });
  let ids = recent.recentCommunityAgents({ db, days: 30, max: 10 }).map((a) => a.id);
  assert.equal(ids[0], 'community:poster@yun');
  assert.ok(ids.includes('community:law@kai') && ids.includes('community:ppt@ada'));
  // 移出：只在任务记录里的也能移出
  store.forget('community:ppt@ada');
  store.forget('community:law@kai');
  ids = recent.recentCommunityAgents({ db, days: 30, max: 10 }).map((a) => a.id);
  assert.ok(!ids.includes('community:ppt@ada') && !ids.includes('community:law@kai'));
  // 之后又用了：回来
  used('t9', 'community:ppt@ada', 0);
  db.prepare('UPDATE agent_tasks SET created_at = ? WHERE id = ?').run(Date.now() + 1000, 't9');
  ids = recent.recentCommunityAgents({ db, days: 30, max: 10 }).map((a) => a.id);
  assert.ok(ids.includes('community:ppt@ada'));
  assert.equal(recent.recentCommunityAgents({ db, days: 30, max: 10 }).find((a) => a.id === 'community:poster@yun').name, '海报设计');
});

test('old device-id task rows fold into the one remembered agent with that id', () => {
  const store = require('../community-agents');
  store.remember({ assistant_id: 'video', owner_nickname: 'lin', display_name: '剪视频' }, { at: Date.now() - 5 * DAY });
  const ids = recent.recentCommunityAgents({ db, days: 30, max: 10 }).map((a) => a.id);
  assert.ok(ids.includes('community:video@lin'));
  assert.ok(!ids.includes('community:video'), ids.join(','));
});

test('owner-blind matching: same id, owners compared only when both are given', () => {
  const { sameAgent } = require('../community-agents');
  assert.ok(sameAgent('community:ppt@ada', 'community:ppt'));
  assert.ok(sameAgent('community:ppt@Ada', 'community:ppt@ada'));
  assert.ok(!sameAgent('community:ppt@ada', 'community:ppt@bob'));
  assert.ok(!sameAgent('community:ppt@ada', 'community:pptx@ada'));
});
