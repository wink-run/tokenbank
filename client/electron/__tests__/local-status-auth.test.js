'use strict';
// Docker 把网关端口公布出去：本地状态没钥匙要 401。本机回环（管理口反代）放行。
const test = require('node:test');
const assert = require('node:assert/strict');
const { ensureLocalStatusAuth, setAgentApiKey } = require('../local-gateway');

function fakeRes() {
  return {
    status: 0,
    body: '',
    writeHead(status) { this.status = status; },
    end(body) { this.body = body; },
  };
}

function req(ip, key) {
  return {
    socket: { remoteAddress: ip },
    headers: key ? { authorization: `Bearer ${key}` } : {},
  };
}

test('公网和 docker-proxy 来的本地状态要钥匙，回环不用', () => {
  setAgentApiKey('sk-local-test');
  const open = fakeRes();
  assert.equal(ensureLocalStatusAuth(req('127.0.0.1'), open), true);
  assert.equal(open.status, 0);

  const pub = fakeRes();
  assert.equal(ensureLocalStatusAuth(req('49.232.47.216'), pub), false);
  assert.equal(pub.status, 401);

  // 发布端口经 docker-proxy 进来，源地址是网桥，不是回环
  const bridge = fakeRes();
  assert.equal(ensureLocalStatusAuth(req('172.17.0.1'), bridge), false);
  assert.equal(bridge.status, 401);

  const ok = fakeRes();
  assert.equal(ensureLocalStatusAuth(req('172.17.0.1', 'sk-local-test'), ok), true);
  assert.equal(ok.status, 0);
  setAgentApiKey('');
});
