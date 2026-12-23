'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { store, grant, select, augment } = require('../agent-memory');

function setup(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const api = store(db, 'alice');
  const personal = api('save', { scope: 'personal', content: '使用简体中文' });
  const own = api('save', { scope: 'personal', source: 'assistant:writer', content: '减少小标题' });
  const project = api('save', { scope: 'project', target: __dirname, content: '管理端口是 11431' });
  return { api, db, personal, own, project };
}

test('scope by account and exact project directory across agents', async (t) => {
  const { rankMemories } = require('../memory-ranking');
  const { api, db, personal, own } = setup(t);
  const args = { agent: 'assistant:writer', project: __dirname, query: '管理端口是多少' };
  assert.equal(rankMemories(api('preview', args), args.query)[0].scope, 'project');
  assert.equal(rankMemories(api('preview', args), '记忆呢？').length, 3);
  assert.equal(rankMemories(api('preview', args), '写作').length, 1);
  assert.equal(rankMemories(api('preview', args), '写作', [own.id]).length, 0);
  assert.equal(api('preview', args).length, 3);
  assert.deepEqual(
    api('preview', { ...args, agent: 'codex', project: process.cwd() })
      .map((r) => r.id)
      .sort(),
    [personal.id, own.id].sort(),
  );
  assert.equal(store(db, 'bob')('list').length, 0);
  assert.throws(() => store(db, 'bob')('delete', own));
  api('settings', { agent: args.agent, config: { personal: false, project: false } });
  assert.deepEqual(
    api('preview', args).map((r) => r.id),
    [],
  );
  api('settings', { agent: args.agent, config: { enabled: false } });
  assert.deepEqual(api('preview', args), []);
  assert.equal(api('preview', { agent: 'codex' }).length, 0);
});

test('revision checks prevent stale approvals, undo cannot delete later edits', (t) => {
  const { api, personal } = setup(t);
  assert.throws(() => api('save', { scope: 'personal', content: '使用简体中文' }), /UNIQUE/);
  assert.throws(() => api('save', { scope: 'personal', content: 'password=sample' }), /secrets/);
  const fresh = api('save', { ...personal, scope: 'personal', content: '使用英文' });
  assert.throws(() => api('delete', personal));
  const opts = { mode: 'direct', [grant]: { agent: 'codex', ids: [personal] } };
  assert.throws(() => select(api, 'codex', opts, true, false));
  opts[grant].ids = [fresh];
  assert.match(augment('hello', select(api, 'codex', opts, true, false)), /使用英文/);
  api('delete', fresh);
  assert.ok(!api('preview', { agent: 'codex' }).some((r) => r.id === fresh.id));
});

test('no implicit grants for API, routing, hired tasks, mesh or external agents', (t) => {
  const { api, personal } = setup(t);
  const opts = { mode: 'direct', [grant]: { agent: 'codex', ids: [personal] } };
  assert.deepEqual(select(api, 'codex', JSON.parse(JSON.stringify(opts)), true, false), []);
  assert.deepEqual(select(api, 'codex', opts, false, false), []);
  for (const key of ['agentRouteId', 'meshFrom', 'parentTaskId', 'clientId', 'callContext', 'loopId']) {
    assert.deepEqual(select(api, 'codex', { ...opts, [key]: 'x' }, true, false), []);
  }
  assert.equal(augment('raw', []), 'raw');
});

test('community receives only explicitly approved personal revisions, for one recipient', (t) => {
  const { api, personal, own, project } = setup(t);
  const agent = 'community:writer@owner';
  const opts = { mode: 'direct', [grant]: { agent, ids: [personal] } };
  assert.deepEqual(select(api, agent, opts, false, true), []);
  opts[grant].share = true;
  assert.deepEqual(select(api, agent + '2', opts, false, true), []);
  assert.equal(select(api, agent, opts, false, true).length, 1);
  for (const invalid of [{ ...own, revision: 'stale' }, project]) {
    opts[grant].ids = [invalid];
    assert.throws(() => select(api, agent, opts, false, true));
  }
});

