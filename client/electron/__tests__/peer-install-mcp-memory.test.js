'use strict';
// MCP / 记忆装到其他设备：打包不带本机绑定，密钥跟开关；对端同名更新。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-peer-install-'));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

const localStats = require('../local-stats');
const mcpManager = require('../mcp-manager');
const memory = require('../agent-memory');
const configLoader = require('../../shared/config-loader');

function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-peer-install-db-'));
  localStats.close();
  mcpManager._seeded = false;
  assert.ok(localStats.init(dir, { force: true }));
  const origSync = mcpManager.syncToClients;
  mcpManager.syncToClients = () => ({ success: true, results: [] });
  try { return fn(localStats.getDb()); } finally {
    mcpManager.syncToClients = origSync;
    localStats.close();
    mcpManager._seeded = false;
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

test('MCP 打包不带应用绑定；密钥开关关着时不带环境变量', (t) => {
  withDb(() => {
    t.mock.method(configLoader, 'readAgentConfig', () => ({ sync_account_secrets: false }));
    mcpManager.init();
    const saved = mcpManager.saveServer({
      name: 'deepseek_search',
      display_name: 'DeepSeek Search',
      type: 'http',
      url: 'https://api.deepseek.com/v1/tools/search',
      tool_kind: 'api',
      metadata: {
        tool_kind: 'api',
        method: 'POST',
        description: '搜索网页',
        headers: { Authorization: 'Bearer secret' },
        body: '{"query":"x"}',
        gateway_clients: ['cursor'],
      },
      skipAutoSync: true,
    });
    const packed = mcpManager.packForPeer(saved.server.id);
    assert.equal(packed.type, 'mcp');
    assert.equal(packed.name, 'deepseek_search');
    assert.equal(packed.tool_kind, 'api');
    assert.equal(packed.url, 'https://api.deepseek.com/v1/tools/search');
    assert.equal(packed.headers, undefined);
    assert.equal(packed.env, undefined);
    assert.equal(packed.gateway_clients, undefined);
  });
});

test('MCP 装到对端：新建不自动绑应用，同名再装则更新', (t) => {
  withDb((db) => {
    t.mock.method(configLoader, 'readAgentConfig', () => ({ sync_account_secrets: true }));
    mcpManager.init();
    const first = mcpManager.installFromPeer({
      type: 'mcp',
      name: 'deepseek_search',
      display_name: 'DeepSeek Search',
      description: '搜索网页',
      tool_kind: 'api',
      mcp_type: 'http',
      url: 'https://api.deepseek.com/v1/tools/search',
      method: 'POST',
      body: '{"query":"x"}',
      headers: { Authorization: 'Bearer secret' },
    });
    assert.equal(first.success, true);
    assert.equal(first.updated, false);
    const row = mcpManager.getServer(first.id);
    assert.equal(row.metadata.headers.Authorization, 'Bearer secret');
    assert.deepEqual(row.gateway_clients, []);

    const again = mcpManager.installFromPeer({
      type: 'mcp',
      name: 'deepseek_search',
      display_name: 'DeepSeek Search',
      description: '搜索网页并返回摘要',
      tool_kind: 'api',
      mcp_type: 'http',
      url: 'https://api.deepseek.com/v1/tools/search',
      method: 'POST',
    });
    assert.equal(again.updated, true);
    assert.equal(again.id, first.id);
    const updated = mcpManager.getServer(first.id);
    assert.equal(updated.metadata.description, '搜索网页并返回摘要');
    // 第二次没带密钥，本机原来的请求头还在
    assert.equal(updated.metadata.headers.Authorization, 'Bearer secret');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mcp_servers WHERE name = ?').get('deepseek_search').n, 1);
  });
});

test('自带 MCP 不能打包到其他设备', () => {
  withDb(() => {
    mcpManager.init();
    assert.throws(() => mcpManager.packForPeer('tokenbank'), /自带/);
  });
});

test('记忆装到对端：同内容视为更新，项目目录不存在也能写入', () => {
  const db = new Database(':memory:');
  const owner = 'alice';
  const api = memory.store(db, owner);
  const saved = api('save', { scope: 'personal', content: '使用简体中文', pinned: true });
  const packed = memory.packForPeer(db, owner, saved.id);
  assert.equal(packed.type, 'memory');
  assert.equal(packed.content, '使用简体中文');
  assert.equal(packed.pinned, true);

  const other = new Database(':memory:');
  const installed = memory.installFromPeer(other, owner, packed);
  assert.equal(installed.updated, false);
  const again = memory.installFromPeer(other, owner, packed);
  assert.equal(again.updated, true);
  assert.equal(memory.store(other, owner)('list').length, 1);

  const project = memory.installFromPeer(other, owner, {
    type: 'memory',
    scope: 'project',
    target: '/no/such/project',
    content: '这个项目用 pnpm',
  });
  assert.equal(project.success, true);
  const rows = memory.store(other, owner)('list');
  assert.ok(rows.some((r) => r.scope === 'project' && r.target === '/no/such/project'));
  db.close();
  other.close();
});
