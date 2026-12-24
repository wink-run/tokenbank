'use strict';
// 游乐场读执行端记录：其他设备派来的任务按会话归成一场，点开拿到完整轮次，执行中的那轮接着实时更新
const test = require('node:test');
const assert = require('node:assert');

let I;
let S;
test.before(async () => {
  I = await import('../../src/lib/inbound-sessions.js');
  S = await import('../../src/lib/debug-agent-store.js');
});

const ctx = (sessionKey, extra = {}) => ({ sessionKey, workingDir: '/ws/demo', ...extra });

test('例程任务和派发事件不占用交互会话', () => {
  assert.strictEqual(S.inferSessionKeyFromTask({ id: 'loop-task', agent_id: 'codex', context: ctx('loop:example', { loopId: 'example' }) }), null);
  assert.strictEqual(S.isUnroutedInboundEvent({ taskId: 'loop-child', sessionKey: 'loop:example' }), true);
  assert.strictEqual(S.inferSessionKeyFromTask({ id: 'normal-task', agent_id: 'codex', context: ctx('codex') }), 'codex');
});

test('按会话号归成一场：标出派来的设备、轮数、是否在跑；本机自己的任务不算', () => {
  const tasks = [
    { id: 't3', prompt: '本机的活', status: 'completed', created_at: 30, context: ctx('claude-code') },
    { id: 't2', prompt: '再写一首', status: 'running', created_at: 20, context: ctx('mesh-in:a', { meshFrom: 'macbookair' }) },
    { id: 't1', prompt: '写首诗', status: 'completed', created_at: 10, completed_at: 12,
      context: ctx('mesh-in:a', { meshFrom: 'macbookair' }), result: { cliSessionId: 'cli-1' } },
    { id: 'u1', prompt: 'hi', status: 'completed', created_at: 5, completed_at: 6, context: ctx('mesh-in:b', { meshFrom: '49gateway' }) },
  ];
  const items = I.groupInboundTasks(tasks, { untitled: '未命名' });
  assert.strictEqual(items.length, 2);
  const [a, b] = items;
  assert.strictEqual(a.sessionKey, 'mesh-in:a');
  assert.strictEqual(a.source, 'inbound');
  assert.deepStrictEqual(a.taskIds, ['t1', 't2']);
  assert.strictEqual(a.title, '写首诗');
  assert.strictEqual(a.fromDevice, 'macbookair');
  assert.strictEqual(a.turnCount, 2);
  assert.strictEqual(a.running, true);
  assert.strictEqual(a.cliSessionId, 'cli-1');
  assert.deepStrictEqual(a.conversationTurns.map((t) => t.taskId), ['t1', 't2']);
  assert.strictEqual(b.fromDevice, '49gateway');
  assert.strictEqual(b.running, false);

  // 已经进了本地历史的轮次不再列
  const rest = I.groupInboundTasks(tasks, { skipTaskIds: new Set(['t1', 't2']) });
  assert.deepStrictEqual(rest.map((x) => x.sessionKey), ['mesh-in:b']);
});

test('点开：做完的轮次带完整步骤（系统事件、思考、正文），最后还在跑的那轮单独交出来接着更新', () => {
  const item = { sessionKey: 'mesh-in:a', title: '写首诗' };
  const statuses = [
    { id: 't2', prompt: '再写一首', status: 'running', created_at: 20, context: ctx('mesh-in:a'),
      steps: [{ step_number: 0, step_type: 'thinking', content: '想想', created_at: 21 }] },
    { id: 't1', prompt: '写首诗', status: 'completed', created_at: 10, completed_at: 12, context: ctx('mesh-in:a'),
      result: { cliSessionId: 'cli-1', output: '床前明月光' },
      steps: [
        { step_number: -1, step_type: 'system_event', content: '在默认工作区里跑', created_at: 10 },
        { step_number: 0, step_type: 'thinking', content: '构思', created_at: 11 },
        { step_number: 1, step_type: 'output', content: '床前明月光', created_at: 12 },
      ] },
  ];
  const snap = I.inboundSessionToSnapshot(item, statuses, { aborted: '已停止', noResult: '无结果' });
  assert.strictEqual(snap.conversationTurns.length, 1);
  const turn = snap.conversationTurns[0];
  assert.strictEqual(turn.taskId, 't1');
  assert.strictEqual(turn.user, '写首诗');
  assert.deepStrictEqual(turn.steps.map((s) => s.stepType), ['system_event', 'thinking', 'output']);
  assert.strictEqual(snap.liveTask.id, 't2');
  assert.strictEqual(snap.liveTask.prompt, '再写一首');
  assert.strictEqual(snap.liveTask.steps.length, 1);
  assert.strictEqual(snap.cliSessionId, 'cli-1');
  assert.strictEqual(snap.historyThreadId, 'mesh-in:a');
  assert.strictEqual(snap.sessionWorkingDir, '/ws/demo');

  const done = I.inboundSessionToSnapshot(item, [statuses[1]]);
  assert.strictEqual(done.liveTask, null);
});

