'use strict';
// 后端远程登录：本机放行；远程要主人的 Token Bank 账号令牌，或连接票换来的会话；经反向代理不算本机
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-remote-auth-'));
process.env.TOKENBANK_AUTH_FILE = path.join(DIR, 'remote-auth.json');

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
const jwt = (sub) => `h.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.s`;

test('本机直连不用登录，经反向代理来的要登录', async () => {
  auth._internal.reset();
  auth.setAccountVerifier(null);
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

test('没有用户名密码登录了：只认连接票', async () => {
  auth._internal.reset();
  const srv = await serve();
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: REMOTE, body: JSON.stringify({ username: 'admin', password: 'x' }) });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, 'ticket_required');
  } finally { srv.close(); }
});

test('主人的账号令牌：头、Bearer、参数、Cookie 都认，别人的账号不认，结果缓存', async () => {
  auth._internal.reset();
  const asked = [];
  auth.setAccountVerifier(async (t) => { asked.push(t); return t === jwt('7'); });
  const srv = await serve();
  const base = `http://127.0.0.1:${srv.address().port}`;
  const mine = jwt('7');
  try {
    assert.equal((await fetch(`${base}/api/x`, { headers: { ...REMOTE, 'X-TokenBank-Auth': mine } })).status, 200);
    assert.equal((await fetch(`${base}/api/x`, { headers: { ...REMOTE, Authorization: `Bearer ${mine}` } })).status, 200);
    assert.equal((await fetch(`${base}/api/x?tb_auth=${mine}`, { headers: REMOTE })).status, 200);
    assert.equal((await fetch(`${base}/api/x`, { headers: { ...REMOTE, cookie: `tb_auth=${encodeURIComponent(mine)}` } })).status, 200);
    assert.equal((await fetch(`${base}/api/x`, { headers: { ...REMOTE, 'X-TokenBank-Auth': jwt('8') } })).status, 401);
    assert.equal((await (await fetch(`${base}/api/auth/status`, { headers: { ...REMOTE, 'X-TokenBank-Auth': mine } })).json()).authed, true);
    // 同一个令牌只问一次云端
    assert.equal(asked.filter((t) => t === mine).length, 1);
    // 不像 JWT 的不去问
    assert.equal((await fetch(`${base}/api/x`, { headers: { ...REMOTE, 'X-TokenBank-Auth': 'garbage' } })).status, 401);
    assert.ok(!asked.includes('garbage'));
  } finally { srv.close(); auth.setAccountVerifier(null); }
});

test('连接票：云端验过才发会话，验不过算一次失败；退出后会话失效', async () => {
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
    const h = { 'X-Forwarded-For': '10.1.1.1', 'X-TokenBank-Auth': token };
    assert.equal((await fetch(`${base}/api/x`, { headers: h })).status, 200);
    // 令牌只存哈希
    assert.ok(!fs.readFileSync(process.env.TOKENBANK_AUTH_FILE, 'utf8').includes(token));
    await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: h });
    assert.equal((await fetch(`${base}/api/x`, { headers: h })).status, 401);
    assert.deepEqual(seen, ['forged', 'good']);
    auth.setTicketVerifier(null);
    assert.equal((await (await login('good')).json()).error, 'no_account');
  } finally { srv.close(); }
});

test('一分钟内错 5 次后，票对了也先拒绝', async () => {
  auth._internal.reset();
  auth.setTicketVerifier(async (t) => t === 'good');
  const srv = await serve();
  const base = `http://127.0.0.1:${srv.address().port}`;
  const login = (ticket) => fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'X-Forwarded-For': '10.9.9.9' }, body: JSON.stringify({ ticket }),
  });
  try {
    for (let i = 0; i < 5; i++) assert.equal((await login('wrong')).status, 401);
    assert.equal((await login('good')).status, 429);
  } finally { srv.close(); auth.setTicketVerifier(null); }
});

test('以前密码登录留下的失效 tb_auth 不挡账号 Cookie；没登录时顺手清掉它', async () => {
  auth._internal.reset();
  auth.setAccountVerifier(async (t) => t === jwt('7'));
  const srv = await serve();
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const both = { ...REMOTE, cookie: `tb_auth=stale-session; tb_account=${encodeURIComponent(jwt('7'))}` };
    assert.equal((await fetch(`${base}/api/x`, { headers: both })).status, 200);
    const r = await fetch(`${base}/api/x`, { headers: { ...REMOTE, cookie: 'tb_auth=stale-session' } });
    assert.equal(r.status, 401);
    assert.match(r.headers.get('set-cookie'), /tb_auth=; .*Max-Age=0/);
  } finally { srv.close(); auth.setAccountVerifier(null); }
});
