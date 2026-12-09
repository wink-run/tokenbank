'use strict';

// 出租接单整条链路：雇佣方设备通道来的一单，出租方用和本机执行同一套规则收成品、打包、写清单交回。
// 不起真的 CLI：执行器换成一个「智能体」，往这一单的工作目录和 /tmp 写文件，正文里点名。
// 安全审查换成放行；其余（收取、打包、正文说明、清单）都走真代码。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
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

/** 换上假的执行器跑一单，返回交回给雇佣方的所有消息 */
async function hire(work) {
  const saved = { execute: executor.execute, status: executor.getTaskStatus, cancel: executor.cancel };
  let summary = '';
  executor.execute = async (_target, _prompt, opts) => {
    summary = await work(opts.workingDir);
    return { taskId: 'local-1' };
  };
  executor.getTaskStatus = async () => ({ status: 'completed', result: { summary } });
  executor.cancel = async () => {};
  const sent = [];
  try {
    await worker.runHiredTask({
      task: { task_id: `hire-${Math.random().toString(36).slice(2)}`, assistant_id: 'app:codex', prompt: '画图', consumer_key: 'u7' },
      send: (m) => sent.push(m),
      settle: async () => ({ ok: true, status: 'completed' }),
    });
  } finally {
    executor.execute = saved.execute;
    executor.getTaskStatus = saved.status;
    executor.cancel = saved.cancel;
  }
  const by = (type) => sent.filter((m) => m.type === type);
  return {
    manifest: by('agent_task_output_manifest')[0],
    artifacts: by('agent_task_artifacts')[0]?.artifacts || [],
    result: by('agent_task_result')[0],
  };
}

test('a fresh PDF in /tmp named in the reply reaches the hirer (only media used to)', async () => {
  const pdf = path.join('/tmp', `tb-hire-${Date.now()}.pdf`);
  const { manifest, artifacts, result } = await hire(async () => {
    fs.writeFileSync(pdf, '%PDF-1.4 hello');
    return `报告在 ${pdf}`;
  });
  fs.unlinkSync(pdf);
  assert.equal(result.status, 'completed');
  assert.deepEqual(manifest.files.map((f) => f.name), [path.basename(pdf)]);
  assert.deepEqual(manifest.missing, []);
  assert.equal(artifacts[0].mime, 'application/pdf');
  assert.ok(artifacts[0].dataUrl.startsWith('data:application/pdf;base64,'));
  // 服务端按它把正文里的本机路径换成中转地址
  assert.equal(artifacts[0].localPath, pdf);
});

test('files over the per-turn limit are named in the reply, and billing is not touched', async () => {
  const { manifest, artifacts, result } = await hire(async (dir) => {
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

test('a file the agent names outside its own workspace and /tmp is not shipped', async () => {
  // 测试的家目录在 /tmp 下，会被当成临时目录；换一个不在 /tmp 的位置
  const privateDir = fs.mkdtempSync(path.join(__dirname, 'tb-private-'));
  const photo = path.join(privateDir, 'me.png');
  const { manifest, artifacts } = await hire(async () => {
    fs.writeFileSync(photo, 'png');
    return `也附上 ${photo}`;
  });
  fs.rmSync(privateDir, { recursive: true, force: true });
  assert.equal(artifacts.length, 0);
  assert.deepEqual(manifest.files, []);
});
