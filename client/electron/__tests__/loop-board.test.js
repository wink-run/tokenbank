'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

test('workspace distinguishes the latest run, a paused schedule and an event-only loop',async()=>{
  const {sceneHealth}=await import('../../src/lib/loop-board.mjs');
  const rows=[
    {enabled:false,next_run:1,lastRun:{status:'failed',created_at:1},needs_attention:true},
    {enabled:true,next_run:200,lastRun:{status:'running',created_at:3,waiting:'device'}},
    {enabled:true,next_run:100,lastRun:{status:'completed',created_at:2}},
    {enabled:true,next_run:null},
  ];
  assert.deepEqual(sceneHealth(rows),{enabled:3,attention:2,running:0,next:rows[2],latest:rows[1]});
  assert.equal(sceneHealth([rows[3]]).next,null);
});

test('workspace only suggests specific schedules and never silently selects another device',async()=>{
  const {suggestTrigger,draftFor}=await import('../../src/lib/loop-board.mjs');
  assert.deepEqual(suggestTrigger('每天 8:05 整理新闻'),{kind:'daily',time:'08:05'});
  assert.deepEqual(suggestTrigger('每周一 09:00 汇总风险'),{kind:'weekly',time:'09:00',day:1});
  assert.deepEqual(suggestTrigger('Every Sunday 08:00 review'),{kind:'weekly',time:'08:00',day:0});
  for(const prompt of ['每周复盘','每天晚上 8:00','daily 25:99','每天 10:00 和每周二核对','一次性改稿','每天 08:00 和 10:00','每天 09:00:30','每周一、三 9:00','每周一到周五 8:00','daily 1:00pm']) {
    assert.equal(suggestTrigger(prompt).kind,'manual');
  }
  const targets={agents:[{id:'codex@mine/dev',deviceId:'dev'},{id:'claude',offline:true},{id:'c',community:true}]};
  assert.equal(draftFor('goal',null,targets).target,'');
  targets.agents.push({id:'local'});
  const draft=draftFor('goal',{name:'Example',id:'one',version:5},targets);
  assert.equal(draft.target,'local');
  assert.equal(draft.sceneVersion,5);
  assert.equal(draft.enabled,undefined);
  assert.notEqual(draft.requestId,draftFor('goal',null,targets).requestId);
});

test('suggested group titles never change the task or overwrite an existing group',async()=>{
  const {draftFor}=await import('../../src/lib/loop-board.mjs');
  const targets={agents:[]};
  for(const [prompt,title] of [
    ['每周一 09:00 交付项目周报，列出进展和风险','项目周报'],
    ['每天 08:00 生成一份带来源的新闻简报','带来源的新闻简报'],
    ['Daily 08:00 prepare a news digest with sources','news digest with sources'],
    ['整理','整理'],
  ]){
    const draft=draftFor(prompt,null,targets);
    assert.equal(draft.sceneName,title);
    assert.equal(draft.sceneGoal,prompt);
    assert.equal(draft.prompt,prompt);
    assert.equal(draftFor(prompt,{id:'a',name:'Original'},targets).sceneName,'Original');
  }
});

test('default group works with old and new backends without absorbing named groups',async()=>{
  const {partitionScenes,DEFAULT_SCENE,draftFor}=await import('../../src/lib/loop-board.mjs');
  const a={version:0,loops:[{id:'a'}]},b={version:1,id:'b',name:'默认组',loops:[{id:'b'}]},c={version:0,loops:[{id:'c'}]};
  const {groups,unassigned}=partitionScenes([a,b,c],'Default group');
  assert.equal(groups.length,2);
  assert.equal(groups[0],b);
  assert.equal(groups[1].id,DEFAULT_SCENE);
  assert.deepEqual(unassigned,[{id:'a'},{id:'c'}]);
  assert.deepEqual(partitionScenes(groups,'Default group').groups,groups);
  assert.deepEqual(partitionScenes([b],'Default group').groups,[b]);
  assert.equal(draftFor('x',null,{agents:[]}).sceneId,DEFAULT_SCENE);
  assert.equal(draftFor('x',groups[1],{agents:[]}).sceneId,DEFAULT_SCENE);
});

