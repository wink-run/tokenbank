'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const tools = require('../tokenbank-tools');
const relay = require('../mcp-gateway-server');
const owner = { level: 'full', ownerRelay: true, clientId: 'codex', memoryDir: __dirname };
const search = 'tb_search_memory',
  save = 'tb_save_memory',
  forget = 'tb_forget_memory';
function setup(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  require('../../cli/ipc-bridge').installElectronStub();
  t.mock.method(require('../agent-executor'), '_getDb', () => db);
  t.mock.method(require('../mesh/glue'), 'memoryProfile', () => 'alice');
  const api = require('../agent-memory').store(db, 'alice');
  return { api, set: (config) => api('settings', { config }), db };
}
const list = (ctx) =>
  tools
    .listTools(ctx)
    .map((t) => t.name)
    .filter((n) => n.endsWith('_memory'));
const call = (name, args = {}, ctx = owner) => tools.callTool(name, args, ctx);
const value = (r) => {
  assert.ok(!r.isError, r.content[0].text);
  return JSON.parse(r.content[0].text);
};
test('MCP permissions apply at discovery and on every call', async (t) => {
  const { set, db, api } = setup(t);
  assert.equal(api('settings').mcp, 'manage');
  assert.deepEqual(list(owner), [search, save, forget]);
  assert.deepEqual(value(await call(search)).items, []);
  db.prepare("INSERT INTO agent_memory_settings VALUES('alice','',?)").run(JSON.stringify({api:false}));
  assert.deepEqual(list(owner), [search, save, forget]);
  set({ mcp: 'off' });
  set({ autoSave: true });
  assert.equal(require('../agent-memory').store(db,'alice')('settings').mcp, 'off');
  assert.deepEqual(list(owner), []);
  assert.ok((await call(search)).isError);
  set({ mcp: 'read' });
  assert.deepEqual(list(owner), [search]);
  assert.ok((await call(save, { scope: 'personal', content: '写中文' })).isError);
  set({ mcp: 'manage' });
  assert.deepEqual(list(owner), [search, save, forget]);
  assert.deepEqual(list({ ...owner, level: 'read' }), [search]);
  assert.deepEqual(list({ ...owner, level: 'operate' }), [search, save]);
  for (const ctx of [
    { level: 'full', selfAgentId: 'external:test' },
    { ...owner, dispatch: { parentTaskId: 'child' } },
    { ...owner, level: 'off' },
  ]) {
    assert.deepEqual(list(ctx), []);
    assert.ok((await call(search, {}, ctx)).isError);
  }
  set({ enabled: false });
  assert.ok((await call(search)).isError);
});
test('relay saves for review, searches only approved shared rows and deletes by current revision', async (t) => {
  const { api, db } = setup(t);
  t.mock.method(require('../mcp-access'), 'appLevel', () => 'full');
  t.mock.method(tools, 'dispatchContext', () => ({}));
  const rpc = async (name, args) =>
    (
      await relay.handleMcpMessage(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
        'codex',
        { dispatch: { cwd: __dirname } },
      )
    ).result;
  const data = { scope: 'personal', content: '文章少用小标题' };
  assert.equal(value(await rpc(save, data)).status, 'pending');
  assert.equal(value(await rpc(save, data)).status, 'pending');
  assert.equal(api('library').pending.length, 1);
  assert.deepEqual(value(await rpc(search, {})).items, []);
  api('approve', { digests: api('library').pending.map((r) => r.digest) });
  assert.equal(value(await rpc(save, data)).status, 'saved');
  assert.ok((await rpc(save, { ...data, content: 'password=abc' })).isError);
  require('../agent-memory').store(db, 'bob')('save', data);
  api('save', { ...data, agents: ['codex'], content: '小标题私有' });
  const [item] = value(await rpc(search, { query: '小标题' })).items;
  assert.equal(item.content, data.content);
  assert.equal(value(await rpc(search, {})).items.length, 1);
  assert.ok(!('target' in item));
  const del = { id: item.id, revision: item.revision };
  assert.ok((await rpc(forget, del)).isError);
  const fresh = api('save', { ...item, content: '文章少用术语' });
  assert.ok((await rpc(forget, { ...del, confirm: true })).isError);
  assert.equal(value(await rpc(forget, { ...fresh, confirm: true })).status, 'deleted');
  assert.equal(value(await rpc(search, {})).items.length, 0);
  assert.equal(require('../agent-memory').store(db, 'bob')('count'), 1);
});
test('projects follow the caller directory only', async (t) => {
  const { set } = setup(t);
  set({ mcp: 'manage', autoSave: true });
  const entry = { scope: 'project', content: '使用 SQLite' };
  const ref = value(await call(save, entry));
  assert.equal(ref.status, 'saved');
  assert.equal(value(await call(search, { query: 'sqlite' })).items.length, 1);
  const other = { ...owner, memoryDir: require('path').dirname(__dirname) };
  assert.deepEqual(value(await call(search, {}, other)).items, []);
  assert.ok((await call(forget, { id: ref.id, revision: ref.revision, confirm: true }, other)).isError);
  assert.ok((await call(save, entry, { ...owner, memoryDir: '' })).isError);
  assert.ok((await call(search, { project: __dirname }, other)).isError);
});

