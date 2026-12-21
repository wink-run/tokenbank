'use strict';
// 自建后端报给云端的地址：环境变量在前，记下别的设备打开用的地址，本机地址不记
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.LLM_AGENT_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-backend-urls-'));
process.env.TOKENBANK_PUBLIC_URL = 'https://tb.example.com/';
const urls = require('../../shared/backend-urls');

const req = (headers) => ({ headers });

test('环境变量在前，记下远程打开用的地址，本机和怪地址不记', () => {
  urls.note(req({ host: 'localhost:11431' }));
  urls.note(req({ host: '127.0.0.1:11431' }));
  urls.note(req({ host: 'evil"<x>' }));
  urls.note(req({ host: '192.168.1.10:11431' }));
  urls.note(req({ host: 'tb.lan', 'x-forwarded-proto': 'https' }));
  const got = urls.list({ port: 11431, bindHost: '127.0.0.1' });
  assert.deepEqual(got, ['https://tb.example.com', 'https://tb.lan', 'http://192.168.1.10:11431']);
});

test('重启后还记得', () => {
  urls._internal.reset();
  assert.ok(urls.list({ port: 11431, bindHost: '127.0.0.1' }).includes('http://192.168.1.10:11431'));
});

test('多张网卡只留默认路由那一侧，网关探不通的丢掉', () => {
  const hooks = urls._internal.hooks;
  const saved = { interfaces: hooks.interfaces, routes: hooks.routes, probe: hooks.probe };
  hooks.interfaces = () => ({
    vmnet8: [{ address: '192.168.37.106', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    en0: [{ address: '192.168.1.87', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
  });
  hooks.routes = () => [{ gateway: '192.168.1.1', netif: 'en0', flags: 'UGScg', ifscope: false }];
  const probed = [];
  hooks.probe = (src, gw) => { probed.push([src, gw]); return src === '192.168.1.87'; };
  urls._internal.reset();
  try {
    const got = urls.list({ port: 11431, bindHost: '0.0.0.0' });
    assert.ok(got.includes('http://192.168.1.87:11431'));
    assert.equal(got.includes('http://192.168.37.106:11431'), false);
    // 只剩一块真网卡时不必再探
    assert.deepEqual(probed, []);
  } finally {
    Object.assign(hooks, saved);
    urls._internal.reset();
  }
});

test('两张真网卡都在默认路由上时，只留网关有回应的', () => {
  const hooks = urls._internal.hooks;
  const saved = { interfaces: hooks.interfaces, routes: hooks.routes, probe: hooks.probe };
  hooks.interfaces = () => ({
    en0: [{ address: '192.168.1.87', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    en1: [{ address: '10.0.0.8', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
  });
  hooks.routes = () => [
    { gateway: '192.168.1.1', netif: 'en0', flags: 'UGScg', ifscope: false },
    { gateway: '10.0.0.1', netif: 'en1', flags: 'UGScg', ifscope: false },
  ];
  hooks.probe = (src) => src === '192.168.1.87';
  urls._internal.reset();
  try {
    const got = urls.list({ port: 11431, bindHost: '0.0.0.0' });
    assert.ok(got.includes('http://192.168.1.87:11431'));
    assert.equal(got.includes('http://10.0.0.8:11431'), false);
  } finally {
    Object.assign(hooks, saved);
    urls._internal.reset();
  }
});

test('Windows 默认路由按本机地址选出局域网网卡', () => {
  const text = [
    'IPv4 Route Table',
    'Active Routes:',
    'Network Destination        Netmask          Gateway       Interface  Metric',
    '          0.0.0.0          0.0.0.0      192.168.1.1     192.168.1.37     25',
    '        0.0.0.0          0.0.0.0         172.22.0.1     172.22.16.1    5000',
  ].join('\n');
  const routes = urls._internal.parseRoutePrint(text);
  assert.deepEqual(routes.map((r) => r.address), ['192.168.1.37', '172.22.16.1']);
  const ifaces = urls._internal.collectIfaces({
    'WLAN': [{ address: '192.168.1.37', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    'vEthernet (WSL)': [{ address: '172.22.16.1', netmask: '255.255.240.0', family: 'IPv4', internal: false }],
    'VMware Network Adapter VMnet8': [{ address: '192.168.37.106', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
  });
  const picked = urls._internal.pickReachable(ifaces, routes).map((r) => r.address);
  assert.deepEqual(picked, ['192.168.1.37']);
});

test('VPN 拿走默认路由时，仍用真网卡上的局域网地址', () => {
  const text = [
    'Destination        Gateway            Flags        Netif Expire',
    'default            198.18.0.1         UGScg        utun5',
    'default            192.168.1.1        UGScI        en0',
  ].join('\n');
  const routes = urls._internal.parseNetstat(text);
  const ifaces = urls._internal.collectIfaces({
    utun5: [{ address: '198.18.0.1', netmask: '255.255.0.0', family: 'IPv4', internal: false }],
    en0: [{ address: '192.168.1.87', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    vmnet8: [{ address: '192.168.37.106', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
  });
  const picked = urls._internal.pickReachable(ifaces, routes).map((r) => r.address);
  assert.deepEqual(picked, ['192.168.1.87']);
});
