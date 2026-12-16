// community-agents.js
// 本机记住的社区智能体：打开过、用过的名片引用（无正文），给游乐场侧栏「最近用过」和接口派发用。
// 没有「雇佣」这一步：点开就能用，每次在对方设备上执行时扣积分。
// 用户可以把某个移出「最近用过」；之后再亲自用一次就回来。
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const COMMUNITY_PREFIX = 'community:';
// 云端 worker 连接时发的设备 id（uuid 前 8 位）。对外标识不用它。
const DEVICE_ID_RE = /^[0-9a-f]{8}$/i;

function storePath() { return path.join(os.homedir(), '.llm-agent', 'community-agents.json'); }
// 旧版「雇佣名单」，第一次读时搬过来
function legacyPath() { return path.join(os.homedir(), '.llm-agent', 'hired-community-agents.json'); }

/** 用户名里不能再带 @，否则和 community:<id>@<用户名> 的分隔符冲突。 */
function communityOwnerToken(owner) {
  return String(owner || '').trim().replace(/^@+/, '').replace(/@/g, '');
}

function makeCommunityAgentId(assistantId, owner) {
  const aid = String(assistantId || '').trim();
  if (!aid) return '';
  const who = communityOwnerToken(owner);
  // 旧数据可能把设备 id 传进来，不写进对外标识
  if (!who || DEVICE_ID_RE.test(who)) return `${COMMUNITY_PREFIX}${aid}`;
  return `${COMMUNITY_PREFIX}${aid}@${who}`;
}

function parseCommunityAgentId(agentId) {
  const raw = String(agentId || '').trim();
  if (!raw.startsWith(COMMUNITY_PREFIX)) return null;
  const rest = raw.slice(COMMUNITY_PREFIX.length);
  if (!rest) return null;
  const at = rest.indexOf('@');
  if (at < 0) return { assistant_id: rest, worker_id: null, owner: null, device: null };
  let suffix = rest.slice(at + 1) || '';
  // @用户名/设备名：斜线后面是出租人的那一台
  let device = null;
  const slash = suffix.indexOf('/');
  if (slash >= 0) {
    device = suffix.slice(slash + 1) || null;
    suffix = suffix.slice(0, slash);
  }
  // 旧链接 @ 后面是设备 id，不当作用户名
  if (DEVICE_ID_RE.test(suffix)) {
    return { assistant_id: rest.slice(0, at), worker_id: suffix, owner: null, device };
  }
  return { assistant_id: rest.slice(0, at), worker_id: null, owner: suffix || null, device };
}

function isCommunityAgentId(agentId) {
  return String(agentId || '').startsWith(COMMUNITY_PREFIX);
}

/** 两个写法是不是同一个社区智能体：id 一样，都写了用户名时用户名也一样（不分大小写） */
function sameAgent(a, b) {
  const pa = parseCommunityAgentId(a);
  const pb = parseCommunityAgentId(b);
  if (!pa || !pb || pa.assistant_id !== pb.assistant_id) return false;
  if (pa.owner && pb.owner) return pa.owner.toLowerCase() === pb.owner.toLowerCase();
  return true;
}

