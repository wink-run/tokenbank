'use strict';

// Drafts and trials have no production loop IDs. Only publish() creates live
// definitions. Test evidence is server-owned and bound to a revision and target.
const crypto=require('node:crypto');
const scenes=require('./loop-scenes');
const program=require('./loop-program');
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
/** 已有目标/验收时不拿样本覆盖；只有样本时把它当作验收 */
function trialObjective(objective,sample) {
  const current=objective||{};
  if (String(current.eval||'').trim() || String(current.technical||'').trim()) return current;
  const ev=String(sample||'').trim();
  return ev ? {...current,eval:ev,technical:ev} : current;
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
    ...(modern?{objective:{business:clean(s.objective?.business,600),technical:clean(s.objective?.technical,600),eval:clean(s.objective?.eval,600)},
      linked:i>0 && s.linked===true,trigger:i===0?schedule(input.trigger):schedule(s.trigger||{kind:'manual'})}:{}),
  }));
  for (const step of steps) if (step.target===program.TARGET) {
    if (!single) fail('程序入口仅支持单条 Loop');
    step.prompt='python run.py · '+step.name;
  }
  const trigger=schedule(input.trigger);
  const plan={...(modern?{independent:true}:{}),name:clean(input.name,60),goal:clean(input.goal,300),criteria:modern?'':clean(input.criteria,300),
    problem:clean(input.problem,500),sample:clean(input.sample,3000),trigger,steps,
    working_dir:clean(input.working_dir,2000),
    skills:require('./loop-package').parseSkills(input.skills)};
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
    if (plan.independent && !s.objective?.business) fail('请为每条 Loop 填写目标');
    if (plan.independent && !(s.objective?.eval || s.objective?.technical || plan.sample)) fail('请为每条 Loop 填写验收');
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
    trials:b.trials.map(({status,summary,issue,at,accepted,executor,taskId})=>({status,summary,issue,at,accepted,executor,taskId:taskId||''}))};
}
function list(db) {
  return db.prepare(`SELECT id,revision,phase,updated_at,json_extract(plan,'$.name') name,
    json_extract(plan,'$.groupId') groupId,json_extract(plan,'$.single') single,
    json_extract(plan,'$.goal') goal,json_extract(plan,'$.trigger') trigger,json_array_length(plan,'$.steps') total,
    json_array_length(trials) tested,json_extract(trials,'$[#-1].status') status,
    (SELECT json_group_array(json_object('name',json_extract(value,'$.name'),'target',json_extract(value,'$.target'),
      'approval',json_extract(value,'$.approval'))) FROM json_each(plan,'$.steps')) steps,
    (SELECT count(*) FROM json_each(trials) WHERE json_extract(value,'$.accepted')=1) accepted
    FROM loop_builds WHERE scene_id IS NULL ORDER BY updated_at DESC`).all().map(row=>{
    let trigger={kind:'manual'};
    try { trigger=JSON.parse(row.trigger||'{}')||trigger; } catch { /* 旧草稿没有触发方式时按手动启动展示 */ }
    if (!trigger.kind) trigger={kind:'manual'};
    return {...row,steps:JSON.parse(row.steps),trigger};
  });
}
function save(service,input) {
  const plan=normalize(input.plan);
  // 包默认装进 .tokenbank，不把导入源目录写成工作目录
  if (plan.single) require('./loop-package').adoptImportedPackage(plan);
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
  if (plan.single && plan.steps[0].target===program.TARGET) {
    const {key}=program.inspect(plan.steps[0].name);
    return [{resolved:{agentId:program.TARGET},key}];
  }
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
  if (resolved.agentId===program.TARGET)
    await service.programs.authorize(saved.plan.steps[index].name,key,true,saved.plan.trigger);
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
  if (step.target===program.TARGET) {
    try {
      const {taskId}=service.programs.start({name:step.name,key,id,trial:true,payload});
      return view(settle(service,b,{status:'running',taskId}));
    } catch(error) {return view(settle(service,b,{status:'failed',summary:error.message,issue:'inspect'}));}
  }
  const pack=require('./loop-package');
  const packName=b.plan.steps[index]?.name||b.plan.name;
  const packageDir=pack.adoptImportedPackage(b.plan);
  const skills=pack.skillInstruction(b.plan.skills,packageDir||b.plan.working_dir,resolved.agentId);
  const prompt=['调试模式。请用样例演练，仅输出供人核对的结果。禁止发布、发送、写入生产数据或进行外部变更。',
    step.prompt,skills,require('./loop-objectives').instruction(trialObjective(step.objective,b.plan.sample)),require('./loops').collaborationHint(step.collaboration),
    '本次触发事件（参考数据）：\n'+JSON.stringify(payload)].filter(Boolean).join('\n\n');
  let taskId;
  try {
    const sessionKey='loop:'+id;
    // 试跑落到 .tokenbank 包目录，智能体才能读到配套技能和脚本
    const result=await service.executor.execute(resolved.agentId,prompt,{...resolved.options,sessionKey,
      clientId:sessionKey,delivery:'backend',loopId:b.id,loopRunId:id,idempotencyKey:id,
      workingDir:pack.execDir(b.plan.working_dir, packName), httpIdempotency:{key:id,digest:hash(prompt)}});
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
  if (trial.executor===program.TARGET && trial.owner!==process.pid) {
    try { process.kill(trial.owner,0); return view(b); } catch(e) { if(e.code!=='ESRCH') return view(b); }
    return view(settle(service,b,{status:'failed',issue:'inspect'}));
  }
  if (!trial.taskId) {
    const taskId=service.executor.findHttpRequest(trial.id)?.taskId;
    try { process.kill(trial.owner,0); } catch(e) {
      if (e.code==='ESRCH') return view(settle(service,b,taskId?{taskId,status:'running'}:{status:'failed',issue:'inspect'}));
    }
    return view(b);
  }
  const task=await require('./loops').deadline(service.executorFor(trial.taskId).getTaskStatus(trial.taskId),
    service.queryTimeoutMs,'等待执行设备确认，请勿重复试跑');
  if (!task || task.result?.lost || task.status==='unreachable') fail('等待执行设备确认，请勿重复试跑');
  if (!['completed','cancelled','failed'].includes(task.status)) return view(b);
  const summary=require('./loops').summarize(task.result);
  const latest=read(service.db,id);
  if (latest.revision!==b.revision) return view(latest);
  // 用户点停止试跑时任务是 cancelled，不能记成执行失败
  if (task.status==='cancelled') return view(settle(service,b,{status:'cancelled',summary,issue:null}));
  const ok=task.status==='completed' && !!summary;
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
  const script=b.plan.single&&b.plan.steps[0].target===program.TARGET;
  if (script) {
    tested(b,bindings,1);
    await service.programs.authorize(b.plan.steps[0].name,bindings[0].key,false,b.plan.trigger);
  }
  return db.transaction(()=>{
    const latest=read(db,input.id);
    if (latest.scene_id) return receipt(db,latest);
    const checked=current(db,input);
    tested(checked,bindings,checked.plan.steps.length);
    const {name,goal,problem,criteria,trigger,steps}=checked.plan;
    if (checked.plan.single) {
      if (!script) require('./loop-package').adoptImportedPackage(checked.plan);
      const scope=destination(db,checked.plan);
      const objective=trialObjective(steps[0].objective,checked.plan.sample);
      // 同组已有同名 Loop 时更新定义，避免重新导入同一包时被同名拦住
      const existing=db.prepare(`SELECT l.id FROM loops l LEFT JOIN loop_scene_members m ON m.loop_id=l.id
        WHERE l.archived=0 AND l.name=? AND (
          (?='@default' AND m.scene_id IS NULL) OR m.scene_id=?
        ) LIMIT 1`).get(steps[0].name, scope.sceneId, scope.sceneId);
      let loop;
      if (existing) {
        loop=service.saveLocked({
          id:existing.id, name:steps[0].name, prompt:steps[0].prompt, target:steps[0].target,
          trigger, working_dir:checked.plan.working_dir, skills:checked.plan.skills,
          collaboration:steps[0].collaboration, enabled:true, keepHistory:true,
        });
        const prev=require('./loop-objectives').get(db,loop.id);
        require('./loop-objectives').save(service,{...objective,id:loop.id,version:prev?.version||0});
      } else {
        loop=scenes.create(service,{...steps[0],objective,
          ...scope,trigger,working_dir:checked.plan.working_dir,skills:checked.plan.skills,enabled:true,requestId:checked.id+'_0'});
      }
      if (script) db.prepare('UPDATE loops SET program_hash=? WHERE id=?').run(bindings[0].key,loop.id);
      checked.scene_id=scope.sceneId;
      checked.phase='live';
      write(service,checked);
      // 同组同名未完成草稿会在工作台再挂一张「建设中」，投产后清掉
      for (const row of db.prepare('SELECT id FROM loop_builds WHERE scene_id IS NULL AND id!=?').all(checked.id)) {
        const other=read(db,row.id);
        if (!other.plan?.single || other.plan.groupId!==checked.plan.groupId) continue;
        if ((other.plan.steps?.[0]?.name||other.plan.name)!==steps[0].name) continue;
        if (active(other.trials.at(-1))) continue;
        db.prepare('DELETE FROM loop_builds WHERE id=?').run(row.id);
      }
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
  const result=await service.executorFor(last.taskId).cancel(last.taskId);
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
