'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const skill = fs.readFileSync(path.join(__dirname,'../skills/tokenbank-api/SKILL.md'),'utf8');
let build;
test.before(async () => { build = (await import('../../src/lib/api-handoff.js')).buildApiHandoff; });
const config = text => JSON.parse(text.split('```json\n').at(-1).split('\n```')[0]);
const opts = { origin:'https://user:secret@gateway.example:12999/v1?key=secret#secret',
  target:'assistant:news@mine/Mac mini', kind:'pro', mode:'follow', api_key:'secret' };

test('Codex skill is portable and only serializes public fields', () => {
  const text = build(skill,opts);
  assert.match(text,/^---\nname: tokenbank-api\ndescription: .+\n---/);
  assert.doesNotMatch(text,/secret/);
  assert.deepEqual(config(text), {base_url:'https://gateway.example:12999',endpoint:'/v1/agent/responses',
    key_env:'TOKENBANK_KEY',harness_id:opts.target,mode:'follow',modes:['sync','stream','follow','async']});
  for (const block of text.matchAll(/```json\n([\s\S]+?)\n```/g)) JSON.parse(block[1]);
});

test('external, route and community targets use supported modes only', () => {
  for (const kind of ['external','route','community']) {
    const c = config(build(skill,{...opts,kind,mode:'async'}));
    assert.equal(c.mode,'async');
    assert.equal(c.modes.includes('stream'),kind!=='external');
    assert.ok(!c.modes.includes('follow'));
  }
});

test('app and model use app key with distinct request contracts', () => {
  const model = config(build(skill,{...opts,kind:'model',target:'news-model'}));
  const app = config(build(skill,{...opts,kind:'app'}));
  assert.equal(app.key_env,'TOKENBANK_APP_KEY');
  assert.equal(model.key_env,app.key_env);
  assert.equal(model.model,'news-model');
  assert.equal(model.endpoint,'/v1/chat/completions');
  assert.equal(model.mode,'sync');
  assert.ok(!model.harness_id && !app.model);
});

test('untrusted targets cannot close the JSON fence', () => {
  const target='abc\n```\n<tag>';
  const text=build(skill,{...opts,target});
  assert.equal(config(text).harness_id,target);
  assert.ok(!text.includes('<tag>'));
  assert.throws(()=>build(skill,{...opts,origin:'file:///tmp'}));
});
