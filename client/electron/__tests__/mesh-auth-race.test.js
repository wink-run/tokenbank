// 测试 mesh 启动锁和 meshKey 验证：防止并发启动导致的认证竞态问题
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

// 测试用的 promise 链式 mutex 实现
function createStartChainMutex() {
  let startChain = Promise.resolve();
  let node = null;
  let startCount = 0;
  
  async function startFromConfig() {
    // 启动锁：所有调用都排队，确保串行执行
    let release;
    const prev = startChain;
    startChain = new Promise((r) => { release = r; });
    await prev;
    
    try {
      if (node) return node;
      
      startCount++;
      // 模拟异步启动过程
      await new Promise((resolve) => setTimeout(resolve, 10));
      node = { id: startCount, meshKey: `tbm_${crypto.randomBytes(24).toString('hex')}` };
      return node;
    } finally {
      release();
    }
  }
  
  return { startFromConfig, getNode: () => node, getStartCount: () => startCount };
}

test('startFromConfig 并发调用时有启动锁保护', async () => {
  const { startFromConfig, getNode, getStartCount } = createStartChainMutex();
  
  // 并发调用 startFromConfig
  const [n1, n2, n3] = await Promise.all([
    startFromConfig(),
    startFromConfig(),
    startFromConfig(),
  ]);
  
  // 应该返回同一个 node 实例
  assert.strictEqual(n1, n2, '并发调用应返回同一实例');
  assert.strictEqual(n2, n3, '并发调用应返回同一实例');
  assert.strictEqual(getStartCount(), 1, '只应该启动一次');
  assert.strictEqual(getNode(), n1, 'node 应该被设置');
});

test('替换 node 前先 stop 旧实例', async () => {
  let startChain = Promise.resolve();
  let node = null;
  let stopCalled = false;
  
  async function stop() {
    stopCalled = true;
    const n = node;
    node = null;
    if (n) n.stopped = true;
  }
  
  async function startFromConfig({ needsRebuild = false } = {}) {
    let release;
    const prev = startChain;
    startChain = new Promise((r) => { release = r; });
    await prev;
    
    try {
      // 模拟重建场景：即使有 node，也需要重建
      if (node && !needsRebuild) return node;
      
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
      release();
    }
  }
  
  const n1 = await startFromConfig();
  assert.ok(n1, '第一次启动应成功');
  
  stopCalled = false;
  const n2 = await startFromConfig({ needsRebuild: true });
  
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
    const keyKind = !key ? 'empty' : key.startsWith('tbm_') ? 'tbm_' : key.startsWith('sk-local-') ? 'sk-local-' : 'other';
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
  logAuthFailure('sk-local-' + 'x'.repeat(32), false, true);
  assert.strictEqual(logs[0].keyKind, 'sk-local-', 'agent key 应标记为 sk-local- (带连字符)');
  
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
  let startChain = Promise.resolve();
  let node = null;
  const allNodes = [];
  
  async function startFromConfig() {
    let release;
    const prev = startChain;
    startChain = new Promise((r) => { release = r; });
    await prev;
    
    try {
      if (node) return node;
      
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
      release();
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

test('promise 链式 mutex 在快速并发下防止竞态', async () => {
  // 模拟破坏性场景：两个调用几乎同时开始，都看到 node === null
  let startChain = Promise.resolve();
  let node = null;
  const checkpoints = [];
  
  async function startFromConfig(id) {
    checkpoints.push(`${id}-enter`);
    let release;
    const prev = startChain;
    startChain = new Promise((r) => { release = r; });
    checkpoints.push(`${id}-acquired-chain`);
    await prev;
    checkpoints.push(`${id}-awaited-prev`);
    
    try {
      if (node) {
        checkpoints.push(`${id}-found-existing`);
        return node;
      }
      
      checkpoints.push(`${id}-creating`);
      // 模拟异步创建
      await new Promise((resolve) => setTimeout(resolve, 5));
      node = { id };
      checkpoints.push(`${id}-created`);
      return node;
    } finally {
      release();
      checkpoints.push(`${id}-released`);
    }
  }
  
  // 两个调用几乎同时启动
  const [n1, n2] = await Promise.all([
    startFromConfig('A'),
    startFromConfig('B'),
  ]);
  
  // 应该返回同一个实例
  assert.strictEqual(n1, n2, '两个并发调用应返回同一实例');
  
  // 验证执行顺序：B 应该在 A 完成后才开始创建
  const aAwaited = checkpoints.indexOf('A-awaited-prev');
  const bAwaited = checkpoints.indexOf('B-awaited-prev');
  const aReleased = checkpoints.indexOf('A-released');
  
  assert.ok(aAwaited >= 0 && bAwaited >= 0 && aReleased >= 0, '关键检查点应存在');
  assert.ok(bAwaited > aReleased, 'B 应该在 A 释放锁后才开始执行内部逻辑');
  
  // 验证 B 找到了 A 创建的 node
  assert.ok(checkpoints.includes('B-found-existing'), 'B 应该找到现有节点');
  assert.ok(!checkpoints.includes('B-creating'), 'B 不应该尝试创建新节点');
});
