'use strict';
// 手机经官方中继连桌面版：Docker 版那套 /api/* 接到桌面版已注册的 IPC handler，bridge 走同一份 ipc-bridge
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const os = require('os');
const path = require('path');
const fs = require('fs');

// 局域网直连的登录状态写到临时目录
process.env.TOKENBANK_AUTH_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tb-lan-')), 'remote-auth.json');
process.env.LLM_AGENT_CONFIG_DIR = path.dirname(process.env.TOKENBANK_AUTH_FILE);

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

// ── 同一网络里直连 ──
function lanReq(method, url, { ip = '192.168.1.9', headers = {}, body = '' } = {}) {
  const req = Readable.from(body ? [body] : []);
  Object.assign(req, { method, url, headers: { host: '192.168.1.20:11431', ...headers }, socket: { remoteAddress: ip } });
  return req;
}
function lanRes() {
  return new Promise((resolve) => {
    const res = {
      headers: {}, status: 0, buf: '',
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      getHeader(k) { return this.headers[k.toLowerCase()]; },
      removeHeader(k) { delete this.headers[k.toLowerCase()]; },
      writeHead(st, h = {}) { this.status = st; Object.entries(h).forEach(([k, v]) => this.setHeader(k, v)); return this; },
      write(c) { this.buf += c; return true; },
      end(c) { if (c) this.buf += c; resolve({ status: this.status, body: this.buf ? JSON.parse(this.buf) : null }); },
      on() {},
    };
    res.promise = null;
    lanRes.last = res;
  });
}
async function lan(method, url, opts) {
  const done = lanRes();
  await relay._internal.serveLan(lanReq(method, url, opts), lanRes.last);
  return done;
}

test('同一网络直连：凭云端验过的连接票登录，之后和中继一样调桌面版的 handler', async () => {
  const remoteAuth = require('../../cli/remote-auth');
  remoteAuth.setTicketVerifier(async (t) => t === 'good');
  assert.equal((await lan('GET', '/api/gateway/log', { ip: '127.0.0.1' })).status, 403);
  assert.equal((await lan('GET', '/api/gateway/log')).status, 401);
  assert.equal((await lan('POST', '/api/auth/login', { body: JSON.stringify({ ticket: 'bad' }) })).status, 401);
  const login = await lan('POST', '/api/auth/login', { body: JSON.stringify({ ticket: 'good' }) });
  assert.equal(login.status, 200);
  const authed = { headers: { 'x-tokenbank-auth': login.body.token } };
  assert.deepEqual((await lan('GET', '/api/gateway/log', authed)).body, { log: ['a', 'b'] });
  assert.equal((await lan('GET', '/api/auth/status', authed)).body.authed, true);
  await lan('POST', '/api/config', { ...authed, body: JSON.stringify({ providers: ['lan'] }) });
  assert.deepEqual(written, { keep: 1, providers: ['lan'] });
});
