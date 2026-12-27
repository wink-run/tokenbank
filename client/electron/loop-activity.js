'use strict';

// agent_tasks is the executor's ledger. Route membership, scheduled work and
// agent availability are never evidence of execution. Read only public fields.
function activity(db, rows, now) {
  const roots=new Map();
  const work=[];
  let uncertain=false;
  for (const row of rows) {
    if (row.status!=='running') continue;
    if (row.waiting || row.stop_kind || !row.task_id) uncertain=true;
    if (row.task_id) roots.set(row.task_id,row);
  }
  const columns=`id,agent_id,
    CASE WHEN json_valid(context) THEN json_extract(context,'$.parentTaskId') END parent,
    CASE WHEN json_valid(context) THEN json_extract(context,'$.executorPid') END pid`;
  const active=db.prepare(`SELECT ${columns},
    CASE WHEN id LIKE 'mesh:%' AND json_valid(result) THEN json_extract(result,'$.observedStatus') END remote,
    CASE WHEN id LIKE 'mesh:%' AND json_valid(result) THEN json_extract(result,'$.observedAt') END observed
    FROM agent_tasks WHERE status='running' ORDER BY id`).all();
  const byId=new Map(active.map(task=>[task.id,task]));
  const parent=db.prepare(`SELECT ${columns} FROM agent_tasks WHERE id=?`);
  // Walk up indexed IDs, including a finished delegate between two live tasks.
  // Never scan historical prompts or expose task context to the renderer.
  function origin(task) {
    const seen=new Set();
    while (task && !roots.has(task.id) && task.parent) {
      if (seen.has(task.id) || seen.size>=32) return null;
      seen.add(task.id);
      if (!byId.has(task.parent)) byId.set(task.parent,parent.get(task.parent));
      task=byId.get(task.parent);
    }
    return task?.id;
  }
  for (const task of active) {
    const agent=task.agent_id;
    if (!agent || agent==='multi-assignment' || agent.startsWith('agent-router-')) continue;
    const root=origin(task), row=roots.get(root);
    if (!root || row?.waiting || row?.stop_kind) { uncertain=true; continue; }
    if (task.id.startsWith('mesh:')) {
      if (task.remote==='queued' && now-task.observed<=30000) continue;
      if (task.remote!=='in_progress' || !task.observed || now-task.observed>30000) { uncertain=true; continue; }
    } else if (Number.isInteger(task.pid) && task.pid>0) {
      try { process.kill(task.pid,0); } catch (err) {
        if (err.code==='ESRCH') { uncertain=true; continue; }
      }
    }
    work.push({agent,loopId:row?.id || null,delegated:!!task.parent});
  }
  for (const [id,row] of roots) {
    if (!byId.has(id) && !parent.get(id)) uncertain=true;
  }
  return {work,uncertain};
}
module.exports={activity};
