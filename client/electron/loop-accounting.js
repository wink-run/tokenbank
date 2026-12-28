'use strict';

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
function install(db) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_tasks'").get()) {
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
  ) SELECT o.*,a.agent_id agent,
    CASE WHEN json_valid(a.result) THEN coalesce(json_extract(a.result,'$.usage'),json_extract(a.result,'$.tokens')) END usage,
    CASE WHEN json_valid(a.context) THEN json_extract(a.context,'$.parentTaskId') END parent
    FROM observed o LEFT JOIN agent_tasks a ON a.id=o.task`).all(now-86400000,now);
  const parents=new Set(tasks.map(t=>t.parent).filter(Boolean));
  const seen=new Set(), byLoop=new Map();
  const fresh=()=>({agents:new Set(),tokens:0,missing:0,measured:0,unknown:0});
  const compact=m=>({participants:m.agents.size || (m.unknown?null:0),unknown:m.unknown,
    tokens:m.measured||!m.missing?m.tokens:null,missing:m.missing});
  for (const scene of scenes) {
    const group=fresh();
    for (const loop of scene.loops) byLoop.set(loop.id,[fresh(),group]);
  }
  for (const t of tasks) {
    const key=t.task||t.run;
    if (seen.has(key)) continue;
    seen.add(key);
    const router=t.agent==='multi-assignment'||t.agent?.startsWith('agent-router-');
    let usage=null;
    try { usage=tokens(JSON.parse(t.usage)); } catch {}
    const count=usage??t.fallback;
    for (const m of byLoop.get(t.loop)||[]) {
      if (t.agent&&!router) m.agents.add(t.agent);
      else if (!parents.has(t.task)) m.unknown++;
      if (parents.has(t.task)) {
        if (!router) m.missing++; // cannot isolate the coordinator's own calls
      } else if (count==null) m.missing++;
      else {m.measured++;m.tokens+=count;}
    }
  }
  for (const scene of scenes) {
    scene.accounting=compact(scene.loops.length?byLoop.get(scene.loops[0].id)[1]:fresh());
    for (const loop of scene.loops) loop.accounting=compact(byLoop.get(loop.id)[0]);
  }
}
module.exports={install,tokens,summarize};