test('没点开的派来任务：事件不进任何标签，也不铺进当前会话；点开后才接上', () => {
  const evt = { taskId: 'tx', sessionKey: 'mesh-in:z', agentId: 'claude-code' };
  assert.strictEqual(S.isUnroutedInboundEvent(evt), true);
  assert.strictEqual(S.isUnroutedInboundEvent({ taskId: 'ty', sessionKey: 'claude-code' }), false);
  assert.strictEqual(S.inferSessionKeyFromTask({ id: 'tx', agent_id: 'claude-code', context: { sessionKey: 'mesh-in:z' } }), null);

  S.routeTask('tx', 'claude-code');
  assert.strictEqual(S.isUnroutedInboundEvent(evt), false);
  assert.strictEqual(S.inferSessionKeyFromTask({ id: 'tx', agent_id: 'claude-code', context: { sessionKey: 'mesh-in:z' } }), 'claude-code');

  S.forgetTaskRoute('tx');
  assert.strictEqual(S.isUnroutedInboundEvent(evt), true);
});

test('手机 App 连过来发的：也按会话归成一场，标「手机」，只显示这一轮说的话；路由会话只进智能体路由的列表', () => {
  const wrapped = 'Conversation so far:\nUser: hi\n\nAssistant: 你好\n\nUser: 写首诗\n\nAssistant:';
  assert.strictEqual(I.displayPromptOf(wrapped), '写首诗');
  assert.strictEqual(I.displayPromptOf('hi'), 'hi');
  // 多次重做：剥掉叠上去的提示，只留原始要求
  const once = '上一次的结果不满意，请重新做一遍（对照我的原始要求逐条检查，别遗漏）：\n\n生产一首诗，markdown文件';
  const twice = `上一次的结果不满意，请重新做一遍（对照我的原始要求逐条检查，别遗漏）：\n\n${once}`;
  assert.strictEqual(S.originalRequestOf(once), '生产一首诗，markdown文件');
  assert.strictEqual(S.originalRequestOf(twice), '生产一首诗，markdown文件');
  assert.strictEqual(S.originalRequestOf('生产一首诗，markdown文件'), '生产一首诗，markdown文件');

  const tasks = [
    { id: 'p2', prompt: wrapped, status: 'completed', created_at: 20, context: { sessionKey: 'ios:claude-code:s_1', mode: 'direct' } },
    { id: 'p1', prompt: 'hi', status: 'completed', created_at: 10, context: { sessionKey: 'ios:claude-code:s_1', mode: 'direct' } },
    { id: 'r1', prompt: 'hi', status: 'completed', created_at: 5,
      context: { sessionKey: 'ios:route:agent-router-default:s_2', mode: 'orchestrator' } },
  ];
  assert.deepStrictEqual(tasks.filter((t) => I.inboundBelongsTo(t, 'claude-code')).map((t) => t.id), ['p2', 'p1']);
  assert.deepStrictEqual(tasks.filter((t) => I.inboundBelongsTo(t, '__hub__')).map((t) => t.id), ['r1']);

  const [item] = I.groupInboundTasks(tasks.filter((t) => I.inboundBelongsTo(t, 'claude-code')), { phoneLabel: '手机' });
  assert.strictEqual(item.fromDevice, '手机');
  assert.strictEqual(item.title, 'hi');
  assert.deepStrictEqual(item.conversationTurns.map((t) => t.user), ['hi', '写首诗']);
  assert.strictEqual(S.isUnroutedInboundEvent({ taskId: 'p9', sessionKey: 'ios:claude-code:s_1' }), true);
});

test('游乐场派到我的其他设备：不带本机目录（没选工作区就用那台的默认工作区），聊过就接着那台的会话', () => {
  const remote = { id: 'codex@mine/macmini', mesh: { device: { label: 'macmini' } } };
  const local = { id: 'codex' };
  assert.strictEqual(S.execWorkingDirFor(remote, '/Users/me/proj'), undefined);
  assert.strictEqual(S.execWorkingDirFor(local, '/Users/me/proj/'), '/Users/me/proj');
  assert.strictEqual(S.execWorkingDirFor(local, ''), undefined);
  // 本机执行：会话被自动绑到 mesh 默认目录时，改用上次选的本机目录
  assert.strictEqual(
    S.execWorkingDirFor(local, '/Users/me/.tokenbank/mesh-workspaces/default', '/Users/me/proj'),
    '/Users/me/proj',
  );
  assert.strictEqual(S.localWorkingDirFor('/Users/me/.tokenbank/mesh-workspaces/default', ''), '');
  assert.strictEqual(
    S.localWorkingDirFor('/Users/me/other', '/Users/me/proj'),
    '/Users/me/other',
  );

  const key = 'codex@mine/macmini';
  assert.strictEqual(S.shouldContinueTurn(remote, key, ''), false);
  S.patchStoreSession(key, { conversationTurns: [{ user: 'hi', status: 'completed', taskId: 'mesh:x' }] });
  assert.strictEqual(S.shouldContinueTurn(remote, key, ''), true);
});

test('手机续聊的那一轮在游乐场里执行中、做完归档：气泡只显示这一轮说的话', () => {
  const key = 'codex';
  S.routeTask('p_live', key);
  const prompt = 'Conversation so far:\nUser: Hi\n\nUser: 写首诗\n\nAssistant:';
  S.mergeTaskIntoStore({ id: 'p_live', agent_id: 'codex', status: 'running', prompt, context: { sessionKey: 'ios:codex:s_9' } });
  assert.strictEqual(S.getStoreSession(key).currentUserPrompt, '写首诗');
  S.mergeTaskIntoStore({ id: 'p_live', agent_id: 'codex', status: 'completed', prompt, completed_at: 2, context: { sessionKey: 'ios:codex:s_9' } });
  const turns = S.getStoreSession(key).conversationTurns;
  assert.strictEqual(turns[turns.length - 1].user, '写首诗');
});
