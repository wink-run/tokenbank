'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
let examples;
test.before(async () => { examples = await import('../../src/lib/agent-examples.js'); });
const calls = mode => examples.agentExamples('http://localhost:11430', 'assistant:news@mine', mode, 'News', 'Shorter');
test('show modes according to agent type', () => {
  assert.deepEqual(examples.callModes('external'), ['sync','async']);
  for (const kind of ['community','route']) assert.deepEqual(examples.callModes(kind), ['sync','stream','async']);
  for (const kind of ['app','pro']) assert.equal(examples.callModes(kind).length, 4);
});
test('stream and background options remain separate', () => {
  assert.doesNotMatch(calls('sync')[0], /stream|background/);
  assert.match(calls('stream')[0], /curl -N .*responses/);
  assert.match(calls('stream')[0], /"stream":true/);
  assert.match(calls('async')[0], /"background":true/);
  assert.match(calls('async')[1], /responses\/TASK_ID/);
  assert.doesNotMatch(calls('async')[1], /-d /);
});
test('multi-turn preserves target and refers to the prior response', () => {
  const [first, next] = calls('follow');
  assert.doesNotMatch(first, /previous_response_id/);
  assert.match(next, /"previous_response_id":"RESPONSE_ID"/);
  assert.ok([first,next].every(s => s.includes('assistant:news@mine') && s.includes('$TOKENBANK_KEY')));
});
test('app calls use the app key and escape shell quotes', () => {
  const [cmd] = examples.agentExamples('http://localhost:11430','codex','sync',"What's new?",'',true);
  assert.ok(cmd.includes('$TOKENBANK_APP_KEY'));
  assert.ok(cmd.includes("What'\\''s new?"));
});