test('focus prioritizes issues then reviewable goals, never counts unrelated runs',async()=>{
  const {workspaceFocus,DEFAULT_SCENE}=await import('../../src/lib/loop-board.mjs');
  const a={id:DEFAULT_SCENE,loops:[{needs_attention:true}]};
  const run={status:'completed',forGoal:false,created_at:1};
  const b={id:'b',goal:'Deliver',review:{confirmed:false},loops:[{enabled:true,lastRun:run,next_run:10}]};
  assert.equal(workspaceFocus([]),null);
  assert.equal(workspaceFocus([a,b]).kind,'attention');
  a.loops[0].needs_attention=false;
  assert.equal(workspaceFocus([a]).kind,'organize');
  assert.equal(workspaceFocus([a,b]).kind,'next');
  run.forGoal=true;
  assert.equal(workspaceFocus([a,b]).kind,'review');
  b.review.confirmed=true;
  assert.equal(workspaceFocus([a,b]).kind,'next');
  b.loops[0].enabled=false;
  assert.equal(workspaceFocus([a,b]).kind,'paused');
});

test('questions go to Guardian, explicit new schedules are drafts',async()=>{
  const {shouldDraft}=await import('../../src/lib/loop-board.mjs');
  for(const q of ['下次什么时候执行','每天 08:00 运行吗','什么时候轮到我？','为什么失败','Every Monday at 8?']) assert.equal(shouldDraft(q),false,q);
  for(const q of ['每天 08:00 整理新闻','每周一 09:00 汇报','新建一条例程','every Monday publish a digest']) assert.equal(shouldDraft(q),true,q);
});

test('work order shows dependencies, keeps independent loops separate and prioritizes the human decision',async()=>{
  const {workOrder,workspaceFocus,goalEvidence}=await import('../../src/lib/loop-board.mjs');
  const a={id:'a',lastRun:{forGoal:true,status:'completed',created_at:10}},b={id:'b',trigger:{loopId:'a'},pendingCount:2};
  const c={id:'c',trigger:{loopId:'b'}},d={id:'d'};
  const scene={loops:[c,d,a,b],review:{},goal:'edit'};
  assert.deepEqual(workOrder(scene.loops),[a,b,c,d]);
  assert.equal(goalEvidence(scene),null);
  assert.deepEqual(workspaceFocus([scene]),{kind:'approval',row:b,count:2});
  d.needs_attention=true;
  assert.equal(workspaceFocus([scene]).kind,'attention');
});
test('approval wording never creates another Loop or selects an upstream trigger',async()=>{
  const {buildSeed}=await import('../../src/lib/loop-board.mjs');
  for (const instruction of ['筛选候选稿，经我审核后再写简报','先分析，我审核后写作，我确认后再发布','不必人工审核后发送']) {
    const {plan}=buildSeed(instruction);
    assert.equal(plan.steps.length,1);
    assert.equal(plan.steps[0].prompt,instruction);
    assert.deepEqual(plan.trigger,{kind:'manual'});
  }
});

test('business feed prioritizes blockers and keeps the active scene isolated',async()=>{
  const {businessFeed,productionCounts}=await import('../../src/lib/loop-board.mjs');
  const a={id:'a',name:'Sources',day:{completed:3,failed:0},lastRun:{status:'completed',finished_at:15}};
  const b={id:'b',name:'Draft',day:{completed:0,failed:0},pendingCount:2};
  const c={id:'c',name:'Check',day:{completed:0,failed:1},lastRun:{status:'failed',finished_at:30}};
  const d={id:'d',name:'Analyze',queued:1,day:{completed:1,failed:0},lastRun:{status:'running',created_at:1}};
  const groups=[{id:'news',loops:[a,b,d]},{id:'report',loops:[c]}];
  const signals=[{id:'c',kind:'failure',affected:['d']},{id:'b',kind:'approval',affected:[]}];
  const all=businessFeed(groups,signals);
  assert.deepEqual(all.map(item=>item.row.id),['c','b','d','a']);
  assert.deepEqual(all[0].affected,['Analyze']);
  assert.equal(all[1].target,'approval');
  assert.deepEqual(businessFeed(groups,signals,'news').map(item=>item.kind),['approval','running','completed']);
  assert.deepEqual(businessFeed(groups,signals,'removed'),[]);
  assert.deepEqual(productionCounts([a,b,d]),{completed:4,failed:0,queued:1,pending:2});
  assert.equal(productionCounts([a,{}]),null);
});

