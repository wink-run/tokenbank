'use strict';

// 网关签名下载地址：能调到接口就能用同一个 host 取成品；签名不对、过期、出了可读目录都拒绝。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const realTmp = fs.realpathSync(os.tmpdir());
const HOME = fs.mkdtempSync(path.join(realTmp, 'tb-links-home-'));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

const links = require('../file-links');
const agentHttp = require('../agent-http');

function outputFile(name, body) {
  const dir = path.join(HOME, '.tokenbank', 'outputs', 'task-x');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  return file;
}

/** 起一个只跑 agent-http.handle 的服务，和网关里一样按路径分发 */
async function withServer(fn) {
  const server = http.createServer((req, res) => {
    const cleanPath = new URL(req.url, 'http://x').pathname;
    agentHttp.handle(req, res, { method: req.method, cleanPath, knownKey: () => false }).then((handled) => {
      if (!handled) { res.writeHead(404); res.end(); }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    server.close();
  }
}

function get(url, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get(url, { headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
}

test('signed url round-trips and keeps the file name at the end', () => {
  const file = outputFile('画.png', 'png');
  const url = links.signedUrl('http://10.0.0.2:11430', file);
  assert.ok(url.startsWith('http://10.0.0.2:11430/v1/agent/files/'));
  assert.ok(url.includes(`/${encodeURIComponent('画.png')}?exp=`));
  const v = links.verifyUrl(url);
  assert.equal(v.ok, true);
  assert.equal(v.file, file);
});

test('tampered, foreign and expired links are refused', () => {
  const file = outputFile('a.png', 'a');
  const url = links.signedUrl('', file);
  const other = Buffer.from('/etc/passwd').toString('base64url');
  const forged = url.replace(/files\/[^/]+\//, `files/${other}/`);
  assert.deepEqual(links.verifyUrl(forged), { ok: false, status: 403, error: 'bad_signature' });
  assert.equal(links.verifyUrl(url.replace(/sig=.*/, 'sig=AAAA')).status, 403);
  assert.equal(links.verifyUrl(url.replace(/exp=\d+/, 'exp=9999999999')).status, 403);
  const old = links.signedUrl('', file, { now: Date.now() - 30 * 24 * 3600 * 1000 });
  assert.deepEqual(links.verifyUrl(old), { ok: false, status: 410, error: 'expired' });
});

test('signing key survives a restart, so links stay valid', () => {
  const file = outputFile('keep.png', 'k');
  const url = links.signedUrl('', file);
  links._reset();
  assert.equal(links.verifyUrl(url).ok, true);
  const keyFile = path.join(HOME, '.tokenbank', 'file-link.key');
  assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
});

test('request origin follows the Host header, and proxies win', () => {
  assert.equal(links.requestOrigin({ headers: { host: '192.168.1.5:11430' }, socket: {} }), 'http://192.168.1.5:11430');
  assert.equal(links.requestOrigin({
    headers: { host: '127.0.0.1:11430', 'x-forwarded-host': 'tb.example.com', 'x-forwarded-proto': 'https' }, socket: {},
  }), 'https://tb.example.com');
  assert.equal(links.requestOrigin({ headers: { host: 'evil.com/path' }, socket: {} }), '');
  assert.equal(links.requestOrigin({ headers: {}, socket: {} }), '');
});

test('the gateway serves a signed link without an api key, with range support', async () => {
  const file = outputFile('clip.mp4', '0123456789');
  await withServer(async (base) => {
    const url = links.signedUrl(base, file);
    const full = await get(url);
    assert.equal(full.status, 200);
    assert.equal(full.body, '0123456789');
    assert.equal(full.headers['content-type'], 'video/mp4');
    const part = await get(url, { Range: 'bytes=2-4' });
    assert.equal(part.status, 206);
    assert.equal(part.body, '234');
    const bad = await get(url.replace(/sig=.*/, 'sig=nope'));
    assert.equal(bad.status, 403);
    // 别的 /v1/agent 接口仍要密钥
    const list = await get(`${base}/v1/agent/harnesses`);
    assert.equal(list.status, 401);
  });
});

test('a signed path outside the readable dirs is still refused', async () => {
  const outside = fs.mkdtempSync(path.join('/tmp', 'tb-outside-'));
  // 临时家目录本身在 /tmp 下；换一个不在家目录里的位置
  if (outside.startsWith(HOME)) return;
  const file = path.join(outside, 'x.png');
  fs.writeFileSync(file, 'x');
  await withServer(async (base) => {
    const res = await get(links.signedUrl(base, file));
    assert.equal(res.status, 403);
  });
});

test('API responses carry signed links and the reply text uses them', () => {
  const file = outputFile('poster.png', 'p');
  const task = {
    id: 't1', status: 'completed', agent_id: 'codex', context: {},
    result: { summary: `海报：${file}`, artifacts: [{ name: 'poster.png', mime: 'image/png', kind: 'image', size: 1, path: file }] },
  };
  const r = agentHttp.taskToResponse(task, { origin: 'http://host.docker.internal:11430' });
  const art = r.metadata.artifacts[0];
  assert.ok(art.url.startsWith('http://host.docker.internal:11430/v1/agent/files/'));
  assert.equal(art.path, undefined);
  const text = r.output[0].content[0].text;
  assert.ok(text.includes(art.url));
  assert.ok(!text.includes(file));
  assert.equal(links.verifyUrl(art.url).file, file);
});

test('cloud links win over gateway links; device-channel callers still get paths', () => {
  const file = outputFile('b.pdf', 'b');
  const task = {
    id: 't2', status: 'completed', agent_id: 'codex', context: {},
    result: { summary: file, artifacts: [{ name: 'b.pdf', path: file, url: 'https://cos.example/b.pdf?sign=1' }] },
  };
  assert.equal(agentHttp.taskToResponse(task, { origin: 'http://h' }).metadata.artifacts[0].url, 'https://cos.example/b.pdf?sign=1');
  const mesh = agentHttp.taskToResponse({ ...task, result: { ...task.result, artifacts: [{ name: 'b.pdf', path: file }] } });
  assert.equal(mesh.metadata.artifacts[0].path, file);
  assert.equal(mesh.output[0].content[0].text, file);
});

test('cloud delivery only when the caller asks for it', () => {
  assert.equal(agentHttp.wantsCloudDelivery({ metadata: { delivery: 'cloud' } }), true);
  assert.equal(agentHttp.wantsCloudDelivery({ delivery: 'CLOUD' }), true);
  assert.equal(agentHttp.wantsCloudDelivery({}), false);
  assert.equal(agentHttp.wantsCloudDelivery({ metadata: { delivery: 'path' } }), false);
});

test('failed task with partial output: the response keeps the reason in error, first line only', () => {
  const file = outputFile('half.png', 'h');
  const r = agentHttp.taskToResponse({
    id: 't3', status: 'failed', agent_id: 'codex', context: {}, error: 'Agent 异常退出 (code 1)：\n{"type":"assistant","text":"/tmp/x.png"}',
    result: { summary: `做到一半：${file}`, artifacts: [{ name: 'half.png', path: file }] },
  }, { origin: 'http://h' });
  assert.equal(r.status, 'failed');
  assert.deepEqual(r.error, { message: 'Agent 异常退出 (code 1)', type: 'task_failed' });
  assert.ok(r.output[0].content[0].text.startsWith('做到一半：http://h/v1/agent/files/'));
});
