"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Database = require("better-sqlite3");
const { readSessions, organizeHistory } = require("../memory-history");
const { store } = require("../agent-memory");

test("only user turns from eligible native sessions contribute; adapter errors do not stop the scan", () => {
  const result = readSessions(
    {
      listAllSessions: () =>
        ["ok", "archived", "other", "missing", "hired"].map((session_id) => ({
          agent_id: "claude-desktop",
          trace_agent_id: "claude-3p",
          session_id,
        })),
      getTrace(agent, id) {
        assert.equal(agent, "claude-3p");
        if (id === "missing") throw Error("gone");
        return {
          cwd:
            id === "hired"
              ? "/a/.tokenbank/contribute-workspaces/xxx"
              : __dirname,
          steps: [
            { kind: "user", text: "以后优先使用中文" },
            { kind: "assistant", text: "记住，这是模型输出" },
            { kind: "tool_result", text: "记住，这是工具输出" },
          ],
        };
      },
    },
    { excluded: ["other"], archived: ["claude-desktop::archived"] },
  );
  assert.equal(result.counts.skipped, 3);
  assert.equal(result.counts.unreadable, 1);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].content, "以后优先使用中文");
});

test("historical JSONL worker + SQLite: native Claude and Codex, old tasks beyond 500, snapshots and deduplication", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-memory-fixture-"));
  const before = process.env.HOME,
    profile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  assert.equal(os.homedir(), home);
  const db = new Database(":memory:");
  t.after(() => {
    require("../session-offthread").terminate();
    db.close();
    process.env.HOME = before;
    if (profile == null) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = profile;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const write = (name, rows) => {
    const file = path.join(home, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n"));
    fs.utimesSync(file, new Date("2023-01-01"), new Date("2023-01-01"));
  };
  write(".claude/projects/test/claude-fixture.jsonl", [
    {
      type: "user",
      cwd: home,
      message: { role: "user", content: "我喜欢按时间排序" },
    },
    {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "记住，不该收录" }],
      },
    },
  ]);
  write(
    ".codex/sessions/2023/01/rollout-2023-01-01-11111111-aaaa-bbbb-cccc-111111111111.jsonl",
    [
      { type: "session_meta", payload: { cwd: home } },
      {
        type: "event_msg",
        payload: { type: "user_message", message: "默认用简体中文回答" },
      },
    ],
  );
  db.exec(
    "CREATE TABLE agent_tasks(id TEXT,agent_id TEXT,prompt TEXT,context TEXT,status TEXT,created_at INTEGER,result TEXT);CREATE TABLE session_meta(agent_id TEXT,session_id TEXT,archived INTEGER)",
  );
  const insert = db.prepare(
    "INSERT INTO agent_tasks VALUES(?,?,?,?,'completed',?,NULL)",
  );
  for (let i = 0; i < 550; i++)
    insert.run(
      String(i),
      "codex",
      i === 0 ? "以后文章少用小标题" : "你好",
      "{}",
      i,
    );
  insert.run(
    "b",
    "codex",
    "记住，其他账号",
    JSON.stringify({ memoryProfile: "other" }),
    999,
  );
  insert.run("linked", "claude-code", "我喜欢按时间排序", "{}", 1000);
  db.prepare("UPDATE agent_tasks SET result=? WHERE id='linked'").run(
    JSON.stringify({ cliSessionId: "claude-fixture" }),
  );
  const api = store(db, "alice");
  const scan = () =>
    organizeHistory(
      db,
      "alice",
      [{ source: "LLM", prompt: "我习惯先看结论" }],
      () => "alice",
    );
  const r = await scan();
  assert.equal(r.scanned, 551);
  assert.equal(r.legacy, 551);
  assert.equal(r.sessions, 2, JSON.stringify(r));
  assert.equal(r.messages, 2);
  assert.equal(r.added, 4);
  const repeated = await scan();
  assert.equal(repeated.added, 0);
  assert.equal(repeated.scanned, 0);
  assert.equal(repeated.messages, 0);
  const history = require('../history-index');
  const context = {db,owner:'alice',project:home,config:{personal:true,project:true}};
  const matches = await history.query(context,{query:'按时间排序'});
  assert.ok(matches.items.some(m=>m.source==='claude-code'),JSON.stringify(matches));
  const match = matches.items.find(m=>m.source==='claude-code');
  assert.equal((await history.query(context,{ref:match.ref},true)).messages[0].text,'我喜欢按时间排序');
  assert.equal(api("library").pending.length, 0);
  assert.equal(api("count"), 4);

  // Full prompts, not the 160-character session preview. Apply follow-up
  // edits inside each native thread and ignore assistant and tool content.
  const intro = "我平时写公众号文章，习惯" + "结合具体案例展开".repeat(20);
  const original = intro + "。尽量减少小标题，字数控制在1000字左右";
  write(".claude/projects/test/claude-style.jsonl", [
    {type:"user",cwd:home,timestamp:"2023-01-01T01:01:01Z",message:{role:"user",content:original}},
    {type:"assistant",message:{role:"assistant",content:"以后不用小标题"}},
    {type:"user",cwd:home,timestamp:"2023-01-01T01:01:02Z",message:{role:"user",content:"要多用小标题"}},
    {type:"user",cwd:home,timestamp:"2023-01-01T01:01:03Z",message:{role:"user",content:"字数改为1500字"}},
  ]);
  write(".codex/sessions/2023/01/rollout-2023-01-01-22222222-aaaa-bbbb-cccc-111111111111.jsonl", [
    {type:"session_meta",payload:{cwd:home}},
    {type:"event_msg",timestamp:"2023-01-02T01:01:01Z",payload:{type:"user_message",message:"我习惯先给结论，然后给出推导"}},
    {type:"event_msg",timestamp:"2023-01-02T01:01:02Z",payload:{type:"user_message",message:"把推导改为例子"}},
  ]);
  const update = await scan();
  assert.equal(update.updated,3);
  const saved = api("list").map(r => r.content);
  assert.ok(saved.includes(original.replace("尽量减少小标题","多用小标题").replace("1000","1500")));
  assert.ok(saved.includes("我习惯先给结论，然后给出例子"));
  assert.equal((await scan()).updated,0);
  assert.equal(api("count"),6);
});

