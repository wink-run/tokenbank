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
const body = fs.readFileSync(path.join(__dirname, '../skills/tokenbank-skill/SKILL.md'), 'utf8');
const msg = (method, params = {}) => ({ jsonrpc: '2.0', id: 1, method, params });

test('app MCP lists tokenbank-skill like other skills', async t => {
  let level = 'read';
  t.mock.method(access, 'appLevel', () => level);
  const skill = { id: 's-tb', type: 'skill', name: 'tokenbank-skill', description: 'TokenBank', content: body };
  tools.setResourceManager({
    listSkillsForClient: () => [skill],
    listResources: () => [skill],
    getResource: () => null,
  });
  t.after(() => tools.setResourceManager(null));
  const send = (op, params) => gateway.handleMcpMessage(msg(op, params), 'codex');
  const init = (await send('initialize')).result;
  assert.doesNotMatch(init.instructions, /#builtin:tokenbank-skill/);
  // 不再单独挂 MCP 资源，读取和其他技能一样走工具
  assert.deepEqual((await send('resources/list')).result.resources, []);
  assert.equal((await send('resources/read', { uri: 'tokenbank://skills/tokenbank-skill/SKILL.md' })).error.code, -32002);
  const listed = (await send('tools/call', { name: 'tb_list_resources', arguments: { type: 'skill', query: 'tokenbank-skill' } })).result.content[0].text;
  assert.match(listed, /tokenbank-skill/);
  assert.doesNotMatch(listed, /#builtin:/);
  const got = (await send('tools/call', { name: 'tb_get_resource', arguments: { type: 'skill', name: 'tokenbank-skill' } })).result.content[0].text;
  assert.match(got, /name: tokenbank-skill/);
  level = 'off';
  assert.ok((await send('tools/call', { name: 'tb_get_resource', arguments: { type: 'skill', name: 'tokenbank-skill' } })).result.isError);
});

test('external agent must be active and authorized to read skills', async t => {
  const agent = { id: 'external:test', status: 'active', mcpLevel: 'off' };
  t.mock.method(ext, 'authenticate', () => agent);
  t.mock.method(ext, 'recordMcpCall', () => {});
  const skill = { id: 's-tb', type: 'skill', name: 'tokenbank-skill', content: body };
  tools.setResourceManager({
    listSkillsForClient: () => [skill],
    listResources: () => [skill],
    getResource: () => null,
  });
  t.after(() => tools.setResourceManager(null));
  async function call() {
    const req = Readable.from([Buffer.from(JSON.stringify(msg('tools/call', { name: 'tb_get_resource', arguments: { type: 'skill', name: 'tokenbank-skill' } })))]);
    Object.assign(req, { headers: {}, method: 'POST' });
    const res = { writeHead(status) { this.status = status; }, end(s) { this.json = JSON.parse(s); } };
    await mcp.handle(req, res, { port: 11430 });
    return res;
  }
  assert.equal((await call()).status, 403);
  agent.mcpLevel = 'read';
  assert.match((await call()).json.result.content[0].text, /name: tokenbank-skill/);
  agent.status = 'disabled';
  assert.equal((await call()).status, 403);
});

test('a user skill named tokenbank-skill is returned as that skill', async t => {
  const user = { id: 's1', name: 'tokenbank-skill', type: 'skill', content: 'user version' };
  tools.setResourceManager({ listSkillsForClient: () => [user], listResources: () => [user], getResource: () => null });
  t.after(() => tools.setResourceManager(null));
  const call = async (name, args) => (await tools.callTool(name, args, { clientId: 'cursor', level: 'read' })).content[0].text;
  assert.match(await call('tb_get_resource', { type: 'skill', name: 'tokenbank-skill' }), /user version/);
  assert.match(await call('tb_get_resource', { type: 'skill', name: 'tokenbank-api' }), /找不到/);
});

test('stdio bridge does not advertise a separate builtin skill resource', async t => {
  const http = require('node:http');
  const { spawn } = require('node:child_process');
  const { once } = require('node:events');
  const home = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'tb-guide-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const server = http.createServer(async (req, res) => {
    const request = await mcp.readBody(req, res);
    mcp.sendJson(res, 200, await mcp.rpc(request, { level: 'read' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  fs.mkdirSync(path.join(home, '.tokenbank'));
  fs.writeFileSync(path.join(home, '.tokenbank', 'mcp-gateway.json'), JSON.stringify({
    url: 'http://127.0.0.1:' + server.address().port + '/mcp', token: 'test-only',
  }));
  const child = spawn(process.execPath, [require.resolve('../tokenbank-mcp-stdio')], {
    env: { ...process.env, HOME: home, USERPROFILE: home, TB_CLIENT_ID: 'codex', ELECTRON_RUN_AS_NODE: '1' },
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  const done = once(child, 'close');
  child.stdin.end([msg('initialize'), msg('resources/list'), msg('resources/read', { uri: 'tokenbank://skills/tokenbank-skill/SKILL.md' })]
    .map((m, id) => JSON.stringify({ ...m, id })).join('\n') + '\n');
  assert.equal((await done)[0], 0);
  const results = output.trim().split('\n').map(line => JSON.parse(line)).sort((a, b) => a.id - b.id);
  assert.deepEqual(results[1].result.resources, []);
  assert.equal(results[2].error.code, -32002);
});
