// community-recent.js
// 「最近用过的社区智能体」：本机任务记录里用过的 + 本机记住的（点开过的）。
// 游乐场侧栏、tb_list_agents、智能体路由的默认名单都用它。用户移出的不再出现，除非之后又用过。
'use strict';

const DAY_MS = 24 * 60 * 60 * 1000;

function store() { return require('./community-agents'); }

function canonicalId(raw) { return store().canonicalId(raw); }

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
    const at = Number(r.last_at) || 0;
    const cur = out.find((x) => x.id === id);
    if (!id) continue;
    if (cur) cur.lastAt = Math.max(cur.lastAt, at);
    else out.push({ id, lastAt: at });
  }
  return out;
}

/**
 * @param {{ db?: object, days?: number, max?: number, now?: number }} [opts]
 * @returns {object[]} 智能体列表里的社区条目，带 lastUsedAt，新的在前
 */
function recentCommunityAgents({ db = null, days = 30, max = 10, now = Date.now() } = {}) {
  const s = store();
  let known = [];
  try { known = s.listKnown(); } catch { /* 名单读不到 */ }
  const byId = new Map(known.map((h) => [h.id, h]));
  const since = now - days * DAY_MS;
  const last = new Map();
  for (const h of known) if (h.used_at >= since) last.set(h.id, h.used_at);
  for (const u of usedIds(db, { days, max, now })) {
    // 旧任务记录 @ 后面是设备 id，归一后没有用户名：本机只记得一个同 id 的就算它，免得侧栏出现两个
    let id = u.id;
    if (!s.parseCommunityAgentId(id)?.owner) {
      const same = known.filter((h) => s.sameAgent(h.id, id));
      if (same.length === 1) id = same[0].id;
    }
    last.set(id, Math.max(last.get(id) || 0, u.lastAt));
  }
  const list = [];
  for (const [id, at] of last) {
    const h = byId.get(id);
    // 移出之后没再用过：不显示
    if (h && h.hidden_at && at <= h.hidden_at) continue;
    const p = s.parseCommunityAgentId(id) || {};
    const card = h || { assistant_id: p.assistant_id, owner: p.owner, display_name: p.assistant_id };
    list.push(s.toAgentEntry(card, { lastUsedAt: at }));
  }
  list.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  return list.slice(0, max);
}

module.exports = { recentCommunityAgents, canonicalId, _internal: { usedIds } };