test('overview metrics and cited targets stay on real board fields',async()=>{
  const {overviewMetrics,citedTargets,loopAgents}=await import('../../src/lib/loop-board.mjs');
  const groups=[
    {id:'news',name:'News',accounting:{tokens:20,missing:0,participants:3},loops:[
      {id:'a',target:'codex',enabled:true,objective:{accepted:true},day:{completed:2,failed:0},accounting:{participants:3}},
      {id:'b',target:'codex',enabled:false,day:{completed:0,failed:0}},
    ]},
    {id:'kb',name:'KB',accounting:{tokens:null,missing:1,participants:1},loops:[
      {id:'c',target:'claude',enabled:true,needs_attention:true,day:{completed:1,failed:0},lastRun:{status:'failed'},accounting:{participants:1}},
    ]},
  ];
  assert.deepEqual(overviewMetrics(groups),{
    groups:2,runningGroups:0,loops:3,enabled:2,running:0,attention:1,agents:4,accepted:1,completed:3,tokens:20,incomplete:true,
  });
  assert.deepEqual(citedTargets(groups).map(row=>({id:row.id,loops:row.loops,groups:row.groups.map(g=>g.id)})),[
    {id:'codex',loops:2,groups:['news']},{id:'claude',loops:1,groups:['kb']},
  ]);
  assert.deepEqual(loopAgents({accounting:{agents:['editor','reader']}}),['editor','reader']);
  assert.deepEqual(loopAgents({target:'codex'}),[]);
});

test('loop usage totals unique agents and keep partial token and cost sums',async()=>{
  const {loopUsageTotals}=await import('../../src/lib/loop-board.mjs');
  assert.deepEqual(loopUsageTotals([
    {accounting:{agents:['editor','reader'],participants:2,tokens:20,missing:0,cost:0.12,costMissing:0}},
    {accounting:{agents:['reader'],participants:1,tokens:5,missing:1,cost:null,costMissing:1}},
  ]),{agents:2,tokens:25,cost:0.12,tokenIncomplete:true,costIncomplete:true});
});

test('construction preserves manual boundaries and does not count routes as active workers',async()=>{
  const {assignments,buildSeed}=await import('../../src/lib/loop-board.mjs');
  const b=buildSeed('每天 08:00 筛选新闻，经我审核后再生成简报');
  assert.equal(b.plan.steps.length,1);
  assert.equal(b.plan.single,true);
  assert.equal(b.plan.steps[0].prompt,'每天 08:00 筛选新闻，经我审核后再生成简报');
  assert.equal(buildSeed('改稿',{id:'wink'},'event').plan.groupId,'wink');
  assert.equal(b.plan.trigger.time,'08:00');
  assert.equal(buildSeed('一段要求\n下一行').plan.steps.length,1);
  const whole=buildSeed('收集 → 核对 → 交付').plan;
  assert.equal(whole.independent,true);
  assert.equal(whole.steps.length,1);
  assert.equal(whole.steps[0].prompt,'收集 → 核对 → 交付');
  const steps=['','codex','codex','codex@mine/abc','agent-router-X'].map(target=>({target}));
  assert.deepEqual(assignments(steps),{agents:2,routes:1});
});

test('decision priority never leaks an unrelated build into a pinned business',async()=>{
  const {buildQuestion,priorityBuild}=await import('../../src/lib/loop-board.mjs');
  const builds=[{id:'1',phase:'debug',status:'running'},{id:'2',phase:'release'}];
  assert.equal(priorityBuild(builds,[]).id,'2');
  assert.equal(priorityBuild(builds,[{alert:true}]),undefined);
  assert.equal(priorityBuild(builds,[],'production'),undefined);
  assert.equal(priorityBuild(builds,[{alert:true}],'1').id,'1');
  const b={phase:'debug',status:'completed',tested:1,accepted:0};
  assert.equal(buildQuestion(b),'accept');
  assert.equal(buildQuestion({...b,accepted:1}),'debug');
});

test('continuous operations prioritize intervention, not old results or unfinished setup',async()=>{
  const {operationsBrief}=await import('../../src/lib/loop-board.mjs');
  const day={completed:5,failed:1};
  const loop={id:'one',enabled:true,day,next_run:160};
  const group={id:'prod',loops:[loop]};
  const draft={id:'draft',phase:'split'};
  const testReady={id:'test',phase:'debug',status:'completed',accepted:0,tested:1};
  const past={group,kind:'completed'},now={group,kind:'running'},failure={group,kind:'failure',alert:true};
  const brief=operationsBrief([group],[draft],[past]);
  assert.equal(brief.attention,0);
  assert.equal(brief.lead,undefined);
  assert.equal(brief.build,undefined);
  assert.equal(brief.totals.completed,5);
  assert.equal(brief.health.next,loop);
  assert.equal(operationsBrief([group],[draft],[now]).lead,now);
  const mixed=operationsBrief([group],[testReady],[failure]);
  assert.equal(mixed.attention,2);
  assert.equal(mixed.lead,failure);
  assert.equal(mixed.build,undefined);
  assert.equal(operationsBrief([group],[testReady],[now]).build,testReady);
  assert.equal(operationsBrief([], [draft],[]).build,draft);
});

