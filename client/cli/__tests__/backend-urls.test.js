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
