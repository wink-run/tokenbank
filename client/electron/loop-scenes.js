'use strict';

// Presentation metadata only. A scene never grants access, schedules a task,
// or copies a prompt. Unassigned loops share a virtual group without any writes.
const DEFAULT_SCENE = '@default';
const { createHash } = require('node:crypto');

function install(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS loop_controls (
      seq INTEGER PRIMARY KEY, loop_id TEXT NOT NULL, history_epoch INTEGER NOT NULL,
      action TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS loop_control_history ON loop_controls(loop_id,history_epoch,seq);
    CREATE TRIGGER IF NOT EXISTS loop_control_cleanup AFTER DELETE ON loops
      BEGIN DELETE FROM loop_controls WHERE loop_id=OLD.id; END;
    CREATE INDEX IF NOT EXISTS loop_finished ON loop_runs(finished_at) WHERE finished_at IS NOT NULL;
    CREATE TABLE IF NOT EXISTS loop_scene_members (
      loop_id TEXT PRIMARY KEY, scene_id TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS loop_scene_lookup ON loop_scene_members(scene_id);
    CREATE TABLE IF NOT EXISTS loop_scene_goals (
      scene_id TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL,
      goal TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(scene_id,version)
    );
    CREATE TABLE IF NOT EXISTS loop_scene_briefs (
      scene_id TEXT NOT NULL, version INTEGER NOT NULL, problem TEXT NOT NULL, criteria TEXT NOT NULL,
      PRIMARY KEY(scene_id,version)
    );
    CREATE TABLE IF NOT EXISTS loop_goal_reviews (
      scene_id TEXT NOT NULL, version INTEGER NOT NULL, revision INTEGER NOT NULL,
      run_id TEXT NOT NULL, confirmed INTEGER NOT NULL, reviewed_at INTEGER NOT NULL,
      PRIMARY KEY(scene_id,version,revision)
    );
    CREATE TABLE IF NOT EXISTS loop_scene_requests (
      request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, loop_id TEXT NOT NULL
    );
  `);
}

const fail = (message, status = 409) => { throw Object.assign(new Error(message), { status }); };
function field(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) fail('请检查例程组名称或目标',400);
  return value.trim();
}

// Keep raw executor errors, paths and credentials out of the workspace and chat.
function failureKind(error) {
  const msg = String(error || '');
  if (/\b(?:401|403)\b|鉴权|授权|认证|unauthori[sz]ed|forbidden/i.test(msg)) return 'auth';
  if (/\b429\b|限流|rate limit/i.test(msg)) return 'limit';
  if (/超时|timed? ?out/i.test(msg)) return 'timeout';
  if (/离线|offline|unreachable|无法连接|ECONNREFUSED/i.test(msg)) return 'offlineIssue';
  if (/未安装|not found|ENOENT|没有这条智能体路由/i.test(msg)) return 'missing';
  return 'inspect';
}

// Explicit selection only. All members must still be independent at commit time.
// Reuse the first loop's stable scene ID. No scheduling or credential changes.
function group(service,{loopIds,name,goal}) {
  if (!Array.isArray(loopIds) || !loopIds.length || loopIds.length>100 ||
      new Set(loopIds).size!==loopIds.length || loopIds.some(id=>typeof id!=='string' || !id))
    fail('请检查所选例程',400);
  const {db}=service, [id,...rest]=loopIds;
  return db.transaction(()=>{
    const occupied=db.prepare(`SELECT 1 FROM loop_scene_members WHERE loop_id=? OR scene_id=?
      UNION ALL SELECT 1 FROM loop_scene_goals WHERE scene_id=? LIMIT 1`);
    for (const loopId of loopIds) {
      if (service.row(loopId).archived || occupied.get(loopId,loopId,loopId)) fail('所选例程已归档或已分组，请刷新');
    }
    writeGoal(service,id,0,field(name,60),field(goal,300));
    for (const loopId of rest) attach(service,{id,version:1},loopId);
    return {id};
  }).immediate();
}

function results(db,{before,asOf}={}) {
  const cursor=before ? db.prepare('SELECT rowid n FROM loop_runs WHERE id=?').get(before)?.n : null;
  if (before && !cursor) fail('记录已清理，请重新打开');
  const windowed=Number.isFinite(asOf);
  const rows=db.prepare(`SELECT r.id,r.loop_id,l.name,r.finished_at,substr(r.summary,1,500) AS summary
    FROM loop_runs r JOIN loops l ON l.id=r.loop_id
    WHERE l.archived=0 AND r.history_epoch=l.history_epoch AND r.status='completed'
      ${windowed?'AND r.finished_at>? AND r.finished_at<=?':''}
      AND r.rowid<? ORDER BY r.rowid DESC LIMIT 21`).all(...(windowed?[asOf-86400000,asOf]:[]),cursor ?? Number.MAX_SAFE_INTEGER);
  return {items:rows.slice(0,20),more:rows.length>20};
}

// Only expose current-scope summaries and actual recorded participants. A later
// configuration change is not proof of which executor handled an older run.
function workLog(db,{id,version,all=false}) {
  // Explicit factory view only. Missing or stale scoped IDs never widen a query.
  const factory=all===true && id===undefined;
  if (!factory && id!==DEFAULT_SCENE) current(db,id,version);
  const items=db.prepare(`WITH live AS (
    SELECT l.id,l.name,l.history_epoch,CASE WHEN EXISTS(SELECT 1 FROM loop_scene_goals g
      WHERE g.scene_id=coalesce(m.scene_id,l.id)) THEN coalesce(m.scene_id,l.id) ELSE '@default' END AS scope
      FROM loops l LEFT JOIN loop_scene_members m ON l.id=m.loop_id
      WHERE l.archived=0
  ), members AS (
    SELECT * FROM live WHERE @factory=1 OR scope=@id
  )
  SELECT coalesce(r.finished_at,r.created_at) AS at, 'run' AS kind,r.status,r.id,r.loop_id,l.name,
    r.executor_ref AS executor,r.source_run AS source,r.retry_of,coalesce(r.objective_version,r.goal_version) AS version,substr(r.summary,1,500) AS summary,l.scope AS sceneId
    FROM members l JOIN loop_runs r ON r.loop_id=l.id AND r.history_epoch=l.history_epoch
  UNION ALL SELECT c.at,'control',c.action,NULL,l.id,l.name,NULL,NULL,NULL,NULL,NULL,l.scope
    FROM members l JOIN loop_controls c ON c.loop_id=l.id AND c.history_epoch=l.history_epoch
  UNION ALL SELECT h.decided_at,'decision',h.state,h.execution,l.id,l.name,
    NULL,h.run_id,NULL,r.goal_version,NULL,l.scope FROM loop_handoffs h JOIN members l ON l.id=h.destination
    JOIN loop_runs r ON r.id=h.run_id JOIN loops src ON r.loop_id=src.id AND r.history_epoch=src.history_epoch
    WHERE h.decided_at IS NOT NULL
  UNION ALL SELECT o.at,'objective','defined',NULL,l.id,l.name,NULL,NULL,NULL,o.version,NULL,l.scope
    FROM loop_objectives o JOIN members l ON l.id=o.loop_id
  UNION ALL SELECT v.at,'objective',CASE v.accepted WHEN 1 THEN 'accepted' ELSE 'recheck' END,
    NULL,l.id,l.name,NULL,v.run_id,NULL,v.version,NULL,l.scope
    FROM loop_verdicts v JOIN members l ON l.id=v.loop_id AND l.history_epoch=v.epoch
  UNION ALL SELECT reviewed_at,'goal',CASE confirmed WHEN 1 THEN 'confirmed' ELSE 'reopened' END,
    NULL,NULL,NULL,NULL,run_id,NULL,version,NULL,scene_id FROM loop_goal_reviews WHERE scene_id IN (SELECT scope FROM members)
  UNION ALL SELECT created_at,'plan','changed',NULL,NULL,name,NULL,NULL,NULL,version,goal,scene_id
    FROM loop_scene_goals WHERE scene_id IN (SELECT scope FROM members)
  UNION ALL SELECT created_at,'plan','changed',NULL,NULL,name,NULL,NULL,NULL,version,goal,scene_id
    FROM loop_scene_goals WHERE scene_id GLOB 'product_*' AND (@factory=1 OR scene_id=@id)
      AND scene_id NOT IN (SELECT scope FROM members)
  ORDER BY at DESC LIMIT 30`).all({id:factory?null:id,factory:Number(factory)});
  return {items};
}

// Optimistic check for commands issued from a live card. The next execution
// must never inherit a command addressed to the run the user was watching.
function controlKey(row) {
  return createHash('sha256').update(JSON.stringify([row.id,row.updated_at,row.history_epoch,
    row.enabled,row.scene_id,row.version,row.run_id,row.status,row.waiting,row.stop_kind,
    row.pendingRun,row.objectiveVersion,row.controlSeq,row.queued])).digest('hex');
}
function verifyControl(db,id,key) {
  const row=boardRows(db,id)[0];
  if (!row || controlKey(row)!==key) fail('例程或执行状态已变化，请刷新后重新确认');
  return row;
}

// Products have stable IDs of their own. They can exist before the first
// Loop and stay available while the last member is archived or replaced.
function product(service,{requestId,name,goal,problem}) {
  if (typeof requestId!=='string'||!/^[0-9a-f]{32}$/.test(requestId)) fail('请重新创建业务',400);
  const id='product_'+requestId;
  name=field(name,60);goal=field(goal,300);problem=problem?field(problem,500):'';
  return service.db.transaction(()=>{
    const existing=service.db.prepare(`SELECT name,goal,problem FROM loop_scene_goals
      LEFT JOIN loop_scene_briefs USING(scene_id,version) WHERE scene_id=? AND version=1`).get(id);
    if (!existing) writeGoal(service,id,0,name,goal,{problem});
    else if (existing.name!==name||existing.goal!==goal||(existing.problem||'')!==problem)
      fail('该请求已处理，请重新创建业务');
    return {id};
  }).immediate();
}

function board(db,withActivity=true,now=Date.now()) {
  return db.transaction(()=>readBoard(db,withActivity,now))();
}
function boardRows(db,id) {
  // One consistent read. Do not expose prompts, event payloads, keys or raw errors.
  return db.prepare(`
    SELECT l.id,l.name,l.enabled,l.target,l.collaboration,l.next_run,l.needs_attention,l.trigger_json,
      coalesce(m.scene_id,l.id) AS scene_id,g.name AS scene_name,g.goal,g.version,
      v.revision,v.confirmed,v.reviewed_at,b.problem,b.criteria,l.updated_at,l.history_epoch,
      (SELECT max(seq) FROM loop_controls WHERE loop_id=l.id AND history_epoch=l.history_epoch) AS controlSeq,
      (SELECT COUNT(*) FROM loop_handoffs WHERE destination=l.id AND state='pending') AS pendingCount,
      (SELECT run_id FROM loop_handoffs WHERE destination=l.id AND state='pending' ORDER BY rowid LIMIT 1) AS pendingRun,
      (SELECT state FROM loop_handoffs WHERE destination=l.id AND decided_at IS NOT NULL ORDER BY decided_at DESC,rowid DESC LIMIT 1) AS decision,
      (SELECT max(decided_at) FROM loop_handoffs WHERE destination=l.id) AS decidedAt,
      o.version objectiveVersion,o.business,o.technical,o.eval,d.revision verdictRevision,d.accepted,d.run_id evidence,
      r.objective_version AS runObjective,r.finished_at, r.retry_of, r.sent_feedback,
      r.source_run AS sourceRun,r.executor_ref,r.task_id,r.stop_kind,
      r.id AS run_id,r.goal_version,r.scene_id AS run_scene,r.status,r.created_at,r.waiting,r.error,substr(r.summary,1,160) AS summary,
      (SELECT count(*) FROM loop_inbox WHERE loop_id=l.id) AS queued
    FROM loops l
    LEFT JOIN loop_scene_members m ON m.loop_id=l.id
    LEFT JOIN loop_objectives o ON o.loop_id=l.id AND o.version=(SELECT max(version) FROM loop_objectives WHERE loop_id=l.id)
    LEFT JOIN loop_verdicts d ON d.loop_id=l.id AND d.version=o.version AND d.epoch=l.history_epoch
      AND d.revision=(SELECT max(revision) FROM loop_verdicts WHERE loop_id=l.id AND version=o.version AND epoch=l.history_epoch)
    LEFT JOIN loop_scene_goals g ON g.scene_id=coalesce(m.scene_id,l.id)
      AND g.version=(SELECT max(version) FROM loop_scene_goals WHERE scene_id=coalesce(m.scene_id,l.id))
    LEFT JOIN loop_scene_briefs b ON b.scene_id=g.scene_id AND b.version=g.version
    LEFT JOIN loop_goal_reviews v ON v.scene_id=g.scene_id AND v.version=g.version
      AND v.revision=(SELECT max(revision) FROM loop_goal_reviews WHERE scene_id=g.scene_id AND version=g.version)
    LEFT JOIN loop_runs r ON r.rowid=(SELECT rowid FROM loop_runs WHERE loop_id=l.id
      AND history_epoch=l.history_epoch ORDER BY rowid DESC LIMIT 1)
    WHERE l.archived=0 ${id===undefined?'':'AND l.id=?'} ORDER BY l.created_at DESC,l.rowid DESC
  `).all(...(id===undefined?[]:[id]));
}
function readBoard(db,withActivity,now) {
  const rows=boardRows(db);
  // Window counts are executions, never inferred business outcomes. Exclude
  // prior scopes, archived loops, cancelled and unfinished runs.
  const totals=new Map();
  if (withActivity) {
    const counts=db.prepare(`SELECT l.id, sum(r.status='completed') completed, sum(r.status='failed') failed
      FROM loop_runs r JOIN loops l ON l.id=r.loop_id AND l.history_epoch=r.history_epoch
      WHERE r.finished_at>? AND r.finished_at<=? AND l.archived=0
        AND r.status IN ('completed','failed') GROUP BY l.id`).all(now-86400000,now);
    for (const {id,...values} of counts) totals.set(id,values);
  }
  const scenes = new Map();
  for (const row of rows) {
    const { objectiveVersion,business,technical,eval:evalValue,verdictRevision,accepted,evidence,runObjective,updated_at, history_epoch, controlSeq, scene_id:storedId, scene_name, goal, version, revision, confirmed, reviewed_at, run_id, goal_version, run_scene, trigger_json, status, created_at, finished_at, retry_of, sourceRun, executor_ref, task_id, stop_kind, sent_feedback, problem, criteria, waiting, error, summary, ...loop } = row;
    const id = version ? storedId : DEFAULT_SCENE;
    if (!scenes.has(id)) scenes.set(id, { id, name:scene_name || '默认组', goal:goal || '', problem:problem || '', criteria:criteria || '', version:version || 0,
      review:{ revision:revision || 0, confirmed:!!confirmed, at:reviewed_at }, loops:[] });
    scenes.get(id).loops.push({
      objective:objectiveVersion ? {version:objectiveVersion,business,technical,eval:evalValue||'',revision:verdictRevision||0,
        accepted:!!accepted,evidence,ready:!accepted && runObjective===objectiveVersion && status==='completed' && !!summary?.trim()} : null,
      ...loop, ...(withActivity ? {controlKey:controlKey(row),day:totals.get(row.id) || {completed:0,failed:0}} : {}),
      enabled:!!loop.enabled, needs_attention:!!loop.needs_attention,
      trigger:JSON.parse(trigger_json), lastRun:status ? { id:run_id, status, created_at, finished_at, retry_of, sourceRun, executor:executor_ref, stopping:!!stop_kind, sentFeedback:!!sent_feedback, waiting, summary,
        issue:status==='failed' ? failureKind(error) : null, forGoal:!!goal && run_scene===id && goal_version===version } : null,
    });
  }
  for (const scene of scenes.values()) {
    const perLoop=scene.loops.some(l=>l.objective);
    if (perLoop) scene.review=null;
    const sources=new Set(scene.loops.map(l=>l.trigger.loopId).filter(Boolean));
    for (const loop of scene.loops) if ((perLoop || sources.has(loop.id)) && loop.lastRun) loop.lastRun.forGoal=false;
  }
  const products=db.prepare(`SELECT g.scene_id id,g.name,g.goal,g.version,b.problem FROM loop_scene_goals g
    LEFT JOIN loop_scene_briefs b USING(scene_id,version)
    WHERE g.scene_id GLOB 'product_*' AND g.version=(SELECT max(version) FROM loop_scene_goals WHERE scene_id=g.scene_id)
    ORDER BY g.created_at DESC`).all();
  for (const p of products) if (!scenes.has(p.id)) scenes.set(p.id,{...p,problem:p.problem||'',criteria:'',loops:[]});
  const snapshot={ singleLoop:true,loopObjectives:true, scenes:[...scenes.values()], handoffs:true };
  if (withActivity) {
    try { require('./loop-accounting').summarize(db,snapshot.scenes,now); }
    catch { for (const scene of snapshot.scenes) scene.accounting=null; }
    try { snapshot.activity=require('./loop-activity').activity(db,rows,now); }
    catch { snapshot.activity=null; } // An unavailable ledger must not show a false zero or break controls.
  }
  return snapshot;
}

function current(db, id, version) {
  const row = db.prepare(`SELECT l.name FROM loops l LEFT JOIN loop_scene_members m ON l.id=m.loop_id
    WHERE coalesce(m.scene_id,l.id)=? AND l.archived=0 LIMIT 1`).get(id);

  const goal = db.prepare(`SELECT g.name,g.goal,g.version,coalesce(b.problem,'') problem,coalesce(b.criteria,'') criteria
    FROM loop_scene_goals g LEFT JOIN loop_scene_briefs b USING(scene_id,version)
    WHERE g.scene_id=? ORDER BY g.version DESC LIMIT 1`).get(id);
  if (!row && !(goal && id.startsWith('product_'))) fail('例程组已不可用，请刷新');
  if ((goal?.version || 0) !== version) fail('例程组目标已更改，请刷新后重新确认');
  return goal || { name:row.name, goal:'', version:0 };
}

function writeGoal(service, id, version, name, goal, {problem='',criteria=''}={}) {
  service.db.prepare('INSERT INTO loop_scene_goals(scene_id,version,name,goal,created_at) VALUES(?,?,?,?,?)')
    .run(id,version+1,name,goal,service.now());
  if (problem || criteria) service.db.prepare('INSERT INTO loop_scene_briefs VALUES(?,?,?,?)')
    .run(id,version+1,problem ? field(problem,500) : '',criteria ? field(criteria,300) : '');
}

function edit(service, { id, version, name, goal, problem, criteria }) {
  return service.db.transaction(() => {
    const prev = current(service.db,id,version);
    name = field(name,60);
    goal = field(goal,300);
    problem=problem ?? prev.problem ?? '';
    criteria=criteria ?? prev.criteria ?? '';
    if (name === prev.name && goal === prev.goal && problem===(prev.problem || '') && criteria===(prev.criteria || '')) return { version };
    writeGoal(service,id,version,name,goal,{problem,criteria});
    return { version:version+1 };
  }).immediate();
}

function attach(service, scene, loopId) {
  const { db } = service;
  if (!scene.version) writeGoal(service, scene.id, 0, scene.name, scene.goal);
  db.prepare('INSERT INTO loop_scene_members(loop_id,scene_id) VALUES(?,?)').run(loopId,scene.id);
}

// Explicitly attach a legacy singleton. Never re-parent a whole subtree or a
// scene with goal history, even when its other members are currently archived.
function join(service, { id, version, loopId }) {
  const { db } = service;
  return db.transaction(() => {
    const dest = current(db,id,version);
    const row = service.row(loopId);
    if (row.archived || id === loopId ||
        db.prepare('SELECT 1 FROM loop_scene_members WHERE loop_id=? OR scene_id=?').get(loopId,loopId) ||
        db.prepare('SELECT 1 FROM loop_scene_goals WHERE scene_id=?').get(loopId)) {
      fail('只能加入尚未分组的独立例程，请刷新');
    }
    attach(service, { ...dest,id },loopId);
    return { id:loopId };
  }).immediate();
}

function create(service, input) {
  const { db } = service;
  const requestId = field(input.requestId,100);
  const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  return db.transaction(() => {
    const receipt = db.prepare('SELECT * FROM loop_scene_requests WHERE request_id=?').get(requestId);
    if (receipt) {
      if (receipt.fingerprint !== fingerprint) fail('这份交办已处理，请重新打开工作台');
      return service.get(receipt.loop_id);
    }
    // Preserve explicit group creation from older clients that send a name and goal.
    const unassigned = input.sceneId === DEFAULT_SCENE ||
      (!input.sceneId && input.sceneName == null && input.sceneGoal == null);
    const scene = input.sceneId && !unassigned
      ? { ...current(db,input.sceneId,input.sceneVersion), id:input.sceneId } : null;
    const name = field(input.name || String(input.prompt || '').trim().split('\n')[0].slice(0,50),50);
    const prompt = field(input.prompt,20000);
    const duplicate = db.prepare(`SELECT l.id FROM loops l LEFT JOIN loop_scene_members m ON m.loop_id=l.id
      WHERE l.archived=0 AND (l.name=? OR l.prompt=?) AND (? IS NULL OR coalesce(m.scene_id,l.id)=?) LIMIT 1`)
      .get(name,prompt,scene?.id || null,scene?.id || null);
    if (duplicate) fail('已有同名或相同任务的例程，请复用或修改方案');
    const result = service.saveLocked({ name, prompt, target:input.target, trigger:input.trigger,
      working_dir:input.working_dir, skills:input.skills, collaboration:input.collaboration, enabled:input.enabled === true });
    if (input.objective) require('./loop-objectives').save(service,{...input.objective,id:result.id,version:0});
    if (scene) attach(service,scene,result.id);
    else if (!unassigned) writeGoal(service,result.id,0,field(input.sceneName || name,60),field(input.sceneGoal || name,300),input);
    if (input.afterReview) {
      if (scene || unassigned) fail('请在新目标中添加审核环节',400);
      const after=input.afterReview;
      const next=service.saveLocked({
        name:field(after.name,50),prompt:field(after.prompt,20000),target:field(after.target,300),
        trigger:{kind:'loopApproved',loopId:result.id},enabled:input.enabled===true,
      });
      if (after.objective) require('./loop-objectives').save(service,{...after.objective,id:next.id,version:0});
      attach(service,{id:result.id,version:1},next.id);
    }
    db.prepare('INSERT INTO loop_scene_requests(request_id,fingerprint,loop_id) VALUES(?,?,?)')
      .run(requestId,fingerprint,result.id);
    return result;
  }).immediate();
}

/** 和看板同一套归属：有组版本用组 id，否则进默认组 */
function sceneIdOf(db, loopId) {
  const stored = db.prepare('SELECT scene_id FROM loop_scene_members WHERE loop_id=?').get(loopId)?.scene_id || loopId;
  const version = db.prepare('SELECT max(version) v FROM loop_scene_goals WHERE scene_id=?').get(stored)?.v;
  return version ? stored : DEFAULT_SCENE;
}

function beforeArchive(db, id) {
  if (!db.prepare('SELECT 1 FROM loop_scene_members WHERE loop_id=? OR scene_id=?').get(id,id)
      && !db.prepare('SELECT 1 FROM loop_scene_goals WHERE scene_id=?').get(id)) return;
  if (db.prepare("SELECT 1 FROM loop_runs WHERE loop_id=? AND status IN ('starting','running')").get(id)
      || db.prepare('SELECT 1 FROM loop_inbox WHERE loop_id=?').get(id)) fail('请先处理运行中或排队的任务');
  if (db.prepare("SELECT 1 FROM loops WHERE archived=0 AND json_extract(trigger_json,'$.loopId')=?").get(id))
    fail('仍有下游例程依赖，请先调整依赖');
}

function remove(db, id) {
  const sceneId = db.prepare('SELECT scene_id FROM loop_scene_members WHERE loop_id=?').get(id)?.scene_id || id;
  db.prepare('DELETE FROM loop_scene_members WHERE loop_id=?').run(id);
  if (!sceneId.startsWith('product_') && !db.prepare('SELECT 1 FROM loops WHERE id=?').get(sceneId)
      && !db.prepare('SELECT 1 FROM loop_scene_members WHERE scene_id=?').get(sceneId)) {
    db.prepare('DELETE FROM loop_scene_briefs WHERE scene_id=?').run(sceneId);
    db.prepare('DELETE FROM loop_goal_reviews WHERE scene_id=?').run(sceneId);
    db.prepare('DELETE FROM loop_scene_goals WHERE scene_id=?').run(sceneId);
  }
  // Keep the hashed creation receipt so a delayed retry cannot recreate a deleted task.
}
// A completed task is evidence for a review, never a decision on its own.
// The decision is scoped to one goal version, regardless of the number of runs.
function review(service, {id, version, revision, runId, confirmed}) {
  const {db} = service;
  return db.transaction(() => {
    const goal = current(db,id,version);
    // Older clients can review legacy scopes only, never a new product vision.
    if (db.prepare(`SELECT 1 FROM loop_objectives o JOIN loops l ON l.id=o.loop_id
      LEFT JOIN loop_scene_members m ON m.loop_id=l.id
      WHERE coalesce(m.scene_id,l.id)=? AND l.archived=0 LIMIT 1`).get(id)) fail('请分别验收每条 Loop');
    const prev = db.prepare(`SELECT * FROM loop_goal_reviews WHERE scene_id=? AND version=?
      ORDER BY revision DESC LIMIT 1`).get(id,version);
    if (!goal.goal || typeof confirmed!=='boolean' || revision!==(prev?.revision || 0)
        || confirmed===!!prev?.confirmed) fail('目标状态已变化，请刷新');
    if (confirmed) {
      const run = db.prepare(`SELECT 1 FROM loop_runs r JOIN loops l ON l.id=r.loop_id
        WHERE r.id=? AND r.scene_id=? AND r.goal_version=? AND r.status='completed'
          AND l.archived=0 AND r.history_epoch=l.history_epoch
          AND NOT EXISTS(SELECT 1 FROM loops d LEFT JOIN loop_scene_members m ON m.loop_id=d.id
            WHERE d.archived=0 AND coalesce(m.scene_id,d.id)=r.scene_id AND json_extract(d.trigger_json,'$.loopId')=l.id)
          AND NOT EXISTS(SELECT 1 FROM loop_handoffs h LEFT JOIN loop_scene_members m ON m.loop_id=h.destination
            WHERE h.state='pending' AND coalesce(m.scene_id,h.destination)=r.scene_id)`).get(runId,id,version);
      if (!run) fail('请先核对当前目标下已完成的执行');
    }
    db.prepare('INSERT INTO loop_goal_reviews(scene_id,version,revision,run_id,confirmed,reviewed_at) VALUES(?,?,?,?,?,?)')
      .run(id,version,revision+1,confirmed ? runId : prev.run_id,Number(confirmed),service.now());
    return { revision:revision+1, confirmed };
  }).immediate();
}

// Mirror the dashboard's rolling-window token scope. No model calls or additional
// accounting of parent tasks. Unknown counters must not become a zero estimate.
function resources(db, agents, now) {
  const keys = agents?.filter(a=>a.id && !a.community && !String(a.id).startsWith('community:'))
    .map(a=>JSON.stringify([a.deviceId || null,a.deviceId ? a.id.split('@mine/')[0] : a.id]));
  let usage = null;
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='requests'").get()) {
    const end = Math.floor(now/1000);
    usage = db.prepare(`SELECT count(*) calls, count(amount) metered, sum(amount) tokens FROM (SELECT CASE
      WHEN coalesce(input_tokens,0)+coalesce(output_tokens,0)+coalesce(cache_create_tokens,0)+coalesce(cache_read_tokens,0)>0
      THEN coalesce(input_tokens,0)+coalesce(output_tokens,0)+coalesce(cache_create_tokens,0)+coalesce(cache_read_tokens,0)
      ELSE nullif(tokens,0) END AS amount FROM requests WHERE ts BETWEEN ? AND ?)`).get(end-7*86400,end);
  }
  return {
    agents:keys ? new Set(keys).size : null,
    tokens:usage?.tokens ?? (usage?.calls===0 ? 0 : null),
    unmetered:usage ? usage.calls-usage.metered : null,
  };
}

module.exports = { product, failureKind, verifyControl, workLog, group, results, review, resources, install, board, create, join, edit, beforeArchive, remove, sceneIdOf, DEFAULT_SCENE };
