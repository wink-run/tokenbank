'use strict';
// 智能体路由：存取、名单过滤、派发规则、选主智能体
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-agent-routes-'));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
const routes = require('../agent-routes');

const AGENTS = [
  { id: 'codex', type: 'cli', installed: true },
  { id: 'claude-code', type: 'cli', installed: true },
  { id: 'assistant:review', type: 'assistant' },
  { id: 'assistant:tb-guardian', type: 'assistant', guardian: true },
  { id: 'external:muse', type: 'external' },
  { id: 'community:x@adam', type: 'community' },
];

test('a default route always exists and cannot be deleted', () => {
  const list = routes.list();
  assert.equal(list[0].id, routes.DEFAULT_ID);
  assert.throws(() => routes.remove(routes.DEFAULT_ID));
});

test('saving a new route gives it an agent-router id and keeps rules in order', () => {
  const r = routes.save({ name: '写代码', rules: ['说到评审交给代码评审', '  ', '改代码先交给 Codex'], candidates: ['assistant:review', 'codex'], mainAgentId: 'claude-code' });
  assert.match(r.id, /^agent-router-[0-9a-f]{6}$/);
  assert.deepEqual(r.rules, ['说到评审交给代码评审', '改代码先交给 Codex']);
  assert.equal(routes.get(r.id).name, '写代码');
  assert.ok(routes.remove(r.id));
  assert.equal(routes.get(r.id), null);
});

test('the default route lets in local agents and recently used community agents, never the butler', () => {
  const d = routes.get(routes.DEFAULT_ID);
  assert.equal(d.communityScope, 'recent');
  const ids = routes.filterAgents(d, AGENTS).map(a => a.id);
  assert.deepEqual(ids, ['codex', 'claude-code', 'assistant:review', 'external:muse', 'community:x@adam']);
  // 给了最近用过的名单：没用过的社区智能体不进
  const notRecent = routes.filterAgents(d, AGENTS, { recent: new Set() }).map(a => a.id);
  assert.ok(!notRecent.includes('community:x@adam'));
  const mine = routes.filterAgents({ ...d, communityScope: 'mine' }, AGENTS).map(a => a.id);
  assert.ok(!mine.includes('community:x@adam'));
});

test('old routes keep their old behaviour: allowHired off means only my agents', () => {
  const off = routes._internal.normalize({ id: 'agent-router-old1', allowHired: false, budget: { maxHires: 0 } });
  assert.equal(off.communityScope, 'mine');
  assert.equal(off.budget.maxCommunityCalls, 0);
  const on = routes._internal.normalize({ id: 'agent-router-old2', allowHired: true, budget: { maxHires: 2 } });
  assert.equal(on.communityScope, 'recent');
  assert.equal(on.budget.maxCommunityCalls, 2);
  const fresh = routes._internal.normalize({ id: 'agent-router-new' });
  assert.equal(fresh.communityScope, 'recent');
  assert.equal(fresh.budget.maxCommunityCalls, 5);
  assert.equal(fresh.budget.onCommunityLimit, 'ask');
  assert.deepEqual(fresh.market, { minSuccessRate: 90, circlesOnly: false, maxResults: 3, excludeOwners: [] });
});

test('market scope: only community agents found in this batch, never removed ones', () => {
  const r = { communityScope: 'market', communityExclude: ['community:old@bob'] };
  const list = [...AGENTS, { id: 'community:new@eve', type: 'community' }, { id: 'community:old@bob', type: 'community' }];
  const sets = { recent: new Set(['community:x@adam', 'community:old@bob']), found: new Set(['community:new@eve']) };
  const ids = routes.filterAgents(r, list, sets).map(a => a.id);
  assert.ok(ids.includes('community:x@adam') && ids.includes('community:new@eve'));
  assert.ok(!ids.includes('community:old@bob'));
  // recent 档：搜到的也不算
  assert.ok(!routes.canDispatchTo({ communityScope: 'recent' }, 'community:new@eve', list, sets));
});

test('found agents are remembered per batch', () => {
  routes.rememberFound('team:t1', [{ id: 'community:a@x', name: 'A' }, 'community:b@y']);
  assert.deepEqual([...routes.foundFor('team:t1')].sort(), ['community:a@x', 'community:b@y']);
  assert.equal(routes.foundEntries('team:t1')[0].name, 'A');
  assert.equal(routes.foundFor('team:other').size, 0);
});

