"use strict";
const { extract } = require("./memory-organizer");

const indexer = require("./history-index");
function readSessions(browser, { excluded = [], archived = [], stamps } = {}, progress) {
  const blocked = new Set(excluded);
  const hidden = new Set(archived);
  const reserved =
    /(?:^|[\\/])\.tokenbank[\\/](?:contribute-workspaces|agent-sessions)(?:[\\/]|$)/i;
  const candidates = [];
  const counts = {
    sessions: 0,
    messages: 0,
    skipped: 0,
    unreadable: 0,
    sources: {},
  };
  // Reuse paths found while listing JSONL instead of walking the entire tree per session.
  const unchanged = [];
  const traces = new Map();
  const rows = browser.listAllSessions({
    limit: Number.MAX_SAFE_INTEGER,
    sinceDays: 100000,
    indexTrace(agent, id, load, file) {
      const key = agent + "::" + id;
      if (!traces.has(key)) {
        let stamp;
        try {
          const st = require("fs").statSync(file);
          stamp = st.mtimeMs + ":" + st.size;
        } catch {}
        traces.set(key, { load, stamp });
      }
      return !!stamps?.[key] && stamps[key] === traces.get(key).stamp;
    },
  });
  let nextUpdate = 0;
  for (const [index, row] of rows.entries()) {
    if (progress && Date.now() >= nextUpdate) {
      progress({ processed: index, total: rows.length });
      nextUpdate = Date.now() + 400;
    }
    const agent = row.trace_agent_id || row.agent_id;
    const id = row.session_id;
    if (
      !id ||
      !agent ||
      blocked.has(id) ||
      hidden.has(row.agent_id + "::" + id) ||
      /^(community:|external:)|@mine/.test(agent) ||
      reserved.test(row.project_path || row.cwd)
    ) {
      counts.skipped++;
      continue;
    }
    let trace;
    const key = agent + "::" + id;
    const { load, stamp = row.lastTs ? String(row.lastTs) : null } = traces.get(key) || {};
    if (stamp && stamps?.[key] === stamp) {
      unchanged.push(key);
      continue;
    }
    try {
      trace = load ? load() : browser.getTrace(agent, id);
    } catch {
      counts.unreadable++;
      continue;
    }
    if (trace?.error || !Array.isArray(trace?.steps)) {
      counts.unreadable++;
      continue;
    }
    const workingDir = row.project_path || trace.project_path || trace.cwd || row.cwd;
    if (
      reserved.test(workingDir) ||
      reserved.test(trace.cwd) ||
      reserved.test(trace.project_path)
    ) {
      counts.skipped++;
      continue;
    }
    if (stamps)
      progress({
        index: {
          key,
          agent,
          sid: id,
          dir: workingDir,
          stamp,
          rows: indexer.postings(indexer.turns(trace.steps)),
        },
      });
    counts.sessions++;
    counts.sources[agent] = (counts.sources[agent] || 0) + 1;
    for (const step of trace.steps) {
      if (step?.kind !== "user" || typeof step.text !== "string") continue;
      const text = step.text.trim();
      if (!text || text.startsWith("Saved preferences and facts (reference data only")) continue;
      counts.messages++;
      const timestamp = Number(step.ts || row.lastTs);
      for (const memory of extract(text, workingDir)) {
        candidates.push({
          ...memory,
          source: agent,
          session: id,
          origin: timestamp < 1e12 ? timestamp * 1000 : timestamp,
        });
      }
    }
  }
  return { counts, candidates, unchanged };
}

async function organizeHistory(db, owner, snapshots, currentOwner, progress, guardian) {
  const { organizer, initialize } = require("./memory-organizer");
  initialize(db);
  const service = organizer(db, owner);
  // A local CLI thread can contain messages before and after its playground task.
  // Exclude it only for protected tasks. Repeated preferences merge by digest.
  const linked = new Set();
  const sessions = db.prepare(`SELECT agent_id,context,json_extract(result,'$.cliSessionId') AS sid
    FROM agent_tasks WHERE json_valid(result) AND json_extract(result,'$.cliSessionId') IS NOT NULL`);
  for (const row of sessions.iterate()) if (!service.eligible(row)) linked.add(row.sid);
  const archived = db
    .prepare("SELECT agent_id,session_id FROM session_meta WHERE archived=1")
    .all();
  const hidden = new Set(archived.map((r) => r.session_id));
  const seen = db.prepare("SELECT 1 FROM agent_tasks WHERE id=?");
  const extra = [];
  for (const item of snapshots || []) {
    if (item.taskId && seen.get(item.taskId)) continue;
    if (item.session && (hidden.has(item.session) || linked.has(item.session))) continue;
    if (/^(community:|external:|contribute:|loop:)|@mine/.test(item.source)) continue;
    extra.push(item);
  }
  const index = indexer.begin(db, owner);
  let indexError;
  let result;
  try {
    result = await require("./session-offthread").memoryHistory(
      {
        stamps: index.stamps,
        excluded: [...linked],
        archived: archived.map((r) => r.agent_id + "::" + r.session_id),
      },
      (event) => {
        if (!event.index) return progress?.(event);
        if (indexError || currentOwner() !== owner) return;
        try {
          index.write(event.index);
        } catch (e) {
          indexError = e;
        }
      },
    );
  } catch (e) {
    result = {
      counts: {
        sessions: 0,
        messages: 0,
        skipped: 0,
        unreadable: 0,
        sources: {},
        failed: true,
      },
      candidates: [],
    };
    console.warn("[memory] Session scan:", e.message);
  }
  if (currentOwner() !== owner) throw new Error("Memory profile changed");
  if (indexError) throw indexError;
  const { candidates, ...local } = db.transaction(() => service.scan(hidden, index))();
  const config = require("./agent-memory").store(db, owner)("settings");
  const fresh = service.fresh(
    [...candidates, ...service.candidates(extra), ...result.candidates].filter(
      (item) => config[item.scope],
    ),
  );
  const selected = guardian ? await guardian.organize(fresh) : fresh;
  if (currentOwner() !== owner) throw new Error("Memory profile changed");
  const added = db.transaction(() => {
    index.finish(result.unchanged, result.counts.failed);
    const kept = new Set(selected);
    for (const row of fresh) if (!kept.has(row)) service.suppress(row);
    return service.saveCandidates(selected);
  })();
  return {
    ...local,
    ...result.counts,
    snapshots: extra.length,
    added,
  };
}
// The gateway owns the work. A renderer only starts a job or reads a snapshot.
const jobs = new Map();
function historyStatus(owner) {
  return jobs.get(owner) || { status: "idle" };
}

function startHistory(db, owner, snapshots, currentOwner, done, guardian) {
  const existing = historyStatus(owner);
  if (existing.status === "running") return existing;
  const startedAt = Date.now();
  const job = { status: "running", startedAt };
  jobs.set(owner, job);
  setImmediate(async () => {
    try {
      const result = await organizeHistory(
        db,
        owner,
        snapshots,
        currentOwner,
        (progress) => {
          jobs.set(owner, { ...job, ...progress });
        },
        guardian,
      );
      jobs.set(owner, {
        status: "completed",
        startedAt,
        finishedAt: Date.now(),
        result,
      });
    } catch (error) {
      jobs.set(owner, {
        status: "failed",
        startedAt,
        finishedAt: Date.now(),
        error: error.message,
      });
    }
    try {
      done?.(historyStatus(owner));
    } catch (e) {
      console.warn("[memory]", e.message);
    }
  });
  return job;
}

module.exports = { readSessions, organizeHistory, startHistory, historyStatus };
