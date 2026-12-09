'use strict';
// 社区智能体的 IPC：点开、列最近用过、移出
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-community-ipc-'));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

const handlers = new Map();
require.cache[require.resolve('electron')] = {
  id: 'electron', loaded: true,
  exports: { ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) }, BrowserWindow: { getAllWindows: () => [] }, dialog: {} },
};
require.cache[require.resolve('../agent-executor')] = {
  id: 'agent-executor', loaded: true,
  exports: new Proxy({
    _recentCommunityEntries: () => require('../community-recent').recentCommunityAgents({ db: null }),
    on: () => {},
  }, { get: (t, k) => (k in t ? t[k] : () => {}) }),
};
require('../ipc-handlers-agent').registerAgentHandlers();
const call = (ch, ...args) => handlers.get(ch)({}, ...args);

test('open → listed as recently used → forget hides it', async () => {
  const opened = await call('community:open', { assistant_id: 'poster', owner_nickname: 'yun', display_name: '海报设计' });
  assert.equal(opened.success, true);
  assert.equal(opened.agent.id, 'community:poster@yun');
  assert.deepEqual((await call('community:listRecent')).agents.map((a) => a.id), ['community:poster@yun']);
  assert.equal((await call('community:forget', 'community:poster@yun')).removed, true);
  assert.deepEqual((await call('community:listRecent')).agents, []);
});
