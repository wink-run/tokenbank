'use strict';
// 桌面版「允许手机连接」：开关、按同名 channel 调用、只开放允许的几组、事件流、读文件
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tb-ra-')));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.LLM_AGENT_CONFIG_DIR = path.join(HOME, '.llm-agent');

const remoteAccess = require('../remote-access');

const realHandlers = new Map();
const ipcMain = {
  handle(ch, fn) { realHandlers.set(ch, fn); },
  removeHandler(ch) { realHandlers.delete(ch); },
};
remoteAccess.installRegistry(ipcMain);

let agentCfg = {};
let port;

function request(urlPath, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let j = null;
        try { j = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, body: j, text });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}
const rpc = (channel, ...args) => request('/api/rpc', { method: 'POST', body: { channel, args }, headers: { 'X-TokenBank-Bridge': '1' } });

test.before(async () => {
  port = await new Promise((resolve) => {
    const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  ipcMain.handle('gateway:status', () => ({ running: true, port: 11430 }));
  ipcMain.handle('apps:list', () => [{ id: 'a' }]);
  ipcMain.handle('resource:openPath', () => 'opened');
  ipcMain.handle('app:setHideDockIcon', () => true);
  ipcMain.handle('agent:execute', (e, x) => { e.sender.send('agent:task:step', { x }); return 'done'; });
  remoteAccess.setup({
    ipcMain,
    port,
    readAgentConfig: () => agentCfg,
    writeAgentConfig: (c) => { agentCfg = c; },
    readLocalConfig: () => ({}),
    gatewayStatus: () => ({ running: true, port: 11430 }),
  });
});
test.after(async () => {
  await remoteAccess.stop();
  fs.rmSync(HOME, { recursive: true, force: true });
});

test('默认关着；打开后管理口能用，关掉就停', async () => {
  const get = realHandlers.get('remoteAccess:get');
  const set = realHandlers.get('remoteAccess:set');
  assert.equal(get().enabled, false);
  await assert.rejects(request('/api/gateway/status'));
  const on = await set({}, true);
  assert.equal(on.running, true);
  assert.equal(agentCfg.remote_access.enabled, true);
  assert.equal((await request('/api/gateway/status')).body.running, true);
  const off = await set({}, false);
  assert.equal(off.running, false);
  await assert.rejects(request('/api/gateway/status'));
  await set({}, true);
});

test('rpc：同名 channel；弹窗、开本机程序和别的组调不到', async () => {
  assert.deepEqual((await rpc('apps:list')).body, { ok: true, result: [{ id: 'a' }] });
  assert.equal((await rpc('resource:openPath', '/x')).status, 404);
  assert.equal((await rpc('app:setHideDockIcon', true)).status, 404);
  assert.equal((await rpc('nope:x')).status, 404);
  // 没带自定义头：拒绝（挡住表单提交）
  assert.equal((await request('/api/rpc', { method: 'POST', body: { channel: 'apps:list' } })).status, 403);
  const ping = (await request('/api/bridge/ping')).body;
  assert.ok(ping.channels.includes('apps:list'));
  assert.ok(!ping.channels.includes('resource:openPath'));
  assert.ok(!ping.channels.includes('remoteAccess:set'));
});

test('别的网站来的请求挡掉，App 来源给跨域头', async () => {
  const evil = await request('/api/gateway/status', { headers: { Origin: 'https://evil.example' } });
  assert.equal(evil.status, 403);
  const app = await request('/api/gateway/status', { headers: { Origin: 'capacitor://localhost' } });
  assert.equal(app.headers['access-control-allow-origin'], 'capacitor://localhost');
  const android = await request('/api/gateway/status', { headers: { Origin: 'https://localhost' } });
  assert.equal(android.status, 200);
  assert.equal(android.headers['access-control-allow-origin'], 'https://localhost');
  const localPage = await request('/api/gateway/status', { headers: { Origin: 'https://localhost:8443' } });
  assert.equal(localPage.status, 403);
});

test('事件流：远程调用里的进度推给连上来的手机', async () => {
  const got = await new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port, path: '/api/events' }, (res) => {
      let buf = '';
      res.on('data', (c) => {
        buf += c;
        const m = /data: (.+)\n\n/.exec(buf);
        if (m) { req.destroy(); resolve(JSON.parse(m[1])); }
      });
      setTimeout(() => rpc('agent:execute', 1).catch(reject), 50);
    });
    req.on('error', () => {});
  });
  assert.deepEqual(got, { channel: 'agent:task:step', data: { x: 1 } });
});

test('读文件：令牌换取、只限允许的目录', async () => {
  const file = path.join(HOME, 'pic.txt');
  fs.writeFileSync(file, 'hello');
  const tok = (await request('/api/auth/url-token', { method: 'POST' })).body.token;
  const r = await request(`/api/fs/${tok}${encodeURI(file)}`);
  assert.equal(r.status, 200);
  assert.equal(r.text, 'hello');
  assert.equal((await request(`/api/fs/${tok}/etc/hosts`)).status, 403);
  // 系统浏览器打开的 HTML 要能跑脚本，但不能拿到管理口同源身份
  const html = path.join(HOME, 'page.html');
  fs.writeFileSync(html, '<button onclick="this.textContent=1">x</button>');
  const page = await request(`/api/fs/${tok}${encodeURI(html)}`);
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /allow-scripts/);
  assert.doesNotMatch(page.headers['content-security-policy'], /allow-same-origin/);
});
