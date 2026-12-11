'use strict';

// 外部智能体交回的文件：拉到本机后要有和跨设备一样的 artifacts。
// 公网取结果时签成可下载地址，正文里不再留本机路径；设备通道仍给路径。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const realTmp = fs.realpathSync(os.tmpdir());
const HOME = fs.mkdtempSync(path.join(realTmp, 'tb-ext-art-'));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

const localStats = require('../local-stats');
assert.ok(localStats.init(path.join(HOME, '.tokenbank'), { force: true }));
const executor = require('../agent-executor');
const extFiles = require('../external-files');
const agentHttp = require('../agent-http');

test('external task files become artifacts; public fetch signs them, device channel keeps the path', async () => {
  const taskId = 'ext-art-1';
  const db = executor._getDb();
  const now = Date.now();
  db.prepare(`
    INSERT INTO agent_tasks (id, agent_id, prompt, context, status, created_at, started_at)
    VALUES (?, 'ext:demo', '画一张', '{}', 'running', ?, ?)
  `).run(taskId, now, now);

  let localPath = '';
  const savedPull = extFiles.pullUrl;
  extFiles.pullUrl = async (entry, dest) => {
    fs.mkdirSync(dest, { recursive: true });
    localPath = path.join(dest, entry.name);
    fs.writeFileSync(localPath, 'png');
    return { path: localPath, size: 3 };
  };
  try {
    await executor._finishExternalTask(taskId, {
      ok: true,
      output: '图好了，见产出文件。',
      files: [{ name: 'poster.png', size: 3, url: 'https://example.com/poster.png' }],
    });
  } finally {
    extFiles.pullUrl = savedPull;
  }

  const task = await executor.getTaskStatus(taskId);
  assert.equal(task.status, 'completed');
  assert.equal(task.result.outputsReady, true);
  assert.equal(task.result.artifacts.length, 1);
  const stored = task.result.artifacts[0];
  assert.equal(stored.name, 'poster.png');
  assert.equal(stored.mime, 'image/png');
  assert.equal(stored.kind, 'image');
  assert.equal(stored.size, 3);
  assert.equal(stored.path, localPath);
  // 正文不列本机路径，文件只走 artifacts
  assert.ok(!task.result.output.includes(localPath));
  assert.ok(!task.result.output.includes('产出文件（从'));

  const pub = agentHttp.taskToResponse(task, { origin: 'http://public.example:11430' });
  const art = pub.metadata.artifacts[0];
  assert.ok(art.url.startsWith('http://public.example:11430/v1/agent/files/'));
  assert.equal(art.path, undefined);
  const text = pub.output[0].content[0].text;
  assert.ok(!text.includes(localPath));
  assert.ok(!text.includes('/data/'));

  // 设备通道：清单仍给本机路径，正文不写地址
  const mesh = agentHttp.taskToResponse(task);
  assert.equal(mesh.metadata.artifacts[0].path, localPath);
  assert.equal(mesh.metadata.artifacts[0].url, undefined);
  assert.ok(!mesh.output[0].content[0].text.includes(localPath));
});
