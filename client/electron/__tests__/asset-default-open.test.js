'use strict';
// 新装或新建的提示词默认对所有已纳管智能体开放；用户全部撤下后，启动时不再放回去。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-asset-open-'));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.LLM_AGENT_CONFIG_DIR = path.join(HOME, '.llm-agent');

const localStats = require('../local-stats');
assert.ok(localStats.init(path.join(HOME, '.tokenbank'), { force: true }));
const rm = require('../resource-manager');
const gw = require('../mcp-gateway-targets');
const mcpManager = require('../mcp-manager');
rm.init();

function agentIdsFor(resourceId) {
  return localStats.getDb().prepare(
    'SELECT agent_id FROM resource_projections WHERE resource_id = ? ORDER BY agent_id',
  ).all(resourceId).map((r) => r.agent_id);
}

test('新建提示词默认投到全部已纳管应用', () => {
  const origManaged = gw.listManagedAppTargetIds;
  const origSync = mcpManager.syncToClients;
  gw.listManagedAppTargetIds = () => new Set(['codex', 'cursor']);
  mcpManager.syncToClients = () => ({ success: true, results: [] });
  try {
    const saved = rm.saveResource({
      type: 'prompt', name: 'open-all', display_name: 'Open', content: '正文',
    });
    assert.deepEqual(agentIdsFor(saved.resource.id), ['codex', 'cursor']);
    assert.equal(rm.getResource(saved.resource.id).metadata.default_opened, true);

    // 用户全部撤下后，启动补齐不再放回去
    for (const agentId of ['codex', 'cursor']) {
      rm.unproject({ resourceId: saved.resource.id, agentId, byUser: true });
    }
    assert.deepEqual(agentIdsFor(saved.resource.id), []);
    const again = rm.ensurePromptsInManagedApps();
    assert.equal(again.added, 0);
    assert.deepEqual(agentIdsFor(saved.resource.id), []);
  } finally {
    gw.listManagedAppTargetIds = origManaged;
    mcpManager.syncToClients = origSync;
  }
});

test('从未开放过的旧提示词，启动时补投到全部已纳管应用', () => {
  const origManaged = gw.listManagedAppTargetIds;
  const origSync = mcpManager.syncToClients;
  gw.listManagedAppTargetIds = () => new Set(['codex', 'cursor']);
  mcpManager.syncToClients = () => ({ success: true, results: [] });
  try {
    // 先关掉默认开放，模拟升级前装上、库里还没有投射的提示词
    gw.listManagedAppTargetIds = () => new Set();
    const saved = rm.saveResource({
      type: 'prompt', name: 'legacy-closed', display_name: 'Legacy', content: '旧的',
    });
    assert.deepEqual(agentIdsFor(saved.resource.id), []);
    gw.listManagedAppTargetIds = () => new Set(['codex', 'cursor']);
    const r = rm.ensurePromptsInManagedApps();
    assert.equal(r.added, 1);
    assert.deepEqual(agentIdsFor(saved.resource.id), ['codex', 'cursor']);
  } finally {
    gw.listManagedAppTargetIds = origManaged;
    mcpManager.syncToClients = origSync;
  }
});