test('real handler and executor keep original task, refuse unbound bridge and never dispatch stale grants', async (t) => {
  const { db, personal } = setup(t);
  const bridge = require('../../cli/ipc-bridge');
  bridge.installElectronStub();
  const executor = require('../agent-executor');
  const calls = [];
  t.mock.method(executor, '_getDb', () => db);
  t.mock.method(executor, '_executeAsync', async (...args) => {
    calls.push(args);
  });
  t.mock.method(require('../mesh/glue'), 'memoryProfile', () => 'alice');
  db.exec(
    'CREATE TABLE agent_tasks(id TEXT,agent_id TEXT,prompt TEXT,context TEXT,status TEXT,created_at INTEGER)',
  );
  require('../ipc-handlers-agent').registerAgentHandlers();
  const handlers = require('electron').__handlers;
  const api = handlers.get('agent:memory'),
    execute = handlers.get('agent:execute');
  assert.throws(() => api({ remote: true }, 'list'), /Owner/);
  assert.equal(api({ remote: true, memoryOwner: true }, 'list').length, 3);
  const request = () => ({
    agentId: 'codex',
    prompt: 'test',
    options: { workingDir: __dirname, mode: 'direct', memory: { agent: 'codex', ids: [personal] } },
  });
  const result = await execute({}, request());
  assert.equal(result.success, true, result.error);
  assert.deepEqual(result.memoryIds, [personal.id]);
  assert.match(calls[0][2], /使用简体中文/);
  assert.equal(calls[0][3][grant], undefined);
  assert.equal(db.prepare('SELECT prompt FROM agent_tasks').get().prompt, 'test');
  await execute({ remote: true }, request());
  assert.equal(calls[1][2], 'test');
  api({}, 'delete', personal);
  assert.equal((await execute({}, request())).success, false);
  assert.equal(calls.length, 2);
  api({}, 'autoOrganize', { enabled: true });
  const chat = {
    agentId: 'codex',
    prompt: '我喜欢直接给出结论',
    options: { sessionInstanceId: 'local', mode: 'direct', workingDir: __dirname },
  };
  assert.equal((await execute({}, chat)).success, true);
  assert.equal(api({}, 'library').pending.length, 0);
  assert.ok(!api({}, 'list').some(r => r.content === chat.prompt));
  assert.equal(calls[2][3][require('../agent-memory').origin], undefined);
  const preference = '我平时写公众号文章，习惯先说结论。尽量减少小标题，字数控制在1000字左右';
  assert.equal((await execute({}, {...chat,prompt:'记住，'+preference})).success,true);
  db.exec("UPDATE agent_tasks SET created_at=rowid; UPDATE agent_memories SET updated=rowid");
  assert.equal((await execute({}, {...chat,prompt:'要多用小标题'})).success,true);
  assert.match(calls[4][2], /多用小标题，字数控制在1000字左右/);
  assert.doesNotMatch(calls[4][2], /减少小标题/);
  assert.equal((await execute({}, {...chat,agentId:'claude-code',prompt:'请按我平时的习惯写一篇公众号文章'})).success,true);
  assert.match(calls[5][2], /多用小标题，字数控制在1000字左右/);
  assert.doesNotMatch(calls[5][2], /减少小标题/);
});

test('management RPC only reads memory after owner authorization, without binding a port', async (t) => {
  const { Readable } = require('node:stream');
  const { api } = setup(t);
  const remote = require('../remote-access')._internal;
  remote.handlers.set('agent:memory', (event, ...args) => {
    assert.equal(event.memoryOwner, true);
    return api(...args);
  });
  t.after(() => remote.handlers.delete('agent:memory'));
  const handle = remote.createHandler({ readLocalConfig: () => ({}) });
  async function rpc(remoteAddress) {
    const req = Readable.from([JSON.stringify({ channel: 'agent:memory', args: ['list'] })]);
    Object.assign(req, {
      url: '/api/rpc',
      headers: { 'x-tokenbank-bridge': '1' },
      method: 'POST',
      socket: { remoteAddress },
    });
    const res = {
      writeHead(status) {
        this.status = status;
      },
      end(data) {
        this.body = JSON.parse(data);
      },
    };
    await handle(req, res);
    return res;
  }
  assert.equal((await rpc('192.168.0.12')).status, 403);
  assert.equal((await rpc('127.0.0.1')).body.result.length, 3);
});

