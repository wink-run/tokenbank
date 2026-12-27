'use strict';

// Deterministic, read-only supervision. Never submit a task, change schedules,
// release a handoff, or send business data to a model during inspection.
const store=require('./store');
const handoffs=require('../loop-handoffs');
const scenes=require('../loop-scenes');
const builds=require('../loop-builds');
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
  failure:'执行失败，后续触发已暂停。要调整要求还是核对产出后重试？',
  waiting:'尚未收到执行回执。我会继续跟踪，请勿重复提交。',
  stale:'交接版本已经变化。要退回上游重新处理吗？',
  empty:'缺少上游摘要。要退回补充吗？',
  paused:'有待审结果。要恢复接收吗？',
  approval:'的上游交付已就绪。要放行还是退回修改？',
  resume:'重试完成。现在恢复后续调度吗？',
  upstream:'已暂停。要恢复下游供给吗？',
  review:'有新成果。达到验收标准了吗？',
  testReady:'已返回试跑结果。这个环节符合验收标准吗？',
  testFailed:'调试失败。要修改要求还是重新试跑？',
  launch:'的调试结果均已验收。按当前安排投产吗？',
};

function pendingBuilds(db) {
  const items=[];
  for (const b of builds.list(db)) {
    const kind=b.phase==='release'?'launch':b.phase!=='debug'?null:
      b.status==='failed'?'testFailed':b.status==='completed' && b.tested>b.accepted?'testReady':null;
    if (kind) items.push({kind,id:b.id,ref:b.revision,build:b.name,affected:[]});
  }
  return items;
}

// Persist only incident identities. A read message stays quiet across restarts.
// Resolved incidents drop out, so a later occurrence can be raised again.
function check(service) {
  const {groups,items}=service.db.transaction(()=>{
    const groups=scenes.board(service.db,false).scenes;
    const items=inspect(service,groups);
    if (items) items.push(...pendingBuilds(service.db));
    return {groups,items};
  })();
  if (!items) return;
  const previous=store.readJson(stateFile,[]);
  const seen=new Set(Array.isArray(previous)?previous:[]);
  const keys=items.map(item=>JSON.stringify([item.kind,item.id,item.ref]));
  const fresh=items.filter((_,i)=>!seen.has(keys[i]));
  if (JSON.stringify(previous)===JSON.stringify(keys)) return;
  const convo=require('./convo');
  if (fresh.length || (items.length && convo.list({limit:300}).some(m=>m.mergeKey==='loop-watch' && !m.read && !m.answered))) {
    // Only navigate to a review. The original decision and revision checks
    // remain in the owning panel, even when a notification has gone stale.
    const first=fresh[0] || items[0];
    const row=groups.flatMap(g=>g.loops).find(l=>l.id===first.id);
    const impact=first.affected.length ? '涉及 '+first.affected.length+' 个下游环节。' : '';
    const label=first.build?'查看建设方案':first.kind==='approval'?'审核交接':first.kind==='review'?'验收成果':'查看处理建议';
    const state=first.build?{loopWatch:true,loopBuild:first.id}:{loopWatch:true,loopId:first.id,kind:first.kind};
    convo.push({
      topic:'loop-watch',mergeKey:'loop-watch',
      text:'「'+(first.build||row.name)+'」'+advice[first.kind]+impact+(items.length>1?'共 '+items.length+' 项待核对。':''),
      replies:[{label,nav:{to:'/home',state}}],
    });
  }
  if (!items.length) convo.resolveNotice('loop-watch');
  store.writeJson(stateFile,keys);
}
module.exports={check,inspect};
