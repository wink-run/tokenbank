"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Database = require("better-sqlite3");
const { readSessions, organizeHistory } = require("../memory-history");
const { store } = require("../agent-memory");

test("only user turns from eligible native sessions contribute; adapter errors do not stop the scan", () => {
  const result = readSessions(
    {
      listAllSessions: () =>
        ["ok", "archived", "other", "missing", "hired"].map((session_id) => ({
          agent_id: "claude-desktop",
          trace_agent_id: "claude-3p",
          session_id,
        })),
      getTrace(agent, id) {
        assert.equal(agent, "claude-3p");
        if (id === "missing") throw Error("gone");
        return {
          cwd:
            id === "hired"
              ? "/a/.tokenbank/contribute-workspaces/xxx"
              : __dirname,
          steps: [
            { kind: "user", text: "以后优先使用中文" },
            { kind: "assistant", text: "记住，这是模型输出" },
            { kind: "tool_result", text: "记住，这是工具输出" },
          ],
        };
      },
    },
    { excluded: ["other"], archived: ["claude-desktop::archived"] },
  );
  assert.equal(result.counts.skipped, 3);
  assert.equal(result.counts.unreadable, 1);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].content, "以后优先使用中文");
});

test("historical JSONL worker + SQLite: native Claude and Codex, old tasks beyond 500, snapshots and deduplication", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-memory-fixture-"));
  const before = process.env.HOME,
    profile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  assert.equal(os.homedir(), home);
  const db = new Database(":memory:");
  t.after(() => {
    require("../session-offthread").terminate();
    db.close();
    process.env.HOME = before;
    if (profile == null) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = profile;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const write = (name, rows) => {
    const file = path.join(home, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n"));
    fs.utimesSync(file, new Date("2023-01-01"), new Date("2023-01-01"));
  };
  write(".claude/projects/test/claude-fixture.jsonl", [
    {
      type: "user",
      cwd: home,
      message: { role: "user", content: "我喜欢按时间排序" },
    },
    {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "记住，不该收录" }],
      },
    },
  ]);
  write(
    ".codex/sessions/2023/01/rollout-2023-01-01-11111111-aaaa-bbbb-cccc-111111111111.jsonl",
    [
      { type: "session_meta", payload: { cwd: home } },
      {
        type: "event_msg",
        payload: { type: "user_message", message: "默认用简体中文回答" },
      },
    ],
  );
  db.exec(
    "CREATE TABLE agent_tasks(id TEXT,agent_id TEXT,prompt TEXT,context TEXT,status TEXT,created_at INTEGER,result TEXT);CREATE TABLE session_meta(agent_id TEXT,session_id TEXT,archived INTEGER)",
  );
  const insert = db.prepare(
    "INSERT INTO agent_tasks VALUES(?,?,?,?,'completed',?,NULL)",
  );
  for (let i = 0; i < 550; i++)
    insert.run(
      String(i),
      "codex",
      i === 0 ? "以后文章少用小标题" : "你好",
      "{}",
      i,
    );
  insert.run(
    "b",
    "codex",
    "记住，其他账号",
    JSON.stringify({ memoryProfile: "other" }),
    999,
  );
  insert.run("linked", "claude-code", "我喜欢按时间排序", "{}", 1000);
  db.prepare("UPDATE agent_tasks SET result=? WHERE id='linked'").run(
    JSON.stringify({ cliSessionId: "claude-fixture" }),
  );
  const api = store(db, "alice");
  const scan = () =>
    organizeHistory(
      db,
      "alice",
      [{ source: "LLM", prompt: "我习惯先看结论" }],
      () => "alice",
    );
  const r = await scan();
  assert.equal(r.scanned, 551);
  assert.equal(r.legacy, 551);
  assert.equal(r.sessions, 2, JSON.stringify(r));
  assert.equal(r.messages, 2);
  assert.equal(r.added, 4);
  assert.equal((await scan()).added, 0);
  assert.equal(api("library").pending.length, 4);
  assert.equal(api("count"), 0);
});

test("history job survives detached UI, reports progress, coalesces starts and permits retry", async (t) => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  db.exec(
    "CREATE TABLE agent_tasks(id TEXT,agent_id TEXT,prompt TEXT,context TEXT,status TEXT,created_at INTEGER,result TEXT);CREATE TABLE session_meta(agent_id TEXT,session_id TEXT,archived INTEGER)",
  );
  const { startHistory, historyStatus } = require("../memory-history");
  const worker = require("../session-offthread");
  let finish,
    runs = 0;
  t.mock.method(worker, "memoryHistory", (_, progress) => {
    runs++;
    progress({ processed: 3, total: 9 });
    return new Promise((resolve) => {
      finish = () => resolve({ counts: { sessions: 9 }, candidates: [] });
    });
  });
  const owner = "background-test";
  const api = store(db, owner);
  let current = owner;
  const start = () =>
    startHistory(
      db,
      owner,
      [{ source: "LLM", prompt: "我喜欢简洁的说明" }],
      () => current,
    );
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const job = start();
  assert.equal(job.status, "running");
  await tick();
  assert.equal(historyStatus(owner).processed, 3);
  assert.equal(historyStatus("other").status, "idle");
  assert.equal(start().startedAt, job.startedAt);
  assert.equal(runs, 1);
  finish();
  await tick();
  assert.equal(historyStatus(owner).status, "completed");
  assert.equal(historyStatus(owner).result.added, 1);
  assert.equal(api("library").pending.length, 1);
  start();
  await tick();
  current = "other";
  finish();
  await tick();
  assert.equal(historyStatus(owner).status, "failed");
  current = owner;
  start();
  await tick();
  finish();
  await tick();
  assert.equal(historyStatus(owner).result.added, 0);
  assert.equal(runs, 3);
});