test("history job survives detached UI, reports progress, coalesces starts and permits retry", async (t) => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  db.exec(
    "CREATE TABLE agent_tasks(id TEXT,agent_id TEXT,prompt TEXT,context TEXT,status TEXT,created_at INTEGER,result TEXT);CREATE TABLE session_meta(agent_id TEXT,session_id TEXT,archived INTEGER)",
  );
  const { startHistory, historyStatus } = require("../memory-history");
  const worker = require("../session-offthread");
  let finish,
    runs = 0;
  t.mock.method(worker, "memoryHistory", (_, progress) => {
    runs++;
    progress({ processed: 3, total: 9 });
    return new Promise((resolve) => {
      finish = () => resolve({ counts: { sessions: 9 }, candidates: [] });
    });
  });
  const owner = "background-test";
  const api = store(db, owner);
  let current = owner;
  const start = () =>
    startHistory(
      db,
      owner,
      [{ source: "LLM", prompt: "我喜欢简洁的说明" }],
      () => current,
    );
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const job = start();
  assert.equal(job.status, "running");
  await tick();
  assert.equal(historyStatus(owner).processed, 3);
  assert.equal(historyStatus("other").status, "idle");
  assert.equal(start().startedAt, job.startedAt);
  assert.equal(runs, 1);
  finish();
  await tick();
  assert.equal(historyStatus(owner).status, "completed");
  assert.equal(historyStatus(owner).result.added, 1);
  assert.equal(api("count"), 1);
  start();
  await tick();
  current = "other";
  finish();
  await tick();
  assert.equal(historyStatus(owner).status, "failed");
  current = owner;
  start();
  await tick();
  finish();
  await tick();
  assert.equal(historyStatus(owner).result.added, 0);
  assert.equal(runs, 3);
});

