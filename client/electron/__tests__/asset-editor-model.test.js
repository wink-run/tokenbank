'use strict';
// 资产编辑器表单模型：reducer、初始表单、取名规则。
const test = require('node:test');
const assert = require('node:assert/strict');

let M;
test.before(async () => {
  M = await import('../../src/components/AssetEditor/editorModel.js');
});

test('reducer set：对象合并、函数更新、返回原对象时不换引用', () => {
  const s0 = { a: 1, b: [1] };
  const s1 = M.editorReducer(s0, { type: 'set', update: { a: 2 } });
  assert.deepEqual(s1, { a: 2, b: [1] });
  const s2 = M.editorReducer(s1, { type: 'set', update: (p) => ({ ...p, a: p.a + 1 }) });
  assert.equal(s2.a, 3);
  assert.equal(M.editorReducer(s2, { type: 'set', update: (p) => p }), s2);
});

test('reducer toggle：有就去掉、没有就加上，空值忽略', () => {
  let s = { skills: ['a'] };
  s = M.editorReducer(s, { type: 'toggle', field: 'skills', value: 'b' });
  assert.deepEqual(s.skills, ['a', 'b']);
  s = M.editorReducer(s, { type: 'toggle', field: 'skills', value: 'a' });
  assert.deepEqual(s.skills, ['b']);
  assert.equal(M.editorReducer(s, { type: 'toggle', field: 'skills', value: ' ' }), s);
  assert.deepEqual(M.editorReducer({}, { type: 'toggle', field: 'mcp', value: 'x' }).mcp, ['x']);
});

test('createForm：按筛选预选类型、图片提示词、标签；未知类型回落到提示词', () => {
  const f = M.createForm({ presetType: '', pickType: true, typeFilter: 'prompt', promptKindFilter: 'image', tagFilter: 'writing' });
  assert.equal(f.type, 'prompt');
  assert.equal(f.promptKind, 'image');
  assert.equal(f.tagsText, 'writing');
  assert.equal(f.pickType, true);
  assert.equal(f.asStep, 'brief');
  assert.equal(M.createForm({ presetType: 'assistant', typeFilter: 'mcp' }).type, 'assistant');
  assert.equal(M.createForm({ typeFilter: 'mcp' }).type, 'prompt');
});

test('editForm：智能体 JSON 正文拆成人设和绑定，保留其它字段；不进入描述步', () => {
  const f = M.editForm({
    id: 'res-assistant-x', type: 'assistant', name: 'x',
    content: JSON.stringify({ soul: 'S', skills: ['k'], prompts: ['p'], mcp: ['m'], parameters: { model: 'auto' }, extra_field: 1 }),
    metadata: { tags: ['a', 'b'], detail: 'D' },
  });
  assert.equal(f.soul, 'S');
  assert.deepEqual(f.skills, ['k']);
  assert.deepEqual(f.mcp, ['m']);
  assert.deepEqual(f.parameters, { model: 'auto' });
  assert.deepEqual(f.assistantExtra, { extra_field: 1 });
  assert.equal(f.tagsText, 'a, b');
  assert.equal(f.detail, 'D');
  assert.equal(f.asStep, undefined);
});

test('uniqueName：撞名依次加 -2、-3', () => {
  const taken = M.takenNames([
    { type: 'prompt', name: 'a' }, { type: 'prompt', name: 'a-2' }, { type: 'skill', name: 'b' },
  ], 'prompt');
  assert.equal(M.uniqueName('a', taken), 'a-3');
  assert.equal(M.uniqueName('b', taken), 'b');
});

test('derivePromptFields：首行推显示名和标识，中文首行回落到 prompt-xxx', () => {
  const en = M.derivePromptFields('# Weekly Report\nWrite it', '', '');
  assert.equal(en.display_name, 'Weekly Report');
  assert.equal(en.name, 'weekly-report');
  assert.equal(en.description, '# Weekly Report Write it');
  assert.match(M.derivePromptFields('写周报', '', '').name, /^prompt-/);
});

