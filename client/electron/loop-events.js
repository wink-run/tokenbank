'use strict';

// Only store references. An event and its source commit together, even if another
// process writes the task or the scheduler is offline. Never backfill old tasks.
function install(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS loop_inbox (
    loop_id TEXT NOT NULL, kind TEXT NOT NULL, source_id TEXT NOT NULL,
    UNIQUE(loop_id,kind,source_id)
  );
  CREATE INDEX IF NOT EXISTS loop_inbox_target ON loop_inbox(loop_id);
  CREATE TRIGGER IF NOT EXISTS loop_completed_event AFTER UPDATE OF status ON loop_runs
  WHEN NEW.status='completed' AND OLD.status IN ('starting','running')
  BEGIN
    INSERT OR IGNORE INTO loop_inbox
    SELECT id,'loopCompleted',NEW.id FROM loops WHERE enabled=1 AND archived=0
      AND json_extract(trigger_json,'$.kind')='loopCompleted'
      AND json_extract(trigger_json,'$.loopId')=NEW.loop_id;
  END;
  CREATE TRIGGER IF NOT EXISTS loop_failed_event AFTER UPDATE OF status ON loop_runs
  WHEN NEW.status='failed' AND OLD.status IN ('starting','running')
  BEGIN
    INSERT OR IGNORE INTO loop_inbox
    SELECT id,'loopFailed',NEW.id FROM loops WHERE enabled=1 AND archived=0
      AND json_extract(trigger_json,'$.kind')='loopFailed'
      AND json_extract(trigger_json,'$.loopId')=NEW.loop_id;
  END;`);
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_tasks'").get()) return;
  for (const [name, operation, condition] of [
    ['insert','INSERT','1'],
    ['update','UPDATE OF status',"OLD.status NOT IN ('completed','failed','cancelled')"],
  ]) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS loop_task_${name} AFTER ${operation} ON agent_tasks
      WHEN NEW.status IN ('completed','failed') AND ${condition}
        AND json_extract(NEW.context,'$.loopId') IS NULL
        AND json_extract(NEW.context,'$.loopRunId') IS NULL
        AND json_extract(NEW.context,'$.parentTaskId') IS NULL
        AND json_extract(NEW.context,'$.meshFrom') IS NULL
        AND COALESCE(json_extract(NEW.context,'$.clientId'),'') <> 'contribute'
        AND COALESCE(json_extract(NEW.context,'$.sessionKey'),'') NOT GLOB 'loop:*'
        AND COALESCE(json_extract(NEW.context,'$.sessionKey'),'') NOT GLOB 'contribute:*'
        AND COALESCE(json_extract(NEW.context,'$.sessionKey'),'') NOT GLOB 'mesh-in:*'
        AND COALESCE(json_extract(NEW.context,'$.callContext'),'local') IN ('local','owner')
      BEGIN
        INSERT OR IGNORE INTO loop_inbox
        SELECT id,json_extract(trigger_json,'$.kind'),NEW.id FROM loops
          WHERE enabled=1 AND archived=0
          AND json_extract(trigger_json,'$.kind')=CASE NEW.status WHEN 'completed' THEN 'taskCompleted' ELSE 'taskFailed' END
          AND json_extract(trigger_json,'$.agentId') IN ('*',NEW.agent_id);
      END;`);
  }
}

function pending(db) {
  return db.prepare(`SELECT i.rowid AS seq,i.* FROM loop_inbox i JOIN loops l ON l.id=i.loop_id
    WHERE l.enabled=1 AND l.archived=0
      AND NOT EXISTS (SELECT 1 FROM loop_runs r WHERE r.loop_id=i.loop_id AND r.status IN ('starting','running'))
      AND i.rowid=(SELECT MIN(rowid) FROM loop_inbox WHERE loop_id=i.loop_id)
    ORDER BY i.rowid LIMIT 20`).all();
}

// Called inside the run reservation transaction. A busy executor rolls the
// deletion back. Purged sources are discarded instead of replaying stale data.
function take(db, event, summarize) {
  const {seq,loop_id,kind,source_id} = event;
  if (!db.prepare('DELETE FROM loop_inbox WHERE rowid=? AND loop_id=? AND kind=? AND source_id=?')
    .run(seq,loop_id,kind,source_id).changes) return null;
  if (kind === 'loopCompleted' || kind === 'loopFailed') {
    const status = kind === 'loopFailed' ? 'failed' : 'completed';
    const r = db.prepare(`SELECT r.loop_id,r.id AS run_id,l.name,r.summary,r.error FROM loop_runs r
      JOIN loops l ON l.id=r.loop_id WHERE r.id=? AND r.status=?`).get(source_id, status);
    if (!r) return null;
    // 完成事件保持原字段；失败事件额外带上错误，方便下游处理
    return kind === 'loopFailed' ? {kind, ...r} : {kind, loop_id: r.loop_id, run_id: r.run_id, name: r.name, summary: r.summary};
  }
  const task = db.prepare('SELECT id,agent_id,prompt,result,error,status FROM agent_tasks WHERE id=?').get(source_id);
  if (!task || task.status !== (kind==='taskCompleted' ? 'completed' : 'failed')) return null;
  return {kind,task_id:task.id,agent_id:task.agent_id,prompt:task.prompt.slice(0,3000),
    summary:summarize(task.result),error:(task.error || '').slice(0,3000)};
}

module.exports = {install, pending, take};
