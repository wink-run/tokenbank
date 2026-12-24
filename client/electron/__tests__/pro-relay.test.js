'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const relay = require('../../shared/pro-relay');
const remote = require('../remote-access')._internal;
const { parseAgentRoute } = require('../agent-http');
const links = require('../file-links');
const endpoint = 'a'.repeat(32);

function request(input) {
  return new Promise((resolve, reject) => {
    const messages = [];
    const timer = setTimeout(() => reject(new Error('timeout')), 2000);
    const ws = { readyState: 1, send(s, cb) {
      const msg = JSON.parse(s);
      messages.push(msg);
      cb?.();
      if (msg.end || msg.error) {
        clearTimeout(timer);
        resolve(messages);
      }
    } };
    relay.dispatch(ws, { id: String(Math.random()), method: 'GET', body: '', headers: {}, ...input }, 'https://example.org');
  });
}

test('remote management cannot use local loopback privileges', async () => {
  relay.register('mobile', remote.createHandler({ readLocalConfig: () => ({}) }));
  const [head] = await request({ url: '/api/gateway/status' });
  assert.equal(head.status, 403);
  relay.register('mobile', null);
  assert.ok((await request({ url: '/api/gateway/status' }))[0].error);
});

test('mobile bridge forwards same-account calls and validates channels', async () => {
  const token = 'a.' + Buffer.from('{"sub":"7"}').toString('base64url') + '.b';
  relay.register('mobile', remote.createHandler({ readLocalConfig: () => ({ user_session: { jwt: token } }) }));
  remote.handlers.set('agent:test', (_event, a) => a);
  const input = { method: 'POST', url: '/api/bridge/invoke',
    headers: { authorization: 'Bearer ' + token, 'x-tokenbank-bridge': '1' },
    body: Buffer.from('{"channel":"agent:test","args":["ok"]}').toString('base64') };
  const [head, chunk] = await request(input);
  assert.equal(head.status, 200);
  assert.equal(JSON.parse(Buffer.from(chunk.data, 'base64')).result, 'ok');
  assert.equal((await request({ ...input, headers: {} }))[0].status, 401);
  remote.handlers.delete('agent:test');
  relay.register('mobile', null);
});

test('agent relay preserves streaming, API key and signed file origin, isolates management', async () => {
  relay.register('agent', (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer original');
    assert.equal(parseAgentRoute(req.method, req.url).op, 'create');
    assert.equal(links.requestOrigin(req), 'https://example.org/relay/' + endpoint);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: hello\n\n');
    res.end('data: done\n\n');
  });
  const messages = await request({ url: '/v1/agent/responses', endpoint, method: 'POST', headers: { authorization: 'Bearer original' } });
  assert.equal(messages.length, 4);
  assert.equal(Buffer.from(messages[1].data, 'base64').toString(), 'data: hello\n\n');
  for (const url of ['/api/rpc','/v1/chat/completions','/v1/agent/external/skill']) {
    assert.ok((await request({ url, endpoint }))[0].error);
  }
  relay.register('agent', null);
});
