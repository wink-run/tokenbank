'use strict';
const { hash, organizer } = require('./memory-organizer');
const { randomUUID } = require('crypto');
const fs = require('fs');

function directory(dir) {
  if (!dir) return '';
  try {
    return fs.realpathSync(dir);
  } catch {
    return null;
  }
}

function terms(text) {
  const words = new Set();
  for (const [word] of text
    .normalize('NFKC')
    .toLowerCase()
    .matchAll(/[\p{Script=Han}]+|[a-z0-9]+/gu)) {
    if (/^[a-z0-9]/.test(word) || word.length === 1) words.add(word);
    else for (let i = 1; i < word.length; i++) words.add(word.slice(i - 1, i + 1));
  }
  return [...words];
}

function turns(steps) {
  return (steps || []).flatMap(({ kind, text, label }, seq) => {
    if (
      !['user', 'assistant'].includes(kind) ||
      typeof text !== 'string' ||
      !text.trim() ||
      /reasoning|thinking|思考/i.test(label) ||
      /Saved preferences and facts|password|secret|token\s*[:=：]|api[_ -]?key|密码|密钥|验证码|身份证|sk-[\w-]{12}|tbk_|bearer\s|PRIVATE KEY/i.test(
        text,
      )
    )
      return [];
    return [{ seq, kind, text: text.slice(0, 12000), digest: hash(kind + text) }];
  });
}
function taskTurns(row) {
  let summary = row.summary;
  if (row.result) {
    try {
      summary = JSON.parse(row.result)?.summary?.slice(0, 12000);
    } catch {}
  }
  return turns([
    { kind: 'user', text: row.prompt },
    { kind: 'assistant', text: summary },
  ]);
}
function postings(rows) {
  return rows.map(({ seq, digest, text }) => ({ seq, digest, words: terms(text).join(' ') }));
}

function init(db) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS history_sources(id INTEGER PRIMARY KEY, owner TEXT, key TEXT, agent TEXT, sid TEXT, dir TEXT, stamp TEXT, UNIQUE(owner,key));' +
      'CREATE TABLE IF NOT EXISTS memory_reviewed(owner TEXT, digest TEXT, PRIMARY KEY(owner,digest));' +
    'CREATE TABLE IF NOT EXISTS history_hits(id INTEGER PRIMARY KEY, ref TEXT UNIQUE, source INTEGER, seq INTEGER, digest TEXT);' +
      'CREATE INDEX IF NOT EXISTS history_by_source ON history_hits(source);' +
      "CREATE VIRTUAL TABLE IF NOT EXISTS history_fts USING fts5(words,content='',contentless_delete=1,detail=none)",
  );
}

// Revisit unchanged text once after extraction rules change, retaining valid FTS references.
const extractionVersion = 'v4:';
function begin(db, owner) {
  init(db);
  const old = new Map(
    db
      .prepare('SELECT id,key,stamp FROM history_sources WHERE owner=?')
      .all(owner)
      .map((r) => [r.key, r]),
  );
  function current(row) {
    return row?.stamp?.startsWith(extractionVersion) ? row.stamp.slice(extractionVersion.length) : null;
  }
  const stamps = Object.fromEntries(
    [...old].filter(([k]) => !k.startsWith('task:')).map(([k, r]) => [k, current(r)]),
  );
  const changed = [];
  const hit = db.prepare('INSERT INTO history_hits(ref,source,seq,digest) VALUES(?,?,?,?)');
  const add = db.prepare('INSERT INTO history_fts(rowid,words) VALUES(?,?)');
  const remove = db.prepare(
    'DELETE FROM history_fts WHERE rowid IN (SELECT id FROM history_hits WHERE source=?)',
  );
  const clear = db.prepare('DELETE FROM history_hits WHERE source=?');
  const del = db.prepare('DELETE FROM history_sources WHERE id=?');
  const insert = db.prepare('INSERT INTO history_sources(owner,key,agent,sid,dir) VALUES(?,?,?,?,?)');
  function erase(id) {
    remove.run(id);
    clear.run(id);
    del.run(id);
  }
  // Commit fingerprints only after suggestion processing succeeds. Interrupted work is retried.
  function replace({ key, agent, sid, dir, stamp, rows }) {
    const previous = old.get(key);
    if (stamp && previous?.stamp === stamp) {
      changed.push([stamp, previous.id]);
      old.delete(key);
      return;
    }
    if (previous) erase(previous.id);
    old.delete(key);
    const id = insert.run(owner, key, agent, sid, directory(dir) ?? dir).lastInsertRowid;
    for (const { seq, digest, words } of rows) {
      if (words) add.run(hit.run(randomUUID(), id, seq, digest).lastInsertRowid, words);
    }
    changed.push([stamp, id]);
  }
  const write = db.transaction(replace);
  function task(row, ctx) {
    const key = 'task:' + row.id;
    const stamp = hash(JSON.stringify([row.prompt, row.summary, row.context, row.created_at]));
    if (current(old.get(key)) === stamp) {
      old.delete(key);
      return false;
    }
    replace({
      key,
      agent: row.agent_id,
      sid: row.id,
      dir: ctx.workingDir,
      stamp,
      rows: postings(taskTurns(row)),
    });
    return true;
  }
  function finish(unchanged, failed, review) {
    for (const key of unchanged || []) old.delete(key);
    const mark = db.prepare('UPDATE history_sources SET stamp=? WHERE id=? AND owner=?');
    for (const [stamp, id] of changed) mark.run(stamp ? extractionVersion + stamp : null, id, owner);
    if (review) {
      const record = db.prepare('INSERT OR IGNORE INTO memory_reviewed VALUES(?,?)');
      for (const item of review.reviewed) record.run(owner,item.digest);
      // Revisit unfinished sources without rebuilding the FTS index.
      const retry = db.prepare(`UPDATE history_sources SET stamp=substr(stamp,${extractionVersion.length + 1}) WHERE owner=? AND key=? AND stamp LIKE ?`);
      for (const key of new Set(review.deferred.map(item => item.key))) {
        if (key) retry.run(owner,key,extractionVersion + '%');
      }
    }
    for (const [key, { id }] of old) if (!failed || key.startsWith('task:')) erase(id);
  }
  return { stamps, write, task, finish };
}

