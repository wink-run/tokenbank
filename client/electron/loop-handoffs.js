'use strict';

// An approval is scoped to one source result and one downstream definition.
// It holds no executor slot. A decision and reservation commit together.
const {createHash} = require('node:crypto');
const fail = message => { throw Object.assign(new Error(message),{status:409}); };
function install(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS loop_handoffs (
    destination TEXT NOT NULL, run_id TEXT NOT NULL, source TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', decided_at INTEGER, execution TEXT,
    PRIMARY KEY(destination,run_id)
  );
  CREATE INDEX IF NOT EXISTS handoff_source ON loop_handoffs(source,state);
  CREATE INDEX IF NOT EXISTS handoff_pending ON loop_handoffs(destination,state);
  CREATE TRIGGER IF NOT EXISTS handoff_expire AFTER DELETE ON loop_runs
    BEGIN DELETE FROM loop_handoffs WHERE run_id=OLD.id; END;
  CREATE INDEX IF NOT EXISTS handoff_run ON loop_handoffs(run_id);`);
}

function completed(db,run) {
  db.prepare(`INSERT OR IGNORE INTO loop_handoffs(destination,run_id,source)
    SELECT id,?,? FROM loops WHERE archived=0 AND enabled=1
      AND json_extract(trigger_json,'$.kind')='loopApproved'
      AND json_extract(trigger_json,'$.loopId')=?`).run(run.id,run.loop_id,run.loop_id);
}

function pending(db,id) {
  return db.prepare(`SELECT 1 FROM loop_handoffs WHERE state='pending' AND (destination=? OR source=?) LIMIT 1`).get(id,id);
}

function scope(db,row) {
  const scene=db.prepare('SELECT scene_id FROM loop_scene_members WHERE loop_id=?').get(row.id)?.scene_id || row.id;
  const objective=require('./loop-objectives').get(db,row.id);
  const version=objective?.version ?? db.prepare('SELECT max(version) v FROM loop_scene_goals WHERE scene_id=?').get(scene).v;
  return createHash('sha256').update(JSON.stringify([scene,objective?'loop:'+version:version,row.target,row.name,row.prompt,row.working_dir,
    row.feedback,row.history_epoch,row.collaboration,row.trigger_json])).digest('hex');
}

function inspect(service,{id,runId}) {
  const {db}=service;
  const r=db.prepare(`SELECT r.id,r.loop_id,r.summary,r.finished_at,r.goal_version,r.objective_version,r.scene_id,r.history_epoch,
      l.name,l.history_epoch AS epoch,coalesce(m.scene_id,l.id) AS scene
    FROM loop_handoffs h JOIN loop_runs r ON r.id=h.run_id JOIN loops l ON l.id=h.source
    LEFT JOIN loop_scene_members m ON m.loop_id=l.id
    WHERE h.destination=? AND h.run_id=? AND h.state='pending' AND r.status='completed' AND l.archived=0`).get(id,runId);
  if (!r) fail('此结果已处理或已过期，请刷新');
  const row=service.row(id), trigger=JSON.parse(row.trigger_json);
  const source=require('./loop-objectives').get(db,r.loop_id);
  const goal=db.prepare('SELECT max(version) v FROM loop_scene_goals WHERE scene_id=?').get(r.scene).v;
  const stale=r.history_epoch!==r.epoch || r.scene!==r.scene_id || (source ? source.version!==r.objective_version : goal!==r.goal_version) ||
    !!row.archived || trigger.kind!=='loopApproved' || trigger.loopId!==r.loop_id;
  const token=createHash('sha256').update(JSON.stringify([r,source?.version??goal,scope(db,row),row.enabled])).digest('hex');
  return {token,stale,source:r.name,sourceId:r.loop_id,summary:r.summary,at:r.finished_at,
    name:row.name,target:row.target,instructions:row.prompt,feedback:row.feedback,enabled:!!row.enabled};
}

function verify(service,input) {
  const snapshot=inspect(service,input);
  if (snapshot.token!==input.token) fail('执行计划或目标有变化，请重新核对');
  return snapshot;
}

function close(service,{id,runId},state,execution=null) {
  if (!service.db.prepare(`UPDATE loop_handoffs SET state=?,decided_at=?,execution=?
    WHERE destination=? AND run_id=? AND state='pending'`).run(state,service.now(),execution,id,runId).changes)
    fail('已处理，请刷新');
}

// Called only inside LoopService.run's immediate transaction.
function release(service,input,execution) {
  const item=verify(service,input);
  if (item.stale || !item.enabled || !item.summary?.trim()) fail('结果已失效、为空或下游已暂停，不能继续');
  close(service,input,'approved',execution);
  return JSON.stringify({kind:'loopApproved',loop_id:item.sourceId,run_id:input.runId,name:item.source,summary:item.summary});
}

async function decide(service,input) {
  const {id,decision}=input;
  if (decision==='approve') {
    const run=await service.run(id,{approval:input});
    return {id:run.id,status:run.status};
  }
  return service.db.transaction(()=>{
    const item=verify(service,input);
    if (decision==='return') {
      const note=String(input.note || '').trim();
      if (item.stale || !note || note.length>1000) fail('请核对结果并填写修改意见');
      const src=service.row(item.sourceId);
      const feedback=[src.feedback,note].filter(Boolean).join('\n');
      if (feedback.length>6000) fail('反馈过长，请先整理上游例程的反馈');
      service.feedback(src.id,feedback,src.history_epoch);
    } else if (decision!=='skip') fail('请选择处理方式');
    close(service,input,decision);
    return {decision};
  }).immediate();
}

module.exports={scope,install,completed,pending,inspect,release,decide};
