'use strict';
// 回复里的相对路径只在本机执行时解析；跨设备 / 社区任务保持原来的纯文本
const test = require('node:test');
const assert = require('node:assert');

let S;
test.before(async () => {
  S = await import('../../src/lib/debug-agent-store.js');
});

test('本机任务可以解析相对路径', () => {
  assert.equal(S.conversationRanLocally({
    agent: { id: 'claude-code' },
    sessionKey: 'claude-code',
    taskId: 'task_local_1',
    playDeviceId: 'self',
  }), true);
});

test('历史恢复后没有 playDeviceId，本机任务仍可解析', () => {
  assert.equal(S.conversationRanLocally({
    agent: { id: 'claude-code' },
    sessionKey: 'claude-code',
    taskId: 'task_local_1',
    playDeviceId: '',
  }), true);
});

test('跨设备 mesh 任务不按本机目录解析相对路径', () => {
  assert.equal(S.conversationRanLocally({
    agent: { id: 'claude-code' },
    sessionKey: 'claude-code',
    taskId: 'mesh:dev-b:t1',
    playDeviceId: 'dev-b',
  }), false);
});

test('社区 / 外部智能体不按本机目录解析相对路径', () => {
  assert.equal(S.conversationRanLocally({
    agent: { id: 'community:asst-1', type: 'community' },
    sessionKey: 'community:asst-1',
    taskId: 'task_community_1',
  }), false);
  assert.equal(S.conversationRanLocally({
    agent: { id: 'external:bot', type: 'external' },
    sessionKey: 'external:bot',
    taskId: 'ext-1',
  }), false);
});

test('其他设备上的智能体不按本机目录解析相对路径', () => {
  assert.equal(S.conversationRanLocally({
    agent: { id: 'claude-code@mine/49gateway', mesh: { device: { device_id: 'dev-b' } } },
    sessionKey: 'claude-code@mine/49gateway',
    taskId: 'task_mesh_1',
    playDeviceId: '',
  }), false);
});

test('上一轮跑在其他设备时，即使后来切回本机也不解析相对路径', () => {
  assert.equal(S.conversationRanLocally({
    agent: { id: 'claude-code' },
    sessionKey: 'claude-code',
    taskId: 'task_after_switch',
    playDeviceId: 'dev-b',
  }), false);
});
