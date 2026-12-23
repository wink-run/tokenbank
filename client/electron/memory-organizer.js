'use strict';
const { editIntent, revise } = require('./memory-correction');
const { createHash } = require('crypto');
const { realpathSync, statSync } = require('fs');
const { isAbsolute } = require('path');

const hash = (value) => createHash('sha256').update(value).digest('hex');
function keyOf(row) {
  const text = row.content
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:以后|今后|往后)[, ]*/, '')
    .replace(/[。.!！]+$/, '');
  return hash(JSON.stringify([row.scope, row.target || '', text]));
}

// A habit can be expressed after the activity it describes. Keep adjacent
// constraints with that activity so they do not become global preferences.
const explicit = /^(?:请)?(?:帮我)?(?:记住|牢记|remember\b)[，,：:\s]*/i;
function statements(prompt) {
  const parts = [];
  let habit = false;
  for (const raw of prompt.split(/[\n；;。]+/)) {
    const text = raw.trim();
    if (!text) continue;
    const safe = !temporary.test(text) && !/^(?:本项目|项目约定|这个项目|本仓库)/.test(text);
    if (habit && safe && /^(?:尽量|不要使用|少用|避免|字数|篇幅|开头|结尾|语气|格式|长度|风格|控制在)/.test(text)
        && parts.at(-1).length + text.length < 300) {
      parts[parts.length - 1] += '。' + text;
      continue;
    }
    habit = safe && personalHabit.test(text.replace(explicit, ''));
    parts.push(text);
  }
  return parts;
}
const personalHabit = /^(?:我(?:平时|通常|一般|一直|一贯|日常|习惯|喜欢|偏好)|我[^。！？?]{1,60}?[，,](?:我)?(?:更|比较)?(?:喜欢|习惯|偏好|通常|一般会))/;
const temporary = /[?？]|(?:这次|本次|仅此|暂时|这篇|这一篇|本篇|这回|仅限今天|只限本次|不要记住|别记住|不要保存|别保存|忘掉|just this time|do not remember)/i;

