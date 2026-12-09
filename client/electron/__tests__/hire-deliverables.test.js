'use strict';

// 出租接单整条链路，两种送法同一套执行和规矩（hire-order）：
//   云端转发：/ws/worker 的 agent_task → agent-worker 换成老消息（清单、成品、结果）；
//   设备通道：和本人设备同一套接口 → agent-http 认出雇佣身份，按票办事，先结算再交结果，成品给文件清单。
// 不起真的 CLI：执行器换成一个「智能体」，往这一单的工作目录和 /tmp 写文件，正文里点名。
// 安全审查换成放行；其余（隔离目录、收取、打包、正文说明、结算、文件清单）都走真代码。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const realTmp = fs.realpathSync(os.tmpdir());
const HOME = fs.mkdtempSync(path.join(realTmp, 'tb-hire-home-'));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
fs.mkdirSync(path.join(HOME, '.llm-agent'), { recursive: true });
fs.writeFileSync(path.join(HOME, '.llm-agent', 'config.json'), JSON.stringify({ contribute_assistants: ['app:codex'] }));

const guard = require('../guardian/hire-guard');
guard.screenTask = () => ({ ok: true });
guard.reviewTask = async (_p, v) => v;

const executor = require('../agent-executor');
const worker = require('../agent-worker');
const agentHttp = require('../agent-http');
const meshGlue = require('../mesh/glue');
const meshFiles = require('../mesh/files');

/** 换上假的执行器：work(工作目录) 返回正文 */
function fakeAgent(work, { status = 'completed', ms = 0 } = {}) {
  const saved = { execute: executor.execute, status: executor.getTaskStatus, cancel: executor.cancel };
  let summary = '';
  let doneAt = 0;
  let cancelled = false;
  executor.execute = async (_target, _prompt, opts) => {
    summary = await work(opts.workingDir);
    doneAt = Date.now() + ms;
    return { taskId: `local-${Math.random().toString(36).slice(2)}` };
  };
  executor.getTaskStatus = async () => {
    if (cancelled) return { status: 'cancelled', result: { summary } };
    return Date.now() < doneAt ? { status: 'running' } : { status, result: { summary } };
  };
  executor.cancel = async () => { cancelled = true; };
  return () => Object.assign(executor, { execute: saved.execute, getTaskStatus: saved.status, cancel: saved.cancel });
}

// ── 云端转发 ──────────────────────────────────────────────────────────────

async function hireViaCloud(work) {
  const restore = fakeAgent(work);
  const sent = [];
  try {
    await worker._handleAgentTask(
      { task_id: `at-${Math.random().toString(36).slice(2)}`, assistant_id: 'app:codex', prompt: '画图', consumer_key: 'u7' },
      null,
      (m) => sent.push(m),
    );
  } finally { restore(); }
  const by = (type) => sent.filter((m) => m.type === type);
  return { manifest: by('agent_task_output_manifest')[0], artifacts: by('agent_task_artifacts')[0]?.artifacts || [], result: by('agent_task_result')[0] };
}

test('cloud relay: a fresh PDF in /tmp named in the reply reaches the hirer', async () => {
  const pdf = path.join('/tmp', `tb-hire-${Date.now()}.pdf`);
  const { manifest, artifacts, result } = await hireViaCloud(async () => {
    fs.writeFileSync(pdf, '%PDF-1.4 hello');
    return `报告在 ${pdf}`;
  });
  fs.unlinkSync(pdf);
  assert.equal(result.status, 'completed');
  assert.deepEqual(manifest.files.map((f) => f.name), [path.basename(pdf)]);
  assert.deepEqual(manifest.missing, []);
  assert.equal(artifacts[0].mime, 'application/pdf');
  assert.ok(artifacts[0].dataUrl.startsWith('data:application/pdf;base64,'));
  assert.equal(artifacts[0].localPath, pdf);
});

test('cloud relay: files over the per-turn limit are named in the reply, and billing is not touched', async () => {
  const { manifest, artifacts, result } = await hireViaCloud(async (dir) => {
    const out = path.join(dir, 'outputs');
    fs.mkdirSync(out, { recursive: true });
    for (let i = 0; i < 34; i += 1) fs.writeFileSync(path.join(out, `p${String(i).padStart(2, '0')}.png`), `x${i}`);
    return '一批图画好了';
  });
  assert.equal(artifacts.length, 32);
  assert.equal(manifest.files.length, 32);
  // 超出上限的不算缺文件（那会让这单按交付不全结算），只在正文里说明
  assert.deepEqual(manifest.missing, []);
  assert.equal(result.status, 'completed');
  assert.match(result.output, /未能交付的文件：.*一轮最多交 32 个文件/);
});

test('cloud relay: a file the agent names outside its own workspace and /tmp is not shipped', async () => {
  // 测试的家目录在 /tmp 下，会被当成临时目录；换一个不在 /tmp 的位置
  const privateDir = fs.mkdtempSync(path.join(__dirname, 'tb-private-'));
  const photo = path.join(privateDir, 'me.png');
  const { manifest, artifacts } = await hireViaCloud(async () => {
    fs.writeFileSync(photo, 'png');
    return `也附上 ${photo}`;
  });
  fs.rmSync(privateDir, { recursive: true, force: true });
  assert.equal(artifacts.length, 0);
  assert.deepEqual(manifest.files, []);
});

