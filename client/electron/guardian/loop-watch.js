'use strict';

// Deterministic, read-only supervision. Never submit a task, change schedules,
// release a handoff, or send business data to a model during inspection.
const store=require('./store');
const handoffs=require('../loop-handoffs');
const scenes=require('../loop-scenes');
const stateFile='loop-watch.json';
const priority=['failure','waiting','stale','empty','paused','approval','resume','upstream','review'];

function inspect(service,groups) {
  if (!require('./index').getSettings().enabled) return null;
  const rows=groups.flatMap(g=>g.loops);
  const children=new Map();
  for (const row of rows) {
    const source=row.trigger.loopId;
    if (!source || !row.enabled) continue;
    if (!children.has(source)) children.set(source,[]);
    children.get(source).push(row.id);
  }
  function downstream(id) {
    const visited=new Set([id]);
    for (const parent of visited) {
      for (const child of children.get(parent) || []) visited.add(child);
    }
    visited.delete(id);
    return [...visited];
  }
  const findings=[];
  for (const row of rows) {
    const run=row.lastRun;
    const affected=()=>downstream(row.id);
    const active=run?.status==='running' || run?.status==='starting';
    let kind;
    if (run?.waiting) kind='waiting';
    else if (row.needs_attention && run?.status==='failed') kind='failure';
    else if (row.trigger.kind!=='manual' && !row.enabled && !active) {
      if (run?.status==='completed' && run.retry_of) kind='resume';
      else if (children.has(row.id) && !row.needs_attention && run?.status!=='failed') kind='upstream';
    }
    if (kind) findings.push({kind,id:row.id,ref:run?.id,affected:affected()});
    if (row.pendingRun) {
      const item=handoffs.inspect(service,{id:row.id,runId:row.pendingRun});
      const kind=item.stale?'stale':!item.summary?.trim()?'empty':!item.enabled?'paused':'approval';
      findings.push({kind,id:row.id,ref:row.pendingRun,affected:affected()});
    }
  }
  for (const group of groups) {
    if (!group.goal || group.review.confirmed || group.loops.some(l=>l.pendingCount)) continue;
    const ready=group.loops.find(l=>l.lastRun?.forGoal && l.lastRun.status==='completed');
    if (ready) findings.push({kind:'review',id:ready.id,ref:group.version,affected:[]});
  }
  return findings.sort((a,b)=>priority.indexOf(a.kind)-priority.indexOf(b.kind));
}

const advice={
  failure:'执行失败，请先核对已有产出和失败原因，再决定是否重试。',
  waiting:'执行状态待确认，我会继续跟踪原任务，请勿重复提交。',
  stale:'上游结果与当前计划不匹配，不能直接交接。',
  empty:'上游没有交付摘要，建议退回补充。',
  paused:'下游已暂停，请检查是否需要恢复。',
  approval:'首份结果版本匹配，已有摘要，内容还需要你审核。',
  resume:'重试已完成，后续触发仍暂停，请确认是否恢复。',
  upstream:'上游已暂停，下游将收不到新的交付，请核对安排。',
  review:'已找到当前目标下的交付记录，请按验收标准核对成果。',
};

// Persist only incident identities. A read message stays quiet across restarts.
// Resolved incidents drop out, so a later occurrence can be raised again.
function check(service) {
  const {groups,items}=service.db.transaction(()=>{
    const groups=scenes.board(service.db,false).scenes;
    return {groups,items:inspect(service,groups)};
  })();
  if (!items) return;
  const previous=store.readJson(stateFile,[]);
  const seen=new Set(Array.isArray(previous)?previous:[]);
  const keys=items.map(item=>JSON.stringify([item.kind,item.id,item.ref]));
  const fresh=items.filter((_,i)=>!seen.has(keys[i]));
  if (JSON.stringify(previous)===JSON.stringify(keys)) return;
  const convo=require('./convo');
  if (fresh.length || (items.length && convo.list({limit:300}).some(m=>m.mergeKey==='loop-watch' && !m.read && !m.answered))) {
    const first=items[0];
    const row=groups.flatMap(g=>g.loops).find(l=>l.id===first.id);
    const impact=first.affected.length ? '涉及 '+first.affected.length+' 个下游环节。' : '';
    convo.push({
      topic:'loop-watch',mergeKey:'loop-watch',
      text:'管家巡检 · 「'+row.name+'」'+advice[first.kind]+impact+(items.length>1?'共 '+items.length+' 项待核对。':''),
      replies:[{label:'查看巡检',nav:{to:'/home',state:{loopWatch:true}}}],
    });
  }
  if (!items.length) convo.resolveNotice('loop-watch');
  store.writeJson(stateFile,keys);
}
module.exports={check,inspect};
