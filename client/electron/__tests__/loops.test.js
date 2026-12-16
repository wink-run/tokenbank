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
  const s=new LoopService(deps);
  t.after(()=>{s.stop();db.close();fs.rmSync(dir,{recursive:true,force:true});});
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
  const f=setup(t),row=f.create({target:'mine:codex@mini'});await f.s.run(row.id);await drain();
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
