'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const status = import('../../src/mobile/workStatus.mjs');

test('workbench counts active agents across devices, separates cancellations and handles offline data', async () => {
  const { agentStatus, modelCount } = await status;
  const stats = { active_targets: [
    {agent_id:'codex', n:2}, {agent_id:'codex@mine/home', n:1}, {agent_id:'cursor', n:1},
  ], failed:3, failedToday:1 };
  assert.deepEqual(agentStatus({success:true, stats}), {running:2, failed:1});
  assert.equal(agentStatus({success:true, stats:{unavailable:true}}), null);
  assert.equal(modelCount(null), null);
  assert.equal(modelCount({data:[]}), 0);
  assert.equal(modelCount({data:[{id:'a'},{id:'a'},{id:'b'}]}), 2);
});

test('workbench targets a single routine or the review filter, never archived routines', async () => {
  const { loopStatus } = await status;
  const loops = [{archived:true, needs_attention:true}, {enabled:true}];
  assert.deepEqual(loopStatus({loops}), {enabled:1, attention:0, state:{workFilter:'all'}});
  loops.push({id:'a', lastRun:{waiting:true}});
  assert.deepEqual(loopStatus({loops}).state, {openLoop:'a'});
  loops.push({id:'b', needs_attention:true});
  assert.deepEqual(loopStatus({loops}).state, {workFilter:'attention'});
  assert.equal(loopStatus(null), null);
});
