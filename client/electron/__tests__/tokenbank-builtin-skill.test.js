'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const tools = require('../tokenbank-tools');
const mcp = require('../tokenbank-mcp');
const gateway = require('../mcp-gateway-server');
const access = require('../mcp-access');
const ext = require('../external-agents');
const uri = 'tokenbank://skills/tokenbank-skill/SKILL.md';
const body = fs.readFileSync(path.join(__dirname, '../skills/tokenbank-skill/SKILL.md'), 'utf8');
const msg = (method, params = {}) => ({ jsonrpc: '2.0', id: 1, method, params });
const lookup = { type: 'skill', name: '#builtin:tokenbank-skill' };

test('app MCP discovers the bundled guide and rechecks permissions on read', async t => {
  let level = 'read';
  t.mock.method(access, 'appLevel', () => level);
  const send = (op, params) => gateway.handleMcpMessage(msg(op,params), 'codex');
  const init = (await send('initialize')).result;
  assert.ok(init.capabilities.resources);
  assert.match(init.instructions, /#builtin:tokenbank-skill/);
  const legacy = 'tokenbank://skills/tokenbank-api/SKILL.md';
  assert.equal((await send('resources/read',{uri:legacy})).result.contents[0].text,body);
  for (level of ['read','operate','full']) {
    assert.equal((await send('resources/list')).result.resources[0].uri,uri);
    assert.equal((await send('resources/read',{uri})).result.contents[0].text,body);
  }
  assert.deepEqual((await send('resources/templates/list')).result.resourceTemplates,[]);
  assert.equal((await send('resources/read',{uri:uri+'/../other'})).error.code,-32002);
  level = 'off';
  assert.equal((await send('resources/read',{uri:legacy})).error.code,-32002);
  assert.deepEqual((await send('resources/list')).result.resources,[]);
  assert.equal((await send('resources/read',{uri})).error.code,-32002);
  assert.ok((await send('tools/call',{name:'tb_get_resource',arguments:lookup})).result.isError);
});

test('external agent must be active and authorized even for the bundled guide', async t => {
  const agent = {id:'external:test', status:'active', mcpLevel:'off'};
  t.mock.method(ext,'authenticate',() => agent);
  t.mock.method(ext,'recordMcpCall',() => {});
  async function read() {
    const req = Readable.from([Buffer.from(JSON.stringify(msg('resources/read',{uri})))]);
    Object.assign(req,{headers:{},method:'POST'});
    const res = { writeHead(status){this.status=status;}, end(s){this.json=JSON.parse(s);} };
    await mcp.handle(req,res,{port:11430});
    return res;
  }
  assert.equal((await read()).status,403);
  agent.mcpLevel = 'read';
  assert.equal((await read()).json.result.contents[0].text,body);
  agent.status = 'disabled';
  assert.equal((await read()).status,403);
});

test('tool-only clients can read the default guide without shadowing a user skill', async t => {
  const user = { id:'s1', name:'tokenbank-skill', type:'skill', content:'user version' };
  const own = [];
  tools.setResourceManager({listSkillsForClient:()=>own, listResources:()=>own});
  t.after(()=>tools.setResourceManager(null));
  const call = async (name,args) => (await tools.callTool(name,args,{clientId:'cursor',level:'read'})).content[0].text;
  assert.match(await call('tb_list_resources',{type:'skill',query:'TokenBank'}),/#builtin:tokenbank-skill/);
  assert.doesNotMatch(await call('tb_list_resources',{type:'skill',query:'unrelated'}),/#builtin/);
  const byName = {type:'skill',name:user.name};
  assert.equal(await call('tb_get_resource',byName),body);
  for (const name of ['tokenbank-api', '#builtin:tokenbank-api']) {
    assert.equal(await call('tb_get_resource',{type:'skill', name}),body);
  }
  own.push(user);
  assert.match(await call('tb_get_resource',byName),/user version/);
  assert.equal(await call('tb_get_resource',lookup),body);
  assert.equal(own.length,1);
});

test('stdio bridge advertises resources and reads the guide from the gateway', async t => {
  const http = require('node:http');
  const {spawn} = require('node:child_process');
  const {once} = require('node:events');
  const home = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'tb-guide-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const server = http.createServer(async (req,res) => {
    const request = await mcp.readBody(req,res);
    mcp.sendJson(res,200,await mcp.rpc(request,{level:'read'}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  fs.mkdirSync(path.join(home,'.tokenbank'));
  fs.writeFileSync(path.join(home,'.tokenbank','mcp-gateway.json'),JSON.stringify({
    url:'http://127.0.0.1:'+server.address().port+'/mcp',token:'test-only',
  }));
  const child = spawn(process.execPath,[require.resolve('../tokenbank-mcp-stdio')],{
    env:{...process.env,HOME:home,USERPROFILE:home,TB_CLIENT_ID:'codex',ELECTRON_RUN_AS_NODE:'1'},
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  const done = once(child,'close');
  child.stdin.end([msg('initialize'),msg('resources/list'),msg('resources/read',{uri})]
    .map((m,id)=>JSON.stringify({...m,id})).join('\n')+'\n');
  assert.equal((await done)[0],0);
  const results = output.trim().split('\n').map(line=>JSON.parse(line)).sort((a,b)=>a.id-b.id);
  assert.ok(results[0].result.capabilities.resources);
  assert.equal(results[1].result.resources[0].uri,uri);
  assert.equal(results[2].result.contents[0].text,body);
});