test('history is separate from saved memory, scoped, revalidated and revocable', async t => {
  const {db,set} = setup(t);
  const history = 'tb_search_history';
  const read = 'tb_read_history';
  const input = {query:'部署约定'};
  db.exec("CREATE TABLE agent_tasks(id TEXT,agent_id TEXT,prompt TEXT,context TEXT,status TEXT,created_at INTEGER,result TEXT);CREATE TABLE session_meta(agent_id TEXT,session_id TEXT,archived INTEGER)");
  db.prepare("INSERT INTO agent_tasks VALUES('task','claude-code',?,?,'completed',10,?)")
    .run('部署约定是什么', JSON.stringify({workingDir:__dirname}),JSON.stringify({cliSessionId:'sid',summary:'按文档发布'}));
  t.mock.method(require('../session-offthread'),'memoryHistory',async () => ({counts:{},candidates:[]}));
  const scan = () => require('../memory-history').organizeHistory(db,'alice',[],()=> 'alice');
  await scan();
  assert.equal((await call(history,input)).isError,true);
  set({history:true,mcp:'read'});
  assert.equal((await call(history,input,{...owner,guardian:true})).isError,true);
  assert.deepEqual(value(await call(history,input,{...owner,memoryDir:''})).items,[]);
  const [match] = value(await call(history,input)).items;
  assert.equal(match.source,'claude-code');
  const args = {ref:match.ref};
  assert.equal(value(await call(read,args)).messages[1].text,'按文档发布');
  db.exec("INSERT INTO session_meta VALUES('claude-code','sid',1)");
  assert.equal((await call(read,args)).isError,true);
  db.exec("DELETE FROM session_meta; UPDATE agent_tasks SET prompt='新的内容'");
  assert.equal((await call(read,args)).isError,true);
  await scan();
  assert.deepEqual(value(await call(history,input)).items,[]);
  set({history:false});
  assert.equal((await call(read,args)).isError,true);
});

test('MCP edit requires a fresh, visible revision and explicit write permission', async t => {
  const {api,set} = setup(t);
  const row = api('save',{scope:'personal', content:'文章减少小标题，1000字', pinned:true});
  const update = {scope:'personal',id:row.id,revision:row.revision,content:'文章多用小标题，1000字'};
  assert.ok((await call(save,update)).isError);
  set({autoSave:true});
  assert.ok((await call(save,update,{...owner,level:'operate'})).isError);
  const version = api('library').version;
  assert.equal(value(await call(save,update)).id,row.id);
  assert.notEqual(api('library').version,version);
  assert.ok((await call(save,update)).isError);
  assert.equal(api('count'),1);
  assert.equal(api('list')[0].pinned,1);
  const project = api('save',{scope:'project',target:__dirname,content:'项目使用 pnpm'});
  assert.ok((await call(save,{...update,...project,scope:'project'},{...owner,memoryDir:''})).isError);
  const privateRow = api('save',{scope:'personal',agents:['codex'],content:'限 Codex'});
  assert.ok((await call(save,{...update,...privateRow})).isError);
});
