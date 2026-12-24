'use strict';
// 回复正文点名的成品：对上文件、拆出可点片段，文末只留没点到的
const test = require('node:test');
const assert = require('node:assert/strict');

async function load() {
  return import('../../src/lib/inline-artifacts.js');
}

const snake = { name: 'snake.html', path: '/tmp/out/snake.html' };
const preview = { name: 'preview.png', path: '/tmp/out/preview.png', kind: 'image' };

test('正文点到的成品不再留在文末', async () => {
  const { leftoverArtifacts } = await load();
  const text = '成品\n- `snake.html`：游戏\n- `preview.png`：截图';
  assert.deepEqual(leftoverArtifacts(text, [snake, preview]), []);
});

test('没点到的成品仍留在文末', async () => {
  const { leftoverArtifacts } = await load();
  const extra = { name: 'notes.pdf', path: '/tmp/out/notes.pdf' };
  const left = leftoverArtifacts('见 snake.html', [snake, extra]);
  assert.deepEqual(left.map((f) => f.name), ['notes.pdf']);
});

test('同名两份对不上，仍留在文末', async () => {
  const { leftoverArtifacts, indexArtifacts, artifactFromToken } = await load();
  const a = { name: 'preview.png', url: 'https://tokenbank.wink.run/media/agent/at-1/preview.png' };
  const b = { name: 'preview.png', url: 'https://tokenbank.wink.run/media/agent/at-2/preview.png' };
  const index = indexArtifacts([a, b]);
  assert.equal(index.get('preview.png'), null);
  assert.equal(artifactFromToken('preview.png', index), null);
  assert.equal(leftoverArtifacts('preview.png', [a, b]).length, 2);
});

test('更长的文件名不会被当成成品', async () => {
  const { leftoverArtifacts, splitArtifactMentions, indexArtifacts } = await load();
  const index = indexArtifacts([snake]);
  assert.deepEqual(splitArtifactMentions('留下 snake.html.bak', index), [
    { type: 'text', value: '留下 snake.html.bak' },
  ]);
  assert.equal(leftoverArtifacts('留下 snake.html.bak', [snake]).length, 1);
});

test('HTML 和 Markdown 按页面预览', async () => {
  const { isPagePreviewFile } = await load();
  assert.equal(isPagePreviewFile({ name: 'index.html' }), true);
  assert.equal(isPagePreviewFile({ name: 'notes.md' }), true);
  assert.equal(isPagePreviewFile({ mime: 'text/markdown', name: 'readme' }), true);
  assert.equal(isPagePreviewFile({ name: 'notes.pdf' }), false);
});

test('桌面有本机路径就走本地打开，远程地址留给网页和没拉回来的文件', async () => {
  const { artifactOpenKind } = await load();
  assert.equal(artifactOpenKind({ name: 'index.html', path: '/tmp/out/index.html' }, false), 'local');
  assert.equal(artifactOpenKind({ name: 'index.html', path: '/tmp/out/index.html', url: 'https://tokenbank.wink.run/media/agent/at-1/index.html' }, false), 'local');
  assert.equal(artifactOpenKind({ name: 'index.html', url: 'https://tokenbank.wink.run/media/agent/at-1/index.html' }, false), 'url');
  assert.equal(artifactOpenKind({ name: 'index.html', path: '/tmp/out/index.html' }, true), 'remote');
  assert.equal(artifactOpenKind({ name: 'index.html', path: '/tmp/out/index.html', url: '/media/agent/at-1/index.html' }, true), 'url');
});

test('路径和文件名都能拆成成品点名', async () => {
  const { splitArtifactMentions, indexArtifacts } = await load();
  const index = indexArtifacts([snake, preview]);
  const parts = splitArtifactMentions('打开 outputs/snake.html，见图 preview.png', index);
  assert.deepEqual(parts, [
    { type: 'text', value: '打开 ' },
    { type: 'artifact', file: snake, label: 'outputs/snake.html' },
    { type: 'text', value: '，见图 ' },
    { type: 'artifact', file: preview, label: 'preview.png' },
  ]);
});
