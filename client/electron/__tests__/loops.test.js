'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Database = require('better-sqlite3');
const { LoopService, normalizeTrigger, nextRun } = require('../loops');
const drain = () => new Promise(resolve => setImmediate(resolve));
function setup(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tb-loops-')), file=path.join(dir,'test.db');
  const prevHome=process.env.HOME, prevProfile=process.env.USERPROFILE;
  process.env.HOME=dir; process.env.USERPROFILE=dir;
  const db=new Database(file), tasks=new Map(), mappings=new Map(), calls=[];
  let clock=Date.now();
  const executor={
    findHttpRequest: key=>mappings.get(key),
    execute: async (agentId,prompt,options)=>{
      const taskId=`task-${calls.length}`;calls.push({agentId,prompt,options});
      mappings.set(options.httpIdempotency.key,{taskId});tasks.set(taskId,{status:'running'});return {taskId};
    },
    getTaskStatus: async id=>{if(!tasks.has(id))throw new Error('device unavailable');return tasks.get(id);},
    cancel: async id=>{tasks.set(id,{status:'cancelled'});return {success:true};},
  };
  const deps={db,executor,resolveHarness:async target=>({agentId:target,options:{}}),now:()=>clock};
  db.exec('CREATE TABLE agent_tasks(id TEXT PRIMARY KEY, agent_id TEXT, prompt TEXT, context TEXT, status TEXT, result TEXT, error TEXT)');
  const s=new LoopService(deps);
  t.after(()=>{s.stop();db.close();fs.rmSync(dir,{recursive:true,force:true});process.env.HOME=prevHome;process.env.USERPROFILE=prevProfile;});
  const create=(extra={})=>s.save({target:'codex',prompt:'Summarize this project',trigger:{kind:'manual'},...extra});
  return {s,db,file,deps,executor,tasks,mappings,calls,create,advance:ms=>clock+=ms};
}
test('trigger validation and daily/weekly occurrence use host wall time',()=>{
  assert.throws(()=>normalizeTrigger({kind:'interval',minutes:0}));
  assert.throws(()=>normalizeTrigger({kind:'daily',time:'25:00'}));
  assert.throws(()=>normalizeTrigger({kind:'weekly',time:'09:00',day:9}));
  const date=new Date(2026,11,16,10,0,0);
  const daily=new Date(nextRun({kind:'daily',time:'09:00'},+date));
  assert.equal(daily.getDate(),17);assert.equal(daily.getHours(),9);
  const weekly=new Date(nextRun({kind:'weekly',day:date.getDay(),time:'09:00'},+date));
  assert.equal(weekly.getDate(),23);assert.equal(nextRun({kind:'event'},+date),null);
  assert.throws(()=>normalizeTrigger({kind:'cron',expr:'* * *'}));
  assert.throws(()=>normalizeTrigger({kind:'cron',expr:'0 0 31 2 *'}));
  assert.equal(normalizeTrigger({kind:'cron',expr:'  @daily '}).expr,'@daily');
  const step=new Date(nextRun({kind:'cron',expr:'*/15 * * * *'},+new Date(2026,11,16,10,7,30)));
  assert.equal(step.getHours(),10);assert.equal(step.getMinutes(),15);
  const weekday=new Date(nextRun({kind:'cron',expr:'0 9 * * 1-5'},+date));
  assert.equal(weekday.getDate(),17);assert.equal(weekday.getHours(),9);assert.equal(weekday.getMinutes(),0);
  const either=new Date(nextRun({kind:'cron',expr:'30 4 1,15 * 5'},+new Date(2026,11,16,0,0,0)));
  assert.equal(either.getDate(),18);assert.equal(either.getHours(),4);assert.equal(either.getMinutes(),30);
  const names=new Date(nextRun({kind:'cron',expr:'0 9 * * MON-FRI'},+date));
  assert.equal(names.getTime(),weekday.getTime());
});
test('definitions persist, auto-name, editing instructions does not move the schedule',t=>{
  const f=setup(t),row=f.create({trigger:{kind:'interval',minutes:30}});
  assert.equal(row.name,'Summarize this project');assert.equal(row.next_run,f.deps.now()+1800000);
  f.advance(5000);const edited=f.s.save({id:row.id,prompt:'New instructions'});
  assert.equal(edited.next_run,row.next_run);
  const reopened=new Database(f.file);t.after(()=>reopened.close());
  const second=new LoopService({...f.deps,db:reopened});
  assert.equal(second.get(row.id).prompt,'New instructions');assert.equal(second.get(row.id).event_token,undefined);
});
test('concurrent manual runs never overlap',async t=>{
  const f=setup(t),row=f.create(),first=await f.s.run(row.id);
  await assert.rejects(f.s.run(row.id),/正在执行/);await drain();
  assert.equal(f.calls.length,1);assert.equal(f.s.get(row.id).lastRun.task_id,'task-0');assert.equal(first.status,'starting');
});
test('two scheduler processes reserve a due occurrence once, wake does not replay backlog',async t=>{
  const f=setup(t),row=f.create({trigger:{kind:'interval',minutes:1}});f.advance(86400000);
  const db2=new Database(f.file);t.after(()=>db2.close());const other=new LoopService({...f.deps,db:db2});
  const [a,b]=await Promise.all([f.s.run(row.id,{automatic:true,due:row.next_run}),other.run(row.id,{automatic:true,due:row.next_run})]);
  await drain();await f.s.tick();assert.equal(a.id,b.id);assert.equal(f.calls.length,1);
  assert.equal(f.s.get(row.id).next_run,f.deps.now()+60000);
});
test('pause prevents automatic execution but permits explicit run once',async t=>{
  const f=setup(t),row=f.create({trigger:{kind:'interval',minutes:1}});
  f.s.pause(row.id,false);f.advance(600000);await f.s.tick();assert.equal(f.calls.length,0);
  await f.s.run(row.id);await drain();assert.equal(f.calls.length,1);assert.equal(f.s.get(row.id).enabled,false);
});
test('event key is scoped, duplicate ID replays the original, changed data conflicts',async t=>{
  const f=setup(t),row=f.create({trigger:{kind:'event'}}),other=f.create({trigger:{kind:'event'}}),{token}=f.s.eventInfo(row.id);
  await assert.rejects(f.s.event(other.id,token,{event_id:'id'}),e=>e.status===401);
  await assert.rejects(f.s.event(row.id,token,{payload:'hello'}),/event_id/);
  const a=await f.s.event(row.id,token,{event_id:'id',payload:'hello'});await drain();
  f.tasks.set('task-0',{status:'completed',result:{summary:'done'}});await f.s.tick();
  const b=await f.s.event(row.id,token,{event_id:'id',payload:'hello'});
  assert.equal(a.id,b.id);assert.equal(f.calls.length,1);
  await assert.rejects(f.s.event(row.id,token,{event_id:'id',payload:'changed'}),e=>e.status===409);
  await assert.rejects(f.s.event(row.id,token,{event_id:'large',payload:'x'.repeat(16001)}),e=>e.status===413);
});
test('failed task preserves partial output, pauses future runs and needs attention',async t=>{
  const f=setup(t),row=f.create({trigger:{kind:'interval',minutes:1}});await f.s.run(row.id);await drain();
  f.tasks.set('task-0',{status:'failed',error:'upstream failed',result:{summary:'partial output'}});await f.s.tick();
  assert.match(require('../guardian').listRecords().find(r=>r.kind==='loop-failed')?.title||'',/失败了，已暂停/);
  const detail=f.s.get(row.id);assert.equal(detail.enabled,false);assert.equal(detail.needs_attention,true);
  assert.equal(detail.lastRun.summary,'partial output');assert.equal(detail.lastRun.error,'upstream failed');assert.equal(detail.next_run,null);
  f.s.acknowledge(row.id);assert.equal(f.s.get(row.id).needs_attention,false);
});
test('next run carries only the last three results plus user feedback',async t=>{
  const f=setup(t),row=f.create();
  for(let i=0;i<5;i++){
    await f.s.run(row.id);await drain();f.tasks.set(`task-${i}`,{status:'completed',result:{summary:`result-${i}`}});await f.s.tick();f.advance(1);
  }
  f.s.feedback(row.id,'Put decisions first');await f.s.run(row.id);await drain();const last=f.calls.at(-1);
  assert.match(last.prompt,/Put decisions first/);assert.match(last.prompt,/result-2/);assert.match(last.prompt,/result-4/);
  assert.doesNotMatch(last.prompt,/result-0|result-1/);assert.equal(last.options.sessionKey,`loop:${row.id}`);assert.equal(last.options.loopId,row.id);
});
test('restart recovers a durably recorded task without another submission',async t=>{
  const f=setup(t),row=f.create();await f.s.run(row.id);await drain();const run=f.s.get(row.id).lastRun;
  f.db.prepare("UPDATE loop_runs SET task_id=NULL,status='starting',owner_pid=2147483647 WHERE id=?").run(run.id);
  const restarted=new LoopService(f.deps);await restarted.tick();assert.equal(f.calls.length,1);assert.equal(restarted.get(row.id).lastRun.task_id,'task-0');
  f.tasks.set('task-0',{status:'completed',result:{summary:'recovered'}});await restarted.tick();assert.equal(restarted.get(row.id).lastRun.summary,'recovered');
});
test('ambiguous dispatch after process death is flagged rather than blindly retried',async t=>{
  const f=setup(t),row=f.create();await f.s.run(row.id);await drain();const run=f.s.get(row.id).lastRun;f.mappings.clear();
  f.db.prepare("UPDATE loop_runs SET task_id=NULL,status='starting',owner_pid=2147483647 WHERE id=?").run(run.id);
  await new LoopService(f.deps).tick();const r=f.s.get(row.id);
  assert.equal(r.lastRun.status,'failed');assert.equal(r.needs_attention,true);assert.equal(f.calls.length,1);
});
test('remote disconnect retains task identity and reconnect resumes result tracking',async t=>{
  const f=setup(t),row=f.create({target:'codex@mine/mini'});await f.s.run(row.id);await drain();
  f.tasks.delete('task-0');await f.s.tick();assert.equal(f.s.get(row.id).lastRun.status,'running');
  f.tasks.set('task-0',{status:'completed',result:{summary:'remote done'}});await f.s.tick();
  assert.equal(f.s.get(row.id).lastRun.summary,'remote done');assert.equal(f.calls.length,1);
});
test('global concurrency cap releases capacity only after an actual terminal result',async t=>{
  const f=setup(t),rows=Array.from({length:4},()=>f.create());for(const row of rows.slice(0,3))await f.s.run(row.id);
  await assert.rejects(f.s.run(rows[3].id),e=>e.status===429);await drain();
  f.tasks.set('task-0',{status:'completed',result:{summary:'done'}});await f.s.tick();await f.s.run(rows[3].id);await drain();assert.equal(f.calls.length,4);
});
test('archive is reversible, cancellation does not claim success when remote is unreachable',async t=>{
  const f=setup(t),row=f.create();await f.s.run(row.id);await drain();
  f.executor.cancel=async()=>({unreachable:true,error:'offline'});await assert.rejects(f.s.cancel(row.id),/offline/);assert.equal(f.s.get(row.id).lastRun.status,'running');
  f.executor.cancel=async()=>({success:true});await f.s.cancel(row.id);f.s.archive(row.id,true);await assert.rejects(f.s.run(row.id),/已归档/);
  const restored=f.s.archive(row.id,false);assert.equal(restored.runs.length,1);assert.equal(restored.enabled,false);
  f.s.archive(row.id,true);
  // 归档后列表仍带组 id 和目标，工作台才能把这条 Loop 找回来并展示详情
  const archived=f.s.list().find(item=>item.id===row.id);
  assert.equal(archived.sceneId,'@default');
  assert.equal(archived.objective,null);
  f.s.remove(row.id);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM loops WHERE id=?').get(row.id).n,0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM loop_runs WHERE loop_id=?').get(row.id).n,0);
});
test('修改定义会同步 LOOP.md，改名时整包一起挪走',t=>{
  const f=setup(t),pack=require('../loop-package');
  const row=f.create({name:'新闻入库',prompt:'old prompt',trigger:{kind:'manual'}});
  const dir=pack.ensureLoopMarkdown(row.name,pack.canonicalMarkdown({
    name:row.name,prompt:'old prompt',target:'codex',trigger:{kind:'manual'},
  },{business:'保留目标',eval:'保留验收'}));
  fs.writeFileSync(path.join(dir,'LOOP.md'),`---
name: "新闻入库"
trigger: "manual"
target: "codex"
---

## Goal
保留目标

## 过程说明
执行入口  codex

自定义过程不要被覆盖

## Eval
保留验收
`);
  f.s.save({id:row.id,name:'新闻入库改',target:'claude-code',trigger:{kind:'interval',minutes:15}});
  const next=pack.packageDir('新闻入库改');
  assert.ok(next);
  assert.equal(pack.packageDir('新闻入库'),'');
  const md=fs.readFileSync(path.join(next,'LOOP.md'),'utf8');
  assert.match(md,/name: ["']?新闻入库改/);
  assert.match(md,/claude-code/);
  assert.match(md,/every 15 min/);
  assert.match(md,/自定义过程不要被覆盖/);
  assert.match(md,/保留目标/);
  assert.match(md,/保留验收/);
});
test('未发布的 Loop 可以直接删除，已发布的要先下线',async t=>{
  const f=setup(t),row=f.create();
  assert.equal(f.s.get(row.id).enabled,true);
  assert.throws(()=>f.s.remove(row.id),/下线/);
  f.s.pause(row.id,false);
  f.s.remove(row.id);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM loops WHERE id=?').get(row.id).n,0);
});
test('a stalled status query is bounded and does not forget the original task',async t=>{
  const f=setup(t),row=f.create();await f.s.run(row.id);await drain();
  f.executor.getTaskStatus=()=>new Promise(()=>{});
  const resumed=new LoopService({...f.deps,queryTimeoutMs:10});await resumed.tick();
  const run=resumed.get(row.id).lastRun;assert.equal(run.task_id,'task-0');assert.equal(run.status,'running');assert.match(run.error,/超时/);
});
test('a run exceeding an hour is stopped and scheduling is paused',async t=>{
  const f=setup(t),row=f.create({trigger:{kind:'interval',minutes:1}});await f.s.run(row.id);await drain();
  f.advance(3600001);await f.s.tick();const detail=f.s.get(row.id);
  assert.equal(detail.lastRun.status,'failed');assert.match(detail.lastRun.error,/60 分钟/);assert.equal(detail.enabled,false);
});
test('history pagination remains bounded and does not send full event payloads',t=>{
  const f=setup(t),row=f.create();
  const insert=f.db.prepare("INSERT INTO loop_runs(id,loop_id,run_key,status,summary,payload,owner_pid,created_at) VALUES(?,?,?,'completed',?,?,?,?)");
  for(let i=0;i<25;i++)insert.run(`run-${i}`,row.id,`key-${i}`,'x'.repeat(12000),'private-event-data',process.pid,f.deps.now());
  const first=f.s.get(row.id),second=f.s.get(row.id,{before:first.runs.at(-1).id});
  assert.equal(first.runs.length,20);assert.equal(first.hasMore,true);assert.equal(second.runs.length,5);assert.equal(second.hasMore,false);
  assert.equal(first.runs[0].summary.length,2000);assert.equal(first.runs[0].payload,undefined);
  assert.equal(f.s.list()[0].lastRun.summary.length,500);assert.equal(first.runs[0].id,'run-24');
  assert.throws(()=>f.s.get(row.id,{before:'not-found'}),/分页/);
});
test('successful explicit retry clears attention while leaving scheduling paused',async t=>{
  const f=setup(t),row=f.create();await f.s.run(row.id);await drain();f.tasks.set('task-0',{status:'failed',error:'temporary failure'});await f.s.tick();
  await f.s.run(row.id);await drain();f.tasks.set('task-1',{status:'completed',result:{summary:'fixed'}});await f.s.tick();
  const detail=f.s.get(row.id);assert.equal(detail.needs_attention,false);assert.equal(detail.enabled,false);assert.equal(detail.lastRun.status,'completed');
});

test('失联镜像不是终态，恢复后同一执行补回结果',async t=>{
  const f=setup(t),row=f.create();
  await f.s.run(row.id);await drain();
  f.tasks.set('task-0',{status:'failed',result:{lost:true},error:'offline'});
  await f.s.tick();
  assert.equal(f.s.get(row.id).lastRun.waiting,'offline');
  await assert.rejects(f.s.run(row.id),/正在执行/);
  f.tasks.set('task-0',{status:'completed',result:{summary:'ok'}});
  await f.s.tick();
  const done=f.s.get(row.id);
  assert.equal(done.lastRun.status,'completed');
  assert.equal(done.lastRun.waiting,null);
  assert.equal(done.enabled,true);
  assert.equal(f.calls.length,1);
});

test('查询异常释放全局名额，原任务继续保持互斥',async t=>{
  const f=setup(t),rows=Array.from({length:4},()=>f.create());
  for (const row of rows.slice(0,3)) await f.s.run(row.id);
  await drain();f.tasks.clear();await f.s.tick();f.advance(61000);
  await f.s.run(rows[3].id);await drain();
  assert.equal(f.calls.length,4);
  await assert.rejects(f.s.run(rows[0].id),/正在执行/);
});

test('事件重试使用原指令、原事件和当前建议；切换执行者后默认隔离',async t=>{
  const f=setup(t),row=f.create({trigger:{kind:'event'}});
  const {token}=f.s.eventInfo(row.id);
  const event={event_id:'example',payload:{ref:'order-941'}};
  const original=await f.s.event(row.id,token,event);await drain();
  f.tasks.set('task-0',{status:'failed',error:'failed once'});await f.s.tick();
  f.s.save({id:row.id,prompt:'New instruction'});
  f.s.feedback(row.id,'my suggestion');
  await f.s.run(row.id,{retryOf:original.id});await drain();
  assert.match(f.calls[1].prompt,/order-941/);
  assert.match(f.calls[1].prompt,/Summarize this project/);
  assert.match(f.calls[1].prompt,/my suggestion/);
  f.tasks.set('task-1',{status:'completed',result:{summary:'old secret'}});await f.s.tick();
  const detail=f.s.get(row.id);
  assert.equal(detail.lastRun.retry_of,original.id);
  assert.equal(detail.lastRun.sent_feedback,1);
  assert.equal(detail.enabled,false);
  f.s.save({id:row.id,target:'community:new'});
  await assert.rejects(f.s.run(row.id,{retryOf:original.id}),/执行范围/);
  await f.s.run(row.id);await drain();
  assert.equal(f.calls[2].prompt,'New instruction');
  assert.equal(f.s.get(row.id).runs.length,3);
});

test('历史清理保留运行中任务和去重凭据，不再保存事件正文',async t=>{
  const f=setup(t),row=f.create({trigger:{kind:'event'}});
  const {token}=f.s.eventInfo(row.id);
  const event={event_id:'id',payload:'confidential'};
  const first=await f.s.event(row.id,token,event);await drain();
  f.tasks.set('task-0',{status:'completed'});await f.s.tick();
  const active=await f.s.run(row.id);await drain();
  require('../loops').purgeLoopRuns(f.db,f.deps.now()+1);
  assert.deepEqual(f.s.get(row.id).runs.map(r=>r.id),[active.id]);
  assert.equal((await f.s.event(row.id,token,event)).id,first.id);
  assert.equal(f.calls.length,2);
  assert.doesNotMatch(JSON.stringify(f.db.prepare('SELECT * FROM loop_receipts').all()),/confidential/);
  await assert.rejects(f.s.event(row.id,token,{...event,payload:'changed'}),e=>e.status===409);
});

test('停止本次不暂停自动触发，设备未确认前保留跟踪',async t=>{
  const f=setup(t),row=f.create({trigger:{kind:'interval',minutes:5}});
  await f.s.run(row.id);await drain();
  f.executor.cancel=async()=>({success:false,unreachable:true});
  await assert.rejects(f.s.cancel(row.id));
  assert.equal(f.s.get(row.id).lastRun.waiting,'cancel');
  f.advance(31000);f.executor.cancel=async()=>({success:true});await f.s.tick();
  const detail=f.s.get(row.id);
  assert.equal(detail.lastRun.status,'cancelled');
  assert.equal(detail.enabled,true);
  assert.equal(detail.next_run,row.next_run);
  assert.equal(detail.needs_attention,false);
});

function sourceTask(f,id,status,context={},agent='codex') {
  f.db.prepare('INSERT INTO agent_tasks VALUES(?,?,?,?,?,?,?)').run(id,agent,'Check my build',JSON.stringify(context),status,
    JSON.stringify({summary:'build results '+id}),status==='failed'?'dependency missing':null);
}
async function settle(f) {
  await f.s.tick(); await drain();
  await f.s.tick(); await drain();
}
test('completion and failure match the right agents and deliver task data once',async t=>{
  const f=setup(t);
  sourceTask(f,'old','completed');
  const review=f.create({trigger:{kind:'taskCompleted',agentId:'codex'}});
  const analyze=f.create({trigger:{kind:'taskFailed',agentId:'*'}});
  sourceTask(f,'skip','completed',{},'other');
  sourceTask(f,'cancel','cancelled');
  sourceTask(f,'ok','running');
  const finish=f.db.prepare("UPDATE agent_tasks SET status='completed' WHERE id='ok'");
  finish.run(); finish.run();
  sourceTask(f,'bad','failed',{},'other');
  await settle(f);
  assert.equal(f.calls.length,2);
  assert.match(f.calls.find(c=>c.options.loopId===review.id).prompt,/build results ok/);
  assert.match(f.calls.find(c=>c.options.loopId===analyze.id).prompt,/dependency missing/);
  assert.match(f.calls[0].prompt,/Check my build/);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM loop_inbox').get().n,0);
});
test('no feedback from routine tasks, subtasks, incoming work or paused listeners',async t=>{
  const f=setup(t),listener=f.create({trigger:{kind:'taskCompleted',agentId:'*'}});
  const excluded=[{loopId:listener.id},{loopRunId:'r'},{parentTaskId:'p'},{sessionKey:'loop:old'},
    {clientId:'contribute'},{callContext:'hired'},{meshFrom:'peer'}];
  excluded.forEach((ctx,i)=>sourceTask(f,'task-'+i,'completed',ctx));
  f.s.pause(listener.id,false);sourceTask(f,'paused','completed');f.s.pause(listener.id,true);
  await settle(f);assert.equal(f.calls.length,0);
});
test('busy subscriptions drain in order across restart and competing schedulers',async t=>{
  const f=setup(t),row=f.create({trigger:{kind:'taskCompleted',agentId:'*'}});
  sourceTask(f,'first','completed');sourceTask(f,'second','completed');
  assert.equal(f.s.get(row.id).queued,2);
  const other=new LoopService(f.deps);
  await Promise.all([f.s.tick(),other.tick()]);await drain();
  assert.equal(f.calls.length,1);assert.match(f.calls[0].prompt,/build results first/);
  f.tasks.set('task-0',{status:'completed',result:{summary:'reviewed'}});
  await settle(f);
  const detail=f.s.get(row.id);
  assert.equal(detail.queued,0);
  assert.deepEqual(detail.runs.map(r=>r.source_id),['second','first']);
  assert.match(f.calls[1].prompt,/build results second/);
});
test('three-stage handoff forwards summaries, rejects cycles and stops on failure',async t=>{
  const f=setup(t),a=f.create(),after=row=>({kind:'loopCompleted',loopId:row.id});
  const b=f.create({trigger:after(a)}),c=f.create({trigger:after(b)});
  f.create({trigger:after(c)});
  assert.throws(()=>f.s.save({id:a.id,trigger:after(c)}),/触发自己/);
  assert.throws(()=>f.s.save({id:b.id,trigger:after(b)}),/触发自己/);
  await f.s.run(a.id);await drain();
  for(const [index,target] of [b,c].entries()){
    f.tasks.set('task-'+index,{status:'completed',result:{summary:'stage-'+index}});
    await settle(f);
    assert.equal(f.calls[index+1].options.loopId,target.id);
    assert.ok(f.calls[index+1].prompt.includes('stage-'+index));
  }
  f.tasks.set('task-2',{status:'failed',error:'oops'});await settle(f);
  assert.equal(f.calls.length,3);
  f.s.archive(a.id,true);assert.throws(()=>f.s.remove(a.id),/下游/);
});
test('上游例程失败会触发 loopFailed 下游，成功不会触发',async t=>{
  const f=setup(t),up=f.create({name:'上游'});
  const down=f.create({name:'失败接手',trigger:{kind:'loopFailed',loopId:up.id}});
  await f.s.run(up.id);await drain();
  f.tasks.set('task-0',{status:'completed',result:{summary:'ok'}});
  await settle(f);
  assert.equal(f.calls.length,1);
  await f.s.run(up.id);await drain();
  f.tasks.set('task-1',{status:'failed',error:'upstream boom'});
  await settle(f);
  assert.equal(f.calls.length,3);
  assert.equal(f.calls[2].options.loopId,down.id);
  assert.match(f.calls[2].prompt,/upstream boom/);
  assert.throws(()=>normalizeTrigger({kind:'loopFailed'}));
});
test('editing a subscription cannot forward queued data to a different executor',async t=>{
  const f=setup(t),r=f.create({trigger:{kind:'taskFailed',agentId:'codex'}});
  sourceTask(f,'private','failed');
  f.s.save({id:r.id,target:'other'});
  await settle(f);assert.equal(f.calls.length,0);
  assert.throws(()=>normalizeTrigger({kind:'taskFailed'}));
  assert.throws(()=>normalizeTrigger({kind:'loopCompleted'}));
});

const scenes = require('../loop-scenes');
function proposal(extra = {}) {
  return { requestId:'one', name:'Draft', prompt:'Generate a draft', target:'codex',
    trigger:{kind:'daily',time:'08:00'}, sceneName:'News', sceneGoal:'Reduce edits', ...extra };
}
test('board collects unassigned loops without changing their schedules, credentials or identities', async t=>{
  const f=setup(t);
  const a=f.create({name:'News',trigger:{kind:'daily',time:'09:00'}});
  const b=f.create({name:'News',trigger:{kind:'event'}});
  const before=f.db.prepare('SELECT * FROM loops').all();
  const view=scenes.board(f.db);
  assert.equal(view.scenes.length,1);
  assert.equal(view.scenes[0].id,'@default');
  assert.equal(view.scenes[0].goal,'');
  assert.deepEqual(new Set(view.scenes[0].loops.map(l=>l.id)),new Set([a.id,b.id]));
  assert.doesNotMatch(JSON.stringify(view),/event_token|Summarize this project|working_dir/);
  const reopened=new LoopService(f.deps);
  assert.deepEqual(scenes.board(f.db),view);
  assert.deepEqual(f.db.prepare('SELECT * FROM loops').all(),before);
  assert.equal(f.calls.length,0);
  reopened.stop();
});
test('scene creation is opt-in, atomic and idempotent across restarts', t=>{
  const f=setup(t), input=proposal();
  const a=scenes.create(f.s,input);
  assert.equal(a.enabled,false);
  assert.equal(a.next_run,null);
  const reopened=new LoopService(f.deps);
  assert.equal(scenes.create(reopened,input).id,a.id);
  assert.throws(()=>scenes.create(f.s,{...input,enabled:true}),{status:409});
  assert.throws(()=>scenes.create(f.s,{...input,requestId:'dup'}),{status:409});
  assert.throws(()=>scenes.create(f.s,proposal({requestId:'bad',name:'bad',prompt:'invalid',sceneGoal:' '})));
  assert.equal(f.s.list().length,1);
  assert.equal(f.calls.length,0);
  reopened.stop();
});
test('scene goals use optimistic revisions. Adding a sibling never edits existing tasks',t=>{
  const f=setup(t);
  const a=scenes.create(f.s,proposal({enabled:true}));
  assert.ok(a.next_run);
  const edit={id:a.id,version:1,name:'News',goal:'New goal'};
  assert.equal(scenes.edit(f.s,edit).version,2);
  assert.throws(()=>scenes.edit(f.s,edit),{status:409});
  const sibling=proposal({requestId:'two',sceneId:a.id,sceneVersion:1,name:'Review',prompt:'Review this'});
  assert.throws(()=>scenes.create(f.s,sibling),{status:409});
  const b=scenes.create(f.s,{...sibling,sceneVersion:2});
  assert.equal(scenes.board(f.db).scenes[0].loops.length,2);
  assert.equal(f.s.get(a.id).next_run,a.next_run);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM loop_scene_goals').get().n,2);
  f.s.archive(a.id,true);
  f.s.remove(a.id);
  const group=scenes.board(f.db).scenes[0];
  assert.equal(group.goal,'New goal');
  assert.equal(group.id,a.id);
  assert.equal(group.loops[0].id,b.id);
  assert.throws(()=>scenes.create(f.s,proposal({enabled:true})),{status:404});
  f.s.archive(b.id,true);
  assert.equal(scenes.board(f.db).scenes.length,0);
  assert.equal(f.s.archive(b.id,false).enabled,false);
  assert.equal(scenes.board(f.db).scenes[0].id,a.id);
});
test('explicit joining preserves independent scheduling, identifiers and group boundaries',t=>{
  const f=setup(t), a=f.create(), b=f.create(), c=f.create();
  const before=f.db.prepare('SELECT * FROM loops').all();
  scenes.join(f.s,{id:a.id,version:0,loopId:b.id});
  assert.equal(scenes.board(f.db).scenes.length,2);
  assert.throws(()=>scenes.join(f.s,{id:c.id,version:0,loopId:b.id}),{status:409});
  assert.throws(()=>scenes.join(f.s,{id:c.id,version:0,loopId:a.id}),{status:409});
  assert.throws(()=>scenes.join(f.s,{id:c.id,version:0,loopId:c.id}),{status:409});
  assert.deepEqual(f.db.prepare('SELECT * FROM loops').all(),before);
});
test('scene archive rechecks in-flight and downstream dependencies, restore never catches up',async t=>{
  const f=setup(t), a=scenes.create(f.s,proposal({enabled:true}));
  await f.s.run(a.id);await drain();
  assert.throws(()=>f.s.archive(a.id,true),{status:409});
  f.tasks.set('task-0',{status:'completed',result:{summary:'ok'}});await f.s.tick();
  assert.equal(scenes.board(f.db).scenes[0].loops[0].lastRun.summary,'ok');
  const down=f.create({trigger:{kind:'loopCompleted',loopId:a.id},enabled:false});
  assert.throws(()=>f.s.archive(a.id,true),{status:409});
  f.s.archive(down.id,true);
  f.s.archive(a.id,true);f.advance(86400000);
  const restored=f.s.archive(a.id,false);
  assert.equal(restored.enabled,false);assert.equal(restored.next_run,null);
  assert.equal(restored.runs.length,1);
});
test('collaboration is opt-in, routed once, and recorded per run without changing the timer', async t=>{
  const f=setup(t);
  assert.throws(()=>f.create({collaboration:'steps'}),{status:400});
  assert.throws(()=>f.create({target:'agent-router-default',collaboration:'invalid'}),{status:400});
  f.s.resolveHarness=async target=>({agentId:'codex',options:{mode:'orchestrator',agentRouteId:target}});
  const row=scenes.create(f.s,proposal({target:'agent-router-default',enabled:true,collaboration:'mixed'}));
  for(const [i,mode] of ['mixed','parallel','steps',''].entries()) {
    if(i) f.s.save({id:row.id,collaboration:mode});
    await f.s.run(row.id);await drain();
    const {prompt,options}=f.calls[i];
    assert.equal(prompt.includes('按任务分工'),mode==='mixed'||mode==='steps');
    assert.equal(prompt.includes('并行加速'),mode==='mixed'||mode==='parallel');
    assert.equal(options.agentRouteId,row.target);
    f.tasks.set('task-'+i,{status:'completed',result:{summary:'ok'}});await f.s.tick();
    assert.equal(f.s.get(row.id).next_run,row.next_run);
    assert.equal(f.s.get(row.id).runs[0].collaboration,mode);
  }
  assert.equal(f.calls.length,4);
  f.s.save({id:row.id,collaboration:'parallel'});
  assert.equal(f.s.save({id:row.id,target:'codex'}).collaboration,'');
});
test('scene acceptance is explicit, versioned, reversible, and cannot use another scene or an old scope',async t=>{
  const f=setup(t), a=scenes.create(f.s,proposal());
  const b=scenes.create(f.s,proposal({requestId:'b',name:'other',prompt:'other'}));
  const run=await f.s.run(a.id);await drain();
  const confirm={id:a.id,version:1,revision:0,confirmed:true,runId:run.id};
  const scene=()=>scenes.board(f.db).scenes.find(g=>g.id===a.id);
  assert.throws(()=>scenes.review(f.s,confirm),{status:409});
  f.tasks.set('task-0',{status:'completed',result:{summary:'draft'}});await f.s.tick();
  assert.equal(scene().review.confirmed,false);
  assert.equal(scene().loops[0].lastRun.forGoal,true);
  assert.throws(()=>scenes.review(f.s,{...confirm,id:b.id}),{status:409});
  scenes.review(f.s,confirm);
  assert.throws(()=>scenes.review(f.s,confirm),{status:409});
  assert.equal(scene().review.confirmed,true);
  scenes.review(f.s,{...confirm,confirmed:false,revision:1});
  assert.equal(scene().review.confirmed,false);
  assert.throws(()=>scenes.review(f.s,confirm),{status:409});
  f.s.save({id:a.id,target:'other'});
  assert.equal(scene().loops[0].lastRun,null);
  assert.throws(()=>scenes.review(f.s,{...confirm,revision:2}),{status:409});
  scenes.edit(f.s,{id:a.id,version:1,name:'News',goal:'Updated'});
  assert.equal(scene().review.revision,0);
  assert.throws(()=>scenes.review(f.s,{...confirm,version:2}),{status:409});
});
test('retry preserves collaboration and cannot attest to a newer business goal',async t=>{
  const f=setup(t), a=scenes.create(f.s,proposal({target:'agent-router-default',collaboration:'steps'}));
  const failed=await f.s.run(a.id);await drain();
  f.tasks.set('task-0',{status:'failed',error:'failed'});await f.s.tick();
  scenes.edit(f.s,{id:a.id,version:1,name:'New',goal:'Verify an article'});
  f.s.save({id:a.id,collaboration:'parallel'});
  const retry=await f.s.run(a.id,{retryOf:failed.id});await drain();
  assert.equal(retry.collaboration,'steps');
  f.tasks.set('task-1',{status:'completed',result:{summary:'ok'}});await f.s.tick();
  assert.equal(scenes.board(f.db).scenes[0].loops[0].lastRun.forGoal,false);
  assert.throws(()=>scenes.review(f.s,{id:a.id,version:2,revision:0,confirmed:true,runId:retry.id}),{status:409});
});
test('factory counts distinct managed targets and recorded seven-day tokens without adding task totals',t=>{
  const f=setup(t),now=f.deps.now(),end=Math.floor(now/1000);
  assert.deepEqual(scenes.resources(f.db,null,now),{tokens:null,agents:null,unmetered:null});
  f.db.exec('CREATE TABLE requests(ts INTEGER,tokens INTEGER,input_tokens INTEGER,output_tokens INTEGER,cache_create_tokens INTEGER,cache_read_tokens INTEGER)');
  const add=f.db.prepare('INSERT INTO requests VALUES(?,?,?,?,?,?)');
  add.run(end-7*86400-1,500,0,0,0,0);
  add.run(end+1,500,0,0,0,0);
  add.run(end-5,0,0,0,0,0);
  assert.equal(scenes.resources(f.db,[],now).tokens,null);
  add.run(end-7*86400,9,0,0,0,0);
  add.run(end,16,10,3,2,1);
  const agents=[{id:'codex'},{id:'codex'},{id:'community:paid'},{id:'paid',community:true},
    {id:'codex@mine/dev',deviceId:'abc',offline:true},{id:'codex@mine/alias',deviceId:'abc'}];
  assert.deepEqual(scenes.resources(f.db,agents,now),{agents:2,tokens:25,unmetered:1});
});
test('explicit grouping is atomic and keeps definitions, timers, identities and event keys',t=>{
  const f=setup(t);
  const a=f.create({trigger:{kind:'event'}}), b=f.create({trigger:{kind:'daily',time:'08:00'}}),c=f.create();
  const before=f.db.prepare('SELECT * FROM loops').all();
  const input={name:'News',goal:'One daily digest',loopIds:[a.id,b.id]};
  assert.throws(()=>scenes.group(f.s,{...input,loopIds:[a.id,a.id]}),{status:400});
  assert.throws(()=>scenes.group(f.s,{...input,loopIds:[c.id,'stale']}),{status:404});
  assert.equal(scenes.board(f.db).scenes[0].loops.length,3);
  scenes.group(f.s,input);
  assert.throws(()=>scenes.group(f.s,input),{status:409});
  assert.throws(()=>scenes.group(f.s,{...input,loopIds:[c.id,b.id]}),{status:409});
  const board=scenes.board(f.db);
  assert.equal(board.scenes.length,2);
  assert.equal(board.scenes.find(g=>g.id===a.id).loops.length,2);
  assert.deepEqual(board.scenes.find(g=>g.id==='@default').loops.map(l=>l.id),[c.id]);
  assert.deepEqual(f.db.prepare('SELECT * FROM loops').all(),before);
  assert.equal(f.calls.length,0);
});
test('home reports a failure category only. Results exclude failure, old scope and archived loops',async t=>{
  const f=setup(t), a=f.create();
  await f.s.run(a.id);await drain();
  f.tasks.set('task-0',{status:'failed',error:'401 Bearer secret-key'});await f.s.tick();
  const view=scenes.board(f.db);
  assert.equal(view.scenes[0].loops[0].lastRun.issue,'auth');
  assert.doesNotMatch(JSON.stringify([view,require('../guardian').listRecords()]),/secret-key/);
  assert.deepEqual(scenes.results(f.db).items,[]);
  await f.s.run(a.id);await drain();
  f.tasks.set('task-1',{status:'completed',result:{summary:'ok'}});await f.s.tick();
  const hit=scenes.results(f.db).items[0];
  assert.equal(hit.summary,'ok');
  assert.equal(scenes.results(f.db,{asOf:hit.finished_at}).items[0].id,hit.id);
  assert.deepEqual(scenes.results(f.db,{asOf:hit.finished_at+86400000}).items,[]);
  assert.deepEqual(scenes.results(f.db,{asOf:hit.finished_at-1}).items,[]);
  assert.deepEqual(scenes.results(f.db,{before:hit.id}).items,[]);
  assert.throws(()=>scenes.results(f.db,{before:'missing'}),{status:409});
  f.s.archive(a.id,true);
  assert.deepEqual(scenes.results(f.db).items,[]);
  f.s.archive(a.id,false);f.s.save({id:a.id,target:'other'});
  assert.deepEqual(scenes.results(f.db).items,[]);
});
test('default is virtual, stable on restore, and hidden when empty. Moving the last member removes it',async t=>{
  const f=setup(t),{DEFAULT_SCENE,draftFor}=await import('../../src/lib/loop-board.mjs');
  const input=draftFor('Prepare notes',null,{agents:[{id:'codex'}]});
  const a=scenes.create(f.s,input);
  assert.equal(scenes.create(f.s,input).id,a.id);
  const b=scenes.create(f.s,{requestId:'other',prompt:'Review notes',target:'codex'});
  const groups=()=>scenes.board(f.db).scenes;
  assert.equal(groups().length,1);
  assert.equal(groups()[0].id,DEFAULT_SCENE);
  assert.equal(groups()[0].loops.length,2);
  assert.equal(f.db.prepare('SELECT count(*) n FROM loop_scene_goals').get().n,0);
  f.s.archive(a.id,true);
  f.s.archive(b.id,true);
  assert.equal(groups().length,0);
  f.s.archive(b.id,false);
  assert.equal(groups()[0].id,DEFAULT_SCENE);
  const explicit=scenes.create(f.s,proposal({sceneName:'默认组'}));
  assert.equal(groups().length,2);
  scenes.join(f.s,{id:explicit.id,version:1,loopId:b.id});
  assert.equal(groups().length,1);
  assert.equal(groups()[0].id,explicit.id);
  assert.equal(groups()[0].loops.length,2);
  assert.equal(f.calls.length,0);
});

const handoffs=require('../loop-handoffs');
async function prepared(f,summary='Draft with sources') {
  const input=proposal({enabled:true,problem:'Too much rework',criteria:'Two primary sources',
    afterReview:{name:'Deliver',target:'editor',prompt:'Prepare the reviewed edition'}});
  const source=scenes.create(f.s,input);
  const dest=f.s.list().find(l=>l.id!==source.id);
  const run=await f.s.run(source.id);
  await drain();
  f.tasks.set('task-0',{status:'completed',result:{summary}});
  await settle(f);
  const ref={id:dest.id,runId:run.id};
  const info=handoffs.inspect(f.s,ref);
  return {source,dest,run,input,info,ref:{...ref,token:info.token}};
}
test('a reviewed plan is atomic and cannot launch a blank or cyclic continuation',async t=>{
  const f=setup(t);
  assert.throws(()=>scenes.create(f.s,proposal({afterReview:{name:'send',prompt:'',target:'x'}})));
  assert.equal(f.s.list().length,0);
  const {source,dest,input}=await prepared(f);
  assert.equal(scenes.create(f.s,input).id,source.id);
  assert.equal(f.s.list().length,2);
  assert.throws(()=>f.s.save({id:source.id,trigger:{kind:'loopCompleted',loopId:dest.id}}),/自己/);
  assert.throws(()=>normalizeTrigger({kind:'loopApproved'}));
  assert.equal(f.calls.length,1);
  const scene=scenes.board(f.db).scenes[0];
  assert.equal(scene.problem,input.problem);
  assert.equal(scene.criteria,input.criteria);
  assert.equal(scene.loops.find(l=>l.id===dest.id).pendingCount,1);
  assert.doesNotMatch(JSON.stringify(scene),/Prepare the reviewed edition|Generate a draft|event_token/);
});
test('a human handoff survives restart. One decision reserves one downstream execution, never a goal',async t=>{
  const f=setup(t), {source,dest,run,ref,info}=await prepared(f);
  const service=new LoopService(f.deps);
  assert.equal(handoffs.inspect(service,ref).token,info.token);
  assert.equal(info.summary,'Draft with sources');
  await assert.rejects(service.run(dest.id),/人工确认/);
  assert.throws(()=>scenes.review(f.s,{id:source.id,version:1,revision:0,confirmed:true,runId:run.id}));
  const results=await Promise.allSettled([service,f.s].map(s=>handoffs.decide(s,{...ref,decision:'approve'})));
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  await drain();
  assert.equal(f.calls.length,2);
  assert.equal(f.calls[1].agentId,'editor');
  assert.match(f.calls[1].prompt,/Draft with sources/);
  const scene=()=>scenes.board(f.db).scenes[0];
  assert.equal(scene().review.confirmed,false);
  f.tasks.set('task-1',{status:'completed',result:{summary:'Edition ready'}});
  await settle(f);
  const next=scene().loops.find(l=>l.id===dest.id);
  assert.equal(next.lastRun.sourceRun,run.id);
  assert.equal(next.decision,'approved');
  assert.equal(next.pendingCount,0);
  assert.equal(scene().review.confirmed,false);
  scenes.review(f.s,{id:source.id,version:1,revision:0,runId:next.lastRun.id,confirmed:true});
  assert.equal(scene().review.confirmed,true);
  service.stop();
});
test('returning a run appends feedback without replay, auto-approval or loss of the schedule',async t=>{
  const f=setup(t),{source,ref}=await prepared(f);
  f.s.feedback(source.id,'Keep the headline');
  await assert.rejects(handoffs.decide(f.s,{...ref,decision:'return',note:' '}));
  await handoffs.decide(f.s,{...ref,decision:'return',note:'Add source links'});
  await assert.rejects(handoffs.decide(f.s,{...ref,decision:'approve'}));
  assert.equal(f.s.get(source.id).next_run,source.next_run);
  assert.equal(f.calls.length,1);
  f.advance(source.next_run-f.deps.now()+1);
  await settle(f);
  assert.equal(f.calls[1].options.loopId,source.id);
  assert.match(f.calls[1].prompt,/Keep the headline\nAdd source links/);
});
test('a changed plan, pause, archive or stale goal cannot silently deliver a previously reviewed result',async t=>{
  const f=setup(t),{source,dest,ref}=await prepared(f);
  const approve=()=>handoffs.decide(f.s,{...ref,decision:'approve'});
  assert.throws(()=>f.s.archive(source.id,true));
  assert.throws(()=>f.s.save({id:dest.id,target:'new'}));
  f.s.pause(dest.id,false);
  await assert.rejects(approve());
  f.s.pause(dest.id,true);
  f.s.save({id:dest.id,prompt:'Changed'});
  await assert.rejects(approve());
  scenes.edit(f.s,{id:source.id,version:1,name:'News',goal:'Reduce edits',criteria:'Three sources'});
  const current=handoffs.inspect(f.s,ref);
  assert.equal(current.stale,true);
  assert.equal(scenes.board(f.db).scenes[0].version,2);
  ref.token=current.token;
  await assert.rejects(approve());
  await handoffs.decide(f.s,{...ref,decision:'skip'});
  assert.equal(f.calls.length,1);
  f.s.archive(dest.id,true);
});
test('an empty summary cannot be approved and a purged source leaves no ghost approval',async t=>{
  const f=setup(t),{ref,dest}=await prepared(f,'');
  await assert.rejects(handoffs.decide(f.s,{...ref,decision:'approve'}));
  require('../loops').purgeLoopRuns(f.db,f.deps.now()+1);
  assert.equal(handoffs.pending(f.db,dest.id),undefined);
  assert.equal(f.calls.length,1);
});
test('work log links human decisions, goals and downstream runs without private instructions',async t=>{
  const f=setup(t),{ref,run,source,dest}=await prepared(f);
  const next=await handoffs.decide(f.s,{...ref,decision:'approve'}); await drain();
  f.tasks.set('task-1',{status:'failed',error:'private error'});await settle(f);
  const log=scenes.workLog(f.db,{id:source.id,version:1}).items;
  assert.deepEqual(new Set(log.map(x=>x.kind)),new Set(['plan','run','decision']));
  assert.equal(log.find(x=>x.kind==='decision').source,run.id);
  assert.equal(log.find(x=>x.kind==='decision').id,next.id);
  assert.equal(log.find(x=>x.kind==='run' && x.id===next.id).executor,'editor');
  assert.doesNotMatch(JSON.stringify(log),/private error|Prepare the reviewed edition|Generate a draft/);
  f.s.save({id:dest.id,target:'other',keepHistory:true});
  await assert.rejects(f.s.run(dest.id,{retryOf:next.id}),/原审批/);
  assert.equal(f.calls.length,2);
});
test('failure pauses reviewed work, explicit retry keeps evidence and does not resume future triggers',async t=>{
  const f=setup(t),{ref,dest,run}=await prepared(f);
  const accepted=await handoffs.decide(f.s,{...ref,decision:'approve'});await drain();
  f.tasks.set('task-1',{status:'failed',error:'timeout'});await settle(f);
  assert.equal(f.s.get(dest.id).enabled,false);
  const retry=await f.s.run(dest.id,{retryOf:accepted.id});await drain();
  assert.equal(retry.source_run,run.id);
  assert.match(f.calls[2].prompt,/Draft with sources/);
  f.tasks.set('task-2',{status:'completed',result:{summary:'Recovered'}});await settle(f);
  const recovered=f.s.get(dest.id);
  assert.equal(recovered.enabled,false);
  assert.equal(recovered.needs_attention,false);
  assert.equal(recovered.lastRun.retry_of,accepted.id);
  assert.equal(f.s.pause(dest.id,true).enabled,true);
  await settle(f);assert.equal(f.calls.length,3);
});
test('approval is preserved on a busy executor and an older result is never confused with a newer one',async t=>{
  const f=setup(t),{source,dest,ref}=await prepared(f);
  const first=await handoffs.decide(f.s,{...ref,decision:'approve'});await drain();
  const second=await f.s.run(source.id);await drain();
  f.tasks.set('task-2',{status:'completed',result:{summary:'Updated sources'}});await settle(f);
  const next={id:dest.id,runId:second.id,decision:'approve'};
  next.token=handoffs.inspect(f.s,next).token;
  await assert.rejects(handoffs.decide(f.s,next),/执行/);
  assert.equal(handoffs.inspect(f.s,next).summary,'Updated sources');
  assert.equal(f.s.get(dest.id).lastRun.id,first.id);
  f.tasks.set('task-1',{status:'completed',result:{summary:'Done'}});await settle(f);
  await handoffs.decide(f.s,next);await drain();
  assert.match(f.calls[3].prompt,/Updated sources/);
  assert.equal(f.s.get(dest.id).lastRun.status,'running');
});

test('active workforce counts actual routed and nested work per device, not routes, slots or queues',async t=>{
  const {workforce}=await import('../../src/lib/loop-board.mjs');
  const f=setup(t),a=f.create({target:'agent-router-default'}),b=f.create();
  await f.s.run(a.id);await f.s.run(b.id);await drain();
  const add=(id,agent,parentTaskId,status='running',result={})=>f.db.prepare(
    'INSERT INTO agent_tasks(id,agent_id,context,status,prompt,result) VALUES(?,?,?,?,?,?)'
  ).run(id,agent,JSON.stringify({parentTaskId,secret:'private context'}),status,'private prompt',JSON.stringify(result));
  add('task-0','codex');
  add('task-1','codex');
  add('delegate','bridge','task-0','completed');
  add('nested','claude','delegate');
  add('mesh:1:2','claude@mine/desk','task-0','running',{observedStatus:'in_progress',observedAt:Date.now()});
  add('mesh:1:3','queued','task-0','running',{observedStatus:'queued',observedAt:Date.now()});
  add('waiting','cursor','task-0','pending');
  add('fake','multi-assignment');
  add('outside','pi');
  const view=scenes.board(f.db);
  assert.equal(view.activity.uncertain,false);
  assert.doesNotMatch(JSON.stringify(view),/private prompt|private context|task-0|task-1/);
  assert.equal(workforce(view.activity).agents.length,4);
  assert.equal(workforce(view.activity).work.length,5);
  assert.deepEqual(workforce(view.activity,[a]).agents.sort(),['claude','claude@mine/desk','codex']);
  assert.deepEqual(workforce(view.activity,[b]).agents,['codex']);
  f.db.prepare("UPDATE loop_runs SET waiting='offline' WHERE loop_id=?").run(a.id);
  const next=scenes.board(f.db);
  assert.equal(next.activity.uncertain,true);
  assert.deepEqual(workforce(next.activity,[a]).agents,[]);
  assert.equal(workforce(undefined),null);
});
test('expired or missing remote observations, dead owners and cyclic ancestry never imply live work',t=>{
  const f=setup(t);
  const add=f.db.prepare("INSERT INTO agent_tasks(id,agent_id,status,context,result) VALUES(?,'test','running',?,?)");
  add.run('mesh:1:a','{}',JSON.stringify({observedStatus:'in_progress',observedAt:Date.now()-45000}));
  add.run('mesh:1:b','{}',null);
  add.run('cycle',JSON.stringify({parentTaskId:'cycle'}),null);
  add.run('old',JSON.stringify({executorPid:2147483647}),null);
  assert.deepEqual(scenes.board(f.db).activity,{work:[],uncertain:true});
});
const watch=require('../guardian/loop-watch');
const inspect=f=>watch.inspect(f.s,scenes.board(f.db).scenes);
test('background inspection traces enabled dependencies, pushes once, and never retries failed work',async t=>{
  const f=setup(t);
  const a=f.create({enabled:true,name:'Report',trigger:{kind:'daily',time:'08:00'}});
  const after=r=>({kind:'loopCompleted',loopId:r.id});
  const b=f.create({trigger:after(a),enabled:true}), c=f.create({trigger:after(b),enabled:true});
  f.create({trigger:after(a),enabled:false});
  const run=await f.s.run(a.id);await drain();
  f.tasks.set('task-0',{status:'failed',error:'401 secret-message'});
  await f.s.tick();
  assert.deepEqual(inspect(f),[{kind:'failure',ref:run.id,id:a.id,affected:[b.id,c.id]}]);
  const convo=require('../guardian/convo');
  assert.equal(convo.unread(),1);
  assert.doesNotMatch(JSON.stringify(convo.list()),/secret-message/);
  require('../guardian/store').writeJson('messages.json',convo.list().map(m=>({...m,read:true})));
  await new LoopService(f.deps).tick();
  f.advance(60000);await f.s.tick();
  assert.equal(convo.unread(),0);
  assert.equal(f.calls.length,1);
  await f.s.run(a.id,{retryOf:run.id});await drain();
  f.tasks.set('task-1',{status:'completed',result:{summary:'ok'}});
  await f.s.tick();
  assert.equal(inspect(f)[0].kind,'resume');
  assert.equal(f.s.get(a.id).enabled,false);
  f.s.pause(a.id,true);
  assert.deepEqual(inspect(f),[]);
});
test('Guardian checks handoff readiness without reading contents into chat or releasing a task',async t=>{
  const f=setup(t),{dest,source,ref}=await prepared(f,'sensitive result');
  assert.equal(inspect(f)[0].kind,'approval');
  assert.equal(require('../guardian/convo').unread(),1);
  assert.doesNotMatch(JSON.stringify(require('../guardian/convo').list()),/sensitive result/);
  f.s.pause(dest.id,false);
  assert.equal(inspect(f)[0].kind,'paused');
  scenes.edit(f.s,{id:source.id,version:1,name:'New',goal:'Changed goal'});
  assert.equal(inspect(f)[0].kind,'stale');
  assert.equal(f.calls.length,1);
  assert.equal(handoffs.inspect(f.s,ref).stale,true);
});
test('empty outputs need correction and turning Guardian off suppresses inspections and pushes',async t=>{
  const f=setup(t);
  require('../guardian').setSettings({enabled:false});
  await prepared(f,'');
  assert.equal(inspect(f),null);
  assert.equal(require('../guardian/convo').unread(),0);
  require('../guardian').setSettings({enabled:true});
  assert.equal(inspect(f)[0].kind,'empty');
  watch.check(f.s);
  assert.equal(require('../guardian/convo').unread(),1);
});
test('an unattended pause is found without opening the workspace and its unread alert clears on resume',async t=>{
  const f=setup(t);
  const a=f.create({enabled:false,trigger:{kind:'daily',time:'09:00'}});
  const b=f.create({enabled:true,trigger:{kind:'loopCompleted',loopId:a.id}});
  await f.s.tick();
  assert.equal(inspect(f)[0].kind,'upstream');
  assert.deepEqual(inspect(f)[0].affected,[b.id]);
  const convo=require('../guardian/convo');
  assert.equal(convo.unread(),1);
  f.s.pause(a.id,true);f.advance(31000);await f.s.tick();
  assert.equal(convo.unread(),0);
});

test('workspace interventions keep the active task running and append feedback exactly once with a private log',async t=>{
  const f=setup(t),a=scenes.create(f.s,proposal({enabled:true}));
  const current=()=>scenes.board(f.db).scenes[0].loops[0];
  const old=current().controlKey;
  await f.s.run(a.id);await drain();
  assert.throws(()=>f.s.intervene({id:a.id,action:'pause',controlKey:old}),{status:409});
  const change=(action,note)=>({id:a.id,action,note,controlKey:current().controlKey});
  const pause=change('pause');
  f.s.intervene(pause);
  assert.equal(current().enabled,false);
  assert.equal(current().lastRun.status,'running');
  assert.throws(()=>f.s.intervene(pause),{status:409});
  f.s.intervene(change('resume'));
  assert.equal(current().enabled,true);
  const note=change('append','Preserve unique source 123');
  f.s.intervene(note);
  assert.throws(()=>f.s.intervene(note),{status:409});
  f.s.intervene(change('append','Include URLs'));
  assert.throws(()=>f.s.intervene(change('append','a'.repeat(1001))));
  assert.throws(()=>f.s.intervene(change('override')));
  assert.doesNotMatch(f.calls[0].prompt,/unique source/);
  f.tasks.set('task-0',{status:'completed',result:{summary:'ok'}});
  await f.s.tick();
  const log=scenes.workLog(f.db,{id:a.id,version:1});
  assert.equal(log.items.filter(i=>i.kind==='control').length,4);
  assert.doesNotMatch(JSON.stringify([log,current()]),/unique source|Include URLs/);
  await f.s.run(a.id);await drain();
  assert.match(f.calls[1].prompt,/Preserve unique source 123\nInclude URLs/);
  assert.equal((f.calls[1].prompt.match(/unique source/g)||[]).length,1);
});
test('stale stop and retry commands cannot reach a later run',async t=>{
  const f=setup(t),a=f.create();
  const first=await f.s.run(a.id);await drain();
  f.tasks.set('task-0',{status:'failed',error:'boom'});await f.s.tick();
  const key=scenes.board(f.db).scenes[0].loops[0].controlKey;
  const next=await f.s.run(a.id,{retryOf:first.id,controlKey:key});await drain();
  await assert.rejects(f.s.cancel(a.id,first.id),{status:409});
  assert.equal(f.tasks.get('task-1').status,'running');
  await f.s.cancel(a.id,next.id);
  await assert.rejects(f.s.run(a.id,{retryOf:first.id,controlKey:key}),{status:409});
  assert.equal(f.calls.length,2);
});
test('24 hour execution totals respect history scope, finish time, and cancellation',async t=>{
  const f=setup(t),a=f.create();
  const counts=()=>scenes.board(f.db,true,f.s.now()).scenes[0].loops[0].day;
  for (const [i,status] of ['completed','failed','cancelled'].entries()) {
    await f.s.run(a.id);await drain();
    f.tasks.set('task-'+i,{status});await f.s.tick();f.advance(10);
  }
  assert.deepEqual(counts(),{completed:1,failed:1});
  f.advance(86400000-30);
  assert.deepEqual(counts(),{completed:0,failed:1});
  f.s.save({id:a.id,target:'other'});
  assert.deepEqual(counts(),{completed:0,failed:0});
});
test('latest activity returns time and type only, never tool payloads',async t=>{
  const f=setup(t),a=f.create();
  await f.s.run(a.id);await drain();
  f.db.exec(`INSERT INTO agent_tasks(id,status,agent_id) VALUES('task-0','running','codex');
    CREATE TABLE agent_task_steps(task_id TEXT,step_number INTEGER,step_type TEXT,content TEXT,created_at INTEGER);
    INSERT INTO agent_task_steps VALUES('task-0',1,'tool_call','secret-key',100),('task-0',-1,'output','internal',200)`);
  const activity=scenes.board(f.db).activity;
  assert.deepEqual(activity.work[0].last,{kind:'tool',at:100});
  assert.doesNotMatch(JSON.stringify(activity),/secret-key|internal/);
});

const builds=require('../loop-builds');
function draftBuild(f,extra={}) {
  f.s.buildTargets=async()=>({agents:[{id:'codex'},{id:'editor'}],routes:[]});
  const plan={name:'Tech digest',goal:'Daily briefing',criteria:'All items sourced',sample:'A sample article',
    trigger:{kind:'daily',time:'08:00'},steps:[
      {name:'Collect',prompt:'Find sources',target:'codex'},
      {name:'Write',prompt:'Prepare a report',target:'editor',approval:true}],...extra};
  return builds.save(f.s,{requestId:'1'.repeat(32),plan,phase:'debug'});
}
async function checkedStep(f,b,index) {
  b=await builds.trial(f.s,{...b,index,confirm:true});
  assert.equal(b.trials[index].status,'running');
  const task='task-'+(f.calls.length-1);
  f.tasks.set(task,{status:'completed',result:{summary:'test output '+index}});
  b=await builds.refresh(f.s,b.id);
  return builds.accept(f.s,b);
}
test('staged plans persist with no resources or schedules and never send test events into production',async t=>{
  const f=setup(t), requestId='2'.repeat(32);
  const seed={name:'Goal',goal:'Ship daily',steps:[{}],trigger:{kind:'manual'}};
  const d=builds.save(f.s,{requestId,plan:seed,phase:'split'});
  assert.equal(builds.list(f.db).length,1);
  assert.equal((await builds.refresh(new LoopService(f.deps),d.id)).phase,'split');
  assert.throws(()=>builds.save(f.s,{...d,phase:'debug'}));
  const b=draftBuild(f);
  assert.equal(f.s.list().length,0);
  f.create({trigger:{kind:'taskCompleted',agentId:'*'}});
  const next=await builds.trial(f.s,{...b,index:0,confirm:true});
  f.db.prepare("INSERT INTO agent_tasks(id,agent_id,context,status) VALUES('task-0','codex',?,'completed')").run(JSON.stringify(f.calls[0].options));
  assert.equal(f.db.prepare('SELECT count(*) n FROM loop_inbox').get().n,0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM loop_runs').get().n,0);
  assert.doesNotMatch(JSON.stringify(builds.list(f.db)),/sample article|Find sources/);
  await assert.rejects(builds.publish(f.s,{...next,confirm:true}));
  assert.throws(()=>builds.discard(f.s,next));
  const stopped=await builds.cancel(f.s,next);
  assert.equal(stopped.trials[0].status,'cancelled');
  assert.equal(stopped.trials[0].issue,null);
  builds.discard(f.s,stopped);
});
test('one explicit launch per revision, sequential evidence, human gate survives atomic publication',async t=>{
  const f=setup(t),b=draftBuild(f);
  await assert.rejects(builds.trial(f.s,{...b,index:1,confirm:true}));
  await assert.rejects(builds.trial(f.s,{...b,index:0}));
  const runs=await Promise.allSettled([0,1].map(()=>builds.trial(f.s,{...b,index:0,confirm:true})));
  assert.equal(runs.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(f.calls.length,1);
  assert.match(f.calls[0].prompt,/A sample article/);
  f.tasks.set('task-0',{status:'completed',result:{summary:'Approved sample'}});
  const checked=await builds.refresh(f.s,b.id);
  await assert.rejects(builds.trial(f.s,{...checked,index:1,confirm:true}));
  const accepted=builds.accept(f.s,checked);
  const ready=await checkedStep(f,accepted,1);
  assert.match(f.calls[1].prompt,/Approved sample/);
  assert.equal(ready.phase,'release');
  await assert.rejects(builds.publish(f.s,ready));
  const release={...ready,confirm:true};
  const results=await Promise.all([builds.publish(f.s,release),builds.publish(f.s,release)]);
  assert.equal(results[0].id,results[1].id);
  assert.equal(f.s.list().length,2);
  const row=f.s.list().find(l=>l.id!==results[0].id);
  assert.deepEqual(row.trigger,{kind:'loopApproved',loopId:results[0].id});
  assert.equal(f.s.list().every(l=>l.enabled && !l.lastRun),true);
  assert.equal(builds.list(f.db).length,0);
  assert.equal(f.calls.length,2);
  assert.doesNotMatch(JSON.stringify(f.s.list()),/sample article|Approved sample/);
});
test('unavailable or changed resources, empty output and stale approvals cannot launch',async t=>{
  const f=setup(t),b=draftBuild(f);
  let running=await builds.trial(f.s,{...b,index:0,confirm:true});
  f.tasks.set('task-0',{status:'completed',result:{}});
  running=await builds.refresh(f.s,running.id);
  assert.equal(running.trials[0].issue,'empty');
  assert.throws(()=>builds.accept(f.s,running));
  const ready=await checkedStep(f,await checkedStep(f,running,0),1);
  f.s.buildTargets=async()=>({agents:[{id:'codex'},{id:'editor',offline:true}],routes:[]});
  await assert.rejects(builds.publish(f.s,{...ready,confirm:true}),/不可用/);
  f.s.buildTargets=async()=>({agents:[{id:'codex'},{id:'editor',deviceId:'changed'}],routes:[]});
  await assert.rejects(builds.publish(f.s,{...ready,confirm:true}),/变化/);
  ready.plan.steps[1].prompt='Revised instructions';
  const revised=builds.save(f.s,{...ready,phase:'debug'});
  assert.equal(revised.trials.length,1);
  revised.plan.criteria='New criteria';
  assert.equal(builds.save(f.s,revised).trials.length,0);
  await assert.rejects(builds.publish(f.s,{...ready,confirm:true}));
  assert.equal(f.s.list().length,0);
});
test('duplicate second step rolls back the whole release',async t=>{
  const f=setup(t),b=draftBuild(f);
  const ready=await checkedStep(f,await checkedStep(f,b,0),1);
  // Duplicate in the new group is rejected even if the title differs.
  const changed={...ready.plan,steps:ready.plan.steps.map(s=>({...s,prompt:'same'}))};
  const updated=builds.save(f.s,{...ready,plan:changed,phase:'debug'});
  const final=await checkedStep(f,await checkedStep(f,updated,0),1);
  await assert.rejects(builds.publish(f.s,{...final,confirm:true}),/同名/);
  assert.equal(f.s.list().length,0);
  assert.equal(builds.list(f.db)[0].phase,'release');
});

test('Guardian asks for test acceptance and launch once per decision and clears resolved notices',async t=>{
  const f=setup(t),convo=require('../guardian/convo');
  const draft=solo(f,'@default',1);
  const started=await builds.trial(f.s,{...draft,index:0,confirm:true});
  watch.check(f.s);
  assert.equal(convo.unread(),0);
  f.tasks.set('task-0',{status:'completed',result:{summary:'secret-test-data'}});
  const finished=await builds.refresh(f.s,started.id);
  watch.check(f.s);watch.check(f.s);
  assert.equal(convo.unread(),1);
  const message=convo.list().at(-1);
  assert.match(message.text,/验收标准吗/);
  assert.equal(message.replies[0].nav.state.loopBuild,draft.id);
  assert.doesNotMatch(JSON.stringify(message),/secret-test-data|Find sources|sample article/);
  const release=builds.accept(f.s,finished);
  assert.equal(release.phase,'release');
  watch.check(f.s);watch.check(f.s);
  assert.equal(convo.unread(),1);
  assert.equal(convo.list().at(-1).replies[0].nav.state.loopBuild,draft.id);
  assert.match(convo.list().at(-1).text,/投产吗/);
  assert.equal(scenes.board(f.db).scenes.length,0);
  await builds.publish(f.s,{...release,confirm:true});
  watch.check(f.s);
  assert.equal(convo.unread(),0);
});

test('a saved legacy joint plan is preserved without asking to launch every Loop at once',async t=>{
  const f=setup(t),b=draftBuild(f);
  const ready=await checkedStep(f,await checkedStep(f,b,0),1);
  watch.check(f.s);
  assert.equal(require('../guardian/convo').unread(),0);
  assert.equal(builds.list(f.db).find(item=>item.id===ready.id).total,2);
  assert.equal(f.s.list().length,0);
});

test('factory conversation uses one bounded log of current scenes and preserves human receipts',async t=>{
  const f=setup(t),{ref,source}=await prepared(f);
  const other=f.create({name:'Standalone'});
  const current=()=>scenes.board(f.db).scenes.flatMap(g=>g.loops).find(l=>l.id===other.id);
  await handoffs.decide(f.s,{...ref,decision:'approve'});await drain();
  f.s.intervene({id:other.id,controlKey:current().controlKey,action:'append',note:'private instruction'});
  const log=()=>scenes.workLog(f.db,{all:true}).items;
  assert.ok(log().some(i=>i.sceneId===source.id && i.kind==='decision' && i.status==='approved'));
  assert.ok(log().some(i=>i.sceneId==='@default' && i.kind==='control'));
  assert.doesNotMatch(JSON.stringify(log()),/private instruction/);
  assert.throws(()=>scenes.workLog(f.db,{id:'missing',version:1,all:true}));
  assert.ok(scenes.workLog(f.db,{id:source.id,version:1}).items.every(i=>i.sceneId===source.id));
  f.s.archive(other.id,true);
  assert.ok(log().every(i=>i.sceneId!== '@default'));
  for(let i=0;i<32;i++) scenes.create(f.s,{requestId:'p'+i,name:'L'+i,prompt:'P'+i,sceneName:'S'+i,sceneGoal:'Goal',target:'codex',trigger:{kind:'manual'}});
  assert.equal(log().length,30);
});

test('business replies are scoped, preserve the existing conversation and never match global commands',async t=>{
  const f=setup(t);
  const convo=require('../guardian/convo');
  const Module=require('node:module'),load=Module._load,received=[];
  let ready=true;
  t.mock.method(Module,'_load',function(id,parent,...args) {
    if (parent?.filename===require.resolve('../guardian/convo')) {
      if (id==='./engine') return {status:()=>({ready})};
      if (id==='./chat') return {AGENT_ID:'guardian'};
      if (id==='../agent-executor') return {dispatchAndWait:async(agent,text,opts)=>{
        received.push({agent,text,opts});
        return {status:'completed',result:{summary:'review only'}};
      }};
    }
    return load.call(this,id,parent,...args);
  });
  const a={scopeId:'alpha',text:'暂停管家',context:'First project'};
  const run=payload=>convo.workspaceConversation(payload,true);
  assert.throws(()=>run({...a,text:'   '}));
  assert.equal(run(a).at(-1).pending,true);
  assert.throws(()=>run(a),/正在回复/);
  await drain();
  assert.equal(require('../guardian').getSettings().enabled,true);
  assert.equal(convo.workspaceConversation(a).at(-1).text,'review only');
  assert.deepEqual(convo.workspaceConversation({scopeId:'beta'}),[]);
  run({...a,text:'补充说明'});
  run({scopeId:'beta',text:'next turn'});await drain();
  assert.deepEqual(received.map(r=>r.opts.continueSession),[false,true,false]);
  assert.equal(received[0].opts.sessionKey,received[1].opts.sessionKey);
  assert.notEqual(received[0].opts.sessionKey,received[2].opts.sessionKey);
  assert.doesNotMatch(received[2].text,/First project/);
  assert.equal(f.calls.length,0);
  ready=false;
  assert.throws(()=>run({scopeId:'offline',text:'test'}),/执行应用/);
  assert.deepEqual(convo.workspaceConversation({scopeId:'offline'}),[]);
});

const objectives=require('../loop-objectives');
const contract={business:'Deliver 20 sourced articles',technical:'Zero duplicate URLs'};
test('each Loop owns evidence, independently of its group vision and other handoffs',async t=>{
  const f=setup(t);
  const a=scenes.create(f.s,proposal({enabled:true,objective:contract,afterReview:{
    name:'Release',target:'editor',prompt:'Publish',objective:{...contract,business:'Issue a digest'}}}));
  const group=()=>scenes.board(f.db).scenes[0];
  const root=()=>group().loops.find(l=>l.id===a.id);
  const b=group().loops.find(l=>l.id!==a.id);
  const run=await f.s.run(a.id);await drain();
  assert.match(f.calls[0].prompt,/Zero duplicate URLs/);
  f.s.finish(run.id,'completed','20 stories, zero duplicates','');
  const verdict={id:a.id,version:1,revision:0,runId:run.id,accepted:true};
  const gate={id:b.id,runId:run.id};
  const token=handoffs.inspect(f.s,gate).token;
  assert.equal(root().objective.ready,true);
  assert.throws(()=>scenes.review(f.s,{id:a.id,version:1,revision:0,runId:run.id,confirmed:true}),/分别验收/);
  assert.equal(inspect(f).some(x=>x.kind==='review'&&x.id===a.id),true);
  assert.throws(()=>objectives.review(f.s,{...verdict,id:b.id}),{status:409});
  objectives.review(f.s,verdict);
  assert.throws(()=>objectives.review(f.s,verdict),{status:409});
  scenes.edit(f.s,{id:a.id,version:1,name:'Wink Pings',goal:'Make news personal'});
  assert.equal(root().objective.accepted,true);
  assert.equal(handoffs.inspect(f.s,gate).token,token);
  assert.equal(group().loops.find(l=>l.id===b.id).objective.accepted,false);
  assert.equal(inspect(f).some(x=>x.kind==='review'),false);
  objectives.review(f.s,{...verdict,revision:1,accepted:false});
  assert.equal(root().objective.ready,true);
  objectives.save(f.s,{id:a.id,version:1,...contract,technical:'Attach receipts'});
  assert.equal(root().objective.ready,false);
  assert.equal(handoffs.inspect(f.s,gate).stale,true);
  assert.throws(()=>objectives.review(f.s,{...verdict,version:2}),{status:409});
  assert.equal(scenes.workLog(f.db,{id:a.id,version:2}).items.some(i=>i.status==='accepted'),true);
});
test('goal changes exclude in-flight, retried, blank and superseded results',async t=>{
  const f=setup(t),a=f.create();
  const change={id:a.id,version:0,...contract};
  objectives.save(f.s,change);
  const first=await f.s.run(a.id);await drain();
  assert.throws(()=>objectives.save(f.s,change));
  objectives.save(f.s,{...change,version:1,business:'Five stories'});
  f.s.finish(first.id,'failed','','offline');
  const retry=await f.s.run(a.id,{retryOf:first.id});await drain();
  assert.doesNotMatch(f.calls[1].prompt,/Five stories/);
  f.s.finish(retry.id,'completed','old evidence','');
  const check=runId=>objectives.review(f.s,{id:a.id,version:2,revision:0,accepted:true,runId});
  assert.throws(()=>check(retry.id));
  const completed=async summary=>{
    const r=await f.s.run(a.id);await drain();f.s.finish(r.id,'completed',summary,'');return r.id;
  };
  assert.throws(()=>check(''));
  const good=await completed('Five');
  assert.match(f.calls.at(-1).prompt,/Five stories/);
  const blank=await completed('  ');
  assert.throws(()=>check(good));assert.throws(()=>check(blank));
  check(await completed('Evidence'));
});
test('attribution follows task IDs across delegation, excludes unrelated traffic and marks gaps',async t=>{
  const f=setup(t);
  const a=scenes.create(f.s,proposal({objective:contract}));
  const b=scenes.create(f.s,{sceneId:a.id,sceneVersion:1,requestId:'modify',name:'Edit',prompt:'Edit',target:'editor',trigger:{kind:'manual'}});
  for (const id of [a.id,b.id]) {
    const run=await f.s.run(id);await drain();f.s.finish(run.id,'completed','ok','');
  }
  const add=(key,agent,parent,usage)=>f.db.prepare('INSERT INTO agent_tasks(id,agent_id,context,status,result) VALUES(?,?,?,?,?)')
    .run(key,agent,JSON.stringify({parentTaskId:parent}),'completed',JSON.stringify({usage,output:'private ledger'}));
  add('task-0','agent-router-demo',null,{total_tokens:999});
  add('child1','editor','task-0',{input_tokens:10,output_tokens:5,cache_read_input_tokens:3});
  add('child2','reader','task-0',{totalTokens:7});
  add('task-1','editor',null,{total_tokens:15});
  add('unrelated','reader',null,{total_tokens:99999});
  const board=()=>scenes.board(f.db,true,f.s.now()).scenes[0];
  assert.deepEqual(board().accounting,{participants:2,tokens:40,missing:0,unknown:0,agents:['editor','reader'],cost:null,costMissing:3});
  assert.doesNotMatch(JSON.stringify(board()),/private ledger/);
  assert.equal(board().loops.find(l=>l.id===a.id).accounting.tokens,25);
  add('child3','reader','task-0',null);
  assert.equal(board().accounting.missing,1);
  assert.equal(board().accounting.tokens,40);
  assert.equal(board().accounting.cost,null);
  assert.equal(board().accounting.costMissing,4);
  f.advance(86400001);
  assert.equal(board().accounting.tokens,0);
  const run=await f.s.run(a.id);await drain();
  f.tasks.set('task-2',{status:'completed',result:{summary:'ok'},usage:{total_tokens:22}});
  await f.s.tick();
  assert.equal(board().accounting.tokens,22);
  assert.equal(board().accounting.participants,null);
});
test('loop usage cost comes from receipts and is listed per loop',async t=>{
  const f=setup(t);
  const a=scenes.create(f.s,proposal({objective:contract}));
  const run=await f.s.run(a.id);await drain();f.s.finish(run.id,'completed','ok','');
  f.db.prepare('INSERT INTO agent_tasks(id,agent_id,context,status,result) VALUES(?,?,?,?,?)')
    .run('task-0','editor',JSON.stringify({}),'completed',JSON.stringify({usage:{total_tokens:10,cost:0.12}}));
  const board=scenes.board(f.db,true,f.s.now()).scenes[0];
  assert.equal(board.accounting.cost,0.12);
  assert.equal(board.accounting.costMissing,0);
  assert.equal(board.loops[0].accounting.cost,0.12);
});
test('independent build isolates samples and publishes independent triggers plus an explicit handoff',async t=>{
  const f=setup(t);
  const build=(name,extra)=>({name,prompt:name,target:'codex',objective:contract,...extra});
  const plan={independent:true,steps:[build('Collect'),build('Edit',{trigger:{kind:'event'}}),
    build('Release',{linked:true,approval:true})]};
  assert.throws(()=>draftBuild(f,{...plan,steps:[build('Collect',{objective:{}})]}));
  let b=draftBuild(f,plan);
  for (let i=0;i<3;i++) b=await checkedStep(f,b,i);
  assert.doesNotMatch(f.calls[1].prompt,/test output 0/);
  assert.match(f.calls[2].prompt,/test output 1/);
  assert.match(f.calls[2].prompt,/Zero duplicate URLs/);
  b=builds.save(f.s,{...b,phase:'debug',plan:{...b.plan,goal:'A new product vision'}});
  assert.equal(b.phase,'release');
  assert.throws(()=>builds.save(f.s,{...b,phase:'split',plan:{...b.plan,independent:false}}));
  await builds.publish(f.s,{...b,confirm:true});
  const group=scenes.board(f.db).scenes[0],loop=name=>group.loops.find(l=>l.name===name);
  assert.equal(group.criteria,'');
  assert.equal(loop('Collect').trigger.kind,'daily');
  assert.equal(loop('Edit').trigger.kind,'event');
  assert.deepEqual(loop('Release').trigger,{kind:'loopApproved',loopId:loop('Edit').id});
  assert.ok(group.loops.every(l=>l.objective.version===1&&!l.objective.accepted));
  const run=await f.s.run(loop('Collect').id);await drain();
  f.s.finish(run.id,'completed','New sources','');await f.s.tick();
  assert.equal(f.calls.length,4);
  assert.equal(scenes.board(f.db).scenes[0].loops.find(l=>l.name==='Release').pendingCount,0);
});

function solo(f,groupId,n,trigger={kind:'manual'}) {
  f.s.buildTargets=async()=>({agents:[{id:'codex'}],routes:[]});
  return builds.save(f.s,{requestId:String(n).repeat(32),phase:'debug',plan:{single:true,groupId,trigger,
    sample:'isolated example '+n,steps:[{name:'News '+n,prompt:'Complete delivery '+n,target:'codex',objective:contract}]}});
}
const productInput={requestId:'e'.repeat(32),name:'Wink Pings',goal:'Trusted news'};
test('a product vision can exist before its first Loop and survive retirement of the last one',async t=>{
  const f=setup(t);
  const {id}=scenes.product(f.s,productInput);
  assert.deepEqual(scenes.product(f.s,productInput),{id});
  assert.throws(()=>scenes.product(f.s,{...productInput,name:'Not this project'}));
  const board=()=>scenes.board(f.db);
  assert.equal(board().scenes.length,1);
  assert.equal(board().scenes[0].loops.length,0);
  assert.equal(board().scenes[0].accounting.tokens,0);
  assert.equal(board().scenes[0].accounting.cost,0);
  assert.equal(scenes.workLog(f.db,{id,version:1}).items[0].summary,productInput.goal);
  const a=f.create();
  scenes.join(f.s,{id,version:1,loopId:a.id});
  assert.equal(board().scenes[0].loops[0].id,a.id);
  f.s.archive(a.id,true);
  assert.equal(board().scenes[0].loops.length,0);
  f.s.remove(a.id);
  assert.equal(board().scenes[0].goal,productInput.goal);
  assert.equal(f.calls.length,0);
});
test('single drafts publish independently, with no new groups, shared trials, or rescheduling',async t=>{
  const f=setup(t),{id}=scenes.product(f.s,productInput);
  let a=solo(f,id,1,{kind:'daily',time:'08:00'}), b=solo(f,id,2,{kind:'event'});
  assert.equal(builds.list(f.db).length,2);
  assert.throws(()=>builds.save(f.s,{...a,phase:'debug',plan:{...a.plan,steps:[...a.plan.steps,...b.plan.steps]}}),/一条 Loop/);
  assert.throws(()=>builds.save(f.s,{...a,phase:'debug',plan:{...a.plan,single:false}}));
  assert.throws(()=>solo(f,'missing',3));
  a=await checkedStep(f,a,0);
  const live=await builds.publish(f.s,{...a,confirm:true});
  assert.equal(live.id,id);
  assert.deepEqual(await builds.publish(f.s,{...a,confirm:true}),live);
  const before=f.s.row(live.loopId);
  assert.equal(builds.list(f.db)[0].id,b.id);
  assert.equal(builds.list(f.db)[0].tested,0);
  assert.equal(f.s.list().length,1);
  b=await checkedStep(f,b,0);
  assert.match(f.calls[1].prompt,/isolated example 2/);
  assert.doesNotMatch(f.calls[1].prompt,/test output 0/);
  scenes.edit(f.s,{id,version:1,name:'Wink',goal:'Better news'});
  const second=await builds.publish(f.s,{...b,confirm:true});
  assert.equal(second.id,id);
  assert.notEqual(second.loopId,live.loopId);
  assert.equal(f.s.get(second.loopId).trigger.kind,'event');
  assert.deepEqual(f.s.row(live.loopId),before);
  const groups=scenes.board(f.db).scenes;
  assert.equal(groups.length,1);
  assert.equal(groups[0].loops.length,2);
  assert.equal(groups[0].goal,'Better news');
});
test('republishing a same-name Loop updates the existing definition',async t=>{
  const f=setup(t),{id}=scenes.product(f.s,productInput);
  let first=await checkedStep(f,solo(f,id,1),0);
  const live=await builds.publish(f.s,{...first,confirm:true});
  const before=f.s.get(live.loopId);
  // 再次导入同名包：应更新原 Loop，而不是被同名拦住
  const projectDir=fs.mkdtempSync(path.join(os.tmpdir(),'tb-loop-work-'));
  t.after(()=>fs.rmSync(projectDir,{recursive:true,force:true}));
  let again=builds.save(f.s,{requestId:'a'.repeat(32),phase:'debug',plan:{
    single:true,groupId:id,trigger:{kind:'manual'},sample:'isolated example r',
    working_dir:projectDir,skills:['pings-news-ingest'],
    steps:[{name:before.name,prompt:'Use skill atoms',target:'codex',objective:contract}],
  }});
  again=await checkedStep(f,again,0);
  const updated=await builds.publish(f.s,{...again,confirm:true});
  assert.equal(updated.loopId,live.loopId);
  assert.equal(f.s.list().filter(row=>row.name===before.name).length,1);
  const row=f.s.get(live.loopId);
  assert.equal(row.prompt,'Use skill atoms');
  // 没有 LOOP.md 的项目目录仍可作为工作目录；包本身落在测试 HOME 的 .tokenbank 下
  assert.equal(row.working_dir,projectDir);
  assert.deepEqual(row.skills,['pings-news-ingest']);
  assert.ok(require('../loop-package').packageDir(before.name));
  // 同组再留一份同名草稿，投产后不应继续出现在建设中
  const leftover=builds.save(f.s,{requestId:'b'.repeat(32),phase:'debug',plan:{
    single:true,groupId:id,trigger:{kind:'manual'},sample:'leftover',
    steps:[{name:before.name,prompt:'old draft',target:'codex',objective:contract}],
  }});
  let third=builds.save(f.s,{requestId:'c'.repeat(32),phase:'debug',plan:{
    single:true,groupId:id,trigger:{kind:'manual'},sample:'isolated example r2',
    steps:[{name:before.name,prompt:'Use skill atoms again',target:'codex',objective:contract}],
  }});
  third=await checkedStep(f,third,0);
  await builds.publish(f.s,{...third,confirm:true});
  assert.equal(builds.list(f.db).some(item=>item.id===leftover.id),false);
  assert.equal(f.s.list().filter(item=>item.name===before.name).length,1);
});
test('one draft can select an existing source without executing it, then await actual human approval',async t=>{
  const f=setup(t),{id}=scenes.product(f.s,productInput);
  const upstream=f.create({enabled:true});
  const b=await checkedStep(f,solo(f,id,1,{kind:'loopApproved',loopId:upstream.id}),0);
  assert.equal(f.calls.length,1);
  assert.equal(f.s.get(upstream.id).lastRun,null);
  assert.match(f.calls[0].prompt,/isolated example 1/);
  const live=await builds.publish(f.s,{...b,confirm:true});
  assert.equal(f.s.get(live.loopId).trigger.loopId,upstream.id);
  const run=await f.s.run(upstream.id);await drain();
  f.s.finish(run.id,'completed','source','');
  await f.s.tick();
  assert.equal(f.calls.length,2);
  const group=scenes.board(f.db).scenes.find(g=>g.id===id);
  assert.equal(group.loops[0].pendingCount,1);
});
test('discarding a draft leaves the other intact, including in the virtual default group',async t=>{
  const f=setup(t);
  const a=solo(f,'@default',1),b=solo(f,'@default',2);
  builds.discard(f.s,a);
  const published=await builds.publish(f.s,{...await checkedStep(f,b,0),confirm:true});
  assert.equal(published.id,'@default');
  assert.equal(f.s.list().length,1);
  assert.equal(scenes.board(f.db).scenes[0].loops[0].name,'News 2');
  assert.equal(f.db.prepare('SELECT count(*) n FROM loop_scene_goals').get().n,0);
});

test('workspace brief opens as one readable guardian message without repeating on regular open', t => {
  setup(t);
  const convo = require('../guardian/convo');
  const items = ['近 24 小时完成 2 次执行', '2 条异常', '默认组 / 新闻 · 1 条异常'];
  const options = { workspaceBrief: { id: 'view-1', title: '管家简报', items } };
  const message = convo.open(options).messages.at(-1);
  assert.equal(message.from, 'guardian');
  assert.equal(message.read, true);
  assert.ok(!message.brief);
  assert.equal(message.workspaceBriefId, 'view-1');
  assert.deepEqual(message.items, items);
  assert.equal(message.text, ['管家简报', ...items].join('\n'));
  assert.equal(convo.open().messages.filter(m => m.text === message.text).length, 1);
  assert.notEqual(convo.open(options).messages.at(-1).id, message.id);
});

test('trial and production supply the same package skill references without relying on an explicit prompt',async t=>{
  const f=setup(t),{id}=scenes.product(f.s,productInput);
  const draft=solo(f,id,1);
  const dir=require('../loop-package').installedDir('News 1');
  fs.mkdirSync(path.join(dir,'skills','sample'),{recursive:true});
  fs.writeFileSync(path.join(dir,'LOOP.md'),'# Example');
  const file=path.join(dir,'skills','sample','SKILL.md');
  fs.writeFileSync(file,'---\ndescription: Summarize documents\n---\nPRIVATE_BODY');
  const verified=await checkedStep(f,draft,0);
  const live=await builds.publish(f.s,{...verified,confirm:true});
  await f.s.run(live.loopId);await drain();
  assert.equal(f.calls.length,2);
  for(const call of f.calls){
    assert.ok(call.prompt.includes(JSON.stringify(file)));
    assert.match(call.prompt,/Summarize documents/);
    assert.doesNotMatch(call.prompt,/PRIVATE_BODY/);
  }
});

test('real run.py: trial, publish, manual, Webhook deduplication and interval bypass agent dispatch',async t=>{
  const f=setup(t), pack=require('../loop-package');
  const sample=pack.installPackage(path.resolve(__dirname,'../../examples/loops/python-batch'));
  const approvals=[];
  f.s.programs.confirm=async ({trial})=>{approvals.push(trial);return true;};
  let agentLookups=0;
  f.s.resolveHarness=f.s.buildTargets=async()=>{agentLookups++;throw Error('unexpected agent');};
  const b=builds.save(f.s,{phase:'debug',requestId:'5'.repeat(32),plan:{
    single:true,groupId:'@default',trigger:{kind:'interval',minutes:1,webhook:sample.trigger.webhook},
    steps:[{name:sample.name,target:sample.target,objective:sample.objective}],
  }});
  const trial=await builds.trial(f.s,{...b,index:0,confirm:true});
  assert.equal(trial.trials[0].status,'running');
  await f.s.programs.tasks.get(trial.trials[0].taskId).done;
  const checked=await builds.refresh(f.s,b.id);
  assert.match(checked.trials[0].summary,/试跑 · 2 条文本 · 6 个字符/);
  const accepted=builds.accept(f.s,checked);
  const {loopId}=await builds.publish(f.s,{...accepted,confirm:true});
  assert.deepEqual(approvals,[true,false]);
  const check=async expected=>{
    const record=f.s.get(loopId).lastRun;
    assert.equal(record.status,'running',record.error);
    await f.s.programs.tasks.get(record.task_id).done;
    await f.s.monitor(f.db.prepare('SELECT * FROM loop_runs WHERE id=?').get(record.id));
    const last=f.s.get(loopId).lastRun;
    assert.equal(last.status,'completed',last.error);
    assert.match(last.summary,expected);
  };
  await f.s.run(loopId);await check(/正式运行 · 2 条文本/);
  const event={event_id:'one',payload:{items:['中文','abc','123']}};
  const token=f.s.eventInfo(loopId).token;
  const first=await f.s.event(loopId,token,event);
  await check(/3 条文本 · 8 个字符/);
  assert.equal((await f.s.event(loopId,token,event)).id,first.id);
  f.advance(61000);await f.s.tick();await check(/正式运行/);
  assert.equal(f.s.get(loopId).runs.length,3);
  fs.appendFileSync(path.join(sample.dir,'run.py'),'\n# changed');
  await f.s.run(loopId);
  assert.match(f.s.get(loopId).lastRun.error,/重新试跑/);
  assert.equal(agentLookups,0);
  assert.equal(f.calls.length,0);
});

test('run.py cancellation, timeout, invalid entry and missing approval',async t=>{
  const f=setup(t), pack=require('../loop-package'),program=require('../loop-program');
  const name='sleeper', dir=pack.ensureLoopMarkdown(name,'# Test');
  assert.throws(()=>program.inspect(name),/run.py/);
  fs.writeFileSync(path.join(dir,'run.py'),'import time\ntime.sleep(20)\n');
  const {key}=program.inspect(name);
  const runner=new program.ProgramRunner({timeoutMs:150,confirm:async()=>false});
  await assert.rejects(runner.authorize(name,key,true),/取消/);
  assert.throws(()=>runner.start({name,id:'bad'}),/未验收/);
  const a=runner.start({name,key,id:'a'});
  await runner.cancel(a.taskId);
  assert.equal((await runner.getTaskStatus(a.taskId)).status,'cancelled');
  const b=runner.start({name,key,id:'b'});
  await runner.tasks.get(b.taskId).done;
  assert.match((await runner.getTaskStatus(b.taskId)).error,/超时/);
  f.s.programs.confirm=async()=>true;
  const draft=builds.save(f.s,{phase:'debug',requestId:'e'.repeat(32),plan:{single:true,groupId:'@default',trigger:{kind:'manual'},steps:[{name,target:'run.py',objective:contract}]}});
  const trial=await builds.trial(f.s,{...draft,index:0,confirm:true});
  const stopped=await builds.cancel(f.s,trial);
  assert.equal(stopped.trials.at(-1).status,'cancelled');
});


test('执行使用当前路径上的最新 Loop 包',async t=>{
  const f=setup(t),pack=require('../loop-package');
  const row=f.create({name:'新闻入库',prompt:'old prompt'});
  const dir=pack.ensureLoopMarkdown(row.name,pack.canonicalMarkdown({
    name:row.name,prompt:'old prompt',target:'codex',trigger:{kind:'manual'},
  }));
  // 只改磁盘上的包，不走 save，确认运行读的是当前路径最新文件
  fs.writeFileSync(path.join(dir,'LOOP.md'),pack.canonicalMarkdown({
    name:row.name,prompt:'latest from disk',target:'codex',trigger:{kind:'manual'},
  },{business:'磁盘目标',eval:'磁盘验收'}));
  await f.s.run(row.id);await drain();
  assert.match(f.calls[0].prompt,/latest from disk/);
  assert.doesNotMatch(f.calls[0].prompt,/old prompt/);
  assert.match(f.calls[0].prompt,/磁盘目标/);
  assert.match(f.calls[0].prompt,/磁盘验收/);
});
test('run.py reports stderr on nonzero exit and does not retry through an agent',async t=>{
  const f=setup(t),pack=require('../loop-package'),program=require('../loop-program');
  const name='test-python-error',dir=pack.ensureLoopMarkdown(name,'# Error');
  fs.writeFileSync(path.join(dir,'run.py'),'import sys\nsys.exit("invalid input")\n');
  const {key}=program.inspect(name);
  const {taskId}=f.s.programs.start({name,key,id:'err'});
  await f.s.programs.tasks.get(taskId).done;
  const result=await f.s.programs.getTaskStatus(taskId);
  assert.equal(result.status,'failed');
  assert.match(result.error,/invalid input/);
  assert.equal(f.calls.length,0);
});
