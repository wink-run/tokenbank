'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

let assistantRuntime;
test.before(async () => {
  ({ assistantRuntime } = await import('../../src/components/AssetEditor/assistantRuntime.js'));
});

const agent = { type: 'assistant', id: 'assistant:news', resourceId: 'news', runtimeName: 'Codex' };
function api(agents, blocked = []) {
  return {
    listAgents: async () => ({ success: true, agents }),
    listBlocked: async () => ({ success: true, agents: blocked }),
  };
}

test('新模板无须查询运行应用，已保存但未绑定的模板可以继续创建', async () => {
  assert.equal((await assistantRuntime(null, '')).action, 'create');
  assert.equal((await assistantRuntime(api([agent]), 'other')).action, 'create');
});

test('用资源 ID 精确匹配可试用的专业智能体', async () => {
  assert.deepEqual(await assistantRuntime(api([agent]), 'news'), { action: 'try', agent });
});

test('保存后技能缺失时优先显示阻塞原因', async () => {
  const blocked = [{ ...agent, reason: 'skills', missing: ['search'] }];
  assert.deepEqual(await assistantRuntime(api([agent], blocked), 'news'), { action: 'blocked', issue: blocked[0] });
});

test('接口不可用时保留普通保存，不误判为未绑定', async () => {
  assert.equal((await assistantRuntime(null, 'news')).action, 'unknown');
  assert.equal((await assistantRuntime({ ...api([agent]), listBlocked: async () => ({ success: false }) }, 'news')).action, 'unknown');
});