/** 同一个智能体的各种写法统一成 community:<id>[@用户名] */
function canonicalId(raw) {
  const p = parseCommunityAgentId(raw);
  return p && p.assistant_id ? makeCommunityAgentId(p.assistant_id, p.owner) : '';
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function cleanEntry(h) {
  const assistant_id = String(h?.assistant_id || '').trim();
  if (!assistant_id) return null;
  const owner = communityOwnerToken(h.owner || h.owner_nickname) || null;
  return {
    id: makeCommunityAgentId(assistant_id, owner),
    assistant_id,
    owner,
    display_name: String(h.display_name || h.name || assistant_id).slice(0, 80),
    description: String(h.description || '').slice(0, 200),
    runtime: String(h.runtime || '').slice(0, 40),
    used_at: Number(h.used_at) || Date.parse(h.hired_at || '') || 0,
    hidden_at: Number(h.hidden_at) || 0,
  };
}

function readStore() {
  const raw = readJson(storePath());
  if (raw && Array.isArray(raw.agents)) return { agents: raw.agents.map(cleanEntry).filter(Boolean) };
  // 第一次：把旧的雇佣名单搬过来，都当作刚用过。按雇佣时间算的话，一个月前雇的升级后就从侧栏消失了
  const legacy = readJson(legacyPath());
  const now = Date.now();
  const agents = Array.isArray(legacy?.hired)
    ? legacy.hired.map(cleanEntry).filter(Boolean).map((h) => ({ ...h, used_at: Math.max(h.used_at, now) }))
    : [];
  if (agents.length) writeStore({ agents });
  return { agents };
}

function writeStore(store) {
  fs.mkdirSync(path.dirname(storePath()), { recursive: true });
  fs.writeFileSync(storePath(), JSON.stringify({ agents: store.agents || [] }, null, 2), 'utf8');
}

/** 记住的（含已移出的） */
function listKnown() {
  return readStore().agents;
}

/** 「最近用过」里显示的：没被移出，或移出后又用过 */
function listVisible() {
  return listKnown().filter((h) => !h.hidden_at || h.used_at > h.hidden_at);
}

/**
 * 记住一个社区智能体：用户点开它、或者刚用过它。名片字段只更新给了的
 * @param {{ assistant_id?: string, id?: string, owner?: string, owner_nickname?: string, display_name?: string, description?: string, runtime?: string }} card
 * @param {{ at?: number }} [opts]
 */
function remember(card = {}, { at = Date.now() } = {}) {
  let assistant_id = String(card.assistant_id || '').trim();
  let owner = card.owner || card.owner_nickname;
  if (!assistant_id && isCommunityAgentId(card.id)) {
    const p = parseCommunityAgentId(card.id) || {};
    assistant_id = p.assistant_id || '';
    owner = owner || p.owner;
  }
  if (!assistant_id) assistant_id = String(card.id || '').trim();
  if (!assistant_id) throw new Error('missing assistant_id');
  const id = makeCommunityAgentId(assistant_id, owner);
  const store = readStore();
  const idx = store.agents.findIndex((h) => h.id === id);
  const prev = idx >= 0 ? store.agents[idx] : null;
  const next = cleanEntry({
    ...(prev || {}),
    assistant_id,
    owner: communityOwnerToken(owner) || prev?.owner || null,
    display_name: card.display_name || card.name || prev?.display_name,
    description: card.description ?? prev?.description,
    runtime: card.runtime ?? prev?.runtime,
    used_at: at,
    hidden_at: prev?.hidden_at || 0,
  });
  if (idx >= 0) store.agents[idx] = next; else store.agents.push(next);
  writeStore(store);
  return next;
}

/** 从「最近用过」移出。名片还留着，以后再用会回来 */
function forget(agentIdOrAssistantId, { at = Date.now() } = {}) {
  const raw = String(agentIdOrAssistantId || '').trim();
  if (!raw) return false;
  const key = canonicalId(raw) || raw;
  const store = readStore();
  let hit = false;
  for (const h of store.agents) {
    if (h.id === key || h.assistant_id === raw) { h.hidden_at = Math.max(at, h.used_at + 1); hit = true; }
  }
  if (!hit && isCommunityAgentId(raw)) {
    // 只在任务记录里出现过的：也记一笔，免得任务记录又把它带回来
    const p = parseCommunityAgentId(raw);
    const e = cleanEntry({ assistant_id: p.assistant_id, owner: p.owner, used_at: 0, hidden_at: at });
    if (e) { store.agents.push(e); hit = true; }
  }
  if (hit) writeStore(store);
  return hit;
}

/** 旧记录没有用户名时补上，之后游乐场和接口都用 community:<id>@<用户名>。 */
function rememberOwner(assistantId, owner) {
  const aid = String(assistantId || '').trim();
  const who = communityOwnerToken(owner);
  if (!aid || !who || DEVICE_ID_RE.test(who)) return null;
  const store = readStore();
  let changed = false;
  for (const h of store.agents) {
    if (!h || h.assistant_id !== aid || h.owner) continue;
    h.owner = who;
    h.id = makeCommunityAgentId(aid, who);
    changed = true;
  }
  if (changed) writeStore(store);
  return who;
}

/** 按 id（或旧写法、assistant_id）找记住的名片 */
function getKnown(agentId) {
  const parsed = parseCommunityAgentId(agentId);
  const list = listKnown();
  if (!parsed) return list.find((h) => h.id === agentId || h.assistant_id === agentId) || null;
  return list.find((h) => {
    if (h.id === agentId) return true;
    if (h.assistant_id !== parsed.assistant_id) return false;
    if (parsed.owner && h.owner && h.owner.toLowerCase() !== parsed.owner.toLowerCase()) return false;
    return true;
  }) || null;
}

/** 名片转成智能体列表条目 */
function toAgentEntry(h, extra = {}) {
  return {
    id: makeCommunityAgentId(h.assistant_id, h.owner),
    name: h.display_name || h.assistant_id,
    type: 'community',
    custom: true,
    community: true,
    assistantId: h.assistant_id,
    owner: h.owner || null,
    runtimeAgentId: h.runtime || '',
    runtimeName: 'remote',
    description: h.description || '社区智能体（在对方设备上执行，按次扣积分）',
    capabilities: ['chat', 'community'],
    status: 'active',
    ...extra,
  };
}

module.exports = {
  COMMUNITY_PREFIX,
  storePath,
  makeCommunityAgentId,
  parseCommunityAgentId,
  communityOwnerToken,
  isCommunityAgentId,
  canonicalId,
  sameAgent,
  rememberOwner,
  remember,
  forget,
  listKnown,
  listVisible,
  getKnown,
  toAgentEntry,
};
