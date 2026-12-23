'use strict';
// HTTP API：地址里的 {{ 参数 }} 在调用时替换，并编码进路径。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { plainToolSchema, callPlainTool } = require('../plain-tool-call');

const scrape = {
  type: 'api',
  name: 'scrape',
  method: 'GET',
  url: 'http://example.test/api/scrape/{{ url }}',
};

test('schema 把路径变量列为必填参数', () => {
  const schema = plainToolSchema(scrape);
  assert.equal(schema.inputSchema.properties.url.type, 'string');
  assert.deepEqual(schema.inputSchema.required, ['url']);
});

test('调用时替换 {{ url }}，斜杠会编码进路径', async () => {
  const seen = [];
  const orig = global.fetch;
  global.fetch = async (url) => {
    seen.push(String(url));
    return { status: 200, text: async () => 'ok' };
  };
  try {
    const text = await callPlainTool(scrape, { url: 'https://a.test/x y' });
    assert.match(text, /^HTTP 200/);
    assert.deepEqual(seen, ['http://example.test/api/scrape/https%3A%2F%2Fa.test%2Fx%20y']);
  } finally {
    global.fetch = orig;
  }
});

test('{{url}} 无空格也能替换；缺参数时报错', async () => {
  const tool = { ...scrape, url: 'http://example.test/api/scrape/{{url}}' };
  await assert.rejects(() => callPlainTool(tool, {}), /缺少请求参数：url/);
  const orig = global.fetch;
  const seen = [];
  global.fetch = async (url) => {
    seen.push(String(url));
    return { status: 200, text: async () => 'ok' };
  };
  try {
    await callPlainTool(tool, { query: { url: 'abc' } });
    assert.deepEqual(seen, ['http://example.test/api/scrape/abc']);
  } finally {
    global.fetch = orig;
  }
});

test('路径参数不会再重复进请求体', async () => {
  const tool = {
    type: 'api',
    name: 'scrape',
    method: 'POST',
    url: 'http://example.test/api/scrape/{{ url }}',
    body: '{"url":"https://example.org","mode":"fast"}',
  };
  const orig = global.fetch;
  const bodies = [];
  const urls = [];
  global.fetch = async (url, init) => {
    urls.push(String(url));
    bodies.push(init.body);
    return { status: 200, text: async () => 'ok' };
  };
  try {
    await callPlainTool(tool, { url: 'https://a.test', mode: 'full' });
    assert.deepEqual(urls, ['http://example.test/api/scrape/https%3A%2F%2Fa.test']);
    assert.deepEqual(JSON.parse(bodies[0]), { url: 'https://example.org', mode: 'full' });
  } finally {
    global.fetch = orig;
  }
});

test('查询串、请求头和请求体里的 {{ }} 都会替换', async () => {
  const tool = {
    type: 'api',
    name: 'search',
    method: 'POST',
    url: 'http://example.test/search?q={{ q }}',
    headers: { Authorization: 'Bearer {{ token }}', 'Content-Type': 'application/json' },
    body: '{"q":"{{ q }}","note":"hello {{ name }}","payload":"{{ payload }}"}',
  };
  const schema = plainToolSchema(tool);
  assert.deepEqual(schema.inputSchema.required, ['q', 'token', 'name', 'payload']);

  const orig = global.fetch;
  const seen = [];
  global.fetch = async (url, init) => {
    seen.push({ url: String(url), headers: init.headers, body: init.body });
    return { status: 200, text: async () => 'ok' };
  };
  try {
    await callPlainTool(tool, {
      q: 'a b',
      token: 'abc',
      name: 'Ada "A"',
      payload: { n: 1 },
    });
    assert.equal(seen[0].url, 'http://example.test/search?q=a%20b');
    assert.equal(seen[0].headers.Authorization, 'Bearer abc');
    assert.deepEqual(JSON.parse(seen[0].body), {
      q: 'a b',
      note: 'hello Ada "A"',
      payload: { n: 1 },
    });
  } finally {
    global.fetch = orig;
  }
});

test('表单请求体里的 {{ }} 会替换并编码', async () => {
  const tool = {
    type: 'api',
    name: 'form',
    method: 'POST',
    url: 'http://example.test/form',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'q={{ q }}&keep=1',
  };
  const orig = global.fetch;
  const bodies = [];
  global.fetch = async (_url, init) => {
    bodies.push(init.body);
    return { status: 200, text: async () => 'ok' };
  };
  try {
    await callPlainTool(tool, { q: 'a&b' });
    assert.deepEqual(bodies, ['q=a%26b&keep=1']);
  } finally {
    global.fetch = orig;
  }
});
