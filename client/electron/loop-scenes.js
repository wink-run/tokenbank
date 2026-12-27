'use strict';

// Presentation metadata only. A scene never grants access, schedules a task,
// or copies a prompt. Old loops form singleton scenes until explicitly grouped.
const { createHash } = require('node:crypto');

function install(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS loop_scene_members (
      loop_id TEXT PRIMARY KEY, scene_id TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS loop_scene_lookup ON loop_scene_members(scene_id);
    CREATE TABLE IF NOT EXISTS loop_scene_goals (
      scene_id TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL,
      goal TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(scene_id,version)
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

function board(db) {
  // One consistent read. Do not expose prompts, event payloads, keys or raw errors.
  const rows = db.prepare(`
    SELECT l.id,l.name,l.enabled,l.target,l.next_run,l.needs_attention,l.trigger_json,
      coalesce(m.scene_id,l.id) AS scene_id,g.name AS scene_name,g.goal,g.version,
      r.status,r.created_at,r.waiting,substr(r.summary,1,160) AS summary,
      (SELECT count(*) FROM loop_inbox WHERE loop_id=l.id) AS queued
    FROM loops l
    LEFT JOIN loop_scene_members m ON m.loop_id=l.id
    LEFT JOIN loop_scene_goals g ON g.scene_id=coalesce(m.scene_id,l.id)
      AND g.version=(SELECT max(version) FROM loop_scene_goals WHERE scene_id=coalesce(m.scene_id,l.id))
    LEFT JOIN loop_runs r ON r.rowid=(SELECT rowid FROM loop_runs WHERE loop_id=l.id ORDER BY rowid DESC LIMIT 1)
    WHERE l.archived=0 ORDER BY l.created_at DESC,l.rowid DESC
  `).all();
  const scenes = new Map();
  for (const row of rows) {
    const { scene_id:id, scene_name, goal, version, trigger_json, status, created_at, waiting, summary, ...loop } = row;
    if (!scenes.has(id)) scenes.set(id, { id, name:scene_name || loop.name, goal:goal || '', version:version || 0, loops:[] });
    scenes.get(id).loops.push({
      ...loop, enabled:!!loop.enabled, needs_attention:!!loop.needs_attention,
      trigger:JSON.parse(trigger_json), lastRun:status ? { status, created_at, waiting, summary } : null,
    });
  }
  return { scenes:[...scenes.values()] };
}

function current(db, id, version) {
  const row = db.prepare(`SELECT l.name FROM loops l LEFT JOIN loop_scene_members m ON l.id=m.loop_id
    WHERE coalesce(m.scene_id,l.id)=? AND l.archived=0 LIMIT 1`).get(id);
  if (!row) fail('例程组已不可用，请刷新');
  const goal = db.prepare('SELECT name,goal,version FROM loop_scene_goals WHERE scene_id=? ORDER BY version DESC LIMIT 1').get(id);
  if ((goal?.version || 0) !== version) fail('例程组目标已更改，请刷新后重新确认');
  return goal || { name:row.name, goal:'', version:0 };
}

function writeGoal(service, id, version, name, goal) {
  service.db.prepare('INSERT INTO loop_scene_goals(scene_id,version,name,goal,created_at) VALUES(?,?,?,?,?)')
    .run(id,version+1,name,goal,service.now());
}

function edit(service, { id, version, name, goal }) {
  return service.db.transaction(() => {
    const prev = current(service.db,id,version);
    name = field(name,60);
    goal = field(goal,300);
    if (name === prev.name && goal === prev.goal) return { version };
    writeGoal(service,id,version,name,goal);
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
    const scene = input.sceneId ? { ...current(db,input.sceneId,input.sceneVersion), id:input.sceneId } : null;
    const name = field(input.name || String(input.prompt || '').trim().split('\n')[0].slice(0,50),50);
    const prompt = field(input.prompt,20000);
    const duplicate = db.prepare(`SELECT l.id FROM loops l LEFT JOIN loop_scene_members m ON m.loop_id=l.id
      WHERE l.archived=0 AND (l.name=? OR l.prompt=?) AND (? IS NULL OR coalesce(m.scene_id,l.id)=?) LIMIT 1`)
      .get(name,prompt,scene?.id || null,scene?.id || null);
    if (duplicate) fail('已有同名或相同任务的例程，请复用或修改方案');
    const result = service.saveLocked({ name, prompt, target:input.target, trigger:input.trigger,
      working_dir:input.working_dir, enabled:input.enabled === true });
    if (scene) attach(service,scene,result.id);
    else writeGoal(service,result.id,0,field(input.sceneName || name,60),field(input.sceneGoal || name,300));
    db.prepare('INSERT INTO loop_scene_requests(request_id,fingerprint,loop_id) VALUES(?,?,?)')
      .run(requestId,fingerprint,result.id);
    return result;
  }).immediate();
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
  if (!db.prepare('SELECT 1 FROM loops WHERE id=?').get(sceneId)
      && !db.prepare('SELECT 1 FROM loop_scene_members WHERE scene_id=?').get(sceneId)) {
    db.prepare('DELETE FROM loop_scene_goals WHERE scene_id=?').run(sceneId);
  }
  // Keep the hashed creation receipt so a delayed retry cannot recreate a deleted task.
}
module.exports = { install, board, create, join, edit, beforeArchive, remove };
