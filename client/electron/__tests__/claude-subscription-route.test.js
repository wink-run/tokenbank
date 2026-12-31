'use strict';
// Claude 订阅源自己提供的模型不能被 Claude Code 的整表改写收成别的供给（例如 minimax）。
// 社区转发通常不带应用钥匙，只靠 shim；CLI 钥匙则把目录里每个 claude-* 和 '*' 写成同一条路由。
const http = require('http');
const https = require('https');
const net = require('net');
const { EventEmitter } = require('events');
const { test, mock, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { bindClaudeCliRouteToKeyScene, bindClaudeRoutesToKeyScene } = require('../../shared/route-binding');
const gateway = require('../local-gateway');

const MINIMAX = {
  steps: [{ model: 'minimax-m2.7', tier: 'p2p' }],
  scene_name: 'minimax-m2.7',
};
const CMS = ['claude-opus-4-8', 'claude-sonnet-4-5', 'claude-fable-5', 'claude-fable-5-1'];

function claudeProvider(models) {
  return {
    id: 'claude-pro',
    type: 'paid',
    source: 'subscription',
    enabled: true,
    auth_type: 'oauth',
    oauth_provider: 'claude',
    base_url: 'https://api.anthropic.com/v1',
    models,
  };
}

function resolve(model, { providers, keyScene = {}, callerKey = '', shim = MINIMAX, isApiKeyCaller = false } = {}) {
  const served = gateway.claudeSubscriptionServesModel(model, providers || []);
  return gateway.resolveBoundScene({
    origModel: model,
    callerKey,
    isApiKeyCaller,
    isClaudeClientName: /^claude-/i.test(model),
    claudeKey: CMS.includes(model) ? model : null,
    shimClaudeScene: (!served && !isApiKeyCaller && /^claude-/i.test(model)) ? shim : null,
    keyScene,
    codexGptFallback: {},
    servedByClaudeSubscription: served,
  });
}

test('启用的 Claude 订阅源列出 fable 时，无钥匙请求不再改写到 minimax', () => {
  const providers = [claudeProvider([
    { name: 'claude-fable-5', type: 'chat' },
    { name: 'claude-fable-5-1', type: 'chat' },
  ])];
  for (const model of ['claude-fable-5', 'claude-fable-5-1']) {
    assert.equal(gateway.claudeSubscriptionServesModel(model, providers), true);
    assert.equal(resolve(model, { providers }), null);
  }
});

test('OAuth 模型列表为空时按官方目录视为提供 fable，显式缩小的列表则不', () => {
  const open = [claudeProvider([])];
  assert.equal(gateway.claudeSubscriptionServesModel('claude-fable-5', open), true);
  assert.equal(resolve('claude-fable-5', { providers: open }), null);
  assert.equal(gateway.claudeSubscriptionServesModel('claude-3-5-haiku-20241022', open), false);
  const narrowed = [claudeProvider([{ name: 'claude-sonnet-4-6', type: 'chat' }])];
  assert.equal(gateway.claudeSubscriptionServesModel('claude-fable-5', narrowed), false);
  assert.equal(resolve('claude-fable-5', { providers: narrowed }).steps[0].model, 'minimax-m2.7');
});

test('关掉的 Claude 订阅源不拦截整表改写', () => {
  const providers = [claudeProvider([{ name: 'claude-fable-5', type: 'chat' }])];
  providers[0].enabled = false;
  assert.equal(gateway.claudeSubscriptionServesModel('claude-fable-5', providers), false);
  assert.equal(resolve('claude-fable-5', { providers }).steps[0].model, 'minimax-m2.7');
});

test('CLI 通配和同目标的批量别名让路；目标不同的单名规则仍生效', () => {
  const providers = [claudeProvider([
    { name: 'claude-fable-5', type: 'chat' },
    { name: 'claude-fable-5-1', type: 'chat' },
  ])];
  const keyScene = {};
  bindClaudeCliRouteToKeyScene(keyScene, 'sk-cli', 'p2p:minimax-m2.7', [], CMS);
  const hit = resolve('claude-fable-5', {
    providers, keyScene, callerKey: 'sk-cli', isApiKeyCaller: true, shim: null,
  });
  assert.equal(hit, null);

  const unknown = resolve('claude-3-5-haiku-20241022', {
    providers, keyScene, callerKey: 'sk-cli', isApiKeyCaller: true, shim: null,
  });
  assert.equal(unknown.steps[0].model, 'minimax-m2.7');

  keyScene['sk-cli']['claude-fable-5'] = {
    steps: [{ model: 'explicit-fallback' }],
    scene_name: 'explicit-fallback',
  };
  const explicit = resolve('claude-fable-5', {
    providers, keyScene, callerKey: 'sk-cli', isApiKeyCaller: true, shim: null,
  });
  assert.equal(explicit.steps[0].model, 'explicit-fallback');
});

test('Desktop 按名字分开的绑定仍改写，不因订阅源提供同名模型而丢掉', () => {
  const providers = [claudeProvider([{ name: 'claude-fable-5', type: 'chat' }])];
  const keyScene = {};
  bindClaudeRoutesToKeyScene(keyScene, 'sk-desktop', ['paid:desktop-slot'], [], ['claude-fable-5']);
  const hit = resolve('claude-fable-5', {
    providers, keyScene, callerKey: 'sk-desktop', isApiKeyCaller: true, shim: null,
  });
  assert.equal(hit.steps[0].model, 'desktop-slot');
  assert.equal(keyScene['sk-desktop']['*'], undefined);
});

test.describe('gateway does not send subscription fable to the catch-all provider', { concurrency: 1 }, () => {
  let port = 0;
  let requests = [];
  let rateLimited = false;
  const providers = [
    {
      id: 'minimax',
      type: 'paid',
      enabled: true,
      base_url: 'https://api.minimax.test/v1',
      api_format: 'openai',
      token: 'sk-mini',
      models: [{ name: 'minimax-m2.7', type: 'chat' }],
    },
    {
      id: 'anthropic-paid',
      api_format: 'openai', // legacy account stub
      type: 'paid',
      source: 'subscription',
      enabled: true,
      auth_type: 'oauth',
      oauth_provider: 'claude',
      base_url: 'https://api.anthropic.com/v1',
      token: '',
      credentials: {
        access_token: 'test-token',
        expires_at: Math.floor(Date.now() / 1000) + 86400,
      },
      models: [
        { name: 'claude-opus-5-6', type: 'chat' },
        { name: 'claude-sonnet-5-6', type: 'chat' },
        { name: 'claude-fable-5', type: 'chat' },
        { name: 'claude-fable-5-1', type: 'chat' },
      ],
    },
  ];

  function freePort() {
    return new Promise((resolve, reject) => {
      const server = net.createServer();
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const chosen = server.address().port;
        server.close(() => resolve(chosen));
      });
    });
  }

  before(async () => {
    port = await freePort();
    mock.method(https, 'request', (opts, cb) => {
      const req = new EventEmitter();
      const chunks = [];
      const rec = { url: '', body: null };
      req.write = (chunk) => { chunks.push(Buffer.from(chunk)); return true; };
      req.end = () => {
        rec.url = `https://${opts.hostname}${opts.path}`;
        try { rec.body = JSON.parse(Buffer.concat(chunks).toString() || 'null'); } catch { rec.body = null; }
        requests.push(rec);
        const res = new EventEmitter();
        res.statusCode = 200;
        res.resume = () => {};
        res.headers = { 'content-type': 'application/json' };
        process.nextTick(() => {
          if (rateLimited) {
            res.statusCode = 429;
            res.headers['retry-after'] = '67';
            cb(res);
            res.emit('data', Buffer.from(JSON.stringify({ error: { type: 'rate_limit_error', message: 'test rate limit' } })));
            res.emit('end');
            return;
          }
          cb(res);
          if (rec.body?.stream) {
            for (const event of [
              { type: 'message_start', message: { id: 'msg_stream', usage: { input_tokens: 1 } } },
              { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'probe-ok' } },
              { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
              { type: 'message_stop' },
            ]) res.emit('data', Buffer.from('data: ' + JSON.stringify(event) + '\n\n'));
            res.emit('end');
            return;
          }
          res.emit('data', Buffer.from(JSON.stringify({
            id: 'msg_test',
            type: 'message',
            role: 'assistant',
            model: rec.body && rec.body.model,
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1 },
          })));
          res.emit('end');
        });
      };
      req.destroy = () => {};
      req.setTimeout = () => {};
      return req;
    });
    gateway.setClaudeShimScene({
      steps: [{ model: 'minimax-m2.7' }],
      scene_name: 'minimax-m2.7',
    });
    gateway.setKeySceneMap({});
    gateway.setAppControls([]);
    await new Promise((resolve, reject) => {
      gateway.start(port, () => ({ providers }), null, '127.0.0.1', reject);
      const started = Date.now();
      const wait = () => {
        const probe = http.get({ host: '127.0.0.1', port, path: '/v1/models' }, (res) => {
          res.resume();
          resolve();
        });
        probe.on('error', () => {
          if (Date.now() - started > 2000) reject(new Error('gateway did not listen'));
          else setTimeout(wait, 20);
        });
      };
      wait();
    });
  });

  after(() => {
    mock.restoreAll();
    gateway.setClaudeShimScene(null);
    gateway.stop();
  });

  function post(model, { hop = true, stream = false, messages = [{ role: 'user', content: 'ping' }] } = {}) {
    const data = Buffer.from(JSON.stringify({
      model,
      ...(stream ? { stream, max_tokens: 12 } : {}),
      messages,
    }));
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': data.length,
          ...(hop ? { 'x-p2p-hop': '1' } : {}),
        },
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({
          status: res.statusCode,
          raw: Buffer.concat(chunks).toString(),
        }));
      });
      req.on('error', reject);
      req.end(data);
    });
  }

  test('pinned Claude probes convert stale OpenAI format to native Messages and translate SSE', async () => {
    for (const model of ['claude-opus-5-6', 'claude-sonnet-5-6']) {
      requests = [];
      const res = await post('paid:anthropic-paid:' + model, {
        hop: false, stream: true, messages: [{ role: 'user', content: 'hi' }],
      });
      assert.equal(res.status, 200, res.raw);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].url, 'https://api.anthropic.com/v1/messages');
      assert.equal(requests[0].body.model, model);
      assert.equal(requests[0].body.max_tokens, 12);
      assert.equal(requests[0].body.stream_options, undefined);
      assert.match(res.raw, /chat.completion.chunk/);
      assert.match(res.raw, /probe-ok/);
    }
  });

  test('Claude rejects preserve the upstream reason and Retry-After for both chat modes', async t => {
    const cooldown = require('../gateway-cooldown');
    const note = t.mock.method(cooldown, 'noteFailure', () => null);
    rateLimited = true;
    t.after(() => { rateLimited = false; });
    for (const stream of [true, false]) {
      const res = await post('paid:anthropic-paid:claude-sonnet-5-6', { hop: false, stream });
      assert.equal(res.status, 429);
      const [id, err] = note.mock.calls.at(-1).arguments;
      assert.equal(id, 'anthropic-paid');
      assert.equal(err.headers['retry-after'], '67');
      assert.match(err.message, /test rate limit/);
    }
    assert.equal(note.mock.calls.length, 2);
  });

  test('third-party and API-key providers retain an explicit OpenAI format', () => {
    const legacy = providers[1];
    assert.equal(gateway.providerApiFormat({ ...legacy, base_url: 'https://api.anthropic.com.example.org/v1' }), 'openai');
    assert.equal(gateway.providerApiFormat({ api_format: 'openai', base_url: legacy.base_url }), 'openai');
  });

  test('chat completions prefill reaches Claude as a single continuation request', async () => {
    requests = [];
    const messages = [{ role: 'user', content: 'ping' }, { role: 'assistant', content: 'prefix' }];
    const res = await post('claude-fable-5', { messages });
    assert.equal(res.status, 200, res.raw);
    assert.equal(requests.length, 1);
    const sent = requests[0].body;
    assert.equal(sent.model, 'claude-fable-5');
    assert.equal(sent.messages.at(-1).role, 'user');
    assert.match(JSON.stringify(sent.messages.at(-2)), /prefix/);
    assert.match(JSON.stringify(sent.messages.at(-1)), /continuation/);
  });

  test('社区转发 claude-fable-5 打到 Claude 订阅源，而不是 minimax', async () => {
    requests = [];
    const res = await post('claude-fable-5');
    assert.equal(res.status, 200, res.raw);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].body.model, 'claude-fable-5');
    assert.match(requests[0].url, /api\.anthropic\.com/);
  });

  test('社区转发：要什么就用出租者分享的那个模型，不套出租者本机 Claude Code 的兜底改写', async () => {
    requests = [];
    const res = await post('claude-fable-5-1');
    assert.equal(res.status, 200, res.raw);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].body.model, 'claude-fable-5-1');
    assert.match(requests[0].url, /api\.anthropic\.com/);
    requests = [];
    const mini = await post('minimax-m2.7');
    assert.equal(mini.status, 200, mini.raw);
    assert.equal(requests[0].body.model, 'minimax-m2.7');
    assert.match(requests[0].url, /api\.minimax\.test/);
  });

  test('本机应用的请求：选什么走什么，订阅里有同名模型也按选的走', async () => {
    requests = [];
    const res = await post('claude-fable-5', { hop: false });
    assert.equal(res.status, 200, res.raw);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].body.model, 'minimax-m2.7');
    assert.match(requests[0].url, /api\.minimax\.test/);
  });
});
