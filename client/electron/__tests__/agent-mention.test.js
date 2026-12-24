const test = require('node:test');
const assert = require('node:assert/strict');
const helpers = import('../../src/lib/agent-mention.mjs');
const local = { id: 'codex', name: 'Codex' };
const remote = { id: 'codex@mine/Mini', name: 'Codex', mesh: { device: { label: 'Mini', online: true } } };

test('desktop and grouped mobile entries resolve the same device and preserve the instruction', async () => {
  const { mentionChoices, readMention } = await helpers;
  for (const agents of [[local, remote], [{ variants: [local, { id: remote.id, name: remote.name, raw: remote }] }]]) {
    const choices = mentionChoices(agents);
    assert.equal(readMention('@codex test', choices).agent.id, local.id);
    const result = readMention('@Codex@Mini 改一下\n保留原文', choices);
    assert.equal(result.agent.id, remote.id);
    assert.equal(result.body, '改一下\n保留原文');
    assert.ok(readMention('@Codex@Mini test', mentionChoices([local])).invalid);
  }
});
test('filters unavailable, guardian and route entries, marks paid agents', async () => {
  const { mentionChoices } = await helpers;
  const choices = mentionChoices([{ id: 'r', kind: 'route' }, { id: 'assistant:tb-guardian' },
    { id: 'a', installed: false }, { id: 'b', raw: { online: false } },
    { id: 'c', mesh: { device: { online: false } } }, { id: 'd', mesh: { why: 'blocked' } },
    { id: 'community:1', name: 'Editor' }]);
  assert.equal(choices.length, 1);
  assert.equal(choices[0].paid, true);
});
test('duplicate names need explicit ids, unknown and multiple targets cannot fall through', async () => {
  const { mentionChoices, readMention } = await helpers;
  const choices = mentionChoices([local, { id: 'assistant:a', name: '写作' }, { id: 'external:b', name: '写作' }]);
  assert.ok(readMention('@写作 任务', choices).invalid);
  assert.ok(readMention('@Codex @写作 任务', choices).invalid);
  for (const c of choices) assert.equal(readMention(c.token + ' 任务', choices).agent.id, c.agent.id);
  assert.equal(readMention('ordinary text', choices), null);
});
test('caret filtering does not open for email or an existing body', async () => {
  const { mentionQuery } = await helpers;
  assert.equal(mentionQuery('a@b', 3), null);
  assert.equal(mentionQuery('@Codex ', 7), null);
  assert.deepEqual(mentionQuery('任务 @Co 后文', 6), { start: 3, end: 6, query: 'co' });
});

test('adding, repeating and removing recipients preserves the body and device', async () => {
  const { mentionChoices, readMention, mentionQuery, insertMention } = await helpers;
  const choices = mentionChoices([local, remote]);
  const pick = (s, i) => insertMention(s, mentionQuery(s, s.length), choices[i], choices);
  const first = pick('@', 0);
  const both = pick(first + '@', 1);
  assert.equal(both, '@Codex @Codex@Mini ');
  assert.equal(pick(both + '@', 0), both);
  const selected = readMention(both + '检查改动', choices);
  assert.deepEqual(selected.agent.assignedIds, [local.id, remote.id]);
  assert.equal(selected.body, '检查改动');
  assert.equal(readMention('@Codex@Mini 检查改动', choices).agent.id, remote.id);
  assert.ok(readMention(both + '检查改动', choices.slice(0, 1)).invalid);
});