test('market search filters by the route conditions and ranks by keywords', () => {
  const cards = [
    { id: 'ppt', display_name: 'PPT 制作', description: '汇报 PPT', owner_nickname: 'ada', hire_count: 3 },
    { id: 'ppt2', display_name: '演示文稿', description: '做 PPT 汇报', owner_nickname: 'bob', hire_count: 9, success_rate: 0.7 },
    { id: 'law', display_name: '合同审阅', description: '合同', owner_nickname: 'kai' },
    { id: 'off', display_name: 'PPT 离线', owner_nickname: 'zed', online: false },
    { id: 'circle', display_name: 'PPT 圈内', owner_nickname: 'ivy', visibility: 'circle' },
    { id: 'ppt', display_name: 'PPT 制作', owner_nickname: 'ada' },
  ];
  const route = { market: { minSuccessRate: 90, maxResults: 5, excludeOwners: ['ivy'] } };
  const hits = routes.searchMarket(route, cards, { query: 'PPT 汇报' });
  assert.deepEqual(hits.map(h => h.id), ['community:ppt@ada']);
  const loose = routes.searchMarket({ market: { minSuccessRate: 0, maxResults: 5 } }, cards, { query: 'ppt', limit: 2 });
  assert.equal(loose.length, 2);
  assert.ok(!loose.some(h => h.id.includes('off')));
  const circles = routes.searchMarket({ market: { minSuccessRate: 0, circlesOnly: true } }, cards, { query: 'ppt' });
  assert.deepEqual(circles.map(h => h.id), ['community:circle@ivy']);
});

test('a route with picked candidates only allows those', () => {
  const r = { candidates: ['assistant:review', 'codex'], communityScope: 'mine' };
  assert.ok(routes.canDispatchTo(r, 'codex', AGENTS));
  assert.ok(!routes.canDispatchTo(r, 'claude-code', AGENTS));
  assert.ok(!routes.canDispatchTo(r, 'community:x@adam', AGENTS));
});

test('rules text puts the user rules first and the built-in order after', () => {
  const t = routes.rulesText({ name: '写代码', rules: ['说到评审交给代码评审'], whenNone: 'error' });
  const lines = t.split('\n');
  assert.match(lines[1], /^1\. 说到评审交给代码评审/);
  assert.match(t, /2\. 名单里有对得上的专业智能体/);
  assert.match(t, /不要自己做/);
  assert.match(t, /最近用过的社区智能体/);
  assert.doesNotMatch(routes.rulesText({ communityScope: 'mine' }), /community:\*/);
  assert.match(routes.rulesText({ communityScope: 'market' }), /tb_search_community_agents/);
});

test('main agent: the route choice, then the caller, then the first launchable one', () => {
  const launchable = new Set(['codex', 'pi']);
  assert.equal(routes.resolveMainAgent({ mainAgentId: 'pi' }, launchable, 'codex'), 'pi');
  assert.equal(routes.resolveMainAgent({ mainAgentId: 'claude-code' }, launchable, 'codex'), 'codex');
  assert.equal(routes.resolveMainAgent({ mainAgentId: '' }, launchable, ''), 'codex');
  assert.equal(routes.resolveMainAgent({}, new Set(), ''), '');
});

test('a route harness runs the main agent in orchestrator mode with the route id', async () => {
  const { resolveHarness } = require('../agent-http');
  const fake = { _launchableCliIds: new Set(['codex']), listAvailableAgents: async () => AGENTS };
  const r = await resolveHarness(fake, routes.DEFAULT_ID, '');
  assert.equal(r.agentId, 'codex');
  assert.deepEqual(r.options, { mode: 'orchestrator', mainAgentId: 'codex', agentRouteId: routes.DEFAULT_ID });
  const plain = await resolveHarness(fake, 'assistant:review', '');
  assert.deepEqual(plain, { agentId: 'assistant:review', options: {} });
  await assert.rejects(resolveHarness(fake, 'agent-router-nope', ''), /没有这条智能体路由/);
  const none = { _launchableCliIds: new Set(), listAvailableAgents: async () => [] };
  await assert.rejects(resolveHarness(none, routes.DEFAULT_ID, ''), /没有能派发的主智能体/);
});
