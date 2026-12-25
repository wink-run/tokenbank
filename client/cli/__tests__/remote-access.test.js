'use strict';
// 管理口远程访问：谁能调用、短时效令牌、读文件只限允许的目录
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tb-remote-')));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

const remoteAuth = require('../../shared/remote-auth');
const fileServe = require('../../shared/file-serve');

function fakeReq(ip, headers = {}) {
  return { socket: { remoteAddress: ip }, headers, method: 'GET' };
}
function jwtFor(sub) {
  const b = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b({ alg: 'HS256' })}.${b({ sub: String(sub), exp: 9999999999 })}.sig`;
}

test('本机回环直接放行', async () => {
  assert.equal((await remoteAuth.authorize(fakeReq('127.0.0.1'), { boundJwt: jwtFor(7) })).ok, true);
  assert.equal((await remoteAuth.authorize(fakeReq('::ffff:127.0.0.1'), { boundJwt: jwtFor(7) })).ok, true);
});

test('还没登录：局域网放行，公网拒绝', async () => {
  assert.equal((await remoteAuth.authorize(fakeReq('192.168.1.20'), {})).ok, true);
  assert.equal((await remoteAuth.authorize(fakeReq('172.17.0.1'), {})).ok, true);
  const r = await remoteAuth.authorize(fakeReq('49.232.47.216'), {});
  assert.equal(r.ok, false);
  assert.equal(r.error, 'backend_not_signed_in');
  // 桌面版：没登录时局域网也不放行
  assert.equal((await remoteAuth.authorize(fakeReq('192.168.1.20'), { requireAccount: true })).ok, false);
  assert.equal((await remoteAuth.authorize(fakeReq('127.0.0.1'), { requireAccount: true })).ok, true);
});

test('已登录：要带同一账号的令牌，向云端核实', async () => {
  remoteAuth._resetForTests();
  const bound = jwtFor(7);
  const ctx = { boundJwt: bound, serverUrl: 'http://cloud.test', fetchUid: async (_s, t) => (t === jwtFor(7) + 'x' ? '7' : '') };
  assert.equal((await remoteAuth.authorize(fakeReq('192.168.1.20'), ctx)).status, 401);
  assert.equal((await remoteAuth.authorize(fakeReq('8.8.8.8', { authorization: `Bearer ${bound}` }), ctx)).ok, true);
  // 别的账号：不问云端就拒绝
  let asked = 0;
  const r = await remoteAuth.authorize(fakeReq('8.8.8.8', { authorization: `Bearer ${jwtFor(8)}` }), { ...ctx, fetchUid: async () => { asked++; return '8'; } });
  assert.equal(r.ok, false);
  assert.equal(asked, 0);
  // 同一账号的新令牌：云端核实通过
  assert.equal((await remoteAuth.authorize(fakeReq('8.8.8.8', { authorization: `Bearer ${jwtFor(7)}x` }), ctx)).ok, true);
  // 伪造的同号令牌：云端不认
  assert.equal((await remoteAuth.authorize(fakeReq('8.8.8.8', { authorization: `Bearer ${jwtFor(7)}y` }), ctx)).ok, false);
});

test('短时效令牌：自己签的认，改过的不认', () => {
  const t = remoteAuth.signToken(120);
  assert.equal(remoteAuth.verifyToken(t), true);
  assert.equal(remoteAuth.verifyToken(t.slice(0, -1) + (t.endsWith('A') ? 'B' : 'A')), false);
  assert.equal(remoteAuth.verifyToken('zz.' + 'a'.repeat(32)), false);
  assert.equal(remoteAuth.verifyToken('1.' + 'a'.repeat(32)), false); // 早已过期
});

test('读文件：只限允许的目录，符号链接不能越界', () => {
  const inside = path.join(HOME, 'pic.png');
  fs.writeFileSync(inside, 'png');
  const r = fileServe.resolveReadable(inside, [HOME]);
  assert.equal(r.ok, true);
  assert.equal(fileServe.resolveReadable('~/pic.png', [HOME]).ok, true);
  const outsideDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tb-outside-')));
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 's');
  assert.equal(fileServe.resolveReadable(path.join(outsideDir, 'secret.txt'), [HOME]).status, 403);
  fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(HOME, 'link.txt'));
  assert.equal(fileServe.resolveReadable(path.join(HOME, 'link.txt'), [HOME]).status, 403);
  assert.equal(fileServe.resolveReadable('relative.txt', [HOME]).status, 400);
  fs.rmSync(outsideDir, { recursive: true, force: true });
});

test('Range 与地址拆分', () => {
  assert.deepEqual(fileServe.parseRange('bytes=0-9', 100), { start: 0, end: 9 });
  assert.deepEqual(fileServe.parseRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.equal(fileServe.parseRange('bytes=200-', 100), 'invalid');
  const p = fileServe.parseFsUrl('/api/fs/tok123/Users/a/%E5%9B%BE.png?download=1');
  assert.deepEqual(p, { token: 'tok123', filePath: '/Users/a/图.png', download: true });
});

// ── 接到管理口上 ────────────────────────────────────────────────────────────
const adminApi = require('../admin-api');
let port;
const mockGateway = {
  getStatus: () => ({ running: true, port: 11430 }),
  getLog: () => [],
};

function request(urlPath, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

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

test('管理口：读文件、分段读、别的网站来的请求挡掉', async () => {
  const file = path.join(HOME, 'note.txt');
  fs.writeFileSync(file, 'hello world');
  const tok = JSON.parse((await request('/api/auth/url-token', { method: 'POST' })).body).token;
  const r = await request(`/api/fs/${tok}${encodeURI(file)}`);
  assert.equal(r.status, 200);
  assert.equal(r.body, 'hello world');
  assert.match(r.headers['content-type'], /text\/plain/);
  assert.match(r.headers['content-security-policy'], /sandbox allow-same-origin/);
  const html = path.join(HOME, 'page.html');
  fs.writeFileSync(html, '<p>ok</p>');
  const page = await request(`/api/fs/${tok}${encodeURI(html)}`);
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /allow-scripts/);
  assert.doesNotMatch(page.headers['content-security-policy'], /allow-same-origin/);
  const part = await request(`/api/fs/${tok}${encodeURI(file)}`, { headers: { Range: 'bytes=6-' } });
  assert.equal(part.status, 206);
  assert.equal(part.body, 'world');
  const dl = await request(`/api/fs/${tok}${encodeURI(file)}?download=1`);
  assert.match(dl.headers['content-disposition'], /attachment/);

  const evil = await request('/api/gateway/status', { headers: { Origin: 'https://evil.example' } });
  assert.equal(evil.status, 403);
  assert.equal(evil.headers['access-control-allow-origin'], undefined);
  const app = await request('/api/gateway/status', { headers: { Origin: 'capacitor://localhost' } });
  assert.equal(app.status, 200);
  assert.equal(app.headers['access-control-allow-origin'], 'capacitor://localhost');
  // Android WebView 来源是 https://localhost；带端口的本机页面仍然拒绝
  const android = await request('/api/gateway/status', { headers: { Origin: 'https://localhost' } });
  assert.equal(android.status, 200);
  assert.equal(android.headers['access-control-allow-origin'], 'https://localhost');
  const localPage = await request('/api/gateway/status', { headers: { Origin: 'http://localhost:5173' } });
  assert.equal(localPage.status, 403);
  assert.equal(localPage.headers['access-control-allow-origin'], undefined);
});
