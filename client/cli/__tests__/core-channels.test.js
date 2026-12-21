'use strict';
// Docker 版：网关 / 统计 / 本机配置走与桌面版同一份 handler（electron/ipc-handlers-core.js），
// 新入口 /api/rpc 和旧的 REST 路径结果一致
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-core-'));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

const adminApi = require('../admin-api');
let port;
const synced = [];
const mockGateway = {
  getStatus: () => ({ running: true, port: 11430 }),
  getLog: () => [{ line: 'x' }],
  restart: () => true,
  setRouterModelMap: (m) => synced.push(m),
};

function request(urlPath, { method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { 'X-TokenBank-Bridge': '1' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, body: j });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}
const rpc = (channel, ...args) => request('/api/rpc', { method: 'POST', body: { channel, args } });

test.before(async () => {
  await new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      port = s.address().port;
      s.close(() => { adminApi.start(port, mockGateway, '127.0.0.1'); setTimeout(resolve, 80); });
    });
  });
});
test.after(() => {
  adminApi.stop();
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('路由：rpc 和旧 REST 写的是同一份，网关跟着更新', async () => {
  const viaRpc = await rpc('localConfig:createSceneRoute', { scene_name: 'A', steps: [{ model: 'm1' }], tier: 'free' });
  assert.equal(viaRpc.status, 200);
  assert.equal(viaRpc.body.ok, true);
  assert.equal(viaRpc.body.result.tier, 'free'); // 旧 Docker 实现会丢掉 tier
  const viaRest = await request('/api/local-config/routes', { method: 'POST', body: { scene_name: 'B', steps: [{ model: 'm2' }] } });
  assert.equal(viaRest.status, 200);
  const lc = await rpc('localConfig:get');
  assert.deepEqual(lc.body.result.scene_routes.map((r) => r.scene_name), ['A', 'B']);
  const last = synced[synced.length - 1];
  assert.ok(last[viaRpc.body.result.model_key]);
  assert.ok(last[viaRest.body.model_key]);

  const upd = await request(`/api/local-config/routes/${viaRest.body.id}`, { method: 'PUT', body: { scene_name: 'B2', steps: [{ model: 'm3' }] } });
  assert.equal(upd.body.scene_name, 'B2');
  assert.equal((await request('/api/local-config/routes/nope', { method: 'PUT', body: { scene_name: 'x' } })).status, 404);
  await rpc('localConfig:deleteSceneRoute', viaRpc.body.result.id);
  assert.deepEqual((await request('/api/local-config')).body.scene_routes.map((r) => r.scene_name), ['B2']);
});

test('密钥、策略组、网关状态、统计', async () => {
  const k = (await request('/api/local-config/keys', { method: 'POST', body: { note: 'n' } })).body;
  assert.match(k.key, /^sk-local-/);
  const bound = await request(`/api/local-config/keys/${k.id}/bind`, { method: 'POST', body: { model_key: 'mk' } });
  assert.equal(bound.body.model_key, 'mk');
  const p = await rpc('policies:create', { name: 'Fast Path', strategy: 'latency', providers: ['a'] });
  assert.equal(p.body.result.id, 'fast-path');
  assert.equal((await rpc('policies:list')).body.result.length, 1);
  assert.equal((await rpc('gateway:status')).body.result.running, true);
  assert.deepEqual((await rpc('gateway:getLog')).body.result, [{ line: 'x' }]);
  const stats = await request('/api/local-stats?days=1');
  assert.equal(stats.status, 200);
  assert.ok(Array.isArray(stats.body.app_usage));
});

test('网关 Key 重置后换成新钥匙', async () => {
  const before = String((await rpc('localConfig:get')).body.result.agent_api_key || '');
  const regen = (await rpc('localConfig:regenAgentKey')).body.result;
  assert.equal(regen.ok, true);
  assert.match(regen.api_key, /^sk-local-/);
  assert.notEqual(regen.api_key, before);
  assert.equal((await rpc('localConfig:get')).body.result.agent_api_key, regen.api_key);
  const rest = (await request('/api/local-config/agent-key/regen', { method: 'POST' })).body;
  assert.equal(rest.ok, true);
  assert.match(rest.api_key, /^sk-local-/);
  assert.notEqual(rest.api_key, regen.api_key);
});

test('未开放的 channel 调不到', async () => {
  const r = await rpc('app:setHideDockIcon', true);
  assert.equal(r.status, 404);
});

test('应用纳管、设备代理、设备信息：rpc 与旧 REST 同一份', async () => {
  const created = (await rpc('apps:create', { name: 'K', link_method: 'api-key' })).body.result;
  assert.ok(created.id);
  const viaRest = (await request('/api/apps')).body;
  assert.ok(viaRest.some((a) => a.id === created.id));
  const upd = await request(`/api/apps/${encodeURIComponent(created.id)}`, { method: 'PUT', body: { name: 'K2' } });
  assert.equal(upd.body.name, 'K2');
  assert.equal((await rpc('apps:update', { id: 'nope', name: 'x' })).body.result, null);
  const regen = (await rpc('apps:regenKey', created.id)).body.result;
  assert.match(regen.api_key, /^sk-local-/);
  await rpc('apps:delete', created.id);
  assert.ok(!(await rpc('apps:list')).body.result.some((a) => a.id === created.id));
  assert.equal(typeof (await rpc('agent:status')).body.result.running, 'boolean');
  assert.ok((await rpc('device:identity')).body.result.device_id);
  assert.equal((await rpc('config:merge', { foo: 1 })).body.result.ok, true);
  assert.equal((await rpc('config:read')).body.result.foo, 1);
});
