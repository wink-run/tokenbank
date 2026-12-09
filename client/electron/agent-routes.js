// client/electron/agent-routes.js
// 智能体路由：和游乐场「聚合入口」同一套派发。一条路由 = 谁来派（主智能体）+ 派发规则 + 可以派给谁。
// 调用方把 harness_id 写成路由 id，网关以编排模式启动主智能体，主智能体照规则从名单里挑人派活。
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_ID = 'agent-router-default';
const PREFIX = 'agent-router-';
// 能当主智能体的应用（和编排模式支持的一致）
const MAIN_AGENT_IDS = ['claude-code', 'codex', 'cursor', 'pi'];
// 社区智能体（按次扣积分）能派到哪一步：mine 不派 / recent 只派最近用过的 / market 还能派市场里现搜到的
const COMMUNITY_SCOPES = ['mine', 'recent', 'market'];
const DEFAULT_COMMUNITY_SCOPE = 'recent';
// 新路由每批最多调用几次社区智能体。默认会花积分，所以默认要有上限
const DEFAULT_MAX_COMMUNITY_CALLS = 5;
// 「最近用过」：多少天内、最多几个
const RECENT_DAYS = 30;
const RECENT_MAX = 10;

function file() {
  return path.join(os.homedir(), '.tokenbank', 'agent-routes.json');
}

function defaultRoute() {
  return {
    id: DEFAULT_ID,
    name: '默认派发',
    builtin: true,
    mainAgentId: '',      // 空：跟游乐场设的主智能体，没有就挑第一个能编排的
    rules: [],            // 用户写的规则，按顺序；自带规则另外附在最后
    candidates: null,     // null：全部本机智能体（专业、通用、外部）
    communityScope: DEFAULT_COMMUNITY_SCOPE, // 默认：我的 + 最近用过的社区智能体
    whenNone: 'self',     // 名单里都不合适：self 主智能体自己做 / error 报错
  };
}

function readAll() {
  let list = [];
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8'));
    if (Array.isArray(raw?.routes)) list = raw.routes;
  } catch { /* 还没有文件 */ }
  list = list.filter(r => r && typeof r.id === 'string' && r.id.startsWith(PREFIX)).map(normalize);
  if (!list.some(r => r.id === DEFAULT_ID)) list.unshift(defaultRoute());
  return list;
}

function writeAll(list) {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify({ routes: list }, null, 2));
}

function normalize(r) {
  const base = r.id === DEFAULT_ID ? defaultRoute() : {};
  const rules = Array.isArray(r.rules) ? r.rules.map(x => String(x || '').trim()).filter(Boolean).slice(0, 20) : [];
  const candidates = Array.isArray(r.candidates) ? [...new Set(r.candidates.map(String).filter(Boolean))] : null;
  return {
    ...base,
    id: r.id,
    name: String(r.name || base.name || r.id).trim().slice(0, 40),
    builtin: r.id === DEFAULT_ID,
    mainAgentId: MAIN_AGENT_IDS.includes(r.mainAgentId) ? r.mainAgentId : '',
    rules,
    candidates,
    communityScope: normalizeScope(r),
    // 用户从「最近用过」里移出的，这条路由不再派
    communityExclude: Array.isArray(r.communityExclude)
      ? [...new Set(r.communityExclude.map(x => String(x || '').trim()).filter(Boolean))].slice(0, 200) : [],
    // 市场检索的筛选条件（只在 market 时用）
    market: normalizeMarket(r.market),
    whenNone: r.whenNone === 'error' ? 'error' : 'self',
    // 验收：交付后跑一条命令（退出码 0 算过），或派一个审查型智能体；不过就带着原因返工，最多 maxRework 次
    verify: normalizeVerify(r.verify),
    // 预算：这条路由一批任务最多派几次、最多调用几次社区智能体（0 = 不限），到了社区上限停下来问还是自己做
    budget: normalizeBudget(r.budget),
    updatedAt: Number(r.updatedAt) || 0,
  };
}