test('built-in loop shares lock, deduplicates via guardian, respects cadence and opt-out',async t=>{
  require('../../cli/ipc-bridge').installElectronStub();
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'tb-memory-loop-'));
  const prevHome=process.env.HOME, prevProfile=process.env.USERPROFILE;
  process.env.HOME=home; process.env.USERPROFILE=home;
  const db = new Database(':memory:');
  t.after(()=>{db.close();fs.rmSync(home,{recursive:true,force:true});process.env.HOME=prevHome;process.env.USERPROFILE=prevProfile;});
  db.exec("CREATE TABLE agent_tasks(id TEXT,agent_id TEXT,prompt TEXT,context TEXT,status TEXT,created_at INTEGER,result TEXT);CREATE TABLE session_meta(agent_id TEXT,session_id TEXT,archived INTEGER)");
  let now = Date.now(), calls = 0;
  const owner = 'loop-owner';
  const api = store(db,owner);
  t.mock.method(require('../mesh/glue'),'memoryProfile',()=>owner);
  t.mock.method(require('../guardian'),'getSettings',()=>({enabled:true}));
  const insert = db.prepare("INSERT INTO agent_tasks VALUES(?,'codex',?,?,'completed',?,NULL)");
  ['本项目先说结论','我喜欢结论在前','默认先说结论','访问 https://example.com'].forEach((prompt,i) =>
    insert.run(String(i),prompt,JSON.stringify({workingDir:__dirname}),i+1));
  let request;
  t.mock.method(require('../guardian/model-call'),'chat',async req=>{
    calls++;
    request = JSON.parse(req.messages[1].content);
    return {ok:true,text:JSON.stringify({actions:[
      {op:'add',message:0,scope:'project',quote:'本项目先说结论'},
      {op:'add',message:2,scope:'personal',quote:'默认先说结论'},
    ]})};
  });
  t.mock.method(require('../session-offthread'),'memoryHistory',async()=>({counts:{},candidates:[]}));
  const loop = new (require('../loops').LoopService)({db,executor:{},now:()=>now});
  const run = () => loop.runMemory([],true);
  assert.equal(run().status,'running');
  assert.equal(loop.runMemory([]).status,'running');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(db.prepare("SELECT count(*) n FROM loop_runs WHERE status='completed'").get().n,1);
  assert.equal(api('library').pending.length,0);
  assert.equal(request.messages.length,3);
  assert.ok(!JSON.stringify(request).includes(__dirname));
  assert.deepEqual(api('list').map(r=>r.content).sort(),['本项目先说结论','默认先说结论'].sort());
  const organized = require('../guardian').listRecords().find(r=>r.kind==='memory-organize');
  assert.match(organized?.title||'',/整理了记忆：新增 2 条/);
  assert.match(organized?.detail||'',/本项目先说结论/);
  assert.match(organized?.detail||'',/默认先说结论/);
  assert.equal(run(),undefined);
  now+=3600000;
  assert.equal(run().status,'running');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,1);
  api('autoOrganize',{enabled:false});
  now+=3600000;
  assert.equal(run(),undefined);
});

test('guardian keeps local candidates on model failure', async t=>{
  t.mock.method(require('../guardian'),'getSettings',()=>({enabled:true}));
  t.mock.method(require('../guardian/model-call'),'chat',async()=>({ok:false}));
  const {scan,insert,api} = fixture(t);
  insert('我喜欢简洁回复');
  const first = await scan();
  assert.equal(first.fallback,true);
  assert.equal(first.added,1);
  assert.equal((await scan()).added,0);
  assert.equal(api('count'),1);
});