test('automatic saving is shared by owner and keeps project constraints scoped', (t) => {
  const { api } = setup(t);
  const entry = { content: 'Use brief replies', scope: 'personal', automatic: true };
  assert.throws(() => api('save', entry), /disabled/);
  api('settings', { config: { autoSave: true } });
  api('collect', { agent: 'claude-code', source: 'Claude Code', prompt: '记住，以后使用自然段' });
  api('collect', { agent: 'claude-code', prompt: '记住，本项目使用中文注释', workingDir: __dirname });
  const read = (project) => api('preview', { agent: 'codex', project }).map((r) => r.content);
  assert.ok(read('').includes('以后使用自然段'));
  assert.ok(!read('').includes('本项目使用中文注释'));
  assert.ok(read(__dirname).includes('本项目使用中文注释'));
  api('settings', { config: { personal: false } });
  assert.throws(() => api('save', entry), /disabled/);
  assert.throws(() => api('save', { scope: 'agent', target: 'codex', content: 'old scope' }), /Invalid/);
});

test('personal memory can name one or more agents and stays off the others', (t) => {
  const { api } = setup(t);
  const one = api('save', { scope: 'personal', content: '只给写作', agents: ['assistant:writer'] });
  const many = api('save', { scope: 'personal', content: '代码和写作', agents: ['codex', 'assistant:writer'] });
  const everyone = api('save', { scope: 'personal', content: '所有人都看' });
  const ids = (agent) => api('preview', { agent }).map((r) => r.id);
  assert.ok(ids('assistant:writer').includes(one.id));
  assert.ok(!ids('codex').includes(one.id));
  assert.ok(ids('codex').includes(many.id));
  assert.ok(ids('assistant:writer').includes(many.id));
  assert.ok(!ids('claude-code').includes(many.id));
  assert.ok(ids('claude-code').includes(everyone.id));
  assert.ok(api('preview', {}).some((r) => r.id === one.id));
  const opts = { mode: 'direct', [grant]: { agent: 'codex', ids: [one] } };
  assert.throws(() => select(api, 'codex', opts, true, false));
  opts[grant] = { agent: 'assistant:writer', ids: [one] };
  assert.equal(select(api, 'assistant:writer', opts, true, false)[0].id, one.id);
  const hired = 'community:writer@owner';
  assert.throws(() =>
    select(api, hired, { mode: 'direct', [grant]: { agent: hired, share: true, ids: [one] } }, false, true),
  );
  assert.throws(() => api('save', { scope: 'personal', content: '坏的智能体', agents: ['../x'] }), /Invalid/);
});

