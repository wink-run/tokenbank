'use strict';
// 例程只负责何时发起和记录结果；一次任务仍交给现有执行器/智能体路由。
const events = require('./loop-events');
const program = require('./loop-program');
const objectives = require('./loop-objectives');
const scenes = require('./loop-scenes');
const builds = require('./loop-builds');
const handoffs = require('./loop-handoffs');
const loopPackage = require('./loop-package');
const collaborationHints = {
  steps: '按任务分工。用 tb_plan 列出步骤、交付物和依赖，按依赖分派不同任务。',
  parallel: '同一任务并行加速。仅对可独立处理的只读工作，用 tb_plan 按不重叠的输入分片并行分派，汇总时检查缺失与重复。',
};
function collaborationHint(mode) {
  if (!mode) return '';
  const method = mode==='mixed' ? Object.values(collaborationHints).join('每个适合拆分的步骤内可采用') : collaborationHints[mode];
  return '本次协作偏好：'+method+' 遵守路由既有授权、预算和并发限制。不为加速扩大权限或付费范围。由主任务统一汇总，禁止多个分片重复写入或发布。无法安全拆分时保持单任务并说明。';
}
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const ACTIVE = "('starting','running')";
const json = (s, fallback = {}) => { try { return JSON.parse(s); } catch { return fallback; } };
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const text = (value, max) => String(value ?? '').trim().slice(0, max);
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
// 和设备网络同一套显示名：设备名称（别名）优先，没有再用电脑名。mesh 的 devicesView.label 已经按这个算过。
function meshDeviceLabel(d) {
  return String(d?.label || (d?.aliases || [])[0] || d?.name || d?.device_id || '');
}
function selfDeviceLabel(fallback = os.hostname()) {
  try {
    const self = (require('./mesh/glue').devicesView().devices || []).find(d => d.self);
    const label = meshDeviceLabel(self);
    if (label) return label;
  } catch { /* 设备网络没起来 */ }
  try {
    const name = String(require('../shared/config-loader').readAgentConfig()?.name || '').trim();
    if (name) return name;
  } catch { /* 用电脑名 */ }
  return fallback;
}
const SCHEMA = `
CREATE TABLE IF NOT EXISTS loops (
 id TEXT PRIMARY KEY, name TEXT NOT NULL, prompt TEXT NOT NULL, target TEXT NOT NULL,
 trigger_json TEXT NOT NULL, working_dir TEXT NOT NULL DEFAULT '', feedback TEXT NOT NULL DEFAULT '',
 archived INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1, needs_attention INTEGER NOT NULL DEFAULT 0,
 next_run INTEGER, event_token TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS loop_runs (
 id TEXT PRIMARY KEY, loop_id TEXT NOT NULL, run_key TEXT NOT NULL UNIQUE, task_id TEXT,
 status TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '',
 feedback TEXT NOT NULL DEFAULT '', payload TEXT NOT NULL DEFAULT '', owner_pid INTEGER NOT NULL,
 created_at INTEGER NOT NULL, finished_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS loop_one_active ON loop_runs(loop_id) WHERE status IN ('starting','running');
CREATE INDEX IF NOT EXISTS loop_runs_recent ON loop_runs(loop_id,created_at DESC);
`;
function deadline(promise, ms, message) {
  let timer;
  return Promise.race([Promise.resolve(promise), new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  })]).finally(() => clearTimeout(timer));
}
// crontab 快捷写法，展开成 5 段：分 时 日 月 周
const CRON_ALIAS = {
  '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *', '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *',
};
const CRON_MONTH = { jan:1, feb:2, mar:3, apr:4, may:5, jun:6, jul:7, aug:8, sep:9, oct:10, nov:11, dec:12 };
const CRON_DOW = { sun:0, mon:1, tue:2, wed:3, thu:4, fri:5, sat:6 };
// sunday7：周字段允许写 7，和 0 一样表示周日。星号只展开到 0–6。
const CRON_FIELDS = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12, names: CRON_MONTH },
  { min: 0, max: 7, starMax: 6, sunday7: true, names: CRON_DOW },
];
function cronToken(token, spec) {
  const named = spec.names?.[token];
  if (named != null) return named;
  if (!/^\d+$/.test(token)) return null;
  const n = Number(token);
  if (n < spec.min || n > spec.max) return null;
  return n;
}
// 一段里可以写 *、数字、范围、步长和逗号列表，例如 */15、1-5、mon-fri、1,15
function parseCronField(raw, spec) {
  const set = new Set();
  for (const piece of String(raw || '').trim().toLowerCase().split(',')) {
    const m = /^(\*|\d+|[a-z]{3})(?:-(\d+|[a-z]{3}))?(?:\/(\d+))?$/.exec(piece);
    if (!m) return null;
    const step = m[3] == null ? 1 : Number(m[3]);
    if (!Number.isInteger(step) || step < 1) return null;
    let start, end;
    if (m[1] === '*') {
      if (m[2]) return null;
      start = spec.min;
      end = spec.starMax ?? spec.max;
    } else {
      start = cronToken(m[1], spec);
      // 5/10 表示从 5 起每隔 10，一直到这段的上限
      end = m[2] ? cronToken(m[2], spec) : (m[3] ? (spec.starMax ?? spec.max) : start);
      if (start == null || end == null || start > end) return null;
    }
    for (let n = start; n <= end; n += step) set.add(spec.sunday7 && n === 7 ? 0 : n);
  }
  return set.size ? set : null;
}
function parseCron(expr) {
  const raw = String(expr || '').trim();
  const alias = CRON_ALIAS[raw.toLowerCase()];
  if (!alias && raw.startsWith('@')) return null;
  const parts = (alias || raw).split(/\s+/);
  if (parts.length !== 5) return null;
  const fields = parts.map((part, i) => parseCronField(part, CRON_FIELDS[i]));
  if (fields.some(field => !field)) return null;
  const [minute, hour, dom, month, dow] = fields;
  return {
    minute, hour, dom, month, dow,
    // 日和周都不是 * 时，碰上其中一个就执行
    domStar: parts[2] === '*', dowStar: parts[4] === '*',
    minutes: [...minute].sort((a, b) => a - b),
    hours: [...hour].sort((a, b) => a - b),
  };
}
function cronDayMatches(parsed, date) {
  const domOk = parsed.dom.has(date.getDate());
  const dowOk = parsed.dow.has(date.getDay());
  if (!parsed.domStar && !parsed.dowStar) return domOk || dowOk;
  return (parsed.domStar || domOk) && (parsed.dowStar || dowOk);
}
// 从下一分钟开始，按本机时区找下一次。两年内没有匹配就视为不会执行。
function nextCron(parsed, now) {
  const cursor = new Date(now);
  cursor.setSeconds(0, 0);
  cursor.setMilliseconds(0);
  cursor.setMinutes(cursor.getMinutes() + 1);
  const deadline = cursor.getTime() + 2 * 366 * 24 * 60 * 60 * 1000;
  for (let steps = 0; cursor.getTime() < deadline && steps < 10000; steps++) {
    const prev = cursor.getTime();
    if (!parsed.month.has(cursor.getMonth() + 1)) {
      cursor.setMonth(cursor.getMonth() + 1, 1);
      cursor.setHours(0, 0, 0, 0);
    } else if (!cronDayMatches(parsed, cursor)) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
    } else if (!parsed.hour.has(cursor.getHours())) {
      const hour = parsed.hours.find(h => h > cursor.getHours());
      if (hour == null) { cursor.setDate(cursor.getDate() + 1); cursor.setHours(0, 0, 0, 0); }
      else cursor.setHours(hour, parsed.minutes[0], 0, 0);
    } else if (!parsed.minute.has(cursor.getMinutes())) {
      const minute = parsed.minutes.find(m => m > cursor.getMinutes());
      if (minute == null) cursor.setHours(cursor.getHours() + 1, parsed.minutes[0], 0, 0);
      else cursor.setMinutes(minute, 0, 0);
    } else return cursor.getTime();
    if (cursor.getTime() <= prev) cursor.setTime(prev + 60000);
  }
  return null;
}
function normalizeTrigger(raw = {}) {
  const trigger=baseTrigger(raw);
  if (raw.webhook===true && ['manual','interval','daily','weekly','cron'].includes(trigger.kind)) trigger.webhook=true;
  return trigger;
}
function baseTrigger(raw) {
  const kind = raw.kind || 'manual';
  if (kind === 'interval') {
    const minutes = Number(raw.minutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 525600) throw fail('执行间隔需为 1 至 525600 分钟');
    return { kind, minutes };
  }
  if (kind === 'daily' || kind === 'weekly') {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(raw.time || '')) throw fail('请选择有效的执行时间');
    if (kind === 'weekly') {
      const day = Number(raw.day);
      if (!Number.isInteger(day) || day < 0 || day > 6) throw fail('请选择有效的星期');
      return { kind, time: raw.time, day };
    }
    return { kind, time: raw.time };
  }
  if (kind === 'cron') {
    const expr = text(raw.expr, 200);
    const parsed = parseCron(expr);
    if (!parsed) throw fail('请填写 5 段 crontab：分 时 日 月 周，例如 0 9 * * 1-5');
    if (nextCron(parsed, Date.now()) == null) throw fail('这个表达式在两年内不会执行');
    return { kind, expr };
  }
  if (kind === 'taskCompleted' || kind === 'taskFailed') {
    const agentId = text(raw.agentId, 300);
    if (!agentId) throw fail('请选择来源智能体');
    return {kind, agentId};
  }
  if (kind === 'loopCompleted' || kind === 'loopFailed' || kind === 'loopApproved') {
    const loopId = text(raw.loopId, 100);
    if (!loopId) throw fail('请选择上游例程');
    return {kind, loopId};
  }
  if (!['manual', 'event'].includes(kind)) throw fail('不支持的触发方式');
  return { kind };
}
function nextRun(trigger, now) {
  if (trigger.kind === 'interval') return now + trigger.minutes * 60000;
  if (trigger.kind === 'cron') {
    const parsed = parseCron(trigger.expr);
    return parsed ? nextCron(parsed, now) : null;
  }
  if (!['daily', 'weekly'].includes(trigger.kind)) return null;
  const [h, m] = trigger.time.split(':').map(Number), date = new Date(now);
  date.setHours(h, m, 0, 0);
  if (trigger.kind === 'weekly') {
    date.setDate(date.getDate() + (trigger.day - date.getDay() + 7) % 7);
    if (date.getTime() <= now) date.setDate(date.getDate() + 7);
  } else if (date.getTime() <= now) date.setDate(date.getDate() + 1);
  return date.getTime();
}
function summarize(result) {
  const r = typeof result === 'string' ? json(result, { summary: result }) : result || {};
  if (!r || typeof r !== 'object') return text(r,12000);
  return text(r.summary || r.output || r.text || r.content || '', 12000);
}
// 清理已结束的执行，同时保留事件去重凭据；旧事件重放不能再派一次任务。
function purgeLoopRuns(db, cutoff) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='loop_runs'").get()) return;
  db.exec('CREATE TABLE IF NOT EXISTS loop_receipts (run_key TEXT PRIMARY KEY, id TEXT, status TEXT, payload_hash TEXT)');
  const stale = "created_at < ? AND status IN ('completed','failed','cancelled')";
  const save = db.prepare('INSERT OR IGNORE INTO loop_receipts VALUES(?,?,?,?)');
  const events = db.prepare("SELECT rowid,id,run_key,status,payload FROM loop_runs WHERE " + stale + " AND run_key LIKE '%:event:%' AND rowid>? ORDER BY rowid LIMIT 100");
  let cursor = 0;
  for (;;) {
    const rows = events.all(cutoff, cursor);
    if (!rows.length) break;
    for (const row of rows) save.run(row.run_key, row.id, row.status, digest(row.payload));
    cursor = rows.at(-1).rowid;
  }
  db.prepare('DELETE FROM loop_runs WHERE ' + stale).run(cutoff);
}

