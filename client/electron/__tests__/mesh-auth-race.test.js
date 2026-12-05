// 测试 mesh 启动锁和 meshKey 验证：防止并发启动导致的认证竞态问题
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

test('startFromConfig 并发调用时有启动锁保护', async () => {
  // 模拟 glue 模块的关键部分
  let node = null;
  let startMutex = null;
  let startCount = 0;
  
  async function startFromConfig() {
    // 启动锁：防止并发调用创建多个 node 实例
    if (startMutex) {
      await startMutex;
      return node;
    }
    
    if (node) return node;
    
    // 创建启动锁
    let resolveMutex;
    startMutex = new Promise((resolve) => { resolveMutex = resolve; });
    
    try {
      startCount++;
      // 模拟异步启动过程
      await new Promise((resolve) => setTimeout(resolve, 10));
      node = { id: startCount, meshKey: `tbm_${crypto.randomBytes(24).toString('hex')}` };
      return node;
    } finally {
      // 释放启动锁
      resolveMutex();
      startMutex = null;
    }
  }
  
  // 并发调用 startFromConfig
  const [n1, n2, n3] = await Promise.all([
    startFromConfig(),
    startFromConfig(),
    startFromConfig(),
  ]);
  
  // 应该返回同一个 node 实例
  assert.strictEqual(n1, n2, '并发调用应返回同一实例');
  assert.strictEqual(n2, n3, '并发调用应返回同一实例');
  assert.strictEqual(startCount, 1, '只应该启动一次');
});

test('替换 node 前先 stop 旧实例', async () => {
  let node = null;
  let startMutex = null;
  let stopCalled = false;
  
  async function stop() {
    stopCalled = true;
    const n = node;
    node = null;
    if (n) n.stopped = true;
  }
  
  async function startFromConfig({ forceRestart = false } = {}) {
    if (startMutex) {
      await startMutex;
      return node;
    }
    
    if (node && !forceRestart) return node;
    
    let resolveMutex;
    startMutex = new Promise((resolve) => { resolveMutex = resolve; });
    
    try {
      // 如果已有 node，先停止旧实例再创建新的
      if (node) {
        await stop();
      }
      
      await new Promise((resolve) => setTimeout(resolve, 5));
      node = { 
        id: Date.now(), 
        meshKey: `tbm_${crypto.randomBytes(24).toString('hex')}`,
        stopped: false,
      };
      return node;
    } finally {
      resolveMutex();
      startMutex = null;
    }
  }
  
  const n1 = await startFromConfig();
  assert.ok(n1, '第一次启动应成功');
  
  stopCalled = false;
  const n2 = await startFromConfig({ forceRestart: true });
  
  assert.ok(stopCalled, '替换前应调用 stop');
  assert.strictEqual(n1.stopped, true, '旧实例应被标记为 stopped');
  assert.notStrictEqual(n1, n2, '应该是不同的实例');
  assert.strictEqual(n2.stopped, false, '新实例不应被停止');
});

test('meshKey 验证：只认当前 node 的 key', () => {
  const node1 = { meshKey: `tbm_${crypto.randomBytes(24).toString('hex')}` };
  const node2 = { meshKey: `tbm_${crypto.randomBytes(24).toString('hex')}` };
  
  function isMeshKey(key, currentNode) {
    if (!currentNode) return false;
    const k = String(key || '');
    return k.length === currentNode.meshKey.length 
      && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(currentNode.meshKey));
  }
  
  // node1 的 key 只在 node1 上验证通过
  assert.strictEqual(isMeshKey(node1.meshKey, node1), true, 'node1 的 key 应在 node1 上验证通过');
  assert.strictEqual(isMeshKey(node1.meshKey, node2), false, 'node1 的 key 不应在 node2 上验证通过');
  
  // node2 的 key 只在 node2 上验证通过
  assert.strictEqual(isMeshKey(node2.meshKey, node2), true, 'node2 的 key 应在 node2 上验证通过');
  assert.strictEqual(isMeshKey(node2.meshKey, node1), false, 'node2 的 key 不应在 node1 上验证通过');
  
  // 空 key 或 node 应失败
  assert.strictEqual(isMeshKey('', node1), false, '空 key 应验证失败');
  assert.strictEqual(isMeshKey(node1.meshKey, null), false, 'node 为空应验证失败');
});

test('401 日志不泄露密钥原文', () => {
  const logs = [];
  
  function logAuthFailure(key, isMeshKey, nodePresent) {
    const keyKind = !key ? 'empty' : key.startsWith('tbm_') ? 'tbm_' : key.startsWith('sk-local_') ? 'sk-local_' : 'other';
    logs.push({
      keyKind,
      len: key?.length || 0,
      isMeshKey,
      nodePresent,
    });
  }
  
  // 测试不同类型的 key
  logAuthFailure('', false, true);
  assert.strictEqual(logs[0].keyKind, 'empty', '空 key 应标记为 empty');
  assert.strictEqual(logs[0].len, 0, '空 key 长度应为 0');
  
  logs.length = 0;
  logAuthFailure('tbm_' + 'x'.repeat(48), false, true);
  assert.strictEqual(logs[0].keyKind, 'tbm_', 'mesh key 应标记为 tbm_');
  assert.strictEqual(logs[0].len, 52, '应记录长度');
  
  logs.length = 0;
  logAuthFailure('sk-local_' + 'x'.repeat(32), false, true);
  assert.strictEqual(logs[0].keyKind, 'sk-local_', 'agent key 应标记为 sk-local_');
  
  logs.length = 0;
  logAuthFailure('sk-proj-xxx', false, false);
  assert.strictEqual(logs[0].keyKind, 'other', '其他 key 应标记为 other');
  assert.strictEqual(logs[0].nodePresent, false, '应记录 node 状态');
  
  // 验证日志中没有完整密钥
  logs.forEach((log) => {
    assert.ok(!log.key, '日志不应包含原始 key');
    assert.ok(log.keyKind, '应包含 key 类型');
    assert.ok(typeof log.len === 'number', '应包含长度');
  });
});

test('并发启动时不会创建孤立节点', async () => {
  let node = null;
  let startMutex = null;
  const allNodes = [];
  
  async function startFromConfig() {
    if (startMutex) {
      await startMutex;
      return node;
    }
    
    if (node) return node;
    
    let resolveMutex;
    startMutex = new Promise((resolve) => { resolveMutex = resolve; });
    
    try {
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 20));
      const newNode = { 
        id: allNodes.length, 
        meshKey: `tbm_${crypto.randomBytes(24).toString('hex')}`,
        created: Date.now(),
      };
      allNodes.push(newNode);
      node = newNode;
      return node;
    } finally {
      resolveMutex();
      startMutex = null;
    }
  }
  
  // 大量并发启动
  const promises = Array.from({ length: 20 }, () => startFromConfig());
  const results = await Promise.all(promises);
  
  // 验证只创建了一个节点
  assert.strictEqual(allNodes.length, 1, '即使大量并发也只应创建一个节点');
  
  // 验证所有返回值都是同一个实例
  const first = results[0];
  results.forEach((r, i) => {
    assert.strictEqual(r, first, `结果 ${i} 应与第一个结果相同`);
  });
});
