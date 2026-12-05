'use strict';
// 资产历史版本：修改前存快照、去重、只留最近 20 份、恢复（可反悔、技能写回磁盘）、删除时一起清。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-versions-'));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.LLM_AGENT_CONFIG_DIR = path.join(HOME, '.llm-agent');

const localStats = require('../local-stats');
assert.ok(localStats.init(path.join(HOME, '.tokenbank'), { force: true }));
const rm = require('../resource-manager');
rm.init();

const save = (name, content, extra = {}) => rm.saveResource({ type: 'prompt', name, content, ...extra });

test('改正文前存旧内容；内容没变不存', () => {
  const id = save('p1', 'v1', { display_name: 'P1' }).resource.id;
  assert.equal(rm.listResourceVersions(id).versions.length, 0);
  save('p1', 'v2', { display_name: 'P1' });
  save('p1', 'v2', { display_name: 'P1', metadata: { tags: ['x'] } }); // 只改 metadata
  const list = rm.listResourceVersions(id).versions;
  assert.equal(list.length, 1);
  assert.equal(rm.getResourceVersion(list[0].id).version.content, 'v1');
  assert.equal(list[0].size, 2);
  assert.equal(list[0].content, undefined); // 列表不带正文
});

test('只改显示名也存一份', () => {
  const id = save('p2', 'same', { display_name: 'Old' }).resource.id;
  save('p2', 'same', { display_name: 'New' });
  const [v] = rm.listResourceVersions(id).versions;
  assert.equal(rm.getResourceVersion(v.id).version.display_name, 'Old');
});

test('每个资产最多留 20 份，留最新的', () => {
  const id = save('p3', 'c0').resource.id;
  for (let i = 1; i <= 25; i++) save('p3', `c${i}`);
  const list = rm.listResourceVersions(id).versions;
  assert.equal(list.length, 20);
  assert.equal(rm.getResourceVersion(list[0].id).version.content, 'c24');
  assert.equal(rm.getResourceVersion(list[19].id).version.content, 'c5');
});

test('恢复：回到旧内容和标签，恢复前的内容也存了一份，可以再恢复回来', () => {
  const id = save('p4', 'first', { metadata: { tags: ['a'], keep: 'runtime' } }).resource.id;
  save('p4', 'second', { metadata: { tags: ['b'], keep: 'runtime2' } });
  const [v1] = rm.listResourceVersions(id).versions;
  const r = rm.restoreResourceVersion({ resourceId: id, versionId: v1.id });
  assert.equal(r.success, true);
  const now = rm.getResource(id);
  assert.equal(now.content, 'first');
  assert.deepEqual(now.metadata.tags, ['a']);
  assert.equal(now.metadata.keep, 'runtime2'); // 运行信息不回退
  const list = rm.listResourceVersions(id).versions;
  assert.equal(rm.getResourceVersion(list[0].id).version.content, 'second');
  rm.restoreResourceVersion({ resourceId: id, versionId: list[0].id });
  assert.equal(rm.getResource(id).content, 'second');
});

test('恢复技能：SKILL.md 跟着回退', () => {
  const md = (b) => `---\nname: vskill\ndescription: "d"\n---\n\n${b}\n`;
  const dir = path.join(HOME, 'skills-src', 'vskill');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), md('one'));
  const created = rm.saveResource({ type: 'skill', name: 'vskill', content: md('one'), metadata: { authorityPath: dir, scannedFrom: dir } });
  const id = created.resource.id;
  rm.saveResource({ ...rm.getResource(id), id, content: md('two'), writeBack: true });
  assert.match(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), /two/);
  const [v] = rm.listResourceVersions(id).versions;
  const r = rm.restoreResourceVersion({ resourceId: id, versionId: v.id });
  assert.ok(r.writtenBack);
  assert.match(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), /one/);
});

test('版本和资产对不上时拒绝；删除资产时历史一起删', () => {
  const a = save('p5', 'a1').resource.id;
  save('p5', 'a2');
  const b = save('p6', 'b1').resource.id;
  const [va] = rm.listResourceVersions(a).versions;
  assert.equal(rm.restoreResourceVersion({ resourceId: b, versionId: va.id }).success, false);
  rm.deleteResource(a, { force: true });
  assert.equal(rm.getResourceVersion(va.id).success, false);
});