/** 旧路由只有 allowHired：打开过的算 recent，没打开的算 mine，不让已有路由悄悄开始花积分 */
function normalizeScope(r) {
  if (COMMUNITY_SCOPES.includes(r.communityScope)) return r.communityScope;
  if (Object.prototype.hasOwnProperty.call(r, 'allowHired')) return r.allowHired ? 'recent' : 'mine';
  return DEFAULT_COMMUNITY_SCOPE;
}

function normalizeMarket(m) {
  const o = m && typeof m === 'object' ? m : {};
  const rate = Number(o.minSuccessRate);
  const max = Number(o.maxResults);
  const owners = Array.isArray(o.excludeOwners) ? o.excludeOwners : String(o.excludeOwners || '').split(/[,，\s]+/);
  return {
    // 成功率下限（0–100，0 = 不限）。名片带 success_rate 时才生效
    minSuccessRate: Number.isFinite(rate) ? Math.max(0, Math.min(100, Math.round(rate))) : 90,
    circlesOnly: !!o.circlesOnly,
    maxResults: Number.isFinite(max) && max > 0 ? Math.min(5, Math.round(max)) : 3,
    excludeOwners: [...new Set(owners.map(x => String(x || '').trim().replace(/^@+/, '').toLowerCase()).filter(Boolean))].slice(0, 50),
  };
}

function normalizeVerify(v) {
  const o = v && typeof v === 'object' ? v : {};
  const command = String(o.command || '').trim().slice(0, 500);
  const reviewer = command ? '' : String(o.reviewer || '').trim().slice(0, 120);
  const n = Number(o.maxRework);
  return { command, reviewer, maxRework: Number.isFinite(n) ? Math.max(0, Math.min(5, Math.round(n))) : 1 };
}

function normalizeBudget(b) {
  const o = b && typeof b === 'object' ? b : {};
  const num = (x) => { const n = Number(x); return Number.isFinite(n) && n > 0 ? Math.min(500, Math.round(n)) : 0; };
  // 旧字段 maxHires 照读；两个都没有就是新路由，给默认上限
  const has = (k) => Object.prototype.hasOwnProperty.call(o, k);
  const maxCommunityCalls = has('maxCommunityCalls') ? num(o.maxCommunityCalls)
    : has('maxHires') ? num(o.maxHires) : DEFAULT_MAX_COMMUNITY_CALLS;
  return {
    maxDispatches: num(o.maxDispatches),
    maxCommunityCalls,
    onCommunityLimit: o.onCommunityLimit === 'self' ? 'self' : 'ask',
  };
}

function isRouteId(id) {
  return typeof id === 'string' && id.startsWith(PREFIX);
}

function list() { return readAll(); }

function get(id) {
  return readAll().find(r => r.id === id) || null;
}

/** 新建或修改；没有 id 时生成 agent-router-xxxxxx */
function save(input = {}) {
  const all = readAll();
  let id = String(input.id || '').trim();
  if (!id) {
    do { id = PREFIX + crypto.randomBytes(3).toString('hex'); } while (all.some(r => r.id === id));
  }
  if (!isRouteId(id)) throw new Error('路由 id 要以 agent-router- 开头');
  const next = normalize({ ...input, id, updatedAt: Date.now() });
  const i = all.findIndex(r => r.id === id);
  if (i >= 0) all[i] = next; else all.push(next);
  writeAll(all);
  return next;
}

function remove(id) {
  if (id === DEFAULT_ID) throw new Error('默认派发不能删，只能修改');
  const all = readAll();
  const next = all.filter(r => r.id !== id);
  if (next.length === all.length) return false;
  writeAll(next);
  return true;
}

/** 谁来派：路由指定的；没指定用 fallback（游乐场的主智能体）；都没有就挑第一个装好的能编排应用 */
function resolveMainAgent(route, launchableIds = new Set(), fallback = '') {
  const can = (id) => id && MAIN_AGENT_IDS.includes(id) && launchableIds.has(id);
  if (can(route?.mainAgentId)) return route.mainAgentId;
  if (can(fallback)) return fallback;
  return MAIN_AGENT_IDS.find(id => launchableIds.has(id)) || '';
}

function isCommunity(a) {
  return a?.type === 'community' || a?.community === true || String(a?.id || '').startsWith('community:');
}

