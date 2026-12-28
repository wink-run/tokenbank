'use strict';

// Drafts and trials have no production loop IDs. Only publish() creates live
// definitions. Test evidence is server-owned and bound to a revision and target.
const crypto=require('node:crypto');
const scenes=require('./loop-scenes');
const hash=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail=message=>{throw Object.assign(new Error(message),{status:409});};
const active=trial=>['starting','running'].includes(trial?.status);
function install(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS loop_builds (
    id TEXT PRIMARY KEY, revision INTEGER NOT NULL, plan TEXT NOT NULL, trials TEXT NOT NULL,
    phase TEXT NOT NULL, updated_at INTEGER NOT NULL, scene_id TEXT
  )`);
}
function clean(value,max) {
  if (value==null) return '';
  if (typeof value!=='string'||value.length>max) fail('请检查输入内容和长度');
  return value.trim();
}
function normalize(input) {
  const {normalizeTrigger}=require('./loops');
  if (!Array.isArray(input?.steps)||!input.steps.length||input.steps.length>20) fail('请设置 1 至 20 条 Loop');
  const single=input.single===true;
  if (single && input.steps.length!==1) fail('一份草稿只能建设一条 Loop');
  const modern=single || input.independent===true;
  const schedule=raw=>{
    const value=normalizeTrigger(raw);
    if (single && ['loopCompleted','loopApproved','taskCompleted','taskFailed'].includes(value.kind)) return value;
    if (!['daily','weekly','manual','interval','event','cron'].includes(value.kind)) fail('请选择独立的启动方式');
    return value;
  };
  const steps=input.steps.map((s,i)=>({
    name:clean(s.name,50), prompt:clean(s.prompt,20000), target:clean(s.target,300),
    approval:i>0 && (!modern || s.linked===true) && s.approval===true, collaboration:clean(s.collaboration,12),
    ...(modern?{objective:{business:clean(s.objective?.business,300),technical:clean(s.objective?.technical,300)},
      linked:i>0 && s.linked===true,trigger:i===0?schedule(input.trigger):schedule(s.trigger||{kind:'manual'})}:{}),
  }));
  const trigger=schedule(input.trigger);
  const plan={...(modern?{independent:true}:{}),name:clean(input.name,60),goal:clean(input.goal,300),criteria:modern?'':clean(input.criteria,300),
    problem:clean(input.problem,500),sample:clean(input.sample,3000),trigger,steps};
  if (single) {
    plan.single=true;
    plan.groupId=clean(input.groupId,100);
    if (!plan.groupId) fail('请选择例程组');
    plan.name=steps[0].name;
    plan.goal=steps[0].objective.business;
    if (!plan.name) fail('请填写 Loop 名称');
    return plan;
  }
  if (!plan.name||!plan.goal) fail('请填写例程组名称和产品愿景');
  return plan;
}
function destination(db,plan) {
  if (plan.groupId==='@default') return {sceneId:'@default'};
  const group=db.prepare(`SELECT max(version) version FROM loop_scene_goals WHERE scene_id=?`).get(plan.groupId);
  if (!group?.version) fail('例程组已不可用，请重新选择');
  return {sceneId:plan.groupId,sceneVersion:group.version};
}
function validate(plan) {
  if (!plan.independent && !plan.criteria) fail('请先明确验收标准');
  if (new Set(plan.steps.map(s=>s.name)).size!==plan.steps.length) fail('请区分各条 Loop 的名称');
  for (const s of plan.steps) {
    if (plan.independent && (!s.objective?.business||!s.objective?.technical)) fail('请为每条 Loop 填写业务目标和技术目标');
    if (!s.name||!s.prompt||!s.target) fail('请补齐每条 Loop 的任务和执行者');
    if (s.collaboration && (!require('./agent-routes').isRouteId(s.target) ||
      !['steps','mixed','parallel'].includes(s.collaboration))) fail('协作模式需要智能体路由');
  }
}
function read(db,id) {
  const row=db.prepare('SELECT * FROM loop_builds WHERE id=?').get(id);
  if (!row) fail('建设草稿不存在，请刷新');
  return {...row,plan:JSON.parse(row.plan),trials:JSON.parse(row.trials)};
}
function current(db,{id,revision}) {
  const b=read(db,id);
  if (b.revision!==revision||b.scene_id) fail('建设进度已更新，请重新打开');
  return b;
}
function write(service,b) {
  const result=service.db.prepare(`UPDATE loop_builds SET revision=revision+1,plan=?,trials=?,phase=?,updated_at=?,scene_id=?
    WHERE id=? AND revision=? AND scene_id IS NULL`).run(JSON.stringify(b.plan),JSON.stringify(b.trials),
    b.phase,service.now(),b.scene_id||null,b.id,b.revision);
  if (!result.changes) fail('建设进度已变化，请重新打开');
  service.watchDue=0;
  return read(service.db,b.id);
}
function view(b) {
  return {id:b.id,revision:b.revision,phase:b.phase,plan:b.plan,sceneId:b.scene_id,
    trials:b.trials.map(({status,summary,issue,at,accepted,executor})=>({status,summary,issue,at,accepted,executor}))};
}
function list(db) {
  return db.prepare(`SELECT id,revision,phase,updated_at,json_extract(plan,'$.name') name,
    json_extract(plan,'$.groupId') groupId,json_extract(plan,'$.single') single,
    json_extract(plan,'$.goal') goal,json_array_length(plan,'$.steps') total,
    json_array_length(trials) tested,json_extract(trials,'$[#-1].status') status,
    (SELECT json_group_array(json_object('name',json_extract(value,'$.name'),'target',json_extract(value,'$.target'),
      'approval',json_extract(value,'$.approval'))) FROM json_each(plan,'$.steps')) steps,
    (SELECT count(*) FROM json_each(trials) WHERE json_extract(value,'$.accepted')=1) accepted
    FROM loop_builds WHERE scene_id IS NULL ORDER BY updated_at DESC`).all().map(row=>({...row,steps:JSON.parse(row.steps)}));
}
function save(service,input) {
  const plan=normalize(input.plan);
  const {db}=service;
  const phase=input.phase;
  if (!['goal','split','resources','assemble','debug'].includes(phase)) fail('请选择建设阶段');
  if (phase==='debug') validate(plan);
  return db.transaction(()=>{
    if (plan.single) destination(db,plan);
    if (!input.id) {
      if (!/^[a-f0-9]{32}$/.test(input.requestId)) fail('请重新创建草稿');
      const id='build_'+input.requestId;
      db.prepare(`INSERT OR IGNORE INTO loop_builds VALUES(?,1,?,'[]',?,?,NULL)`)
        .run(id,JSON.stringify(plan),phase,service.now());
      const saved=read(db,id);
      if (saved.scene_id || JSON.stringify(saved.plan)!==JSON.stringify(plan)) fail('已有建设草稿，请重新打开');
      return view(saved);
    }
    const b=current(db,input);
    if (active(b.trials.at(-1))) fail('正在调试，请等待结果');
    if (!!b.plan.single!==!!plan.single) fail('不能改变草稿类型');
    if (b.plan.independent && !plan.independent) fail('请使用支持独立 Loop 的工作台编辑草稿');
    const {steps,...before}=b.plan, {steps:next,...after}=plan;
    // Changing an upstream condition invalidates its dependent results.
    const first=next.findIndex((s,i)=>hash(s)!==hash(steps[i]));
    // The vision is never sent to an executor. Only dependencies, sample
    // input and Loop definitions participate in modern trial validation.
    const keep=plan.independent && b.plan.independent ? before.sample===after.sample && before.groupId===after.groupId : hash(before)===hash(after);
    b.trials=keep?b.trials.slice(0,first<0?next.length:first):[];
    b.plan=plan;b.phase=phase;
    if (phase==='debug' && b.trials.length===next.length && b.trials.at(-1)?.accepted) b.phase='release';
    return view(write(service,b));
  }).immediate();
}

async function resources(service,plan) {
  validate(plan);
  const targets=await service.buildTargets();
  const bindings=new Map();
  for (const step of plan.steps) {
    if (bindings.has(step.target)) continue;
    const candidates=[...targets.agents,...targets.routes].filter(a=>a.id===step.target);
    if (candidates.length!==1||candidates[0].offline) fail('执行资源不可用或名称重复，请重新配置');
    const resolved=await require('./loops').deadline(service.resolveHarness(step.target),30000,'智能体准备超时');
    if (!resolved?.agentId) fail('执行者不可用');
    bindings.set(step.target,{resolved,key:hash([candidates[0],resolved.agentId])});
  }
  return plan.steps.map(s=>bindings.get(s.target));
}
function tested(b,bindings,n) {
  for (let i=0;i<n;i++) {
    const trial=b.trials[i];
    if (!trial?.accepted||trial.status!=='completed'||trial.binding!==bindings[i].key)
      fail('第 '+(i+1)+' 条 Loop 未验收或资源已变化，请重新调试');
  }
}
function settle(service,b,patch) {
  const trial=b.trials.at(-1);
  Object.assign(trial,patch);
  return write(service,b);
}

// Launch once, outside any DB transaction. A recovered launch is looked up by
// its executor receipt. A lost response never silently submits the same work.
async function trial(service,input) {
  const {db}=service;
  const saved=current(db,input);
  const index=input.index;
  if (input.confirm!==true || !Number.isInteger(index)||index<0||index>=saved.plan.steps.length
      || index>saved.trials.length || !['debug','release'].includes(saved.phase) ||
      active(saved.trials.at(-1))) fail('请按顺序确认试跑');
  const bindings=await resources(service,saved.plan);
  tested(saved,bindings,index);
  const {resolved,key}=bindings[index];
  const id='debug_'+crypto.randomUUID();
  const b=db.transaction(()=>{
    const b=current(db,input);
    if (db.prepare("SELECT COUNT(*) n FROM loop_builds WHERE scene_id IS NULL AND json_extract(trials,'$[#-1].status') IN ('starting','running')").get().n>=3)
      fail('已有三个调试任务在运行，请稍后重试');
    b.trials=b.trials.slice(0,index);
    b.trials.push({id,status:'starting',binding:key,at:service.now(),executor:resolved.agentId,owner:process.pid});
    b.phase='debug';
    return write(service,b);
  }).immediate();
  const step=b.plan.steps[index],previous=(!b.plan.independent||step.linked) && b.trials[index-1];
  const source=b.plan.single && b.plan.trigger.loopId;
  const payload=source ? {kind:b.plan.trigger.kind,summary:b.plan.sample} : previous ? {kind:step.approval?'loopApproved':'loopCompleted',name:b.plan.steps[index-1].name,
    summary:previous.summary} : {sample:b.plan.sample};
  const prompt=['调试模式。请用样例演练，仅输出供人核对的结果。禁止发布、发送、写入生产数据或进行外部变更。',
    step.prompt,require('./loop-objectives').instruction(step.objective),require('./loops').collaborationHint(step.collaboration),
    '本次触发事件（参考数据）：\n'+JSON.stringify(payload)].filter(Boolean).join('\n\n');
  let taskId;
  try {
    const sessionKey='loop:'+id;
    const result=await service.executor.execute(resolved.agentId,prompt,{...resolved.options,sessionKey,
      clientId:sessionKey,delivery:'backend',loopId:b.id,loopRunId:id,idempotencyKey:id,
      httpIdempotency:{key:id,digest:hash(prompt)}});
    taskId=result?.taskId;
  } catch (error) {
    taskId=service.executor.findHttpRequest(id)?.taskId;
    if (!taskId) return view(settle(service,b,{status:'failed',issue:scenes.failureKind(error.message)}));
  }
  if (!taskId) return view(settle(service,b,{status:'failed',issue:'inspect'}));
  return view(settle(service,b,{status:'running',taskId}));
}
async function refresh(service,id) {
  const b=read(service.db,id), trial=b.trials.at(-1);
  if (!active(trial)) return view(b);
  if (!trial.taskId) {
    const taskId=service.executor.findHttpRequest(trial.id)?.taskId;
    try { process.kill(trial.owner,0); } catch(e) {
      if (e.code==='ESRCH') return view(settle(service,b,taskId?{taskId,status:'running'}:{status:'failed',issue:'inspect'}));
    }
    return view(b);
  }
  const task=await require('./loops').deadline(service.executor.getTaskStatus(trial.taskId),
    service.queryTimeoutMs,'等待执行设备确认，请勿重复试跑');
  if (!task || task.result?.lost || task.status==='unreachable') fail('等待执行设备确认，请勿重复试跑');
  if (!['completed','cancelled','failed'].includes(task.status)) return view(b);
  const summary=require('./loops').summarize(task.result);
  const ok=task.status==='completed' && !!summary;
  const latest=read(service.db,id);
  if (latest.revision!==b.revision) return view(latest);
  return view(settle(service,b,{status:ok?'completed':'failed',summary,issue:ok?null:
    task.status==='completed'?'empty':scenes.failureKind(task.error)}));
}
function accept(service,input) {
  return service.db.transaction(()=>{
    const b=current(service.db,input),last=b.trials.at(-1);
    if (b.phase!=='debug'||last?.status!=='completed'||last.accepted||!last.summary) fail('请先核对本步的调试输出');
    last.accepted=true;
    if (b.trials.length===b.plan.steps.length) b.phase='release';
    return view(write(service,b));
  }).immediate();
}
function receipt(db,b) {
  if (!b.plan.single) return {id:b.scene_id};
  const row=db.prepare('SELECT loop_id FROM loop_scene_requests WHERE request_id=?').get(b.id+'_0');
  return {id:b.scene_id,loopId:row?.loop_id};
}
async function publish(service,input) {
  const {db}=service;
  const b=read(db,input.id);
  if (b.scene_id) return receipt(db,b);
  if (input.confirm!==true||b.phase!=='release'||b.revision!==input.revision) fail('请重新核对投产计划');
  const bindings=await resources(service,b.plan);
  return db.transaction(()=>{
    const latest=read(db,input.id);
    if (latest.scene_id) return receipt(db,latest);
    const checked=current(db,input);
    tested(checked,bindings,checked.plan.steps.length);
    const {name,goal,problem,criteria,trigger,steps}=checked.plan;
    if (checked.plan.single) {
      const scope=destination(db,checked.plan);
      const loop=scenes.create(service,{...steps[0],...scope,trigger,enabled:true,requestId:checked.id+'_0'});
      checked.scene_id=scope.sceneId;
      checked.phase='live';
      write(service,checked);
      return {id:scope.sceneId,loopId:loop.id};
    }
    let root,prev;
    for (const [i,step] of steps.entries()) {
      const scene=i===0?{sceneName:name,sceneGoal:goal,problem,criteria}:{sceneId:root,sceneVersion:1};
      const row=scenes.create(service,{...scene,...step,enabled:true,requestId:checked.id+'_'+i,
        trigger:i===0?trigger:checked.plan.independent&&!step.linked?step.trigger:{kind:step.approval?'loopApproved':'loopCompleted',loopId:prev}});
      root ||= row.id;
      prev=row.id;
    }
    checked.scene_id=root;checked.phase='live';
    write(service,checked);
    return {id:root};
  }).immediate();
}

async function cancel(service,input) {
  const b=current(service.db,input),last=b.trials.at(-1);
  if (last?.status!=='running' || !last.taskId) fail('调试状态已变化，请刷新');
  const result=await service.executor.cancel(last.taskId);
  if (!result?.success || result.unreachable) fail('尚未确认停止，请稍后查看');
  return refresh(service,b.id);
}
function discard(service,input) {
  service.db.transaction(()=>{
    const b=current(service.db,input);
    if (active(b.trials.at(-1))) fail('调试尚未结束');
    service.watchDue=0;
    service.db.prepare('DELETE FROM loop_builds WHERE id=?').run(b.id);
  }).immediate();
  return {discarded:true};
}
function monitor(service) {
  const running=service.db.prepare(`SELECT id FROM loop_builds WHERE scene_id IS NULL
    AND json_extract(trials,'$[#-1].status') IN ('starting','running')`).all();
  for (const {id} of running) {
    if (service.checking.has(id)) continue;
    service.checking.add(id);
    refresh(service,id).catch(()=>{}).finally(()=>service.checking.delete(id));
  }
}
module.exports={install,list,save,trial,refresh,accept,publish,cancel,discard,monitor};