test('a scoped brief isolates schedules, output, incidents and draft reviews',async()=>{
  const {operationsBrief}=await import('../../src/lib/loop-board.mjs');
  const a={id:'a',loops:[{enabled:true,next_run:1,day:{completed:3,failed:0}}]};
  const b={id:'b',loops:[{enabled:false,next_run:2,day:{completed:1,failed:0}}]};
  const groups=[a,b],drafts=[{id:'draft',phase:'release'}],feed=[{group:a,alert:true,kind:'failure'}];
  const pinned=operationsBrief(groups,drafts,feed,'b');
  assert.equal(pinned.totals.completed,1);
  assert.equal(pinned.attention,0);
  assert.equal(pinned.outside,2);
  assert.equal(pinned.health.next,null);
  assert.equal(pinned.build,undefined);
  const draft=operationsBrief(groups,drafts,feed,'draft');
  assert.equal(draft.attention,1);
  assert.equal(draft.outside,1);
  assert.equal(draft.build,drafts[0]);
  assert.equal(draft.totals,null);
  assert.equal(operationsBrief(groups,drafts,feed,'removed').attention,0);
});

test('home counts decisions separately from failed and waiting executions', async () => {
  const {workSummary, matchesWorkspaceFilter} = await import('../../src/lib/loop-board.mjs');
  const rows = [
    {pendingCount:3, pendingRun:'oldest'},
    {objective:{ready:true}},
    {lastRun:{status:'failed'},needs_attention:true},
    {lastRun:{status:'running',waiting:'offline'},needs_attention:true},
  ];
  const summary = workSummary(rows);
  assert.deepEqual([summary.approvals,summary.reviews,summary.decisions,summary.issues,summary.waiting],[3,1,4,1,1]);
  assert.equal(summary.items[0].row.pendingRun,'oldest');
  rows[0].pendingCount--;
  assert.equal(workSummary(rows).decisions,3);
  assert.equal(matchesWorkspaceFilter([rows[1]],'pending'),true);
  assert.equal(workSummary(rows.slice(2)).decisions,0);
});

test('workspace filters separate scheduled, paused, waiting and active work', async () => {
  const {overviewMetrics,matchesWorkspaceFilter: match} = await import('../../src/lib/loop-board.mjs');
  const scheduled = [{enabled:true,next_run:200}];
  const running = [{enabled:false,lastRun:{status:'running'}}];
  const waiting = [{enabled:true,lastRun:{status:'running',waiting:'query'}}];
  const stopping = [{enabled:false,lastRun:{status:'running',stopping:true}}];
  for (const rows of [scheduled,waiting,stopping,[]]) assert.equal(match(rows,'running'),false);
  assert.equal(match(running,'running'),true);
  assert.equal(match(running,'paused'),false);
  assert.equal(match([{enabled:false}],'paused'),true);
  assert.equal(match([],'building'),true);
  assert.equal(overviewMetrics([scheduled,running,waiting,stopping].map(loops=>({loops}))).runningGroups,1);
});

test('brief lists repeated completions across pages, even after a failure, and reports gaps',async()=>{
  const {briefResults}=await import('../../src/lib/loop-board.mjs');
  const rows=[{id:'a',day:{completed:2},lastRun:{status:'failed'}}];
  const asOf=90000000;
  const run=(id,finished_at)=>({id,loop_id:'a',finished_at});
  const pages=[{items:[run('old',asOf-86400000),run('first',asOf-5)],more:true},
    {items:[run('second',asOf),run('late',asOf+1)]}];
  const result=await briefResults(rows,asOf,async()=>pages.shift());
  assert.deepEqual(result.runs.map(r=>r.id),['second','first']);
  assert.equal(result.missing,0);
  rows[0].lastRun={...run('second',asOf),status:'completed'};
  const partial=await briefResults(rows,asOf,async()=>{throw Error('offline');});
  assert.equal(partial.missing,1);
  assert.equal(partial.runs[0].id,'second');
});