function scopeOf(route) {
  return COMMUNITY_SCOPES.includes(route?.communityScope) ? route.communityScope : normalizeScope(route || {});
}

/** 社区智能体能不能进这条路由的名单：mine 不进；recent 只进最近用过的；market 再加本批搜到的 */
function communityAllowed(route, id, { recent, found } = {}) {
  const scope = scopeOf(route);
  if (scope === 'mine') return false;
  if ((route?.communityExclude || []).includes(id)) return false;
  if (recent && recent.has(id)) return true;
  return scope === 'market' && !!found && found.has(id);
}

/**
 * 名单：路由里勾的；没勾就是全部本机智能体。社区智能体看 communityScope（勾选只管本机的）。管家从来不进
 * @param {{ recent?: Set<string>, found?: Set<string> }} [community] 最近用过的、本批市场检索搜到的社区智能体 id。
 *   不给时 agents 里的社区智能体都算最近用过（调用方已经按最近用过拼好名单）
 */
function filterAgents(route, agents = [], community = null) {
  const pick = Array.isArray(route?.candidates) ? new Set(route.candidates) : null;
  const sets = community || { recent: new Set((agents || []).filter(isCommunity).map(a => a.id)) };
  return (agents || []).filter((a) => {
    if (!a || !a.id || a.guardian) return false;
    if (isCommunity(a)) return communityAllowed(route, a.id, sets);
    // 我的其他设备上的（mine:x@设备）：勾了 x 就算在名单里
    if (a.type === 'mine') return !pick || pick.has(a.id) || (!!a.base && pick.has(a.base));
    return !pick || pick.has(a.id);
  });
}

function canDispatchTo(route, agentId, agents = [], community = null) {
  return filterAgents(route, agents, community).some(a => a.id === agentId);
}

// ── 市场检索搜到的：只记在这一批任务里，派发时核对，编出来的 id 派不出去 ──────────
const FOUND_TTL_MS = 12 * 60 * 60 * 1000;
const found = new Map(); // key → { items: Map<id, 名单条目>, at }

/** @param {Array<string|{id: string}>} items 搜到的社区智能体（id 或名单条目） */
function rememberFound(key, items = []) {
  const k = String(key || '');
  if (!k) return;
  const now = Date.now();
  for (const [kk, v] of found) if (now - v.at > FOUND_TTL_MS) found.delete(kk);
  const cur = found.get(k) || { items: new Map(), at: now };
  for (const it of items) {
    const entry = typeof it === 'string' ? { id: it } : it;
    if (entry && entry.id) cur.items.set(String(entry.id), entry);
  }
  cur.at = now;
  found.set(k, cur);
}

/** 本批搜到的名单条目 */
function foundEntries(key) {
  const v = found.get(String(key || ''));
  if (!v || Date.now() - v.at > FOUND_TTL_MS) return [];
  return [...v.items.values()];
}

function foundFor(key) {
  return new Set(foundEntries(key).map(e => e.id));
}

/**
 * 按路由的市场条件筛名片、按关键词排序，返回最多 maxResults 个
 * @param {object} route
 * @param {object[]} cards 云端 /api/agents 的名片
 * @param {{ query?: string, limit?: number, selfOwner?: string, makeId: (aid: string, owner: string) => string }} opts
 */
function searchMarket(route, cards = [], { query = '', limit = 0, selfOwner = '', makeId } = {}) {
  const m = normalizeMarket(route?.market);
  const exclude = new Set([...(m.excludeOwners || []), String(selfOwner || '').replace(/^@+/, '').toLowerCase()].filter(Boolean));
  const words = String(query || '').toLowerCase().split(/[\s,，、。;；]+/).filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const c of cards || []) {
    if (!c || !c.id || c.online === false) continue;
    const owner = String(c.owner_nickname || '').trim().replace(/^@+/, '');
    if (exclude.has(owner.toLowerCase())) continue;
    if (m.circlesOnly && (c.visibility || 'public') === 'public') continue;
    const rate = Number(c.success_rate);
    if (m.minSuccessRate > 0 && Number.isFinite(rate) && rate * (rate <= 1 ? 100 : 1) < m.minSuccessRate) continue;
    const id = makeId ? makeId(c.id, owner) : `community:${c.id}${owner ? `@${owner}` : ''}`;
    if (!id || seen.has(id) || (route?.communityExclude || []).includes(id)) continue;
    const hay = [c.display_name, c.name, c.description, c.runtime, owner].map(x => String(x || '').toLowerCase()).join(' ');
    const score = words.length ? words.filter(w => hay.includes(w)).length : 1;
    if (words.length && !score) continue;
    seen.add(id);
    out.push({ id, card: c, owner, score });
  }
  out.sort((a, b) => b.score - a.score || (Number(b.card.call_count ?? b.card.hire_count) || 0) - (Number(a.card.call_count ?? a.card.hire_count) || 0));
  const n = Math.max(1, Math.min(m.maxResults, Number(limit) > 0 ? Math.round(Number(limit)) : m.maxResults));
  return out.slice(0, n);
}