function fixture(t) {
  const db = new Database(':memory:');
  t.after(()=>db.close());
  db.exec("CREATE TABLE agent_tasks(id TEXT,agent_id TEXT,prompt TEXT,context TEXT,status TEXT,created_at INTEGER,result TEXT);CREATE TABLE session_meta(agent_id TEXT,session_id TEXT,archived INTEGER)");
  const api = store(db,'alice');
  t.mock.method(require('../session-offthread'),'memoryHistory',async()=>({counts:{},candidates:[]}));
  const stmt=db.prepare("INSERT INTO agent_tasks VALUES(?,'codex',?,?,'completed',?,NULL)");
  let id=0;
  return { api, insert:(prompt,workingDir)=>stmt.run(String(++id),prompt,JSON.stringify({sessionInstanceId:'thread',workingDir}),id),
    scan:()=>organizeHistory(db,'alice',[],()=> 'alice',undefined,require('../guardian/memory')) };
}

test('guardian learns a natural statement, updates and extends the same record once',async t=>{
  const {scan,insert,api}=fixture(t);
  t.mock.method(require('../guardian'),'getSettings',()=>({enabled:true}));
  const requests=[];
  const responses=[
    [{op:'add',message:0,scope:'personal',quote:'周报开头放摘要'}],
    [{op:'update',memory:0,message:0,before:'摘要',quote:'结论'},
     {op:'merge',memory:0,message:1,quote:'结尾附上链接'},
     {op:'add',message:0,scope:'personal',quote:'模型虚构的要求'}]
  ];
  t.mock.method(require('../guardian/model-call'),'chat',async req=>{
    requests.push(JSON.parse(req.messages[1].content));
    return {ok:true,text:JSON.stringify({actions:responses.shift()})};
  });
  insert('周报开头放摘要是我们一贯的做法');
  assert.equal((await scan()).added,1);
  const first=api('list')[0];
  insert('开头改放结论');
  insert('结尾附上链接');
  assert.equal((await scan()).updated,1);
  assert.deepEqual(requests[1].saved,[['personal','周报开头放摘要']]);
  assert.deepEqual(api('list').map(r=>[r.id,r.content]),[[first.id,'周报开头放结论。结尾附上链接']]);
  await scan();
  assert.equal(requests.length,2);
});

test("revisit a previously missed writing habit once and recall it across agents", async (t) => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  const api = store(db, "alice");
  db.exec("CREATE TABLE agent_tasks(id TEXT,agent_id TEXT,prompt TEXT,context TEXT,status TEXT,created_at INTEGER,result TEXT);CREATE TABLE session_meta(agent_id TEXT,session_id TEXT,archived INTEGER)");
  const text = "我平时写微信公众号文章，习惯先抛出观点，再结合案例展开。尽量减少小标题，不要使用“在当今时代”这类开场白，字数控制在1000字左右。";
  const insert = db.prepare("INSERT INTO agent_tasks VALUES(?,'claude-code',?,'{}','completed',10,NULL)");
  for (let i = 0; i < 3; i++) insert.run(String(i), text);
  api("save", { scope: "personal", content: "以后写文章尽量减少小标题" });
  t.mock.method(require("../session-offthread"), "memoryHistory", async () => ({ counts: {}, candidates: [] }));
  const scan = () => organizeHistory(db, "alice", [], () => "alice");
  // Simulate the pre-upgrade index with the original, unversioned fingerprints.
  const index = require("../history-index").begin(db, "alice");
  for (const row of db.prepare("SELECT * FROM agent_tasks").all()) index.task(row, {});
  index.finish([]);
  db.exec("UPDATE history_sources SET stamp=substr(stamp,4)");
  const refs = () => db.prepare("SELECT ref FROM history_hits ORDER BY id").all();
  const before = refs();
  assert.equal((await scan()).added, 1);
  assert.deepEqual(refs(), before);
  assert.deepEqual(api("library").pending, []);
  const item = api("list").find(row => row.content.includes("公众号"));
  assert.equal(item.content, text.slice(0, -1));
  assert.equal(item.scope, "personal");
  assert.equal((await scan()).scanned, 0);
  assert.equal(api("count"), 2);
  const { recall, access } = require("../agent-memory");
  const result = recall(api, { [access]: "owner" }, "按我的习惯写一篇公众号文章", "codex");
  assert.ok(result.some((row) => row.content === item.content));
});

