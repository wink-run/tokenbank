'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
let runtime;
test.before(async () => { runtime = await import('../../src/lib/service-runtime.mjs'); });

const self = { self: true, device_id: 'a', assistants: [{ id: 'assistant:news' }] };
const remote = { device_id: 'b', label: 'Studio', aliases: ['News'] };
const devices = [self, remote];

test('fixed assignments belong to one device, not every provider of that agent', () => {
  const match = (target, d) => runtime.belongsToDevice(target,d,devices);
  assert.equal(match('assistant:news', self), true);
  assert.equal(match('assistant:news', remote), false);
  assert.equal(match('assistant:news@mine/Studio', remote), true);
  assert.equal(match('assistant:news@mine/News', remote), true);
  assert.equal(match('assistant:news@mine/News', self), false);
  for (const id of ['assistant:news@mine', 'community:news', 'route:news', 'assistant:unknown']) {
    assert.equal(devices.some(d => match(id, d)), false);
  }
  assert.equal(runtime.belongsToDevice('a@mine/Studio',remote,[...devices,{label:'Studio',device_id:'c'}]),false);
});

test('relay links require a reachable and unambiguous parent', () => {
  const hub = { m:{device_id:'a',label:'NAS',online:true,connection:'direct'} };
  const leaf = { m:{online:true,connection:'relay',via:{device_id:'a'}} };
  const rows = [hub,leaf];
  assert.equal(runtime.relayParent(leaf,rows),hub);
  hub.m.online = false;
  assert.equal(runtime.relayParent(leaf,rows),null);
  hub.m.online = true;
  leaf.m.via = {kind:'official',label:'NAS'};
  assert.equal(runtime.relayParent(leaf,rows),null);
  leaf.m.via = {label:'NAS'};
  assert.equal(runtime.relayParent(leaf,[...rows,{m:{...hub.m,device_id:'b'}}]),null);
});

test('active counts group local and mirrored tasks without merging different agents', () => {
  const counts = runtime.activeByAgent([{agent_id:'a',n:1},{agent_id:'a@mine/Studio',n:2},{agent_id:'ab',n:1}]);
  assert.equal(counts.get('a'),3);
  assert.equal(counts.get('ab'),1);
});