// Extract user statements locally. Never parse model responses or tool output.
function extract(prompt, workingDir) {
  if (
    typeof prompt !== 'string' ||
    prompt.length > 3000 ||
    /(?:不要记住|别记住|不要保存|别保存|do not remember|don't remember)/i.test(prompt) ||
    /[`]|<\/?\w|password|secret|bearer\s|PRIVATE KEY|token\s*[:=：]|api[_ -]?key|密码|密钥|验证码|身份证|sk-[\w-]{12}|tbk_/i.test(
      prompt,
    )
  )
    return [];
  const rows = [];
  for (let content of statements(prompt)) {
    content = content.replace(/^\s*(?:[-*•]|\d+[.)、])?\s*/, '').trim();
    if (
      content.length < 4 ||
      content.length > 300 ||
      temporary.test(content)
    )
      continue;
    const requested = explicit.test(content);
    content = content.replace(explicit, '').trim();
    const project =
      /(?:本项目|这个项目|当前项目|此项目|本仓库|项目中|项目约定|this (?:repo|project)\b|(?:网关|管理|服务|API).{0,10}端口|端口.{0,10}\d{2,5})/i.test(
        content,
      );
    if (
      content.length < 3 ||
      (!project &&
        !requested &&
        !personalHabit.test(content) &&
        !/^(?:以后|今后|默认|始终|每次|请始终|我(?:更|比较)?(?:喜欢|习惯|偏好|希望以后)|我的(?:偏好|习惯)|写文章时|回答时|请优先|(?:写文章|回答问题|修改代码|提交代码|生成图片|做设计)(?:尽量|不要|少用|优先|一律|必须|请)|i (?:prefer|always|like)\b|always\b|from now on\b)/i.test(
          content,
        ))
    )
      continue;
    let target = '';
    if (project) {
      if (!workingDir || !isAbsolute(workingDir)) continue;
      try {
        target = realpathSync(workingDir);
        if (!statSync(target).isDirectory()) continue;
      } catch {
        continue;
      }
    }
    rows.push({ scope: project ? 'project' : 'personal', target, content });
    if (rows.length >= 6) break;
  }
  return rows;
}

function initialize(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_suggestions (
      owner TEXT NOT NULL, digest TEXT NOT NULL, body TEXT, updated INTEGER NOT NULL,
      PRIMARY KEY(owner,digest)
    );
    CREATE TABLE IF NOT EXISTS memory_organizer (
      owner TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0
    );
  `);
}
function organizer(db, owner) {
  const enabled = () =>
    db.prepare('SELECT enabled FROM memory_organizer WHERE owner=?').get(owner)?.enabled !== 0;
  function suppress(row) {
    if (!row) return;
    // Keep only a fingerprint after edit, rejection or deletion.
    db.prepare('INSERT OR REPLACE INTO memory_suggestions VALUES(?,?,NULL,?)').run(
      owner,
      keyOf(row),
      Date.now(),
    );
  }
  function fresh(items) {
    if (!items.length) return [];
    const seen = new Set(
      db
        .prepare('SELECT digest FROM memory_suggestions WHERE owner=?')
        .all(owner)
        .map((r) => r.digest),
    );
    for (const row of db
      .prepare('SELECT scope,target,content FROM agent_memories WHERE owner=?')
      .iterate(owner))
      seen.add(keyOf(row));
    return items
      .sort((a, b) => (b.origin || 0) - (a.origin || 0))
      .filter((item) => {
        const key = keyOf(item);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  }
  function saveCandidates(items) {
    if (!items.length) return 0;
    const insert = db.prepare('INSERT OR IGNORE INTO memory_suggestions VALUES(?,?,?,?)');
    const known = new Set(
      db.prepare('SELECT scope,target,content FROM agent_memories WHERE owner=?').all(owner).map(keyOf),
    );
    let added = 0;
    for (const item of items) {
      const digest = keyOf(item);
      if (!known.has(digest)) added += insert.run(owner, digest, JSON.stringify(item), Date.now()).changes;
    }
    return added;
  }
  function candidates(tasks) {
    return tasks.flatMap((task) =>
      extract(task.prompt, task.workingDir).map((row) => ({
        ...row,
        source: task.source,
        review: task.review?.digest,
        origin: task.created_at,
      })),
    );
  }
  const profile = hash(owner);
  function eligible(row) {
    let ctx;
    try {
      ctx = JSON.parse(row.context || '{}');
    } catch {
      return false;
    }
    if (
      !ctx ||
      ctx.clientId ||
      ctx.parentTaskId ||
      ctx.meshFrom ||
      ctx.callContext ||
      ctx.loopId ||
      ctx.httpIdempotency ||
      (ctx.memoryProfile && ctx.memoryProfile !== profile) ||
      /^(community:|external:|contribute:|loop:)|@mine/.test(row.agent_id) ||
      /^(contribute:|loop:|inbound:)/.test(ctx.sessionKey)
    )
      return false;
    return ctx;
  }
  // Session instance IDs can change between turns. The CLI thread ID survives a resume.
  function correction(task, previous) {
    const edit = editIntent(task.prompt);
    if (!edit || !(task.sid || task.instance) || !task.agent) return null;
    if (!previous) {
      const thread = task.sid
        ? "json_valid(result) AND json_extract(result,'$.cliSessionId')=?"
        : "json_valid(context) AND json_extract(context,'$.sessionInstanceId')=?";
      const history = db.prepare('SELECT agent_id,context,prompt,created_at FROM agent_tasks ' +
        'WHERE agent_id=? AND created_at<? AND ' + thread + ' ORDER BY created_at DESC LIMIT 8')
        .all(task.agent, task.created_at, task.sid || task.instance);
      for (const row of history.reverse()) {
        const prior = previous && eligible(row) && correction({ ...task, prompt: row.prompt, created_at: row.created_at }, previous);
        previous = prior ? { ...row, revised: [prior] } : row;
      }
    }
    if (!previous || previous.created_at > task.created_at) return null;
    const ctx = eligible(previous);
    if (!ctx || ctx.workingDir !== task.workingDir || (ctx.agentRouteId || null) !== (task.agentRouteId || null)) return null;
    return revise(previous.revised || extract(previous.prompt, ctx.workingDir), edit, task.created_at);
  }
  function scan(hidden = new Set(), index, review) {
    const sid = db
      .prepare('PRAGMA table_info(agent_tasks)')
      .all()
      .some((r) => r.name === 'result')
      ? "CASE WHEN json_valid(result) THEN json_extract(result,'$.cliSessionId') END"
      : 'NULL';
    const rows =
      db.prepare(`SELECT rowid AS cursor,${index ? "id,CASE WHEN json_valid(result) THEN substr(json_extract(result,'$.summary'),1,12000) END summary," : ''} substr(prompt,1,3001) AS prompt,context,agent_id,created_at,${sid} AS sid
      FROM agent_tasks WHERE rowid>? AND status IN ('completed','cancelled','failed') ORDER BY rowid LIMIT 128`);
    const tasks = [], edits = [], messages = [], threads = new Map();
    let legacy = 0;
    function* batches() {
      let cursor = 0;
      while (true) {
        const page = rows.all(cursor);
        if (!page.length) return;
        cursor = page[page.length - 1].cursor;
        yield* page;
      }
    }
    for (const row of batches()) {
      const ctx = eligible(row);
      let edit;
      const instance = ctx?.sessionInstanceId;
      if ((row.sid || instance) && !hidden.has(row.sid)) {
        const key = JSON.stringify([row.agent_id, row.sid, row.sid ? null : instance]);
        if (ctx && threads.has(key)) {
          edit = correction({
            agent: row.agent_id, prompt: row.prompt, sid: row.sid, instance, created_at: row.created_at,
            workingDir: ctx.workingDir, agentRouteId: ctx.agentRouteId,
          }, threads.get(key));
          if (edit) edits.push(edit);
        }
        threads.set(key, edit ? { ...row, revised: [edit] } : row);
      }
      if (!ctx || hidden.has(row.sid)) continue;
      if (!ctx.memoryProfile) legacy++;
      if (index && !index.task(row, ctx)) continue;
      if (edit) continue;
      const message = review?.(row.prompt, ctx.agentRouteId || row.agent_id, ctx.workingDir,
        row.sid || instance, row.created_at, 'task:' + row.id);
      if (message) messages.push(message);
      tasks.push({
        review: message,
        prompt: row.prompt,
        workingDir: ctx.workingDir,
        source: ctx.agentRouteId || row.agent_id,
        created_at: row.created_at,
      });
    }
    return { scanned: tasks.length, candidates: candidates(tasks), messages, edits, legacy };
  }
  function pending() {
    return db
      .prepare(
        'SELECT digest,body,updated FROM memory_suggestions WHERE owner=? AND body IS NOT NULL ORDER BY updated DESC',
      )
      .all(owner)
      .map(({ digest, body, updated }) => ({ ...JSON.parse(body), digest, updated }));
  }
  function resolve(digests, save) {
    const keys = new Set(digests);
    return db.transaction(() => {
      let count = 0;
      for (const row of pending().sort((a, b) => (a.origin || a.updated) - (b.origin || b.updated))) {
        if (!keys.has(row.digest)) continue;
        if (save) save(row);
        suppress(row);
        count++;
      }
      return count;
    })();
  }
  return { fresh, candidates, correction, enabled, eligible, scan, saveCandidates, suppress, pending, resolve };
}
module.exports = { initialize, organizer, extract, hash, keyOf };
