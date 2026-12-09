// community-recent.js
// 「最近用过的社区智能体」：本机任务记录里最近用过的 + 雇佣名单里的（旧数据当作用过）。
// 智能体路由默认只派给这些社区智能体，用户亲自用过、心里有数。
'use strict';

const DAY_MS = 24 * 60 * 60 * 1000;

function hiredModule() { return require('./hired-community-agents'); }

/** 同一个智能体的各种写法（旧的带设备 id、没带用户名）统一成 community:<id>[@用户名] */
function canonicalId(raw) {
  const h = hiredModule();
  const p = h.parseCommunityAgentId(raw);
  if (!p || !p.assistant_id) return '';
  return h.makeCommunityAgentId(p.assistant_id, p.owner);
}

/**
 * 本机任务表里最近用过的社区智能体 id（新的在前）
 * @param {{ prepare: Function }} db
 */
function usedIds(db, { days, max, now = Date.now() } = {}) {
  if (!db) return [];
  let rows = [];
  try {
    rows = db.prepare(`
      SELECT agent_id, MAX(created_at) AS last_at FROM agent_tasks
      WHERE agent_id LIKE 'community:%' AND created_at >= ?
      GROUP BY agent_id ORDER BY last_at DESC LIMIT ?
    `).all(now - days * DAY_MS, max * 4);
  } catch { return []; }
  const out = [];
  for (const r of rows) {
    const id = canonicalId(r.agent_id);
    if (id && !out.some((x) => x.id === id)) out.push({ id, lastAt: Number(r.last_at) || 0 });
  }
  return out;
}

/**
 * @param {{ db?: object, days?: number, max?: number, now?: number }} [opts]
 * @returns {object[]} 和 listAvailableAgents 里社区条目一样的形状，带 lastUsedAt
 */
function recentCommunityAgents({ db = null, days = 30, max = 10, now = Date.now() } = {}) {
  const h = hiredModule();
  let hired = [];
  try { hired = h.toAgentListEntries(); } catch { /* 名单读不到 */ }
  const byId = new Map(hired.map((e) => [e.id, e]));
  const used = usedIds(db, { days, max, now });
  const list = [];
  for (const u of used) {
    const known = byId.get(u.id);
    const p = h.parseCommunityAgentId(u.id) || {};
    list.push({
      ...(known || {
        id: u.id,
        name: p.assistant_id,
        type: 'community',
        custom: true,
        community: true,
        assistantId: p.assistant_id,
        owner: p.owner || null,
        runtimeName: 'remote',
        description: '最近用过的社区智能体（对方设备执行，按次扣积分）',
        capabilities: ['chat', 'community'],
        status: 'active',
      }),
      lastUsedAt: u.lastAt,
    });
  }
  // 雇佣名单里的排在用过的后面
  for (const e of hired) if (!list.some((x) => x.id === e.id)) list.push({ ...e, lastUsedAt: 0 });
  return list.slice(0, max);
}

module.exports = { recentCommunityAgents, canonicalId, _internal: { usedIds } };