async function query({ db, owner, project, config }, args, read) {
  init(db);
  const dir = directory(project);
  const { limit = 5, radius = 1 } = args;
  const words = typeof args.query === 'string' && args.query.length <= 300 ? terms(args.query) : [];
  if (
    dir === null ||
    (read ? typeof args.ref !== 'string' : !words.length) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 10 ||
    !Number.isInteger(radius) ||
    radius < 0 ||
    radius > 3
  )
    throw Error('请检查历史查询参数');
  const scope = [];
  if (config.project && dir) scope.push(dir);
  if (config.personal) scope.push('');
  if (!scope.length) throw Error('历史范围不可用');
  const sql =
    'SELECT s.*,h.ref,h.seq,h.digest FROM history_hits h JOIN history_sources s ON s.id=h.source AND s.dir IN (' +
    scope.map(() => '?').join(',') +
    ') ' +
    (read
      ? 'WHERE s.owner=? AND h.ref=?'
      : 'JOIN history_fts f ON f.rowid=h.id WHERE s.owner=? AND history_fts MATCH ? ORDER BY rank LIMIT 100');
  const rows = db.prepare(sql).all(
    ...scope,
    owner,
    read
      ? args.ref
      : words
          .slice(0, 16)
          .map((w) => '"' + w + '"')
          .join(' AND '),
  );
  const cache = new Map(),
    items = [];
  const service = organizer(db, owner);
  const archived = db.prepare('SELECT 1 FROM session_meta WHERE archived=1 AND session_id=?');
  const linked = db.prepare(
    "SELECT agent_id,context FROM agent_tasks WHERE json_valid(result) AND json_extract(result,'$.cliSessionId')=?",
  );
  for (const r of rows) {
    if (r.dir ? !config.project || !dir || directory(r.dir) !== dir : !config.personal) continue;
    if (!cache.has(r.id)) {
      if (cache.size >= 10) break;
      let messages;
      if (r.key.startsWith('task:')) {
        const row = db
          .prepare(
            "SELECT *, CASE WHEN json_valid(result) THEN json_extract(result,'$.cliSessionId') END sid FROM agent_tasks WHERE id=?",
          )
          .get(r.sid);
        const ctx = row && service.eligible(row);
        if (!ctx || directory(ctx.workingDir) !== r.dir || (row.sid && archived.get(row.sid))) continue;
        messages = taskTurns({ ...row, prompt: row.prompt?.slice(0, 3001) });
      } else {
        if (archived.get(r.sid) || linked.all(r.sid).some((x) => !service.eligible(x))) continue;
        const trace = await require('./session-offthread')
          .historyTrace({ agent: r.agent, id: r.sid })
          .catch(() => null);
        if (!trace || directory(trace.dir) !== r.dir || archived.get(r.sid)) continue;
        messages = trace.messages;
      }
      cache.set(r.id, messages);
    }
    const messages = cache.get(r.id);
    const i = messages.findIndex((m) => m.seq === r.seq && m.digest === r.digest);
    if (i < 0) continue;
    if (read) {
      const indexed = db.prepare('SELECT 1 FROM history_hits WHERE source=? AND seq=? AND digest=?');
      const context = messages
        .slice(Math.max(0, i - radius), i + radius + 1)
        .filter((m) => indexed.get(r.id, m.seq, m.digest))
        .map((m) => ({ role: m.kind, text: m.text.slice(0, 2000) }));
      return { source: r.agent, messages: context };
    }
    const m = messages[i];
    const offset = Math.max(0, m.text.toLowerCase().indexOf(words[0]) - 60);
    items.push({ ref: r.ref, source: r.agent, role: m.kind, text: m.text.slice(offset, offset + 200) });
    if (items.length >= limit) break;
  }
  if (read) throw Error('原对话已变化或不可用，请重新搜索');
  return { items };
}
module.exports = { begin, turns, postings, query };
