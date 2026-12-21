'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const skill = fs.readFileSync(path.join(__dirname,'../skills/tokenbank-skill/SKILL.md'),'utf8');
let build;
test.before(async () => { build = (await import('../../src/lib/api-handoff.js')).buildApiHandoff; });
const config = text => JSON.parse(text.split('```json\n').at(-1).split('\n```')[0]);
const opts = { origin:'https://user:secret@gateway.example:12999/v1?key=secret#secret',
  target:'assistant:news@mine/Mac mini', kind:'pro', mode:'follow', api_key:'secret' };

test('Codex skill is portable and only serializes public fields', () => {
  const text = build(skill,opts);
  assert.match(text,/^---\nname: tokenbank-skill\ndescription: .+\n---/);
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

test('agent calls use the gateway key and model calls use the app key', () => {
  const model = config(build(skill,{...opts,kind:'model',target:'news-model'}));
  const app = config(build(skill,{...opts,kind:'app'}));
  assert.equal(app.key_env,'TOKENBANK_KEY');
  assert.equal(model.key_env,'TOKENBANK_APP_KEY');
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

test('guide examples match ordinary TokenBank MCP tool names and argument schemas', () => {
  const { TOOLS } = require('../tokenbank-tools');
  const used = new Set();
  for (const [,name,raw] of skill.matchAll(/`(tb_\w+)\((\{.*?\})\)`/g)) {
    const tool = TOOLS.find(t => t.name === name);
    assert.ok(tool,name);
    const args = JSON.parse(raw);
    for (const key of tool.inputSchema.required || []) assert.ok(Object.hasOwn(args,key),name+'.'+key);
    for (const [key,value] of Object.entries(args)) {
      const prop = tool.inputSchema.properties[key];
      assert.ok(prop,name+'.'+key);
      if (prop.enum) assert.ok(prop.enum.includes(value),name+'.'+key);
    }
    used.add(name);
  }
  for (const name of ['tb_capabilities','tb_list_models','tb_chat','tb_list_resources','tb_get_resource',
    'tb_call_mcp','tb_search_memory','tb_list_agents','tb_dispatch_agent','tb_task_status','tb_list_devices']) {
    assert.ok(used.has(name),name);
  }
});

test('read-only developer can find a model and reuse a prompt without dispatching work', async () => {
  const tools = require('../tokenbank-tools');
  const ctx = {clientId:'guide-test', level:'read'};
  const call = (name,args) => tools.callTool(name,args,ctx);
  tools.setListModelsImpl(async () => [{id:'test-chat',model_type:'chat'},{id:'test-image',model_type:'image'}]);
  tools.setResourceManager({
    listPromptsForClient: () => [{id:'p',name:'新闻编辑'},{id:'q',name:'翻译'}],
    resolvePromptForClient: (ref,args) => ({found:ref==='新闻编辑',id:'p',text:'编辑：'+args}),
  });
  try {
    const models = await call('tb_list_models',{type:'chat'});
    assert.match(models.content[0].text,/test-chat/);
    assert.doesNotMatch(models.content[0].text,/test-image/);
    const prompts = await call('tb_list_resources',{type:'prompt',query:'新闻',source:'mine'});
    assert.match(prompts.content[0].text,/新闻编辑/);
    assert.doesNotMatch(prompts.content[0].text,/翻译/);
    const prompt = await call('tb_get_resource',{type:'prompt',name:'新闻编辑',args:'标题'});
    assert.equal(prompt.content[0].text,'编辑：标题');
    assert.ok((await call('tb_dispatch_agent',{agent_id:'test',prompt:'test'})).isError);
  } finally {
    tools.setListModelsImpl(null);
    tools.setResourceManager(null);
  }
});