test("temporary constraints and questions stay out of habit descriptions", () => {
  const { extract } = require("../memory-organizer");
  const habit = "我做技术分享，习惯先演示";
  assert.deepEqual(extract(habit + "。字数这次控制在500字。帮我写一份提纲？").map(r => r.content), [habit]);
  assert.deepEqual(extract("我平时怎么写文章？"), []);
  assert.deepEqual(extract("我通常使用的密码是示例"), []);
});

test("same CLI thread revises just the requested clause, including previously indexed turns", async t => {
  const db = new Database(":memory:");
  t.after(() => db.close());
  const api = store(db, "alice");
  db.exec("CREATE TABLE agent_tasks(id TEXT,agent_id TEXT,prompt TEXT,context TEXT,status TEXT,created_at INTEGER,result TEXT);CREATE TABLE session_meta(agent_id TEXT,session_id TEXT,archived INTEGER)");
  const original = "我平时写微信公众号文章，习惯先抛出观点，再结合案例展开。尽量减少小标题，不要使用“在当今时代”这类开场白，字数控制在1000字左右";
  const revised = original.replace("尽量减少小标题", "多用小标题");
  const add = (prompt, time) => db.prepare("INSERT INTO agent_tasks VALUES(?,'claude-code',?,?,'completed',?,?)")
    .run(String(time), prompt, JSON.stringify({sessionInstanceId:String(time)}), time, JSON.stringify({cliSessionId:"thread"}));
  add(original + "。", 10);
  api("collect", {prompt:original, created_at:10});
  const [before] = api("list");
  const change = {agent:"claude-code", sid:"thread", created_at:20, prompt:"要多用小标题"};
  api("collect", {...change, sid:"other"});
  api("collect", {...change, prompt:"这次要多用小标题"});
  assert.equal(api("list")[0].content,original);
  assert.equal(api("collect",change).updated,1);
  const [after] = api("list");
  assert.equal(after.id,before.id);
  assert.notEqual(after.revision,before.revision);
  assert.equal(after.content,revised);
  add(change.prompt,20);
  assert.equal(api("collect",{...change,created_at:30,prompt:"字数改成1500字"}).updated,1);
  assert.equal(api("list")[0].content,revised.replace("1000","1500"));
  const index = require("../history-index").begin(db,"alice");
  for (const row of db.prepare("SELECT * FROM agent_tasks").all()) index.task(row,{});
  index.finish([]);
  db.prepare("UPDATE agent_memories SET content=?,updated=10").run(original);
  t.mock.method(require("../session-offthread"),"memoryHistory",async()=>({counts:{},candidates:[]}));
  const scan = () => organizeHistory(db,"alice",[],()=> "alice");
  assert.equal((await scan()).updated,1);
  assert.equal((await scan()).updated,0);
  assert.equal(api("count"),1);
  assert.equal(api("preview",{agent:"codex"})[0].content,revised);
  api("save",{...api("list")[0],content:original});
  assert.equal((await scan()).updated,0);
  assert.equal(api("list")[0].content,original);
});