function communityRuleText(route) {
  const scope = scopeOf(route);
  if (scope === 'mine') return '';
  if (scope === 'recent') return '，然后是名单里最近用过的社区智能体（community:*，在对方设备上做，每次扣积分）';
  return '，然后是名单里的社区智能体（community:*，在对方设备上做，每次扣积分）；名单里都不合适时，先用 tb_search_community_agents(query=任务要点) 在市场里搜，再从搜到的里挑一个派';
}

/** 给主智能体看的派发规则：用户的在前，自带的在后 */
function rulesText(route) {
  const own = (route?.rules || []).map((r, i) => `${i + 1}. ${r}`);
  const n = own.length;
  const builtin = [
    `${n + 1}. 名单里有对得上的专业智能体（assistant:*）就必须派它，不要自己做。`,
    `${n + 2}. 其次外部智能体（external:*）${communityRuleText(route)}。`,
    `${n + 3}. 最后才是通用应用（codex / claude-code / cursor 等）。`,
    `${n + 4}. 只能从 tb_list_agents 给的名单里选。` + (route?.whenNone === 'error'
      ? '名单里都不合适时，不要自己做，直接回复「没有合适的智能体」并说明原因。'
      : '名单里都不合适时，你自己完成。'),
  ];
  const team = [
    '【协作】',
    '- 拆完任务先用 tb_plan(steps=[{id, title, agent, depends_on}]) 记下计划；派活时 tb_dispatch_agent 带上 plan_step；随时 tb_plan() 看哪些步骤做完、哪些可以派了（中途断了也能接着做）。',
    '- 成员之间的留言在协作区：tb_notes() 查看，tb_notes(post=..., to=...) 留言。成员 @ 你（派活方）的消息会附在你下次调用工具的结果里；被叫醒的成员也会在那里告诉你任务号，记得收它的结果。',
  ];
  const b = route?.budget || {};
  const maxCommunity = scopeOf(route) === 'mine' ? 0 : (b.maxCommunityCalls || 0);
  if (b.maxDispatches > 0 || maxCommunity > 0) {
    const parts = [b.maxDispatches > 0 ? `最多派 ${b.maxDispatches} 次` : '', maxCommunity > 0 ? `最多调用 ${maxCommunity} 次社区智能体` : ''].filter(Boolean);
    team.push(`- 预算：这批任务${parts.join('，')}，省着用，能合并的子任务合并。`);
  }
  const v = route?.verify || {};
  if (v.command || v.reviewer) {
    team.push(`- 交付后会${v.command ? `跑「${v.command}」` : `请 ${v.reviewer} 审查`}验收，不通过会带着原因让你返工；汇总前自己先检查一遍。`);
  }
  return [`【派发规则 · ${route?.name || '默认派发'}】`, ...own, ...builtin, '', ...team].join('\n');
}

module.exports = {
  DEFAULT_ID, PREFIX, MAIN_AGENT_IDS, COMMUNITY_SCOPES, RECENT_DAYS, RECENT_MAX,
  isRouteId, list, get, save, remove,
  resolveMainAgent, filterAgents, canDispatchTo, rulesText,
  isCommunity, scopeOf, communityAllowed, rememberFound, foundFor, foundEntries, searchMarket,
  _internal: { file, normalize },
};
