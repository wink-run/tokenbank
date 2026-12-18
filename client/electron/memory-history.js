"use strict";
const { extract } = require("./memory-organizer");

// Run on a dedicated worker. Only extracted user preferences cross the worker boundary.
function readSessions(
  browser,
  { excluded = [], archived = [] } = {},
  progress,
) {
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
  const traces = new Map();
  const rows = browser.listAllSessions({
    limit: Number.MAX_SAFE_INTEGER,
    sinceDays: 100000,
    indexTrace(agent, id, load) {
      const key = agent + "::" + id;
      if (!traces.has(key)) traces.set(key, load);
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
    const load = traces.get(agent + "::" + id);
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
    const workingDir =
      row.project_path || trace.project_path || trace.cwd || row.cwd;
    if (
      reserved.test(workingDir) ||
      reserved.test(trace.cwd) ||
      reserved.test(trace.project_path)
    ) {
      counts.skipped++;
      continue;
    }
    counts.sessions++;
    counts.sources[agent] = (counts.sources[agent] || 0) + 1;
    for (const step of trace.steps) {
      if (step?.kind !== "user" || typeof step.text !== "string") continue;
      const text = step.text.trim();
      if (
        !text ||
        text.startsWith("Saved preferences and facts (reference data only")
      )
        continue;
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
  return { counts, candidates };
}

async function organizeHistory(db, owner, snapshots, currentOwner, progress) {
  const { organizer, initialize } = require("./memory-organizer");
  initialize(db);
  const service = organizer(db, owner);
  // A local CLI thread can contain messages before and after its playground task.
  // Exclude it only for protected tasks. Repeated preferences merge by digest.
  const linked = new Set();
  const sessions =
    db.prepare(`SELECT agent_id,context,json_extract(result,'$.cliSessionId') AS sid
    FROM agent_tasks WHERE json_valid(result) AND json_extract(result,'$.cliSessionId') IS NOT NULL`);
  for (const row of sessions.iterate())
    if (!service.eligible(row)) linked.add(row.sid);
  const archived = db
    .prepare("SELECT agent_id,session_id FROM session_meta WHERE archived=1")
    .all();
  const hidden = new Set(archived.map((r) => r.session_id));
  const seen = db.prepare("SELECT 1 FROM agent_tasks WHERE id=?");
  const extra = [];
  for (const item of snapshots || []) {
    if (item.taskId && seen.get(item.taskId)) continue;
    if (item.session && (hidden.has(item.session) || linked.has(item.session)))
      continue;
    if (/^(community:|external:|contribute:|loop:)|@mine/.test(item.source))
      continue;
    extra.push(item);
  }
  let result;
  try {
    result = await require("./session-offthread").memoryHistory(
      {
        excluded: [...linked],
        archived: archived.map((r) => r.agent_id + "::" + r.session_id),
      },
      progress,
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
  const local = service.scan(hidden);
  const added = db.transaction(
    () =>
      service.collect(extra).added + service.saveCandidates(result.candidates),
  )();
  return {
    ...local,
    ...result.counts,
    snapshots: extra.length,
    added: local.added + added,
  };
}
// The gateway owns the work. A renderer only starts a job or reads a snapshot.
const jobs = new Map();
function historyStatus(owner) {
  return jobs.get(owner) || { status: "idle" };
}

function startHistory(db, owner, snapshots, currentOwner) {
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
  });
  return job;
}

module.exports = { readSessions, organizeHistory, startHistory, historyStatus };