test('migrates old private rows, merging duplicates only within an account', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE agent_memories(owner,id,scope,target,content,pinned,source,revision,updated,
      PRIMARY KEY(owner,id),UNIQUE(owner,scope,target,content));
    CREATE TABLE agent_memory_settings(owner,agent,config,PRIMARY KEY(owner,agent));
    INSERT INTO agent_memory_settings VALUES('a','codex','{"api":true,"autoSave":true,"project":false}');
    INSERT INTO agent_memories VALUES
      ('a','p','personal','','中文',0,'','1',1),
      ('a','x','agent','codex','中文',1,'','2',2),
      ('a','y','agent','claude-code','简洁',0,'','3',3),
      ('a','z','agent','codex','简洁',1,'','4',4),
      ('b','x','agent','codex','中文',0,'','5',5);`);
  const api = store(db, 'a');
  assert.equal(api('count'), 2);
  assert.ok(api('list').every((r) => r.scope === 'personal' && !r.target && r.pinned));
  assert.equal(api('preview', { agent: 'cursor' }).length, 2);
  assert.equal(api('settings').api, false);
  assert.equal(api('settings').autoSave, false);
  assert.equal(api('settings').project, false);
  assert.equal(store(db, 'b')('count'), 1);
});

test('route: an explicit preference can be saved from history and undone without granting route access', async (t) => {
  const { memoryIntent } = require('../memory-ranking');
  const { api, db } = setup(t);
  const intent = memoryIntent('记住，以后写文章尽量减少小标题');
  assert.deepEqual(intent, { content: '以后写文章尽量减少小标题', requested: true });
  assert.equal(memoryIntent('已记住：以后写文章尽量减少小标题'), null);
  assert.equal(memoryIntent('记住，'), null);
  assert.equal(api('hasPersonal', intent), false);
  const row = api('save', { scope: 'personal', content: intent.content, source: '智能体路由' });
  assert.equal(api('hasPersonal', intent), true);
  assert.equal(store(db, 'bob')('hasPersonal', intent), false);
  assert.ok(api('preview', { agent: 'codex' }).some((r) => r.id === row.id));
  assert.deepEqual(select(api, 'codex', { mode: 'orchestrator', agentRouteId: 'test' }, true, false), []);
  api('delete', row);
  assert.equal(api('hasPersonal', intent), false);
});

test('organize local history, isolate projects and profiles, never resurrect a rejected or edited suggestion', (t) => {
  const { api, db } = setup(t);
  const { hash } = require('../memory-organizer');
  db.exec('CREATE TABLE agent_tasks(agent_id TEXT,prompt TEXT,context TEXT,status TEXT,created_at INTEGER)');
  const add = (text, meta = {}, agent = 'codex') =>
    db.prepare("INSERT INTO agent_tasks VALUES(?,?,?,'completed',?)").run(
      agent,
      text,
      JSON.stringify({
        sessionInstanceId: 's',
        workingDir: __dirname,
        memoryProfile: hash('alice'),
        ...meta,
      }),
      Date.now(),
    );
  add('记住，以后写文章少用小标题。');
  add('请记住，写文章少用小标题');
  add('我喜欢用中文写作', { agentRouteId: 'test' });
  add('本项目使用 pnpm');
  add('记住，使用简体中文');
  add('记住，密码是 123456');
  add('请帮我翻译下面一段');
  add('记住，替其他人工作', { clientId: 'contribute' });
  add('记住，不该出现', { memoryProfile: hash('other') });
  add('记住，社区不该出现', {}, 'community:test@owner');
  assert.equal(api('organize').added, 3);
  const { rows, pending } = api('library');
  assert.equal(pending.length, 0);
  const project = rows.find((r) => r.content === '本项目使用 pnpm');
  assert.equal(project.target, require('fs').realpathSync(__dirname));
  assert.equal(api('count'), 6);
  api('delete', rows.find((r) => r.source === 'test'));
  const edit = rows.find((r) => r.content.includes('写文章少用小标题'));
  api('save', { ...edit, content: '文章要连贯' });
  assert.equal(api('count'), 5);
  api(
    'delete',
    api('list').find((m) => m.content === project.content),
  );
  assert.equal(api('organize').added, 0);
  assert.deepEqual(api('library').pending, []);
});

test('continuous organization defaults on and separate from usable memories', (t) => {
  const { api, db } = setup(t);
  const task = { agent: 'codex', source: 'codex', prompt: '我喜欢简短回答' };
  assert.equal(api('library').enabled,true);
  api('autoOrganize',{enabled:false});
  api('collect', task);
  assert.equal(api('library').pending.length, 0);
  api('autoOrganize', { enabled: true });
  assert.equal(store(db, 'alice')('collect', task).added, 1);
  assert.equal(api('collect', task).added, 0);
  assert.equal(api('preview', { agent: 'codex' }).length, 3);
  assert.equal(store(db, 'bob')('library').pending.length, 0);
  api('settings', { agent: 'codex', config: { enabled: false } });
  api('collect', { ...task, prompt: '以后请少用专业术语' });
  assert.equal(api('library').pending.length, 0);
  assert.equal(api('count'), 4);
});

test('legacy input is included by default and one-time feedback is not suggested again', (t) => {
  const { db, api } = setup(t);
  db.exec('CREATE TABLE agent_tasks(agent_id TEXT,prompt TEXT,context TEXT,status TEXT,created_at INTEGER)');
  db.prepare('INSERT INTO agent_tasks VALUES(?,?,?,?,?)').run(
    'codex',
    '记住，以后优先给出结论',
    JSON.stringify({ sessionInstanceId: 's' }),
    'completed',
    1,
  );
  assert.deepEqual(api('organize'), { scanned: 1, added: 1, legacy: 1 });
  api('skipSuggestion', { content: '以后优先给出结论' });
  assert.equal(api('library').pending.length, 0);
  assert.equal(api('organize').added, 0);
});

test('resumed owner route sends memory only to the previewed local main', async (t) => {
  const { db, personal } = setup(t);
  require('../../cli/ipc-bridge').installElectronStub();
  const executor = require('../agent-executor');
  const calls = [];
  t.mock.method(executor, '_getDb', () => db);
  t.mock.method(executor, '_executeAsync', async (...args) => calls.push(args));
  t.mock.method(executor, 'listAvailableAgents', async () => []);
  t.mock.method(require('../mesh/glue'), 'memoryProfile', () => 'alice');
  t.mock.method(require('../agent-team'), 'onRouteTask', () => {});
  let main = 'claude-code';
  t.mock.method(require('../agent-http'), 'resolveHarness', async () => ({
    agentId: main,
    options: { mode: 'orchestrator', mainAgentId: main, agentRouteId: 'test' },
  }));
  db.exec(
    'CREATE TABLE agent_tasks(id TEXT,agent_id TEXT,prompt TEXT,context TEXT,status TEXT,created_at INTEGER)',
  );
  require('../ipc-handlers-agent').registerAgentHandlers();
  const execute = require('electron').__handlers.get('agent:execute');
  const run = (event = {}, overrides = {}) =>
    execute(event, {
      agentId: 'claude-code',
      prompt: '记忆呢？',
      options: {
        workingDir: __dirname,
        agentRouteId: 'test',
        sessionInstanceId: 'restored',
        continueSession: true,
        memory: { agent: 'claude-code', ids: [personal] },
        ...overrides,
      },
    });
  const result = await run();
  assert.equal(result.success, true, result.error);
  assert.deepEqual(result.memoryIds, [personal.id]);
  assert.match(calls[0][2], /Token Bank memories.*\n.*使用简体中文/);
  assert.equal(calls[0][3][grant], undefined);
  assert.equal(db.prepare('SELECT prompt FROM agent_tasks').get().prompt, '记忆呢？');
  await run({ remote: true });
  await run({}, { parentTaskId: 'child' });
  await run({}, { memory: undefined });
  main = 'codex';
  await run();
  assert.deepEqual(
    calls.slice(1).map((c) => c[2]),
    Array(4).fill('记忆呢？'),
  );
  const implicit = {
    agentId: 'codex',
    prompt: '记忆呢？',
    options: { agentRouteId: 'test', sessionInstanceId: 'restored', continueSession: true },
  };
  await execute({}, implicit);
  assert.match(calls.at(-1)[2], /使用简体中文/);
  await execute({ remote: true }, implicit);
  assert.equal(calls.at(-1)[2], '记忆呢？');
  await execute({}, { ...implicit, options: { ...implicit.options, parentTaskId: 'caller' } });
  assert.equal(calls.at(-1)[2], '记忆呢？');
});

test('owner IPC and opted-in gateway API recall without renderer selection', async (t) => {
  const { db, api } = setup(t);
  const { Readable } = require('node:stream');
  require('../../cli/ipc-bridge').installElectronStub();
  const executor = require('../agent-executor');
  const calls = [];
  t.mock.method(executor, '_getDb', () => db);
  t.mock.method(executor, '_executeAsync', async (...args) => calls.push(args));
  t.mock.method(executor, 'getTaskStatus', async (id) => ({ id, agent_id: 'codex', status: 'pending' }));
  t.mock.method(require('../mesh/glue'), 'memoryProfile', () => 'alice');
  db.exec(
    'CREATE TABLE agent_tasks(id TEXT,agent_id TEXT,prompt TEXT,context TEXT,status TEXT,created_at INTEGER)',
  );
  require('../ipc-handlers-agent').registerAgentHandlers();
  const execute = require('electron').__handlers.get('agent:execute');
  const request = {
    agentId: 'codex',
    prompt: '记忆呢？',
    options: { mode: 'direct', workingDir: __dirname },
  };
  const used = () => calls.at(-1)[2].includes('使用简体中文');
  await execute({}, request);
  assert.ok(used());
  assert.equal(calls.at(-1)[3][require('../agent-memory').access], undefined);
  await execute({ remote: true }, request);
  assert.ok(!used());
  const http = async (key, use_memory) => {
    const req = Readable.from([
      Buffer.from(
        JSON.stringify({
          input: '记忆呢？',
          background: true,
          metadata: { harness_id: 'codex', use_memory },
        }),
      ),
    ]);
    req.url = '/v1/agent/responses';
    req.headers = { authorization: 'Bearer ' + key };
    const res = {
      writeHead(status) {
        this.status = status;
      },
      end(body) {
        this.body = body;
      },
    };
    const before = calls.length;
    await require('../agent-http').handle(req, res, {
      method: 'POST',
      cleanPath: req.url,
      knownKey: () => true,
      isAgentGatewayKey: (k) => k === 'master',
    });
    assert.equal(res.status, 200, res.body);
    assert.equal(calls.length, before + 1);
    return used();
  };
  assert.equal(await http('master', true), false);
  api('settings', { agent: 'codex', config: { api: true } });
  assert.equal(await http('master', true), true);
  assert.equal(await http('app', true), false);
  assert.equal(await http('master', false), false);
  api('settings', { agent: 'codex', config: { enabled: false } });
  assert.equal(await http('master', true), false);
  await execute({}, request);
  assert.ok(!used());
});

test('recall searches beyond 500, avoids unrelated matches and prioritizes latest preference', t => {
  const {api} = setup(t);
  const {recall,access} = require('../agent-memory');
  const find = prompt => recall(api,{[access]:'owner'},prompt,'codex');
  api('save',{scope:'personal',content:'默认用英文回答'});
  for(let i=0;i<501;i++) api('save',{scope:'personal',content:'运动习惯'+i});
  assert.equal(find('写作')[0].content,'减少小标题');
  assert.deepEqual(find('天气如何'),[]);
  assert.deepEqual(find('中文英文回答').map(r=>r.content),['默认用英文回答']);
});

test('direct saving preserves the original chronological order', t => {
  const {api} = setup(t);
  const {recall,access} = require('../agent-memory');
  api('collect',{prompt:'以后默认用英文回答',created_at:1000});
  api('collect',{prompt:'以后默认用中文回答',created_at:2000});
  assert.equal(api('library').pending.length, 0);
  // A manually saved preference is more recent than both historical candidates.
  assert.deepEqual(recall(api,{[access]:'owner'},'中文英文回答','codex').map(r=>r.content),['使用简体中文']);
});

test('upgrade adopts local suggestions once without approving MCP or dismissed items', t => {
  const {api,db} = setup(t);
  const service = require('../memory-organizer').organizer(db,'alice');
  const local = {content:'我平时写文章习惯先说结论',source:'claude-code',target:'',scope:'personal'};
  service.saveCandidates([local,{...local,source:'MCP',content:'外部建议'}]);
  service.suppress({...local,content:'已忽略'});
  assert.equal(store(db,'bob')('count'),0);
  assert.equal(store(db,'alice')('count'),4);
  assert.equal(store(db,'alice')('count'),4);
  assert.deepEqual(api('library').pending.map(r=>r.source),['MCP']);
  assert.ok(api('preview',{agent:'codex'}).some(r=>r.content===local.content));
});

test('a deleted preference stays deleted through replay and can be explicitly remembered again', t => {
  const {api,personal} = setup(t);
  api('delete',personal);
  assert.equal(api('collect',{prompt:'以后使用简体中文'}).added,0);
  assert.equal(api('collect',{prompt:'记住，使用简体中文'}).added,1);
  assert.equal(api('collect',{prompt:'记住，使用简体中文'}).added,0);
  assert.equal(api('collect',{prompt:'我喜欢先举例。不要保存这条'}).added,0);
  assert.equal(api('collect',{prompt:'这篇文章请多用小标题'}).added,0);
});
