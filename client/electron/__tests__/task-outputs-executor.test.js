'use strict';

// 执行器整条链路：调用方不在这台电脑前时，智能体写进 /tmp 的图交到结果里；本机窗口里的调用不受影响。
// 不起真的 CLI：_runAgentProcess 换成一个「智能体」，读提示词里的约定、往 /tmp 写图、回复里报本机路径。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const realTmp = fs.realpathSync(os.tmpdir());
const HOME = fs.mkdtempSync(path.join(realTmp, 'tb-exec-home-'));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

const executor = require('../agent-executor');

function memoryDb() {
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE agent_tasks (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, prompt TEXT NOT NULL, context TEXT,
      status TEXT NOT NULL, result TEXT, error TEXT, created_at INTEGER NOT NULL, started_at INTEGER, completed_at INTEGER);
  `);
  return db;
}

async function runOnce({ delivery, confined = false, link } = {}) {
  const db = memoryDb();
  const work = fs.mkdtempSync(path.join(HOME, 'ws-'));
  const paintDir = fs.mkdtempSync(path.join('/tmp', 'tb-paint-'));
  const saved = {
    getDb: executor._getDb, run: executor._runAgentProcess, launch: executor._resolveLaunchSpec, cost: executor._recordCost,
  };
  const seen = {};
  executor._getDb = () => db;
  executor._resolveLaunchSpec = () => ({ executable: 'fake-agent', argPrefix: [] });
  executor._recordCost = async () => {};
  executor._runAgentProcess = async (_taskId, _agentId, _exe, args, opts) => {
    seen.prompt = args[args.length - 1];
    seen.outputDir = opts.outputDir;
    const png = path.join(paintDir, 'painting.png');
    fs.writeFileSync(png, Buffer.from('png'));
    return { success: true, summary: `画好了：\`${png}\``, output: '', files: [] };
  };
  let linker;
  if (link) {
    linker = require('../cloud-files');
    saved.linkFile = linker.linkFile;
    linker.linkFile = link;
  }
  const taskId = `t-${Math.random().toString(36).slice(2)}`;
  db.prepare("INSERT INTO agent_tasks (id, agent_id, prompt, context, status, created_at) VALUES (?, 'codex', 'p', '{}', 'pending', ?)")
    .run(taskId, Date.now());
  try {
    await executor._executeAsync(taskId, 'codex', '画一幅水墨画', {
      workingDir: work,
      ...(delivery ? { delivery } : {}),
      ...(confined ? { clientId: 'contribute' } : {}),
    });
    const row = db.prepare('SELECT status, result FROM agent_tasks WHERE id = ?').get(taskId);
    return { row, result: JSON.parse(row.result || '{}'), seen, work };
  } finally {
    executor._getDb = saved.getDb;
    executor._runAgentProcess = saved.run;
    executor._resolveLaunchSpec = saved.launch;
    executor._recordCost = saved.cost;
    if (linker) linker.linkFile = saved.linkFile;
    db.close();
  }
}

test('phone / web caller: the /tmp image is copied out and the reply points at it', async () => {
  const { row, result, seen } = await runOnce({ delivery: 'backend' });
  assert.equal(row.status, 'completed');
  assert.match(seen.prompt, /TB_OUTPUT_DIR/);
  assert.equal(result.artifacts.length, 1);
  const art = result.artifacts[0];
  assert.equal(art.name, 'painting.png');
  assert.ok(art.path.startsWith(path.join(HOME, '.tokenbank', 'outputs')));
  assert.ok(fs.existsSync(art.path));
  assert.ok(result.summary.includes(art.path));
  assert.ok(!/\/tmp\/tb-paint-/.test(result.summary));
});

test('desktop window caller: no hint, nothing collected', async () => {
  const { result, seen } = await runOnce({});
  assert.doesNotMatch(seen.prompt, /TB_OUTPUT_DIR/);
  assert.equal(seen.outputDir, '');
  assert.equal(result.artifacts, undefined);
  assert.match(result.summary, /\/tmp\/tb-paint-/);
});

test('API caller on another machine: artifacts carry a cloud link and the reply uses it', async () => {
  const { result } = await runOnce({
    delivery: 'relay',
    link: async (f) => ({ url: `https://cdn.example/x/${f.name}` }),
  });
  assert.equal(result.artifacts[0].url, 'https://cdn.example/x/painting.png');
  assert.ok(result.summary.includes('https://cdn.example/x/painting.png'));
});

test('rental task: output dir is inside the working dir, collection is left to the worker', async () => {
  const { result, seen, work } = await runOnce({ confined: true });
  assert.equal(seen.outputDir, path.join(work, 'outputs'));
  assert.match(seen.prompt, /用文件名指代成品/);
  assert.equal(result.artifacts, undefined);
});
