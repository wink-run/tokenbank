'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const oauth = require('../oauth');
const stats = require('../local-stats');

test('OAuth prefill conversion preserves prefix and original fallback request', () => {
  for (const model of ['claude-sonnet-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-fable-5', 'claude-fable-5-1']) {
    for (const content of ['{"key":', [{ type: 'text', text: 'prefix' }], '  ', []]) {
      const body = { model, messages: [{ role: 'user', content: 'test' }, { role: 'assistant', content }] };
      const copy = structuredClone(body);
      const out = oauth.applyAuth('claude', { body, credentials: { access_token: 'mock' } }).body;
      assert.deepEqual(body, copy);
      assert.equal(out.messages.at(-1).role, 'user');
      if (typeof content === 'string' ? content.trim() : content.length) {
        assert.deepEqual(out.messages.slice(0, 2), body.messages);
        assert.match(out.messages.at(-1).content, /continuation/);
      } else assert.deepEqual(out.messages, body.messages.slice(0, 1));
    }
  }
});

test('tool calls, signed history and legacy models are not converted', () => {
  for (const [model, content] of [
    ['claude-sonnet-5', [{ type: 'tool_use', id: 'abc' }]],
    ['claude-fable-5', [{ type: 'thinking', signature: 'sig' }, { type: 'text', text: 'x' }]],
    ['claude-haiku-4-5', 'prefix'],
  ]) {
    const body = { model, messages: [{ role: 'user', content: 'test' }, { role: 'assistant', content }] };
    const out = oauth.applyAuth('claude', { body, credentials: { access_token: 'mock' } }).body;
    assert.deepEqual(out.messages, body.messages);
  }
});

