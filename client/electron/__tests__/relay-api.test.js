'use strict';
// 手机经官方中继连桌面版：Docker 版那套 /api/* 接到桌面版已注册的 IPC handler，bridge 走同一份 ipc-bridge
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');

const relay = require('../relay-api');

// 假的 ipcMain / app：capture 之后注册的 handler 都能被手机调到
const registered = new Map();
const ipcMain = {
  handle(ch, fn) { registered.set(ch, fn); },
  removeHandler(ch) { registered.delete(ch); },
};
const app = new EventEmitter();
relay.capture(ipcMain, app);

ipcMain.handle('gateway:status', () => ({ running: true, port: 0 }));
ipcMain.handle('gateway:getLog', () => ['a', 'b']);
ipcMain.handle('localStats:query', (_e, days) => ({ days }));
ipcMain.handle('apps:update', (_e, d) => ({ updated: d }));
ipcMain.handle('config:read', () => ({ keep: 1, providers: ['old'] }));
let written = null;
ipcMain.handle('config:write', (_e, cfg) => { written = cfg; });
ipcMain.handle('resource:listResources', (e, opts) => ({ hasSender: !!e.sender, opts }));

function ask(msg) {
  return new Promise((resolve) => {
    const out = [];
    relay.onMessage({ tid: 't1', ...msg }, (m) => {
      out.push(m);
      if (m.type === 'tunnel_response') resolve({ ...m, body: JSON.parse(m.body), all: out });
    });
  });
}

test('Docker 版接口按同名 handler 回，形状和 admin-api 一样', async () => {
  assert.deepEqual((await ask({ type: 'tunnel_request', method: 'GET', path: '/api/gateway/log' })).body, { log: ['a', 'b'] });
  assert.deepEqual((await ask({ type: 'tunnel_request', method: 'GET', path: '/api/local-stats?days=7' })).body, { days: 7 });
  const upd = await ask({ type: 'tunnel_request', method: 'PUT', path: '/api/apps/my%20app', body: JSON.stringify({ name: 'x' }) });
  assert.deepEqual(upd.body, { updated: { name: 'x', id: 'my app' } });
  await ask({ type: 'tunnel_request', method: 'POST', path: '/api/config', body: JSON.stringify({ providers: ['new'] }) });
  assert.deepEqual(written, { keep: 1, providers: ['new'] });
});

test('手机退出登录不动桌面版的登录；没有的接口回 404', async () => {
  assert.deepEqual((await ask({ type: 'tunnel_request', method: 'DELETE', path: '/api/user-session' })).body, { ok: true });
  assert.equal((await ask({ type: 'tunnel_request', method: 'GET', path: '/api/nope' })).status, 404);
  assert.equal((await ask({ type: 'tunnel_request', method: 'GET', path: '/api/auth/status' })).body.authed, true);
});

test('bridge 用 ipc-bridge 同一份代码调真的 handler，只放行白名单', async () => {
  const ok = await ask({
    type: 'tunnel_request', method: 'POST', path: '/api/bridge/invoke',
    body: JSON.stringify({ channel: 'resource:listResources', args: [{ q: 1 }] }),
  });
  assert.deepEqual(ok.body, { ok: true, result: { hasSender: true, opts: { q: 1 } } });
  const denied = await ask({
    type: 'tunnel_request', method: 'POST', path: '/api/bridge/invoke',
    body: JSON.stringify({ channel: 'gateway:restart', args: [] }),
  });
  assert.equal(denied.status, 404);
});

test('事件流：窗口发的事件推给手机，手机断开后停', async () => {
  const chunks = [];
  relay.onMessage({ type: 'tunnel_request', tid: 's1', method: 'GET', path: '/api/bridge/events' }, (m) => chunks.push(m));
  await new Promise((r) => setImmediate(r));
  relay._internal.events.emit('event', 'agent:task:step', { n: 1 });
  relay.onMessage({ type: 'tunnel_close', tid: 's1' }, () => {});
  relay._internal.events.emit('event', 'agent:task:step', { n: 2 });
  const text = chunks.map((c) => c.chunk).join('');
  assert.ok(chunks.every((c) => c.type === 'tunnel_event' && c.tid === 's1'));
  assert.match(text, /"n":1/);
  assert.doesNotMatch(text, /"n":2/);
});
