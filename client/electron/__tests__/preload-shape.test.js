'use strict';
// preload 暴露给页面的 electronAPI：同名分组写两次时后一个会把前一个整组盖掉（曾经 app 被盖得只剩 onNavigate，
// 桌面窗口拿不到 getDeviceId，退去调网页版 /api/rpc，开发态 404）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const PRELOAD = path.join(__dirname, '..', 'preload.js');

function loadExposed() {
  let exposed = null;
  const fakeElectron = {
    contextBridge: { exposeInMainWorld: (_name, api) => { exposed = api; } },
    ipcRenderer: { invoke: () => {}, send: () => {}, sendSync: () => '', on: () => {}, removeListener: () => {} },
    webUtils: { getPathForFile: () => '' },
  };
  const origLoad = Module._load;
  Module._load = function load(request, ...rest) {
    if (request === 'electron') return fakeElectron;
    return origLoad.call(this, request, ...rest);
  };
  try {
    delete require.cache[PRELOAD];
    require(PRELOAD);
  } finally {
    Module._load = origLoad;
    delete require.cache[PRELOAD];
  }
  return exposed;
}

test('electronAPI 顶层分组不重名', () => {
  const src = fs.readFileSync(PRELOAD, 'utf8');
  const keys = [...src.matchAll(/^ {2}([A-Za-z_$][\w$]*)\s*:/gm)].map((m) => m[1]);
  const dup = keys.filter((k, i) => keys.indexOf(k) !== i);
  assert.deepStrictEqual(dup, [], `重名分组：${dup.join(', ')}`);
});

test('app 分组：设备号、设备信息、主题、托盘跳转都在', () => {
  const api = loadExposed();
  assert.ok(api, 'preload 没有暴露 electronAPI');
  for (const fn of ['getDeviceId', 'getDeviceIdentity', 'defaultServerUrl', 'setThemeSource', 'setHideDockIcon', 'onNavigate']) {
    assert.strictEqual(typeof api.app[fn], 'function', `app.${fn}`);
  }
});
