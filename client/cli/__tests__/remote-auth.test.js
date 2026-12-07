'use strict';
// 后端远程登录：本机放行、远程要令牌、密码错与限流、经反向代理不算本机
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-remote-auth-'));
process.env.TOKENBANK_AUTH_FILE = path.join(DIR, 'remote-auth.json');
process.env.TOKENBANK_USERNAME = 'owner';
process.env.TOKENBANK_PASSWORD = 'pw-123';

const auth = require('../remote-auth');

function serve() {
  const srv = http.createServer(async (req, res) => {
    if (await auth.guard(req, res, req.url.split('?')[0], req.method)) return;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv)));
}

const REMOTE = { 'X-Forwarded-For': '192.168.1.20' };

test('本机直连不用登录，经反向代理来的要登录', async () => {
  auth._internal.reset();
  const srv = await serve();
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    assert.equal((await fetch(`${base}/api/gateway/status`)).status, 200);
    const r = await fetch(`${base}/api/gateway/status`, { headers: REMOTE });
    assert.equal(r.status, 401);
    assert.equal((await r.json()).error, 'auth_required');
    const st = await (await fetch(`${base}/api/auth/status`, { headers: REMOTE })).json();
    assert.deepEqual(st, { product: 'tokenbank', required: true, authed: false });
  } finally { srv.close(); }
});

test('用户名密码对了发令牌，头、参数、Cookie 都能用；退出后失效', async () => {
  auth._internal.reset();
  const srv = await serve();
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const bad = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: REMOTE, body: JSON.stringify({ username: 'owner', password: 'nope' }) });
    assert.equal(bad.status, 401);
    const ok = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: REMOTE, body: JSON.stringify({ username: 'owner', password: 'pw-123' }) });
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('set-cookie'), /tb_auth=.+HttpOnly; SameSite=Strict/);
    const { token } = await ok.json();
    assert.equal((await fetch(`${base}/api/x`, { headers: { ...REMOTE, 'X-TokenBank-Auth': token } })).status, 200);
    assert.equal((await fetch(`${base}/api/x?tb_auth=${token}`, { headers: REMOTE })).status, 200);
    assert.equal((await fetch(`${base}/api/x`, { headers: { ...REMOTE, cookie: `tb_auth=${token}` } })).status, 200);
    // 令牌只存哈希
    assert.ok(!fs.readFileSync(process.env.TOKENBANK_AUTH_FILE, 'utf8').includes(token));
    await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { ...REMOTE, 'X-TokenBank-Auth': token } });
    assert.equal((await fetch(`${base}/api/x`, { headers: { ...REMOTE, 'X-TokenBank-Auth': token } })).status, 401);
  } finally { srv.close(); }
});

test('一分钟内错 5 次后，密码对了也先拒绝', async () => {
  auth._internal.reset();
  const srv = await serve();
  const base = `http://127.0.0.1:${srv.address().port}`;
  const login = (password) => fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'X-Forwarded-For': '10.9.9.9' }, body: JSON.stringify({ username: 'owner', password }),
  });
  try {
    for (let i = 0; i < 5; i++) assert.equal((await login('wrong')).status, 401);
    assert.equal((await login('pw-123')).status, 429);
  } finally { srv.close(); }
});

test('没设密码时生成一个并存哈希，重启后沿用', () => {
  const file = path.join(DIR, 'generated.json');
  const savedEnv = { ...process.env };
  process.env.TOKENBANK_AUTH_FILE = file;
  delete process.env.TOKENBANK_PASSWORD;
  delete require.cache[require.resolve('../remote-auth')];
  const fresh = require('../remote-auth');
  const log = console.log;
  console.log = () => {};
  try {
    const a = fresh.load();
    assert.ok(a.hash && a.salt);
    fresh._internal.reset();
    assert.equal(fresh.load().hash, a.hash);
  } finally {
    console.log = log;
    Object.assign(process.env, savedEnv);
  }
});

test('连接票：云端验过才发会话，验不过算一次失败', async () => {
  auth._internal.reset();
  const seen = [];
  auth.setTicketVerifier(async (ticket) => { seen.push(ticket); return ticket === 'good'; });
  const srv = await serve();
  const base = `http://127.0.0.1:${srv.address().port}`;
  const login = (ticket) => fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'X-Forwarded-For': '10.1.1.1' }, body: JSON.stringify({ ticket }) });
  try {
    const bad = await login('forged');
    assert.equal(bad.status, 401);
    assert.equal((await bad.json()).error, 'bad_ticket');
    const ok = await login('good');
    assert.equal(ok.status, 200);
    const { token } = await ok.json();
    assert.equal((await fetch(`${base}/api/x`, { headers: { 'X-Forwarded-For': '10.1.1.1', 'X-TokenBank-Auth': token } })).status, 200);
    assert.deepEqual(seen, ['forged', 'good']);
    auth.setTicketVerifier(null);
    assert.equal((await (await login('good')).json()).error, 'no_account');
  } finally { srv.close(); }
});