// ── 设备通道（和本人设备同一套接口） ───────────────────────────────────────────

/** 起一个只跑 agent-http 的「本机网关」，请求带 x-test-hire 时当成经雇佣连接转进来的 */
async function withHireGateway(claims, settle, fn) {
  const savedGrant = meshGlue.hireGrant;
  const savedSettle = meshGlue.settleHire;
  meshGlue.hireGrant = (h) => (h['x-test-hire'] ? { claims, hirerName: '小王' } : null);
  meshGlue.settleHire = settle;
  const server = http.createServer((req, res) => {
    const cleanPath = new URL(req.url, 'http://x').pathname;
    agentHttp.handle(req, res, { method: req.method, cleanPath, knownKey: () => true }).then((handled) => {
      if (!handled) { res.writeHead(404); res.end(); }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, p, body) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : '';
    const r = http.request(`${base}${p}`, { method, headers: { 'content-type': 'application/json', authorization: 'Bearer k', 'x-test-hire': '1' } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }));
    });
    r.on('error', reject);
    r.end(data);
  });
  try {
    return await fn(call);
  } finally {
    server.close();
    meshGlue.hireGrant = savedGrant;
    meshGlue.settleHire = savedSettle;
  }
}

async function untilDone(call, tid) {
  for (let i = 0; i < 100; i += 1) {
    const r = await call('GET', `/v1/agent/responses/${tid}`);
    if (r.json.status !== 'in_progress') return r;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('没跑完');
}

test('device channel: the order comes from the ticket, settles before the result, files come as a pull list', async () => {
  const tid = `at-${Math.random().toString(36).slice(2)}`;
  const claims = { tid, aid: 'app:codex', ck: 'u:100', ctx: 'hired', exp: Math.floor(Date.now() / 1000) + 600 };
  const settled = [];
  const restore = fakeAgent(async (dir) => {
    fs.mkdirSync(path.join(dir, 'outputs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'outputs', 'cover.png'), 'png');
    return `封面在 ${path.join(dir, 'outputs', 'cover.png')}`;
  }, { ms: 300 });
  try {
    await withHireGateway(claims, async (c, status) => { settled.push([c.tid, status]); return { ok: true, status: 'completed' }; }, async (call) => {
      // 请求里写的智能体、任务号不算
      const created = await call('POST', '/v1/agent/responses', { input: '画封面', background: true, metadata: { harness_id: 'other-agent' } });
      assert.equal(created.status, 200);
      assert.equal(created.json.id, tid);
      assert.equal(created.json.status, 'in_progress');
      assert.equal(created.json.metadata.harness_id, 'app:codex');
      const done = await untilDone(call, tid);
      assert.equal(done.json.status, 'completed');
      assert.deepEqual(settled, [[tid, 'completed']]);
      // 正文抹掉了出租方本机路径
      const text = done.json.output[0].content[0].text;
      assert.ok(!text.includes(HOME), text);
      const files = done.json.metadata.mesh_files;
      assert.deepEqual(files.map((f) => f.name), ['cover.png']);
      assert.equal(meshFiles.lookup(files[0].token).taskId, `hire:${tid}`);
      // 一张票只做一单
      const again = await call('POST', '/v1/agent/responses', { input: '再来一张' });
      assert.equal(again.json.id, tid);
      // 只能动这一单
      assert.equal((await call('GET', '/v1/agent/responses/at-other')).status, 403);
      assert.equal((await call('GET', '/v1/agent/harnesses')).status, 403);
    });
  } finally { restore(); }
});

test('device channel: the hirer cancelled (refunded) before settling, so nothing is handed over', async () => {
  const tid = `at-${Math.random().toString(36).slice(2)}`;
  const claims = { tid, aid: 'app:codex', ck: 'u:100', ctx: 'hired', exp: Math.floor(Date.now() / 1000) + 600 };
  const restore = fakeAgent(async () => '做完了：机密正文');
  try {
    await withHireGateway(claims, async () => ({ ok: false, status: 'cancelled' }), async (call) => {
      await call('POST', '/v1/agent/responses', { input: '写点东西', background: true });
      const done = await untilDone(call, tid);
      assert.equal(done.json.status, 'cancelled');
      assert.deepEqual(done.json.output, []);
      assert.ok(!JSON.stringify(done.json).includes('机密正文'));
    });
  } finally { restore(); }
});

test('device channel: an assistant that is not rented out is rejected, same as the cloud relay', async () => {
  const tid = `at-${Math.random().toString(36).slice(2)}`;
  const claims = { tid, aid: 'app:not-rented', ck: 'u:100', ctx: 'hired', exp: Math.floor(Date.now() / 1000) + 600 };
  let ran = false;
  const restore = fakeAgent(async () => { ran = true; return 'x'; });
  try {
    await withHireGateway(claims, async () => ({ ok: true, status: 'failed' }), async (call) => {
      await call('POST', '/v1/agent/responses', { input: '干活', background: true });
      const done = await untilDone(call, tid);
      assert.equal(done.json.status, 'rejected');
      assert.equal(ran, false);
    });
  } finally { restore(); }
});
