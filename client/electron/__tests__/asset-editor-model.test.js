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
