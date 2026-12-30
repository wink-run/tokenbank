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
  // 新记录把验收写在 eval；旧库补列后仍可读原来的业务/技术目标
  const cols = db.prepare('PRAGMA table_info(loop_objectives)').all();
  if (!cols.some(col => col.name === 'eval'))
    db.exec(`ALTER TABLE loop_objectives ADD COLUMN eval TEXT NOT NULL DEFAULT ''`);
}
const fail=message=>{throw Object.assign(new Error(message),{status:409});};
const LIMIT=600;

/** 去重后拼成一段自然语言，空段丢掉 */
function proseText(...parts) {
  const seen=new Set(), lines=[];
  for (const part of parts) {
    const text=String(part||'').trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    lines.push(text);
  }
  return lines.join('\n');
}
/** 新记录的目标在 business；旧记录把两项目标合成一段 */
function goalText(objective) {
  if (!objective) return '';
  if (String(objective.eval||'').trim()) return String(objective.business||'').trim();
  return proseText(objective.business, objective.technical);
}
/** 新记录的验收在 eval；旧记录把原来的自动/人工合成一段 */
function evalText(objective) {
  if (!objective) return '';
  if (String(objective.eval||'').trim()) return String(objective.eval).trim();
  return proseText(objective.technical, objective.business);
}

function get(db,id,version) {
  const query='SELECT business,technical,eval,version FROM loop_objectives WHERE loop_id=? ';
  if (version===null) return null;
  return version===undefined ? db.prepare(query+'ORDER BY version DESC LIMIT 1').get(id)
    : db.prepare(query+'AND version=?').get(id,version);
}
function instruction(goal) {
  if (!goal) return '';
  const lines=['目标：'+goalText(goal)];
  const ev=evalText(goal);
  if (ev) lines.push('验收：'+ev);
  lines.push('请返回可核对的结果和验证依据，注明未验证项。');
  return lines.join('\n');
}
function save(service,{id,version,business,technical,eval:evalValue}) {
  const {db}=service;
  const goal=String(business||'').trim();
  const ev=String(evalValue||'').trim();
  // 旧客户端仍传 technical；新表单把验收写在 eval
  const tech=String(technical||'').trim() || ev || goal;
  if (!goal || goal.length>LIMIT || tech.length>LIMIT || ev.length>LIMIT)
    fail('请填写可核对的目标和验收，各不超过 600 字');
  return db.transaction(()=>{
    const prev=get(db,id);
    if (service.row(id).archived || (prev?.version||0)!==version) fail('Loop 或目标已变化，请刷新');
    if (prev?.business===goal && prev?.technical===tech && String(prev?.eval||'')===ev) return {version};
    db.prepare('INSERT INTO loop_objectives(loop_id,version,business,technical,at,eval) VALUES(?,?,?,?,?,?)')
      .run(id,version+1,goal,tech,service.now(),ev);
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
module.exports={install,get,instruction,save,review,proseText,goalText,evalText};