test('short guardian quote preserves the writing profile across a later correction',async t=>{
  const {scan,insert,api}=fixture(t);
  t.mock.method(require('../guardian'),'getSettings',()=>({enabled:true}));
  const model=t.mock.method(require('../guardian/model-call'),'chat',async()=>({
    ok:true,text:JSON.stringify({actions:[{op:'add',message:0,scope:'personal',quote:'习惯先抛出观点'}]})
  }));
  const profile='我平时写微信公众号文章，习惯先抛出观点，再结合案例展开。尽量减少小标题，不要使用“在当今时代”这类开场白，字数控制在1000字左右';
  insert(profile+'。');
  await scan();
  const first=api('list')[0];
  assert.equal(first.content,profile);
  insert('要多用小标题');
  assert.equal((await scan()).updated,1);
  insert('篇幅改成1500字');
  assert.equal((await scan()).updated,1);
  await scan();
  assert.equal(model.mock.callCount(),1);
  assert.deepEqual(api('list').map(r=>[r.id,r.content]),[[first.id,profile.replace('尽量减少','多用').replace('1000','1500')]]);
});

test('failed model call retries unrecognized messages and excludes sensitive input',async t=>{
  const {scan,insert,api}=fixture(t);
  t.mock.method(require('../guardian'),'getSettings',()=>({enabled:true}));
  const requests=[];
  t.mock.method(require('../guardian/model-call'),'chat',async req=>{
    requests.push(JSON.parse(req.messages[1].content));
    if(requests.length===1) return {ok:false};
    return {ok:true,text:JSON.stringify({actions:[{op:'add',message:0,scope:'personal',quote:'周报附上链接'}]})};
  });
  insert('周报附上链接是惯例');
  insert('路径在/Users/abc/doc');
  insert('密码是123456');
  assert.equal((await scan()).fallback,true);
  assert.equal((await scan()).added,1);
  await scan();
  assert.equal(requests.length,2);
  assert.deepEqual(requests.map(r=>r.messages),[[[0,'周报附上链接是惯例']],[[0,'周报附上链接是惯例']]]);
  assert.equal(api('count'),1);
});

test('ordinary conversations drain across scans without duplicate model calls',async t=>{
  const {scan,insert}=fixture(t);
  t.mock.method(require('../guardian'),'getSettings',()=>({enabled:true}));
  const seen=[];
  t.mock.method(require('../guardian/model-call'),'chat',async req=>{
    seen.push(...JSON.parse(req.messages[1].content).messages.map(m=>m[1]));
    return {ok:true,text:'{"actions":[]}'};
  });
  for(let i=0;i<19;i++) insert('检查这份文件'+i);
  assert.equal((await scan()).deferred,3);
  assert.equal((await scan()).reviewed,3);
  assert.equal((await scan()).reviewed,0);
  assert.equal(seen.length,19);
  assert.equal(new Set(seen).size,19);
});

test('guardian sees only shared relevant memories in the current project and cannot overwrite concurrent edits',async t=>{
  const {scan,insert,api}=fixture(t);
  t.mock.method(require('../guardian'),'getSettings',()=>({enabled:true}));
  const project={scope:'project',target:__dirname,content:'周报每周一提交',extracted:true,origin:1};
  api('save',project);
  api('save',{...project,target:require('path').dirname(__dirname),content:'周报每周二提交'});
  api('save',{scope:'personal',agents:['codex'],content:'周报每周三提交'});
  api('save',{scope:'personal',pinned:true,content:'书评要有摘要'});
  const saved=api('list').find(r=>r.content===project.content);
  let input;
  t.mock.method(require('../guardian/model-call'),'chat',async req=>{
    input=JSON.parse(req.messages[1].content);
    api('save',{...saved,content:'周报每周四提交'});
    return {ok:true,text:JSON.stringify({actions:[{op:'update',message:1,memory:0,before:'周一',quote:'周五'}]})};
  });
  insert('开始整理',__dirname);
  insert('周报改在周五提交',__dirname);
  assert.equal((await scan()).updated,0);
  assert.deepEqual(input.saved,[['project',project.content]]);
  assert.equal(api('list').find(r=>r.id===saved.id).content,'周报每周四提交');
});
