'use strict';
// 资产页「新建」不覆盖同名资产；编辑 Skill 正文写回本机 SKILL.md。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-save-create-'));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.LLM_AGENT_CONFIG_DIR = path.join(HOME, '.llm-agent');

const localStats = require('../local-stats');
assert.ok(localStats.init(path.join(HOME, '.tokenbank'), { force: true }));
const rm = require('../resource-manager');
rm.init();

const md = (name, body) => `---\nname: ${name}\ndescription: "d"\n---\n\n${body}\n`;

test('create: 同名智能体报 name_taken，旧内容不被覆盖', () => {
  rm.saveResource({ type: 'assistant', name: 'writer', display_name: '旧的', content: '{"soul":"OLD"}', create: true });
  assert.throws(
    () => rm.saveResource({ type: 'assistant', name: 'writer', display_name: '新的', content: '{"soul":"NEW"}', create: true }),
    (e) => e.code === 'name_taken',
  );
  const kept = rm.getResource('res-assistant-writer');
  assert.equal(kept.display_name, '旧的');
  assert.match(kept.content, /OLD/);
});

test('create: 同名提示词也不覆盖', () => {
  rm.saveResource({ type: 'prompt', name: 'weekly', content: 'v1', create: true });
  assert.throws(() => rm.saveResource({ type: 'prompt', name: 'weekly', content: 'v2', create: true }), /同名资产已存在/);
  assert.equal(rm.getResource('res-prompt-weekly').content, 'v1');
});

test('不带 create 的调用仍按 id 更新（扫描、目录安装等老路径）', () => {
  rm.saveResource({ type: 'prompt', name: 'upsert-me', content: 'a' });
  const r = rm.saveResource({ type: 'prompt', name: 'upsert-me', content: 'b' });
  assert.equal(r.success, true);
  assert.equal(rm.getResource('res-prompt-upsert-me').content, 'b');
});

test('writeBack: 编辑本机已有的 Skill，SKILL.md 跟着改，配套文件不动', () => {
  const dir = path.join(HOME, 'my-skills', 'local-skill');
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), md('local-skill', 'old body'));
  fs.writeFileSync(path.join(dir, 'scripts', 'run.sh'), 'echo keep');
  const created = rm.saveResource({
    type: 'skill', name: 'local-skill', content: md('local-skill', 'old body'),
    metadata: { authorityPath: dir, scannedFrom: dir },
  });
  const id = created.resource.id;

  // 不带 writeBack：只改库，磁盘保持原样（老行为，扫描同步等路径依赖它）
  rm.saveResource({ ...created.resource, id, content: md('local-skill', 'db only') });
  assert.match(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), /old body/);

  const r = rm.saveResource({ ...rm.getResource(id), id, content: md('local-skill', 'new body'), writeBack: true });
  assert.equal(r.success, true);
  assert.equal(r.writtenBack.path, path.resolve(dir));
  assert.match(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), /new body/);
  assert.equal(fs.readFileSync(path.join(dir, 'scripts', 'run.sh'), 'utf8'), 'echo keep');
});

test('writeBack: 正文没变就不写盘', () => {
  const dir = path.join(HOME, 'my-skills', 'same-skill');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), md('same-skill', 'x'));
  const created = rm.saveResource({
    type: 'skill', name: 'same-skill', content: md('same-skill', 'x'),
    metadata: { authorityPath: dir, scannedFrom: dir },
  });
  const r = rm.saveResource({ ...created.resource, id: created.resource.id, description: 'only meta', writeBack: true });
  assert.equal(r.writtenBack, undefined);
});

test('create 技能：标识不合规范、头部 name 对不上都拒收', () => {
  assert.throws(
    () => rm.saveResource({ type: 'skill', name: 'Bad_Name', content: md('Bad_Name', 'x'), create: true }),
    (e) => e.code === 'skill_invalid',
  );
  assert.throws(
    () => rm.saveResource({ type: 'skill', name: 'good-name', content: md('other-name', 'x'), create: true }),
    (e) => e.code === 'skill_invalid' && /other-name/.test(e.message),
  );
  const ok = rm.saveResource({ type: 'skill', name: 'good-name', content: md('good-name', 'x'), create: true });
  assert.equal(ok.success, true);
  // 扫描、目录安装等老路径（不带 create）不受影响
  assert.equal(rm.saveResource({ type: 'skill', name: 'Scanned_Skill', content: md('Scanned_Skill', 'x') }).success, true);
});
