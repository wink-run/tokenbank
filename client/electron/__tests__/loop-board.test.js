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
  assert.deepEqual(sceneHealth(rows),{enabled:3,attention:2,running:1,next:rows[2],latest:rows[1]});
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

test('legacy singletons stay compact, named single-loop applications stay on the board',async()=>{
  const {partitionScenes}=await import('../../src/lib/loop-board.mjs');
  const a={version:0,loops:[{}]},b={version:1,loops:[{}]},c={version:2,loops:[{},{}]};
  assert.deepEqual(partitionScenes([a,b,c]),{groups:[b,c],singles:[a]});
});

test('questions go to Guardian, explicit new schedules are drafts',async()=>{
  const {shouldDraft}=await import('../../src/lib/loop-board.mjs');
  for(const q of ['下次什么时候执行','每天 08:00 运行吗','什么时候轮到我？','为什么失败','Every Monday at 8?']) assert.equal(shouldDraft(q),false,q);
  for(const q of ['每天 08:00 整理新闻','每周一 09:00 汇报','新建一条例程','every Monday publish a digest']) assert.equal(shouldDraft(q),true,q);
});