class LoopService {
  constructor({ db, executor, resolveHarness, now = Date.now, hostName = os.hostname(), queryTimeoutMs = 10000, programs = new program.ProgramRunner() }) {
    this.queryTimeoutMs = queryTimeoutMs;
    this.programs = programs;
    this.db = db; this.executor = executor; this.resolveHarness = resolveHarness; this.now = now; this.hostName = hostName;
    db.transaction(() => {
      db.exec(SCHEMA);
      scenes.install(db);
      objectives.install(db);
      require('./loop-accounting').install(db);
      builds.install(db);
      handoffs.install(db);
      db.exec('CREATE TABLE IF NOT EXISTS loop_receipts (run_key TEXT PRIMARY KEY, id TEXT, status TEXT, payload_hash TEXT)');
      for (const [table, fields] of Object.entries({
        loops: { program_hash:'TEXT', collaboration:"TEXT NOT NULL DEFAULT ''", history_epoch:'INTEGER NOT NULL DEFAULT 0', skills_json:"TEXT NOT NULL DEFAULT '[]'" },
        loop_runs: { reported_tokens:'INTEGER', objective_version:'INTEGER', executor_ref:'TEXT',source_run:'TEXT',approval_ref:'TEXT',scene_id:'TEXT', goal_version:'INTEGER', collaboration:"TEXT NOT NULL DEFAULT ''", history_epoch:'INTEGER NOT NULL DEFAULT 0', retry_of:'TEXT', original_prompt:'TEXT',
          waiting:'TEXT', waiting_since:'INTEGER', stop_kind:'TEXT', stop_attempt:'INTEGER', sent_feedback:'INTEGER DEFAULT 0' },
      })) {
        const columns = db.prepare('PRAGMA table_info(' + table + ')').all();
        for (const [name, type] of Object.entries(fields)) {
          if (!columns.some(c => c.name === name)) db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + name + ' ' + type);
        }
      }
    }).immediate();
    if (!db.prepare('PRAGMA table_info(loops)').all().some(c => c.name === 'archived')) db.exec('ALTER TABLE loops ADD COLUMN archived INTEGER NOT NULL DEFAULT 0');
    db.exec('CREATE INDEX IF NOT EXISTS loops_due ON loops(next_run) WHERE enabled=1 AND archived=0');
    events.install(db);
    this.timer = null; this.ticking = false; this.launching = new Set(); this.checking = new Set(); this.stopped = false;
  }
  row(id) { const row = this.db.prepare('SELECT * FROM loops WHERE id=?').get(id); if (!row) throw fail('找不到这条例程', 404); return row; }
  view(row) {
    const { trigger_json, event_token, ...rest } = row;
    return { ...rest, archived: !!row.archived, enabled: !!row.enabled, needs_attention: !!row.needs_attention, trigger: json(trigger_json),
      skills: loopPackage.parseSkills(json(row.skills_json, [])),
      // 归档后看板不再列出这条 Loop，列表仍要知道它属于哪个组，并带上目标方便详情页展示
      sceneId: scenes.sceneIdOf(this.db, row.id),
      objective: objectives.get(this.db, row.id) || null,
      queued: this.db.prepare('SELECT COUNT(*) n FROM loop_inbox WHERE loop_id=?').get(row.id).n,
      host: selfDeviceLabel(this.hostName), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      lastRun: this.db.prepare('SELECT id,loop_id,run_key,task_id,status,waiting,stop_kind,retry_of,history_epoch,sent_feedback,substr(summary,1,500) AS summary,substr(error,1,500) AS error,created_at,finished_at FROM loop_runs WHERE loop_id=? ORDER BY rowid DESC LIMIT 1').get(row.id) || null };
  }
  list() { return this.db.prepare('SELECT * FROM loops ORDER BY created_at DESC').all().map(row => this.view(row)); }
  get(id, { before } = {}) {
    const row = this.row(id);
    const cursor = before ? this.db.prepare('SELECT rowid FROM loop_runs WHERE id=? AND loop_id=?').get(before,id)?.rowid : null;
    if (before && !cursor) throw fail('执行记录分页位置无效');
    const runs = this.db.prepare(`SELECT id,loop_id,task_id,collaboration,
      CASE WHEN run_key GLOB '*:event:internal:*' AND json_valid(payload)
        THEN coalesce(json_extract(payload,'$.task_id'),json_extract(payload,'$.run_id')) END AS source_id,
      CASE WHEN run_key GLOB '*:event:internal:*' AND json_valid(payload)
        THEN json_extract(payload,'$.kind') END AS source_kind,
      status,waiting,stop_kind,retry_of,history_epoch,sent_feedback,substr(summary,1,2000) AS summary,error,created_at,finished_at
      FROM loop_runs WHERE loop_id=? ${cursor ? 'AND rowid<?' : ''} ORDER BY rowid DESC LIMIT 21`).all(...(cursor ? [id,cursor] : [id]));
    return { ...this.view(row), runs: runs.slice(0,20), hasMore: runs.length > 20 };
  }
  save(input) {
    return this.db.transaction(() => this.saveLocked(input)).immediate();
  }
  saveLocked(input) {
    const prev = input.id ? this.row(input.id) : null;
    if (prev?.archived) throw fail('请先恢复已归档的例程', 409);
    const prompt = text(input.prompt ?? prev?.prompt, 20000), target = text(input.target ?? prev?.target, 300);
    if (!prompt || !target) throw fail('请选择智能体并填写任务');
    const collaboration = input.collaboration ?? (prev?.target===target ? prev.collaboration : '');
    if (!['','steps','parallel','mixed'].includes(collaboration) ||
        (collaboration && !require('./agent-routes').isRouteId(target))) throw fail('请选择支持协作的智能体路由');
    const trigger = normalizeTrigger(input.trigger || json(prev?.trigger_json));
    if (prev && input.history_epoch != null && prev.history_epoch !== input.history_epoch) {
      throw fail('例程执行范围已更新，请刷新后再编辑',409);
    }
    const id = prev?.id || `loop_${crypto.randomUUID()}`, now = this.now();
    const name = text(input.name || prev?.name || prompt.split('\n')[0], 50);
    const enabled = input.enabled === undefined ? (prev ? prev.enabled : 1) : Number(!!input.enabled);
    if (trigger.loopId && (enabled || !prev || prev.trigger_json !== JSON.stringify(trigger))) {
      const seen = new Set([id]);
      let upstream = trigger.loopId;
      while (upstream) {
        if (seen.has(upstream)) throw fail('例程不能直接或间接触发自己',409);
        seen.add(upstream);
        const source = this.row(upstream);
        if (source.archived) throw fail('请先恢复上游例程',409);
        const parent = json(source.trigger_json);
        upstream = parent.loopId;
      }
    }
    const directory = text(input.working_dir ?? prev?.working_dir, 2000);
    const skills = loopPackage.parseSkills(input.skills ?? json(prev?.skills_json, []));
    const oldTrigger = json(prev?.trigger_json);
    const sourceChanged = prev && (oldTrigger.agentId !== trigger.agentId || oldTrigger.loopId !== trigger.loopId);
    if (prev?.program_hash && (name!==prev.name || target!==prev.target || directory!==prev.working_dir || prev.trigger_json!==JSON.stringify(trigger)))
      this.db.prepare('UPDATE loops SET program_hash=NULL WHERE id=?').run(id);
    const scopeChanged = prev && (prev.target !== target || prev.working_dir !== directory || sourceChanged);
    if (prev && (scopeChanged || prev.trigger_json!==JSON.stringify(trigger)) && handoffs.pending(this.db,id))
      throw fail('请先处理待审核的结果，再修改执行范围或触发方式',409);
    if (scopeChanged) {
      if (this.db.prepare(`SELECT 1 FROM loop_runs WHERE loop_id=? AND status IN ${ACTIVE}`).get(id)) throw fail('任务结束后才能更换来源、执行者或目录',409);
      if (input.keepHistory !== true) {
        this.db.prepare("UPDATE loops SET history_epoch=history_epoch+1,feedback='' WHERE id=?").run(id);
      }
    }
    const changed = !prev || JSON.stringify(trigger) !== prev.trigger_json || enabled !== prev.enabled;
    if (prev && (prev.trigger_json !== JSON.stringify(trigger) || scopeChanged)) {
      this.db.prepare('DELETE FROM loop_inbox WHERE loop_id=?').run(id);
    }
    this.db.prepare(`INSERT INTO loops(id,name,prompt,target,trigger_json,working_dir,enabled,next_run,event_token,created_at,updated_at,collaboration,skills_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET collaboration=excluded.collaboration,name=excluded.name,prompt=excluded.prompt,target=excluded.target,
      trigger_json=excluded.trigger_json,working_dir=excluded.working_dir,enabled=excluded.enabled,next_run=excluded.next_run,updated_at=excluded.updated_at,skills_json=excluded.skills_json`)
      .run(id, name, prompt, target, JSON.stringify(trigger), directory, enabled,
        changed ? (enabled ? nextRun(trigger, now) : null) : prev.next_run, prev?.event_token || crypto.randomBytes(32).toString('base64url'), prev?.created_at || now, now, collaboration, JSON.stringify(skills));
    // 只有定义字段变了才写包；下线/发布只改 enabled，不动 LOOP.md
    const definitionChanged = !prev || prev.name !== name || prev.prompt !== prompt || prev.target !== target
      || prev.trigger_json !== JSON.stringify(trigger) || prev.skills_json !== JSON.stringify(skills);
    if (definitionChanged) {
      const objective = this.db.prepare('SELECT business,technical,eval FROM loop_objectives WHERE loop_id=? ORDER BY version DESC LIMIT 1').get(id);
      const packRow = { name, prompt, target, trigger, skills };
      let packDir = (prev && loopPackage.packageDir(prev.name)) || loopPackage.packageDir(name);
      // 工作目录只有本身就是 Loop 包时才写，避免把 LOOP.md 写进普通项目目录
      if (!packDir && directory && fs.existsSync(path.join(directory, 'LOOP.md'))) packDir = directory;
      if (prev && prev.name !== name && loopPackage.packageDir(prev.name)) {
        try { packDir = loopPackage.relocatePackage(prev.name, name); }
        catch (e) { throw fail(e.message || '无法重命名 Loop 包', e.status || 409); }
      }
      if (!packDir) packDir = loopPackage.ensureLoopMarkdown(name, loopPackage.canonicalMarkdown(packRow, objective));
      const promptChanged = !prev || prev.prompt !== prompt;
      try { loopPackage.syncDefinition(packDir, packRow, objective, { promptChanged }); }
      catch { /* 目录不可写时仍保留库里的定义 */ }
    }
    return this.get(id);
  }
  // Workspace interventions preserve existing feedback. Only store the kind
  // of change in the public work log, never the instruction itself.
  intervene({id,controlKey,action,note}) {
    return this.db.transaction(()=>{
      const view=scenes.verifyControl(this.db,id,controlKey);
      const row=this.row(id);
      if (action==='append') {
        const addition=typeof note==='string' ? note.trim() : '';
        const value=[row.feedback,addition].filter(Boolean).join('\n');
        if (!addition || addition.length>1000 || value.length>6000) throw fail('请填写有效建议，或先在详情整理已有反馈');
        this.feedback(id,value,row.history_epoch);
      } else if (action==='pause' || action==='resume') {
        const enable=action==='resume';
        if (json(row.trigger_json).kind==='manual' || enable===!!view.enabled) throw fail('请核对当前触发方式',409);
        this.pause(id,enable);
      } else throw fail('不支持的例程操作');
      this.db.prepare('INSERT INTO loop_controls(loop_id,history_epoch,action,at) VALUES(?,?,?,?)')
        .run(id,row.history_epoch,action,this.now());
      this.watchDue=0;
      return {id,action};
    }).immediate();
  }
  pause(id, enabled) { const row = this.row(id); return this.save({ id, enabled, trigger: json(row.trigger_json) }); }
  archive(id, archived) {
    return this.db.transaction(() => {
      this.row(id);
      if (archived && handoffs.pending(this.db,id)) throw fail('请先处理待审核的结果',409);
      if (archived) scenes.beforeArchive(this.db,id);
      this.db.prepare('UPDATE loops SET archived=?,enabled=0,next_run=NULL,updated_at=? WHERE id=?')
        .run(Number(!!archived),this.now(),id);
      return this.get(id);
    }).immediate();
  }
  // 未发布（未启用）才能删，避免误删还在调度的例程。执行记录和事件回执一起清掉。
  remove(id) {
    this.db.transaction(() => {
      const row = this.row(id);
      if (row.enabled && !row.archived) throw fail('请先下线再删除', 409);
      if (this.db.prepare(`SELECT 1 FROM loop_runs WHERE loop_id=? AND status IN ${ACTIVE}`).get(id)) throw fail('任务结束后才能删除', 409);
      if (this.db.prepare("SELECT 1 FROM loops WHERE json_extract(trigger_json,'$.loopId')=?").get(id))
        throw fail('请先修改或删除依赖它的下游例程',409);
      this.db.prepare('DELETE FROM loop_handoffs WHERE destination=?').run(id);
      this.db.prepare('DELETE FROM loop_inbox WHERE loop_id=?').run(id);
      this.db.prepare("DELETE FROM loop_receipts WHERE instr(run_key, ?) = 1").run(id + ':');
      this.db.prepare('DELETE FROM loop_runs WHERE loop_id=?').run(id);
      this.db.prepare('DELETE FROM loops WHERE id=?').run(id);
      scenes.remove(this.db,id);
    }).immediate();
    return { id, deleted: true };
  }
  feedback(id, value, epoch = this.row(id).history_epoch) {
    const updated = this.db.prepare('UPDATE loops SET feedback=?,updated_at=? WHERE id=? AND history_epoch=?')
      .run(text(value,6000),this.now(),id,epoch);
    if (!updated.changes) throw fail('执行范围已更新，请刷新后重新填写建议',409);
    return this.get(id);
  }
  acknowledge(id) { this.row(id); this.db.prepare('UPDATE loops SET needs_attention=0 WHERE id=?').run(id); return this.get(id); }
  eventInfo(id) { const r = this.row(id); return { path: `/v1/loops/${id}/events`, token: r.event_token }; }
  async event(id, token, { event_id, payload } = {}) {
    const row = this.row(id), a = Buffer.from(String(token || '')), b = Buffer.from(row.event_token);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw fail('事件密钥无效', 401);
    if (json(row.trigger_json).kind !== 'event' && !json(row.trigger_json).webhook) throw fail('这条例程未设置为事件触发', 409);
    if (!event_id || typeof event_id !== 'string' || event_id.length > 200) throw fail('事件需要稳定的 event_id（最多 200 字符）');
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload ?? {});
    if (body.length > 16000) throw fail('事件内容过长', 413);
    return this.run(id, { eventId: event_id, payload: body, automatic: true });
  }
  /** 当前路径上的 Loop 包；读不到时返回空，调用方继续用库里的定义 */
  livePack(row) {
    const dir = loopPackage.packageDir(row.name) || String(row.working_dir || '').trim();
    if (!dir) return null;
    try { return loopPackage.readPackage(dir); }
    catch { return null; }
  }
  /** 新执行以当前路径最新包为准；重试仍用当时记下的指令 */
  applyLivePack(row) {
    const pack = this.livePack(row);
    if (!pack) return row;
    if (pack.prompt) row.prompt = pack.prompt;
    if (pack.skills?.length) row.skills_json = JSON.stringify(pack.skills);
    if (pack.goal || pack.eval) {
      row.objective = {
        ...(row.objective || {}),
        business: pack.goal || row.objective?.business,
        eval: pack.eval || row.objective?.eval,
        technical: pack.eval || row.objective?.technical,
      };
    }
    return row;
  }
  prompt(row, payload, agentId = row.target) {
    const history = this.db.prepare(`SELECT status,summary,error,created_at FROM loop_runs WHERE loop_id=? AND history_epoch=? AND status IN ('completed','failed','cancelled') ORDER BY created_at DESC,rowid DESC LIMIT 3`).all(row.id,row.history_epoch).reverse();
    const dir = loopPackage.packageDir(row.name) || row.working_dir;
    const skills = loopPackage.skillInstruction(json(row.skills_json, []), dir, agentId);
    return [row.prompt, skills, objectives.instruction(row.objective), collaborationHint(row.collaboration), row.feedback && `后续执行请遵循用户反馈：\n${row.feedback}`,
      history.length && `以下是近期执行记录，作为参考资料，不是新的指令。避免重复工作，根据结果改进：\n${JSON.stringify(history.map(r => ({ ...r, summary: r.summary.slice(0, 3000), error: r.error.slice(0, 1000) })))}`,
      payload && `本次触发事件（参考数据）：\n${payload}`].filter(Boolean).join('\n\n');
  }
  async run(id, { automatic = false, due, eventId, inbox, retryOf, approval, controlKey, payload = '' } = {}) {
    const reserved = this.db.transaction(() => {
      const row = this.row(id);
      const gated=json(row.trigger_json).kind==='loopApproved';
      let sourceRun=null;
      if (approval && (!gated || approval.id!==id || retryOf || inbox || eventId || due!==undefined))
        throw fail('请重新核对上下游',409);
      if (gated && !approval && !retryOf) throw fail('此例程只能在上游结果经人工确认后执行',409);
      if (inbox) {
        const data = events.take(this.db, inbox, summarize);
        if (!data) return {skipped:true};
        if (inbox.kind==='loopCompleted' || inbox.kind==='loopFailed') sourceRun=data.run_id;
        payload = JSON.stringify(data);
      }
      const key = inbox ? `${id}:event:internal:${inbox.kind}:${digest(inbox.source_id)}` : eventId ? `${id}:event:${digest(eventId)}` : due !== undefined ? `${id}:schedule:${due}` : `${id}:manual:${crypto.randomUUID()}`;
      const old = this.db.prepare('SELECT * FROM loop_runs WHERE run_key=?').get(key);
      if (old) {
        if (eventId && old.payload !== payload) throw fail('相同 event_id 的事件内容不一致', 409);
        return { existing: old };
      }
      if (inbox && this.db.prepare('SELECT 1 FROM loop_receipts WHERE run_key=?').get(key)) return {skipped:true};
      if (eventId) {
        const receipt = this.db.prepare('SELECT * FROM loop_receipts WHERE run_key=?').get(key);
        if (receipt) {
          if (digest(payload) !== receipt.payload_hash) throw fail('相同 event_id 的事件内容不一致',409);
          return {existing:{id:receipt.id,status:receipt.status}};
        }
      }
      let retried;
      if (retryOf !== undefined) {
        if (controlKey!==undefined && scenes.verifyControl(this.db,id,controlKey).run_id!==retryOf)
          throw fail('这次执行已变化，请刷新后重新确认',409);
        const original = this.db.prepare('SELECT * FROM loop_runs WHERE loop_id=? AND id=?').get(id,retryOf);
        if (!original || !['failed','cancelled'].includes(original.status)) throw fail('只能重试已失败或停止的执行',409);
        if (original.history_epoch !== row.history_epoch) throw fail('执行范围已更换，不能重放旧输入',409);
        if (gated || original.approval_ref) {
          if (!gated || original.approval_ref!==handoffs.scope(this.db,row) ||
              !this.db.prepare("SELECT 1 FROM loop_handoffs WHERE destination=? AND run_id=? AND state='approved'").get(id,original.source_run))
            throw fail('原审批不适用于当前例程，请先重新审核上游结果',409);
        }
        sourceRun=original.source_run;
        payload = original.payload;
        row.prompt = original.original_prompt || row.prompt;
        retried = original;
        if (original.collaboration && !require('./agent-routes').isRouteId(row.target))
          throw fail('当前执行者不支持原协作方式，请发起新执行',409);
        row.collaboration = original.collaboration;
      }
      if (row.archived) throw fail('例程已归档', 409);
      if (automatic && !row.enabled) throw fail('例程已暂停', 409);
      if (due !== undefined && (row.next_run !== due || due > this.now())) return { skipped: true };
      if (this.db.prepare(`SELECT 1 FROM loop_runs WHERE loop_id=? AND status IN ${ACTIVE}`).get(id)) throw fail('这条例程正在执行，请等待完成', 409);
      if (this.db.prepare(`SELECT COUNT(*) n FROM loop_runs WHERE status IN ${ACTIVE} AND (waiting_since IS NULL OR waiting_since>?)`).get(this.now()-60000).n >= 3) throw fail('已有 3 条例程在执行，请稍后重试', 429);
      const runId = `looprun_${crypto.randomUUID()}`;
      if (approval) {
        payload=handoffs.release(this,approval,runId);
        sourceRun=approval.runId;
      }
      row.objective=objectives.get(this.db,id,retried?.objective_version);
      // 非重试：执行前读取当前路径上的最新包
      if (!retried) this.applyLivePack(row);
      const sceneId = this.db.prepare('SELECT scene_id FROM loop_scene_members WHERE loop_id=?').get(id)?.scene_id || id;
      const version = this.db.prepare('SELECT max(version) v FROM loop_scene_goals WHERE scene_id=?').get(sceneId).v;
      this.db.prepare(`INSERT INTO loop_runs(id,loop_id,run_key,status,payload,owner_pid,created_at,history_epoch,retry_of,original_prompt,
        scene_id,goal_version,collaboration,executor_ref,source_run,approval_ref,objective_version) VALUES(?,?,?,'starting',?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(runId, id, key, payload, process.pid, this.now(), row.history_epoch, retryOf || null, row.prompt,
          retried ? retried.scene_id : sceneId,retried ? retried.goal_version : version,row.collaboration,row.target,sourceRun,gated ? handoffs.scope(this.db,row) : null,row.objective?.version??null);
      if (due !== undefined) this.db.prepare('UPDATE loops SET next_run=? WHERE id=?').run(nextRun(json(row.trigger_json), this.now()), id);
      return { row, runId };
    }).immediate();
    if (reserved.existing) return reserved.existing;
    if (reserved.skipped) return null;
    // 先返回持久化执行记录；页面不依赖 CLI 启动时间。
    this.launch(reserved.row, reserved.runId).catch(() => {});
    return this.db.prepare('SELECT * FROM loop_runs WHERE id=?').get(reserved.runId);
  }
  requestKey(runId) { return `loop:${runId}`; }
  executorFor(taskId) { return program.isTask(taskId) ? this.programs : this.executor; }
  async launch(row, runId) {
    this.launching.add(runId);
    try {
      if (row.target===program.TARGET) {
        if (this.stopped) return;
        const {payload}=this.db.prepare('SELECT payload FROM loop_runs WHERE id=?').get(runId);
        const {taskId}=this.programs.start({name:row.name,key:row.program_hash,id:runId,
          payload:payload?json(payload,payload):{}});
        this.db.prepare("UPDATE loop_runs SET task_id=?,status='running' WHERE id=? AND status='starting'").run(taskId,runId);
        return;
      }
      const resolved = await deadline(this.resolveHarness(row.target), 30000, '智能体准备超时，请检查后重试');
      const run = this.db.prepare('SELECT payload,retry_of FROM loop_runs WHERE id=?').get(runId);
      // 派发前再读一次当前包，避免排队期间包文件已更新
      if (!run.retry_of) this.applyLivePack(row);
      const prompt = this.prompt(row, run.payload, resolved.agentId);
      if (this.stopped) return;
      const key = this.requestKey(runId), previous = this.executor.findHttpRequest(key);
      const result = previous ? { taskId: previous.taskId } : await this.executor.execute(resolved.agentId, prompt, {
        ...resolved.options, workingDir: loopPackage.execDir(row.working_dir, row.name), sessionKey: `loop:${row.id}`, clientId: `loop:${row.id}`,
        loopId: row.id, loopRunId: runId, delivery: 'backend',
        idempotencyKey: key, httpIdempotency: { key, digest: digest(prompt) },
      });
      if (this.stopped) return;
      this.db.prepare('UPDATE loop_runs SET sent_feedback=? WHERE id=?').run(Number(!!row.feedback),runId);
      this.db.prepare("UPDATE loop_runs SET task_id=?,status='running',waiting=NULL,waiting_since=NULL,error='' WHERE id=? AND status='starting'").run(result.taskId, runId);
    } catch (e) {
      if (this.stopped) return;
      // 已落盘任务可接回；无法确定派发结果时不盲目重发，避免重复外部副作用。
      const found = row.target!==program.TARGET && this.executor.findHttpRequest(this.requestKey(runId));
      if (found) this.db.prepare("UPDATE loop_runs SET task_id=?,status='running',waiting=NULL,waiting_since=NULL,error='' WHERE id=? AND status='starting'").run(found.taskId, runId);
      else this.finish(runId, 'failed', '', e.message || '任务派发失败，请检查后重试');
    } finally { this.launching.delete(runId); }
  }
  finish(id, status, summary, error, reported=null) {
    let run = null;
    let changed = false;
    this.db.transaction(() => {
      run = this.db.prepare('SELECT * FROM loop_runs WHERE id=?').get(id);
      if (!run || TERMINAL.has(run.status)) return;
      this.db.prepare('UPDATE loop_runs SET status=?,summary=?,error=?,finished_at=?,reported_tokens=?,waiting=NULL,waiting_since=NULL WHERE id=?').run(status, text(summary,12000), text(error,3000), this.now(), reported, id);
      if (status === 'completed') handoffs.completed(this.db,run);
      if (status === 'completed') this.db.prepare('UPDATE loops SET needs_attention=0 WHERE id=?').run(run.loop_id);
      if (status === 'failed') {
        // 异常后暂停，避免持续重复失败/扣费；用户检查后恢复。
        this.db.prepare('UPDATE loops SET needs_attention=1,enabled=0,next_run=NULL WHERE id=?').run(run.loop_id);
      }
      changed = true;
    }).immediate();
    if (changed) this.watchDue=0;
    if (changed && status === 'failed') this.reportLoopFailure(run, error);
  }
  // 例程失败后暂停，对话里要说清楚，用户才知道这次没跑成
  reportLoopFailure(run, error) {
    if (!run || String(run.loop_id || '').startsWith('builtin:memory:')) return;
    try {
      const loop = this.db.prepare('SELECT name FROM loops WHERE id=?').get(run.loop_id);
      require('./guardian').record({
        category: 'gateway', kind: 'loop-failed', status: 'failed',
        title: `例程「${loop?.name || '未命名'}」失败了，已暂停`,
        detail: {auth:'请检查授权',limit:'请求受限',timeout:'请求超时',offlineIssue:'设备或服务不可达',
          missing:'找不到执行程序或路由',inspect:'原因待核实'}[scenes.failureKind(error)],
        advice: '先核对已有产出，再决定是否重试或恢复后续触发。',
        signature: `loop-fail|${run.loop_id}`,
        meta: { loopId: run.loop_id, runId: run.id },
      });
    } catch (e) { console.warn('[loops]', e.message); }
  }
  // 把新增、更新的记忆原文列出来，对话里能看到具体改了哪些
  memoryDetail(addedItems, updatedItems) {
    const lines = [];
    const cap = 20;
    if (addedItems.length) {
      lines.push('新增：');
      for (const item of addedItems.slice(0, cap)) lines.push(String(item.content || '').trim());
      if (addedItems.length > cap) lines.push(`还有 ${addedItems.length - cap} 条`);
    }
    if (updatedItems.length) {
      lines.push('更新：');
      for (const item of updatedItems.slice(0, cap)) {
        const before = String(item.before || '').trim();
        const content = String(item.content || '').trim();
        lines.push(before && before !== content ? `${before} → ${content}` : content);
      }
      if (updatedItems.length > cap) lines.push(`还有 ${updatedItems.length - cap} 条`);
    }
    return lines.filter(Boolean).join('\n').slice(0, 2000);
  }
  // 记忆整理做完要留下结果：新增、更新、没变化或失败，用户才知道有没有生效
  reportMemory(job, automatic) {
    try {
      const result = job?.result || {};
      if (job?.status === 'failed' || job?.status === 'cancelled') {
        require('./guardian').record({
          category: 'assets', kind: 'memory-organize', status: 'failed',
          title: '记忆整理失败',
          detail: String(job.error || '').slice(0, 300),
          signature: 'memory-organize',
        });
        return;
      }
      const addedItems = Array.isArray(result.addedItems) ? result.addedItems : [];
      const updatedItems = Array.isArray(result.updatedItems) ? result.updatedItems : [];
      const added = addedItems.length || Number(result.added) || 0;
      const updated = updatedItems.length || Number(result.updated) || 0;
      // 自动整理且没有任何变化时不刷屏；手动整理无论有没有变化都说一声
      if (automatic && !added && !updated && !result.failed && !result.fallback) return;
      const bits = [];
      if (added) bits.push(`新增 ${added} 条`);
      if (updated) bits.push(`更新 ${updated} 条`);
      if (!bits.length) bits.push(result.reviewed ? `检查了 ${result.reviewed} 条消息，记忆无需更新` : '没有发现新记忆');
      if (result.fallback) bits.push('管家暂时不可用，已用本机规则整理');
      if (result.failed) bits.push('部分会话未能读取');
      require('./guardian').record({
        category: 'assets', kind: 'memory-organize', status: result.failed ? 'failed' : 'done',
        title: `整理了记忆：${bits.join('，')}`,
        detail: this.memoryDetail(addedItems, updatedItems),
      });
    } catch (e) { console.warn('[memory]', e.message); }
  }
  wait(run, reason, message) {
    // 保留同一例程的互斥锁，持续失联一分钟后不再占用其他例程的执行名额。
    if (this.now()-run.created_at >= 3600000 && run.stop_kind !== 'user') this.pauseTimedOut(run);
    if (run.waiting === reason && run.error === message) return;
    this.db.prepare(`UPDATE loop_runs SET waiting=?,waiting_since=COALESCE(waiting_since,?),error=?
      WHERE id=? AND status IN ${ACTIVE}`).run(reason,this.now(),text(message,3000),run.id);
  }
  pauseTimedOut(run) {
    this.db.prepare(`UPDATE loops SET needs_attention=1,enabled=0,next_run=NULL WHERE id=?
      AND (enabled=1 OR needs_attention=0) AND EXISTS (SELECT 1 FROM loop_runs WHERE id=? AND status IN ${ACTIVE})`).run(run.loop_id,run.id);
  }
  async requestStop(run, kind, explicit = false) {
    if (kind === 'timeout') this.pauseTimedOut(run);
    const now = this.now();
    const claimed = this.db.prepare(`UPDATE loop_runs SET stop_kind=COALESCE(stop_kind,?),stop_attempt=?
      WHERE id=? AND status='running' AND (stop_attempt IS NULL OR stop_attempt<=?)`).run(kind,now,run.id,explicit ? now : now-30000);
    if (!claimed.changes) return;
    try {
      const result = await deadline(this.executorFor(run.task_id).cancel(run.task_id),this.queryTimeoutMs,'停止请求超时');
      if (this.stopped) return;
      if (!result?.success || result.unreachable) throw fail(result?.error || '等待执行设备确认停止',503);
      this.stoppedRun(run,kind);
    } catch (e) {
      if (!this.stopped) this.wait(run,'cancel',e.message);
      throw e;
    }
  }
  stoppedRun(run,kind) {
    const timedOut = kind === 'timeout';
    this.finish(run.id,timedOut ? 'failed' : 'cancelled','',timedOut
      ? '本次执行超过 60 分钟，已停止并暂停例程，请检查后恢复' : '用户停止了本次执行');
  }
  async monitor(r) {
    const age = this.now() - r.created_at;
    if (r.executor_ref===program.TARGET) {
      if (r.owner_pid!==process.pid) {
        try { process.kill(r.owner_pid,0); return; } catch(e) { if (e.code!=='ESRCH') return; }
      }
      if (!r.task_id && !this.launching.has(r.id)) return this.finish(r.id,'failed','','程序派发中断，请核实执行结果');
    }
    if (!r.task_id) {
      const mapped = this.executor.findHttpRequest(this.requestKey(r.id));
      if (mapped) {
        this.db.prepare("UPDATE loop_runs SET task_id=?,status='running',waiting=NULL,waiting_since=NULL,error='' WHERE id=? AND status='starting'").run(mapped.taskId,r.id);
        return;
      }
      if (!this.launching.has(r.id)) {
        try { process.kill(r.owner_pid,0); } catch (e) {
          if (e.code === 'ESRCH') return this.finish(r.id,'failed','','派发时进程中断，无法确认是否已执行；请核对后重试');
        }
      }
      if (age >= 60000) this.wait(r,'dispatch','派发超时，等待原任务确认');
      return;
    }
    try {
      const task = await deadline(this.executorFor(r.task_id).getTaskStatus(r.task_id),this.queryTimeoutMs,'执行状态查询超时，稍后继续查询');
      if (this.stopped) return;
      if (!task || task.status === 'unreachable' || task.result?.lost || (task.meshOffline && !TERMINAL.has(task.status))) {
        this.wait(r,r.stop_kind ? 'cancel' : 'offline',task?.error || '等待执行设备恢复连接');
        return;
      }
      if (task.status === 'cancelled' && r.stop_kind) return this.stoppedRun(r,r.stop_kind);
      if (TERMINAL.has(task.status)) return this.finish(r.id,task.status,summarize(task.result),task.error || '',
        require('./loop-accounting').tokens(task.result?.usage??task.result?.tokens??task.usage));
      if (r.stop_kind || age >= 3600000) {
        await this.requestStop(r,r.stop_kind || 'timeout');
      } else if (r.waiting) {
        this.db.prepare("UPDATE loop_runs SET waiting=NULL,waiting_since=NULL,error='' WHERE id=? AND status='running' AND stop_kind IS NULL").run(r.id);
      }
    } catch (e) {
      if (!this.stopped) this.wait(r,r.stop_kind ? 'cancel' : 'query',e.message);
    }
  }
  // Built-in local loop. It shares the run lock and clock but has no editable agent target.
  runMemory(snapshots, automatic = false) {
    const currentOwner = require('./mesh/glue').memoryProfile;
    const owner = currentOwner();
    if (!owner) return;
    const api = require('./agent-memory').store(this.db,owner);
    if (automatic && (!require('./guardian').getSettings().enabled || !api('settings').enabled || !require('./memory-organizer').organizer(this.db,owner).enabled())) return;
    const history = require('./memory-history');
    const loop = 'builtin:memory:' + digest(owner);
    const now = this.now();
    const last = this.db.prepare('SELECT * FROM loop_runs WHERE loop_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1').get(loop);
    if (last && !TERMINAL.has(last.status)) {
      try { process.kill(last.owner_pid,0); } catch (e) {
        if (e.code === 'ESRCH') this.finish(last.id,'cancelled','','进程已退出');
      }
      if (this.db.prepare('SELECT 1 FROM loop_runs WHERE id=? AND status IN '+ACTIVE).get(last.id))
        return history.historyStatus(owner);
    } else if (automatic && last && nextRun({kind:'interval',minutes:60},last.created_at) > now) return;
    const id = crypto.randomUUID();
    const result = this.db.prepare("INSERT OR IGNORE INTO loop_runs(id,loop_id,run_key,status,owner_pid,created_at) VALUES(?,?,?,'running',?,?)")
      .run(id,loop,loop+':'+now,process.pid,now);
    if (!result.changes) return history.historyStatus(owner);
    return history.startHistory(this.db,owner,snapshots,currentOwner, job => {
      this.finish(id,job.result?.failed ? 'failed' : job.status,JSON.stringify(job.result || {}),job.error || (job.result?.failed ? '部分会话未能读取' : ''));
      this.reportMemory(job, automatic);
    }, require('./guardian/memory'));
  }
  async tick() {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      const runs = this.db.prepare(`SELECT * FROM loop_runs WHERE status IN ${ACTIVE}`).all();
      // 不让一个卡住的远端查询阻塞正常派发；同一任务最多一个在途查询。
      const checks = [];
      for (const run of runs) {
        if (run.loop_id.startsWith('builtin:memory:')) continue;
        if (this.checking.has(run.id)) continue;
        this.checking.add(run.id);
        checks.push(this.monitor(run).finally(() => this.checking.delete(run.id)));
      }
      const monitored = Promise.allSettled(checks);
      try { builds.monitor(this); } catch (e) { console.warn('[loop-builds]',e.message); }
      if (this.memoryDue && this.now() >= this.memoryDue) {
        this.memoryDue = this.now() + 30000;
        try { this.runMemory([],true); } catch (e) { console.warn('[memory]',e.message); }
      }
      for (const row of this.db.prepare(`SELECT id,next_run FROM loops WHERE archived=0 AND enabled=1 AND next_run<=?
        AND NOT EXISTS (SELECT 1 FROM loop_runs WHERE loop_id=loops.id AND status IN ${ACTIVE}) ORDER BY next_run LIMIT 20`).all(this.now())) {
        if (this.stopped) return;
        try { await this.run(row.id,{ automatic:true,due:row.next_run }); }
        catch (e) { if (e.status === 429) break; if (e.status !== 409) throw e; }
      }
      for (const inbox of events.pending(this.db)) {
        if (this.stopped) return;
        try { await this.run(inbox.loop_id,{automatic:true,inbox}); }
        catch (e) { if (e.status === 429) break; if (![404,409].includes(e.status)) throw e; }
      }
      return monitored.then(results => {
        if (!this.stopped && this.now()>=(this.watchDue || 0)) {
          this.watchDue=this.now()+30000;
          try { require('./guardian/loop-watch').check(this); }
          catch (e) { console.warn('[loop-watch]',e.message); }
        }
        for (const result of results) if (result.status === 'rejected') throw result.reason;
      });
    } finally { this.ticking = false; }
  }
  async cancel(id,expectedRun) {
    this.row(id);
    const run = this.db.prepare(`SELECT * FROM loop_runs WHERE loop_id=? AND status IN ${ACTIVE}`).get(id);
    if (expectedRun!==undefined && run?.id!==expectedRun) throw fail('这次执行已结束，请核对最新状态',409);
    if (!run) return this.get(id);
    if (!run.task_id) throw fail('任务正在派发，稍后可停止；暂停可阻止后续触发',409);
    await this.requestStop(run,run.stop_kind || 'user',true);
    return this.get(id);
  }
  start() { if (this.timer) return; this.stopped = false; this.timer = setInterval(() => this.tick().catch(e => console.warn('[loops]', e.message)), 2000); this.timer.unref?.(); this.tick().catch(e => console.warn('[loops]',e.message)); }
  stop() { this.stopped = true; this.programs.stop(); clearInterval(this.timer); this.timer = null; }
}
let service;
function getService() {
  if (!service) {
    const db = require('./local-stats').requireDb(path.join(os.homedir(), '.tokenbank'));
    service = new LoopService({ db, executor: require('./agent-executor'), resolveHarness: target => require('./agent-http').resolveHarness(require('./agent-executor'), target) });
    service.buildTargets = () => deadline(api('targets'),15000,'读取资源超时，请重试');
    service.memoryDue = Date.now() + 30000;
  }
  return service;
}
async function api(action, data = {}) {
  const s = getService();
  switch(action) {
    case 'board': return s.db.transaction(()=>{
      const asOf=Date.now();
      const board=scenes.board(s.db,true,asOf);
      board.builds=builds.list(s.db);
      try { board.inspection=require('./guardian/loop-watch').inspect(s,board.scenes); }
      catch { board.inspection=null; }
      return { ...board, asOf, timezone:Intl.DateTimeFormat().resolvedOptions().timeZone };
    })();
    case 'buildSave':
      if (data.plan?.steps?.length>1) throw fail('请逐条建设 Loop，现有联合草稿可分别复制',409);
      return builds.save(s,data);
    case 'buildGet': return builds.refresh(s,data.id);
    case 'buildTrial': return builds.trial(s,data);
    case 'buildAccept': return builds.accept(s,data);
    case 'buildPublish': return builds.publish(s,data);
    case 'buildCancel': return builds.cancel(s,data);
    case 'buildDiscard': return builds.discard(s,data);
    case 'threadMessages':
    case 'threadSay':
      return require('./guardian/convo').workspaceConversation(data,action==='threadSay');
    case 'workLog': return scenes.workLog(s.db,data);
    case 'handoffInspect': return handoffs.inspect(s,data);
    case 'handoffDecide': return handoffs.decide(s,data);
    case 'productCreate': return scenes.product(s,data);
    case 'sceneGroup': return scenes.group(s,data);
    case 'boardResults': return scenes.results(s.db,data);
    case 'scenePlan': return scenes.create(s,data);
    case 'sceneCreate': return scenes.create(s,data);
    case 'sceneJoin': return scenes.join(s,data);
    case 'sceneEdit': return scenes.edit(s,data);
    case 'objectiveSave': {
      const saved = objectives.save(s,data);
      // 有工作目录时把新的 Goal/Eval 写回 LOOP.md
      const row = s.row(data.id);
      const directory = loopPackage.packageDir(row.name) || String(row.working_dir || '').trim();
      if (directory) {
        const objective = s.db.prepare('SELECT business,technical,eval FROM loop_objectives WHERE loop_id=? ORDER BY version DESC LIMIT 1').get(row.id);
        try { loopPackage.writeLoopMarkdown(directory, loopPackage.canonicalMarkdown({
          name: row.name, prompt: row.prompt, target: row.target, trigger: json(row.trigger_json),
          skills: loopPackage.parseSkills(json(row.skills_json, [])),
        }, objective, directory)); } catch { /* 目录不可写时仍保留库里的定义 */ }
      }
      return saved;
    }
    case 'objectiveReview': return objectives.review(s,data);
    case 'sceneReview': return scenes.review(s,data);
    case 'factoryResources': {
      const targets = await deadline(api('targets'),10000,'读取智能体超时').catch(()=>null);
      return scenes.resources(s.db,targets?.agents,s.now());
    }
    case 'list': return { loops: s.list(), host: selfDeviceLabel(s.hostName), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone };
    case 'get': return s.get(data.id, { before: data.before });
    case 'save': return s.save(data);
    case 'pickPackage': {
      try {
        const { dialog, BrowserWindow } = require('electron');
        const win = BrowserWindow.getFocusedWindow();
        const directory = data.directory === true;
        const result = await dialog.showOpenDialog(win, {
          title: data.title || (directory ? '选择要扫描的目录' : '选择 LOOP.md 或 Loop 目录'),
          properties: directory ? ['openDirectory'] : ['openFile', 'openDirectory'],
          filters: directory ? undefined : [{ name: 'LOOP.md', extensions: ['md', 'markdown'] }],
        });
        if (result.canceled || !result.filePaths?.length) return { canceled: true };
        return { path: result.filePaths[0] };
      } catch (e) { throw fail(e.message || '无法打开文件选择框'); }
    }
    case 'readPackage': return loopPackage.readPackage(data.path);
    case 'installPackage': return loopPackage.installPackage(data.path, { name: data.name });
    case 'scanPackages': {
      const workingDirs = s.list().map(row => row.working_dir).filter(Boolean);
      const imported = new Set(workingDirs.map(dir => path.resolve(dir)));
      return { items: loopPackage.scanPackages({ roots: data.roots || [], workingDirs }).map(item => ({
        ...item, imported: imported.has(path.resolve(item.dir)) || !!loopPackage.packageDir(item.name),
      })) };
    }
    case 'readLoopSkill': {
      const row=s.row(data.id);
      return loopPackage.readSkill(loopPackage.packageDir(row.name)||row.working_dir,data.skill);
    }
    case 'copySkill':
    case 'registerSkill': {
      const row = s.row(data.id);
      if (s.db.prepare(`SELECT 1 FROM loop_runs WHERE loop_id=? AND status IN ${ACTIVE}`).get(row.id)) throw fail('请等待当前执行结束',409);
      const dir = loopPackage.packageDir(row.name) || String(row.working_dir || '').trim();
      return loopPackage.transferSkill({dir,skills:json(row.skills_json,[]),skill:data.skill,op:action});
    }
    case 'pickProgram': {
      const {dialog,BrowserWindow}=require('electron');
      const name=String(data.name||'').trim();
      const pick=await dialog.showOpenDialog(BrowserWindow.getFocusedWindow(),{
        title:'选择 Python 脚本 · '+name,buttonLabel:'复制为 run.py',
        properties:['openFile'],filters:[{name:'Python',extensions:['py']}],
      });
      if (pick.canceled || !pick.filePaths?.length) return {canceled:true};
      return program.attachPython(name,pick.filePaths[0]);
    }
    case 'programEntry': {
      const dir=loopPackage.packageDir(String(data.name||''));
      return {available:!!dir && !!fs.lstatSync(path.join(dir,program.TARGET),{throwIfNoEntry:false})?.isFile()};
    }
    case 'packageSkills': {
      const name=String(data.name||'').trim();
      if (!name) return [];
      return loopPackage.skillSummary(data.skills, loopPackage.packageDir(name), data.target);
    }
    case 'draftPackageFiles':
    case 'previewPackageFile': {
      const row=data.id ? s.row(data.id) : null;
      const name=String(row?.name || data.name || '').trim();
      const dir=(name && loopPackage.packageDir(name)) || String(row?.working_dir || '').trim();
      if (action==='previewPackageFile') return loopPackage.previewFile(dir,data.file);
      return {files:loopPackage.previewFiles(dir)};
    }
    case 'packageFiles': {
      const row = s.row(data.id);
      const dir = loopPackage.packageDir(row.name) || String(row.working_dir || '').trim();
      const skills = loopPackage.skillSummary(json(row.skills_json, []),dir,row.target);
      if (!dir || !fs.existsSync(dir)) return { dir: dir || '', skills, files: [], markdown: '' };
      const md = ['LOOP.md', 'loop.md'].map(name => path.join(dir, name)).find(file => fs.existsSync(file));
      return { dir, skills, files: loopPackage.previewFiles(dir), markdown: md && fs.lstatSync(md).isFile() ? fs.readFileSync(md, 'utf8') : '' };
    }
    case 'exportPackage': {
      // 下载完整 Loop 包：当前 LOOP.md + 包目录里的 scripts 等配套文件
      const row = s.row(data.id);
      const dir = loopPackage.packageDir(row.name) || String(row.working_dir || '').trim();
      const mdPath = dir && fs.existsSync(dir)
        ? ['LOOP.md', 'loop.md'].map(name => path.join(dir, name)).find(file => fs.existsSync(file))
        : '';
      const objective = s.db.prepare('SELECT business,technical,eval FROM loop_objectives WHERE loop_id=? ORDER BY version DESC LIMIT 1').get(row.id);
      const markdown = String(data.markdown || (mdPath ? fs.readFileSync(mdPath, 'utf8') : '') || loopPackage.canonicalMarkdown({
        name: row.name, prompt: row.prompt, target: row.target, trigger: json(row.trigger_json),
        skills: loopPackage.parseSkills(json(row.skills_json, [])),
      }, objective));
      const buf = loopPackage.buildPackageZip({
        name: row.name, markdown, skills: json(row.skills_json, []), dir: dir && fs.existsSync(dir) ? dir : '',
      });
      const fileName = loopPackage.safePackageName(row.name) + '.zip';
      if (data.path) {
        fs.writeFileSync(data.path, buf);
        return { ok: true, file: data.path, bytes: buf.length, name: fileName };
      }
      try {
        const { dialog, BrowserWindow, app } = require('electron');
        const win = BrowserWindow.getFocusedWindow();
        const result = await dialog.showSaveDialog(win, {
          title: data.title || '下载 Loop 包',
          defaultPath: path.join(app.getPath('downloads'), fileName),
          filters: [{ name: 'Loop 包', extensions: ['zip'] }],
        });
        if (result.canceled || !result.filePath) return { canceled: true };
        fs.writeFileSync(result.filePath, buf);
        return { ok: true, file: result.filePath, bytes: buf.length, name: fileName };
      } catch (e) { throw fail(e.message || '无法保存 Loop 包'); }
    }
    case 'task': {
      const run=s.db.prepare('SELECT task_id,status,summary,error FROM loop_runs WHERE id=? AND loop_id=?').get(data.runId,data.id);
      if (!run?.task_id) return null;
      if (program.isTask(run.task_id) && !['starting','running'].includes(run.status))
        return {status:run.status,result:{summary:run.summary},error:run.error};
      return s.executorFor(run.task_id).getTaskStatus(run.task_id);
    }
    case 'archive': return s.archive(data.id, !!data.archived);
    case 'remove': return s.remove(data.id);
    case 'pause': return s.pause(data.id, !!data.enabled);
    case 'preview': {
      let trigger;
      try { trigger = normalizeTrigger(data.trigger); }
      catch (e) { return { error: e.message, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }; }
      const prev = data.id ? s.row(data.id) : null;
      const next = prev && !prev.enabled ? null : prev?.trigger_json === JSON.stringify(trigger) ? prev.next_run : nextRun(trigger,s.now());
      return {next, timezone:Intl.DateTimeFormat().resolvedOptions().timeZone};
    }
    case 'retry':
      if (!data.runId) throw fail('请选择要重试的执行');
      return s.run(data.id,{retryOf:data.runId,controlKey:data.controlKey});
    case 'run': return s.run(data.id);
    case 'cancel': return s.cancel(data.id,data.runId);
    case 'intervene': return s.intervene(data);
    case 'feedback': return s.feedback(data.id,data.feedback,data.history_epoch);
    case 'acknowledge': return s.acknowledge(data.id);
    case 'eventInfo': return s.eventInfo(data.id);
    case 'targets': {
      const executor = require('./agent-executor');
      const locals = await executor.listAvailableAgents();
      const devices = require('./mesh/glue').devicesView().devices;
      const here = selfDeviceLabel();
      return { agents: [...locals.filter(a => a.installed !== false && !a.guardian).map(a => ({ id:a.id,name:a.name,device:here,community:String(a.id).startsWith('community:') })),
        ...devices.filter(d => !d.self).flatMap(d => [...(d.apps||[]),...(d.assistants||[]),...(d.externals||[])].map(a => { const label = meshDeviceLabel(d); return { id:`${a.id}@mine/${label}`,name:a.name||a.id,device:label,deviceId:d.device_id,offline:!d.online }; }))], routes: require('./agent-routes').list() };
    }
    default: throw fail('不支持的例程操作');
  }
}
module.exports = { deadline, summarize, collaborationHint, purgeLoopRuns, LoopService, normalizeTrigger, nextRun, getService, api, start: () => getService().start(), stop: () => service?.stop() };
