'use strict';

function pricing() {
  return {
    estimateCost: require('./pricing').estimateCost,
    resolvePricingProviderId: require('./billing-config').resolvePricingProviderId,
  };
}

// Only count task receipts for finished production runs. A parent can repeat
// its delegates' usage, so only leaf receipts contribute to the subtotal.
function tokens(u) {
  if (!u || typeof u!=='object') return null;
  const valid=n=>Number.isSafeInteger(n)&&n>=0;
  const total=u.total_tokens??u.totalTokens??u.total;
  if (valid(total)) return total;
  const fields=[u.input_tokens??u.inputTokens??u.input??u.prompt_tokens,
    u.output_tokens??u.outputTokens??u.output??u.completion_tokens,
    u.cache_creation_input_tokens??u.cache_create_tokens??0,
    u.cache_read_input_tokens??u.cache_read_tokens??0];
  return fields.every(valid)?fields.reduce((a,b)=>a+b):null;
}
function money(n) {
  const v=Number(n);
  return Number.isFinite(v)&&v>=0 ? v : null;
}
function parseJson(raw) {
  if (raw && typeof raw==='object') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}
function roundCost(n) {
  return Math.round(n*1e6)/1e6;
}
/** 回执里直接带着的费用。没有就返回 null，不把缺账当成 0。 */
function receiptCost(usage, result) {
  return money(usage?.cost_usd ?? usage?.costUsd ?? usage?.total_cost_usd ?? usage?.cost
    ?? result?.cost_usd ?? result?.total_cost_usd ?? result?.cost);
}
/** 有模型和分段 token 时，按刊例价估算这一次回执的费用。 */
function estimateUsageCost(usage, result) {
  if (!usage || typeof usage!=='object') return null;
  const model=usage.model || result?.model;
  if (!model) return null;
  const input=usage.input_tokens??usage.inputTokens??usage.input??usage.prompt_tokens;
  const output=usage.output_tokens??usage.outputTokens??usage.output??usage.completion_tokens;
  const cacheWrite=usage.cache_creation_input_tokens??usage.cache_create_tokens??0;
  const cacheRead=usage.cache_read_input_tokens??usage.cache_read_tokens??0;
  if (![input,output,cacheWrite,cacheRead].every(n=>Number.isFinite(Number(n)) && Number(n)>=0)) return null;
  const { estimateCost, resolvePricingProviderId } = pricing();
  return money(estimateCost(model, Number(input), Number(output), Number(cacheWrite), Number(cacheRead),
    resolvePricingProviderId(usage.provider_id || result?.provider_id)));
}
function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}
/** 按会话汇总网关 Token 和费用；库内 cost 为 0 时用刊例价重算，和盘点页一致。 */
function loadSessionUsage(db, sessionIds) {
  const map=new Map();
  if (!sessionIds.size || !hasTable(db,'requests')) return map;
  const ids=[...sessionIds];
  for (let i=0;i<ids.length;i+=80) {
    const chunk=ids.slice(i,i+80);
    const rows=db.prepare(`SELECT session_id, model, provider_id,
      SUM(input_tokens) AS inTok, SUM(output_tokens) AS outTok,
      SUM(cache_create_tokens) AS cCreate, SUM(cache_read_tokens) AS cRead,
      SUM(cost_usd) AS storedCost
      FROM requests WHERE session_id IN (${chunk.map(()=>'?').join(',')})
      GROUP BY session_id, model, provider_id`).all(...chunk);
    for (const row of rows) {
      if (!row.session_id) continue;
      const stored=Number(row.storedCost)||0;
      const { estimateCost, resolvePricingProviderId } = pricing();
      const part=stored>0 ? stored : estimateCost(row.model, row.inTok||0, row.outTok||0,
        row.cCreate||0, row.cRead||0, resolvePricingProviderId(row.provider_id));
      const tokens=(row.inTok||0)+(row.outTok||0)+(row.cCreate||0)+(row.cRead||0);
      const prev=map.get(row.session_id) || {tokens:0,cost:0};
      map.set(row.session_id, {tokens:prev.tokens+tokens, cost:prev.cost+part});
    }
  }
  return map;
}
function install(db) {
  if (hasTable(db,'agent_tasks')) {
    db.exec(`CREATE INDEX IF NOT EXISTS loop_task_parent ON agent_tasks(
      CASE WHEN json_valid(context) THEN json_extract(context,'$.parentTaskId') END
    ) WHERE context IS NOT NULL`);
  }
}
function summarize(db,scenes,now) {
  const tasks=db.prepare(`WITH RECURSIVE observed(loop,run,task,fallback) AS (
    SELECT r.loop_id,r.id,r.task_id,r.reported_tokens FROM loop_runs r
      JOIN loops l ON l.id=r.loop_id AND l.history_epoch=r.history_epoch AND l.archived=0
      WHERE r.finished_at>? AND r.finished_at<=? AND r.status IN ('completed','failed','cancelled')
    UNION
    SELECT o.loop,o.run,a.id,NULL FROM observed o JOIN agent_tasks a ON a.context IS NOT NULL
      AND CASE WHEN json_valid(a.context) THEN json_extract(a.context,'$.parentTaskId') END=o.task
  ) SELECT o.*,a.agent_id agent, a.result,
    CASE WHEN json_valid(a.result) THEN coalesce(json_extract(a.result,'$.usage'),json_extract(a.result,'$.tokens')) END usage,
    CASE WHEN json_valid(a.context) THEN json_extract(a.context,'$.parentTaskId') END parent
    FROM observed o LEFT JOIN agent_tasks a ON a.id=o.task`).all(now-86400000,now);
  const parents=new Set(tasks.map(t=>t.parent).filter(Boolean));
  const seen=new Set(), byLoop=new Map();
  const fresh=()=>({agents:new Set(),tokens:0,missing:0,measured:0,unknown:0,
    cost:0,costMeasured:0,costMissing:0,sessions:new Set()});
  // agents 只列出近 24 小时实际跑过的叶子智能体，供列表和详情展示参与者
  const compact=m=>({participants:m.agents.size || (m.unknown?null:0),unknown:m.unknown,
    tokens:m.measured||!m.missing?m.tokens:null,missing:m.missing,agents:[...m.agents],
    cost:m.costMeasured||!m.costMissing?roundCost(m.cost):null,costMissing:m.costMissing});
  for (const scene of scenes) {
    const group=fresh();
    for (const loop of scene.loops) byLoop.set(loop.id,[fresh(),group]);
  }
  const parsed=tasks.map(t=>{
    const result=parseJson(t.result);
    const usage=parseJson(t.usage) || result?.usage || result?.tokens || null;
    const session=String(result?.cliSessionId || result?.session_id || usage?.session_id || '').trim();
    return {...t, result, usageObj:usage && typeof usage==='object' ? usage : null, session};
  });
  const sessionUsage=loadSessionUsage(db, new Set(parsed.map(t=>t.session).filter(Boolean)));
  for (const t of parsed) {
    const key=t.task||t.run;
    if (seen.has(key)) continue;
    seen.add(key);
    const router=t.agent==='multi-assignment'||t.agent?.startsWith('agent-router-');
    let count=tokens(t.usageObj)??t.fallback;
    let cost=receiptCost(t.usageObj, t.result);
    if (cost==null) cost=estimateUsageCost(t.usageObj, t.result);
    for (const m of byLoop.get(t.loop)||[]) {
      if (t.agent&&!router) m.agents.add(t.agent);
      else if (!parents.has(t.task) && !t.task?.startsWith('program:')) m.unknown++;
      if (parents.has(t.task)) {
        if (!router) { m.missing++; m.costMissing++; } // cannot isolate the coordinator's own calls
      } else {
        const session=t.session && sessionUsage.get(t.session);
        const reuse=session && m.sessions.has(t.session);
        if (session) m.sessions.add(t.session);
        // 回执没有 Token 时，用同一会话的网关记录补上；同一会话只加一次
        let leafCount=count;
        if (leafCount==null && session) leafCount=reuse ? 0 : session.tokens;
        if (leafCount==null) m.missing++;
        else { m.measured++; m.tokens+=leafCount; }
        let leafCost=cost;
        // 同一会话只入账一次，避免续跑把整段会话费用加重复
        if (leafCost==null && session) leafCost=reuse ? 0 : session.cost;
        if (leafCost==null) m.costMissing++;
        else { m.costMeasured++; m.cost+=leafCost; }
      }
    }
  }
  for (const scene of scenes) {
    scene.accounting=compact(scene.loops.length?byLoop.get(scene.loops[0].id)[1]:fresh());
    for (const loop of scene.loops) loop.accounting=compact(byLoop.get(loop.id)[0]);
  }
}
module.exports={install,tokens,summarize};