test('ensureSkillHeader：没有 YAML 头才补，已有的不动', () => {
  const out = M.ensureSkillHeader('', { name: 'demo', description: 'say "hi"\nnow', displayName: 'Demo' });
  assert.match(out, /^---\nname: demo\ndescription: "say \\"hi\\" now"\n---\n\n# Demo\n$/);
  const has = '---\nname: x\n---\nbody';
  assert.equal(M.ensureSkillHeader(has, { name: 'y' }), has);
});

test('assistantContentFromForm：模型写在顶层，清空时连 parameters.model 一起去掉', () => {
  const withModel = JSON.parse(M.assistantContentFromForm({ soul: 'S', model: 'gpt-x', parameters: { model: 'old', temperature: 0.3 } }));
  assert.equal(withModel.model, 'gpt-x');
  assert.deepEqual(withModel.parameters, { temperature: 0.3 });
  const cleared = JSON.parse(M.assistantContentFromForm({ soul: 'S', model: '', parameters: { model: 'old' }, assistantExtra: { model: 'older', k: 1 } }));
  assert.equal(cleared.model, undefined);
  assert.equal(cleared.parameters, undefined);
  assert.equal(cleared.k, 1);
  const extra = JSON.parse(M.assistantContentFromForm({ soul: 'S', skills: ['a'] }, ['b', 'a']));
  assert.deepEqual(extra.skills, ['a', 'b']);
});

test('editForm：模型从 content.model 或 parameters.model 读出', () => {
  assert.equal(M.editForm({ type: 'assistant', content: '{"soul":"s","model":"m1"}' }).model, 'm1');
  assert.equal(M.editForm({ type: 'assistant', content: '{"soul":"s","parameters":{"model":"m2"}}' }).model, 'm2');
});

test('checkSkillContent：新建查标识格式、name 一致、description', () => {
  const ok = '---\nname: demo\ndescription: "does things"\n---\nbody';
  assert.deepEqual(M.checkSkillContent(ok, 'demo', { isNew: true }), []);
  const codes = (c, n, o) => M.checkSkillContent(c, n, o).map((i) => i.code);
  assert.deepEqual(codes(ok, 'Demo', { isNew: true }), ['name_format', 'name_mismatch']);
  assert.deepEqual(codes('---\nname: demo\n---\n', 'demo', { isNew: true }), ['desc_missing']);
  const long = `---\nname: demo\ndescription: ${'x'.repeat(1100)}\n---\n`;
  assert.deepEqual(codes(long, 'demo', { isNew: true }), ['desc_too_long']);
  const block = '---\nname: demo\ndescription: |\n  line one\n  line two\n---\n';
  assert.equal(M.readSkillFrontmatter(block).description, 'line one\nline two');
});

test('checkSkillContent：编辑时只拦这次改出来的问题', () => {
  const codes = (c, n, o) => M.checkSkillContent(c, n, o).map((i) => i.code);
  // 装来的技能本来就没 description、name 也对不上：照样能改
  const legacy = '---\nname: Other\n---\nold';
  assert.deepEqual(codes('---\nname: Other\n---\nnew', 'legacy', { original: legacy }), []);
  // 原本一致，这次把 name 改歪了：拦下
  const before = '---\nname: legacy\ndescription: d\n---\n';
  assert.deepEqual(codes('---\nname: renamed\ndescription: d\n---\n', 'legacy', { original: before }), ['name_mismatch']);
});

test('alignSkillName：只改头部的 name 行', () => {
  const c = '---\nname: Foo\ndescription: d\n---\n\nname: keep this body line';
  assert.equal(M.alignSkillName(c, 'foo'), '---\nname: foo\ndescription: d\n---\n\nname: keep this body line');
});

test('isDirty：只看用户能改的字段', () => {
  const a = M.createForm({ presetType: 'prompt' });
  assert.equal(M.isDirty({ ...a, skillQuery: 'x', moreOpen: true }, a), false);
  assert.equal(M.isDirty({ ...a, content: 'hi' }, a), true);
  assert.equal(M.isDirty({ ...a, skills: ['k'] }, a), true);
});
