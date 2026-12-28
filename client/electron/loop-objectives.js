'use strict';

// A product description never versions a Loop's contract. Reserve the contract
// with each run so retries and in-flight results keep their original meaning.
function install(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS loop_objectives (
    loop_id TEXT NOT NULL, version INTEGER NOT NULL, business TEXT NOT NULL,
    technical TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(loop_id,version)
  );
  CREATE TABLE IF NOT EXISTS loop_verdicts (
    loop_id TEXT NOT NULL, version INTEGER NOT NULL, epoch INTEGER NOT NULL,
    revision INTEGER NOT NULL, run_id TEXT NOT NULL, accepted INTEGER NOT NULL,
    at INTEGER NOT NULL, PRIMARY KEY(loop_id,version,epoch,revision)
  );
  CREATE TRIGGER IF NOT EXISTS loop_objective_cleanup AFTER DELETE ON loops BEGIN
    DELETE FROM loop_objectives WHERE loop_id=OLD.id;
    DELETE FROM loop_verdicts WHERE loop_id=OLD.id;
  END;`);
}
const fail=message=>{throw Object.assign(new Error(message),{status:409});};
function get(db,id,version) {
  const query='SELECT business,technical,version FROM loop_objectives WHERE loop_id=? ';
  if (version===null) return null;
  return version===undefined ? db.prepare(query+'ORDER BY version DESC LIMIT 1').get(id)
    : db.prepare(query+'AND version=?').get(id,version);
}
function instruction(goal) {
  return goal ? '业务目标：'+goal.business+'\n技术目标：'+goal.technical+'\n请返回可核对的结果和验证依据，注明未验证项。' : '';
}
function save(service,{id,version,business,technical}) {
  const {db}=service;
  if (![business,technical].every(v=>typeof v==='string' && v.trim() && v.length<=300))
    fail('请填写可核对的业务目标和技术目标，各不超过 300 字');
  return db.transaction(()=>{
    const prev=get(db,id);
    if (service.row(id).archived || (prev?.version||0)!==version) fail('Loop 或目标已变化，请刷新');
    if (prev?.business===business.trim() && prev?.technical===technical.trim()) return {version};
    db.prepare('INSERT INTO loop_objectives VALUES(?,?,?,?,?)')
      .run(id,version+1,business.trim(),technical.trim(),service.now());
    service.watchDue=0;
    return {version:version+1};
  }).immediate();
}
function review(service,{id,version,revision,runId,accepted}) {
  const {db}=service;
  return db.transaction(()=>{
    const row=service.row(id);
    const prev=db.prepare(`SELECT * FROM loop_verdicts WHERE loop_id=? AND version=? AND epoch=?
      ORDER BY revision DESC LIMIT 1`).get(id,version,row.history_epoch);
    if (row.archived || !version || get(db,id)?.version!==version || typeof accepted!=='boolean'
        || (prev?.revision||0)!==revision || !!prev?.accepted===accepted) fail('验收状态已变化，请刷新');
    if (accepted) {
      const run=db.prepare(`SELECT id,status,objective_version,trim(summary) summary FROM loop_runs
        WHERE loop_id=? AND history_epoch=? ORDER BY rowid DESC LIMIT 1`).get(id,row.history_epoch);
      if (run?.id!==runId || run?.status!=='completed' || !run.summary?.trim() || run.objective_version!==version)
        fail('请核对该 Loop 当前目标下最新完成的结果');
    }
    db.prepare('INSERT INTO loop_verdicts VALUES(?,?,?,?,?,?,?)')
      .run(id,version,row.history_epoch,revision+1,accepted?runId:prev.run_id,+accepted,service.now());
    service.watchDue=0;
    return {revision:revision+1,accepted};
  }).immediate();
}
module.exports={install,get,instruction,save,review};
