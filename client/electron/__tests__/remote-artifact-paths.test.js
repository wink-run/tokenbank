'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const LOCAL = '/Users/wink/tokenbank/contribute/workspaces/apps/claude-code/u1/pelican.svg';
const URL = 'https://tokenbank.wink.run/media/agent/at-33da2dfede1f/pelican.svg';

async function load() {
  // 页面按 ESM 加载；测试文件本身仍是 CommonJS
  return import('../../shared/remote-artifact-paths.js');
}

test('remote path becomes the proxy url', async () => {
  const { presentRemoteAgentText } = await load();
  const text = `文件路径：${LOCAL}`;
  const out = presentRemoteAgentText(text, [{ name: 'pelican.svg', url: URL }]);
  assert.equal(out, `文件路径：${URL}`);
  assert.equal(presentRemoteAgentText(out, [{ name: 'pelican.svg', url: URL }]), out);
});

test('relative output path becomes the proxy url and stays stable', async () => {
  const { presentRemoteAgentText } = await load();
  const name = '轻记账技能-宣传片-16x9.mp4';
  const url = `https://tokenbank.wink.run/media/agent/at-33da2dfede1f/${name}`;
  const text = `成片：/Users/ully/.tokenbank/contribute-workspaces/res-assistant-video-gen-agent/u1/outputs/${name}\n字幕：outputs/轻记账技能-宣传片-16x9.srt`;
  const out = presentRemoteAgentText(text, [
    { name, url },
    { name: '轻记账技能-宣传片-16x9.srt', url: 'https://tokenbank.wink.run/media/agent/at-33da2dfede1f/clip.srt' },
  ]);
  assert.equal(out.includes('/Users/ully'), false);
  assert.equal(out.includes(url), true);
  assert.equal(out.includes('https://tokenbank.wink.run/media/agent/at-33da2dfede1f/clip.srt'), true);
  assert.equal(out.includes('outputs/'), false);
  assert.equal(presentRemoteAgentText(out, [
    { name, url },
    { name: '轻记账技能-宣传片-16x9.srt', url: 'https://tokenbank.wink.run/media/agent/at-33da2dfede1f/clip.srt' },
  ]), out);
});

test('a longer filename or a second file with the same name is not retargeted', async () => {
  const { presentRemoteAgentText } = await load();
  const urlA = 'https://tokenbank.wink.run/media/agent/at-1/preview.png';
  const urlB = 'https://tokenbank.wink.run/media/agent/at-2/preview.png';
  const longer = presentRemoteAgentText('留下 /tmp/pelican.svg.bak', [{ name: 'pelican.svg', url: URL }]);
  assert.equal(longer, '留下 pelican.svg.bak');
  const ambiguous = presentRemoteAgentText('/tmp/a/preview.png', [
    { name: 'preview.png', url: urlA },
    { name: 'preview.png', url: urlB },
  ]);
  assert.equal(ambiguous, 'preview.png');
  assert.equal(ambiguous.includes('http'), false);
});

test('unrelayed lessor path keeps only the file name', async () => {
  const { presentRemoteAgentText } = await load();
  const out = presentRemoteAgentText(`写入 ${LOCAL}`, []);
  assert.equal(out, '写入 pelican.svg');
  assert.equal(out.includes('/Users/wink'), false);
});

test('跨设备拉回后，远程 Docker 路径换成本机路径', async () => {
  const { presentRemoteAgentText } = await load();
  const remote = '/data/.tokenbank/outputs/task_1/helloworld.html';
  const local = '/Users/ully/.tokenbank/mesh-files/mesh_dev_task_1/helloworld.html';
  const out = presentRemoteAgentText(`位置：\`${remote}\``, [{ name: 'helloworld.html', path: local }]);
  assert.equal(out.includes(remote), false);
  assert.equal(out.includes(local), true);
  assert.equal(presentRemoteAgentText(out, [{ name: 'helloworld.html', path: local }]), out);
});

test('没有拉回的远程 Docker 路径只留文件名', async () => {
  const { presentRemoteAgentText } = await load();
  const out = presentRemoteAgentText('写入 /data/.tokenbank/outputs/task_1/helloworld.html', []);
  assert.equal(out, '写入 helloworld.html');
});