test('invalid_grant during refresh produces a sanitized authentication error', async t => {
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(400).end(JSON.stringify({ error: 'invalid_grant', error_description: 'private details' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const cfg = oauth.PROVIDERS.claude;
  const saved = cfg.tokenUrl;
  t.after(() => { cfg.tokenUrl = saved; server.close(); });
  cfg.tokenUrl = 'http://127.0.0.1:' + server.address().port;
  await assert.rejects(oauth.refresh('claude', { refresh_token: 'mock' }), err =>
    err.status === 401 && /invalid_grant/.test(err.message) && !err.message.includes('private details'));
});

test('health ignores malformed requests and clears only recovered account errors', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-health-'));
  t.after(() => { stats.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const db = stats.init(dir);
  const add = db.prepare("INSERT INTO requests(ts,model,provider_id,status_code,error,latency_ms,data_source) VALUES (?,?,?,?,?,120,'proxy')");
  const read = () => stats.queryModelProviderLatency(100);
  add.run(101, 'old', 'a', 502, 'token endpoint HTTP 400: invalid_grant');
  add.run(101, 'old', 'b', 401, 'OAuth invalid_grant');
  add.run(101, 'down', 'a', 502, 'bad gateway');
  assert.equal(read().old.a.last_failure_kind, 'reauth');
  add.run(102, 'sonnet', 'a', 200, null);
  db.exec("UPDATE requests SET first_token_ms = 120, data_source = 'session-claude' WHERE model = 'sonnet'");
  db.exec("INSERT INTO requests(ts,model,provider_id,status_code,data_source) VALUES (103,'direct','b',200,'session-claude')");
  add.run(103, 'sonnet', 'a', 400, 'This model does not support assistant message prefill.');
  add.run(103, 'fable', 'a', 400, 'assistant message prefill');
  add.run(103, 'missing', 'a', 400, 'model not supported');
  add.run(103, 'rate', 'a', 429, 'rate limit');
  add.run(104, 'tie', 'a', 502, 'invalid_grant');
  add.run(104, 'haiku', 'a', 200, null);
  add.run(104, 'later', 'a', 401, 'invalid_grant');
  const rows = read();
  assert.equal(rows.direct, undefined);
  assert.equal(rows.sonnet.a.calls, 1);
  assert.equal(rows.old.a, undefined);
  assert.equal(rows.old.b.last_status_code, 401);
  assert.equal(rows.old.b.last_failure_kind, 'reauth');
  assert.equal(rows.sonnet.a.last_ttft_ms, 120);
  assert.equal(rows.sonnet.a.last_status_code, 200);
  assert.equal(rows.fable, undefined);
  assert.equal(rows.missing.a.last_status_code, 400);
  assert.equal(rows.down.a.last_status_code, 502);
  assert.equal(rows.rate.a.last_status_code, 429);
  assert.equal(rows.tie, undefined);
  assert.equal(rows.later.a.last_failure_kind, 'reauth');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM requests').get().n, 12);
});

test('gateway uses the installed Claude version and preserves an explicit client version', async t => {
  const tools = require('../detect-tools');
  const detect = t.mock.method(tools, 'detectClaude', async () => ({ version: '2.1.337' }));
  const credentials = { access_token: 'mock', expires_at: Date.now() / 1000 + 3600 };
  const provider = { credentials, auth_type: 'oauth', oauth_provider: 'claude' };
  const ready = await oauth.prepare(provider);
  await oauth.prepare(provider);
  assert.equal(detect.mock.calls.length, 1);
  const apply = headers => ready._oauth.applyAuth({ headers, credentials, body: { model: 'claude-opus-5-6', messages: [] } });
  assert.equal(apply({}).headers['User-Agent'], 'claude-cli/2.1.337 (external, cli)');
  assert.ok(apply({}).body.system[0].text.includes('cc_version=2.1.337.'));
  assert.ok(apply({ 'User-Agent': 'claude-cli/2.1.280' }).body.system[0].text.includes('cc_version=2.1.280.'));
});

test('bulk probes pause only the affected Claude account and reset on the next run', async () => {
  const { createProbeLimit } = await import('../../src/lib/probe-limit.mjs');
  const { parseRoute } = require('../../shared/route-binding');
  const a = parseRoute('paid:acct-a:claude-sonnet-5-6');
  const b = parseRoute('paid:acct-b:claude-sonnet-5-6');
  const next = parseRoute('paid:acct-a:claude-opus-5-6');
  const limit = createProbeLimit();
  for (const status of [429, 200, 429]) limit.record(a, status);
  assert.equal(limit.paused(next), false);
  limit.record(next, 429);
  assert.equal(limit.paused(a), true);
  assert.equal(limit.paused(b), false);
  assert.equal(limit.paused({ ...a, model: 'other' }), false);
  assert.equal(createProbeLimit().paused(a), false);
});

test('personal models expose new Claude versions independently of stale catalogs and fallback chains', async () => {
  const { resolveModelsForModelView, showModelCard, claudeDisplayRank, currentClaudeNames } =
    await import('../../src/lib/personalAvailableModels.js');
  const { prefixModelRoutes } = await import('../../src/lib/model-prefix-routes.js');
  const account = { id: 'acct-1', source_id: 'claude', models: ['claude-opus-5', 'claude-sonnet-5', 'claude-fable-5'] };
  const resolve = s => resolveModelsForModelView({ ...s, kind: 'sub' }, [], [], [s], {}, {});
  const models = resolve(account);
  const { hidden } = prefixModelRoutes(models);
  const shown = models.filter(name => showModelCard(name, hidden, hidden));
  assert.deepEqual(shown.sort((a, b) => claudeDisplayRank(a) - claudeDisplayRank(b)).slice(0, 4), currentClaudeNames);
  assert.ok(shown.includes('claude-sonnet-5-6'));
  assert.ok(shown.includes('claude-opus-5-6'));
  assert.ok(shown.includes('claude-fable-5-2'));
  assert.ok(!resolve({ ...account, excluded_models: ['claude-sonnet-5-6'] }).includes('claude-sonnet-5-6'));
  assert.deepEqual(resolve({ ...account, source_id: 'unrelated' }), account.models);
  const dated = 'claude-haiku-4-5-20251001';
  assert.equal(showModelCard(dated, new Set([dated]), new Set()), false);
  const paid = { id: 'p', provider_id: 'anthropic-paid', excluded_models: ['claude-opus-5-6'] };
  const names = resolveModelsForModelView({ kind: 'payg', id: 'p' }, [], [paid], [], {}, {});
  assert.ok(names.includes('claude-sonnet-5-6'));
  assert.ok(!names.includes('claude-opus-5-6'));
});
