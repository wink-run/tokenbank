'use strict';
// 一句话生成智能体：候选多到要截断时，先按语义排序；没有向量模型或出错时退回字面排序。
const test = require('node:test');
const assert = require('node:assert/strict');

const skill = (name, description) => ({ name, display_name: name, description });

// 90 个无关的 + 1 个相关但字面上不沾边的，排在最后
const noise = Array.from({ length: 90 }, (_, i) => skill(`noise-${i}`, `无关技能 ${i}`));
const target = skill('xlsx-tools', 'spreadsheet read write');
const skills = [...noise, target];

function stubWindow(handler) {
  const calls = [];
  global.window = {
    electronAPI: {
      llm: {
        fetch: async (url, opts) => {
          calls.push({ url, body: opts.body ? JSON.parse(opts.body) : null });
          return handler(url, opts);
        },
      },
      gateway: { getBase: async () => 'http://127.0.0.1:11430' },
    },
  };
  return calls;
}

function chatReply(body) {
  const prompt = body.messages[0].content;
  const local = JSON.parse(prompt.match(/本机 skills（只能从 name 中选）：(.*)/)[1]);
  return {
    status: 200,
    body: JSON.stringify({ choices: [{ message: { content: JSON.stringify({
      name: 'excel-helper', display_name: '表格助手', description: 'd',
      soul: '你是表格助手。'.repeat(10),
      skills: local.some((c) => c.name === 'xlsx-tools') ? ['xlsx-tools'] : [],
    }) } }] }),
  };
}

test('有向量模型：相关技能排进候选，即使字面不沾边', async () => {
  const mod = await import('../../src/lib/assistant-nl-create.js');
  mod.setEmbeddingModelPicker(async () => 'bge-m3');
  const calls = stubWindow((url, opts) => {
    const body = JSON.parse(opts.body);
    if (url.endsWith('/v1/embeddings')) {
      const data = body.input.map((t, index) => ({
        index,
        embedding: /excel|表格|spreadsheet/i.test(t) ? [1, 0] : [0, 1],
      }));
      return { status: 200, body: JSON.stringify({ data }) };
    }
    return chatReply(body);
  });
  const out = await mod.generateAssistantFromNl('帮我处理 Excel 表格', skills);
  assert.deepEqual(out.skills, ['xlsx-tools']);
  assert.equal(calls.filter((c) => c.url.endsWith('/v1/embeddings')).length, 1);
  assert.equal(calls.find((c) => c.url.endsWith('/v1/embeddings')).body.model, 'bge-m3');
});

test('没有向量模型：退回字面排序，照样生成', async () => {
  const mod = await import('../../src/lib/assistant-nl-create.js');
  mod.setEmbeddingModelPicker(async () => '');
  const calls = stubWindow((url, opts) => chatReply(JSON.parse(opts.body)));
  const out = await mod.generateAssistantFromNl('帮我处理 Excel 表格', skills);
  assert.equal(out.display_name, '表格助手');
  assert.equal(calls.some((c) => c.url.endsWith('/v1/embeddings')), false);
});

test('向量接口出错：不影响生成', async () => {
  const mod = await import('../../src/lib/assistant-nl-create.js');
  mod.setEmbeddingModelPicker(async () => 'text-embedding-3-small');
  stubWindow((url, opts) => (url.endsWith('/v1/embeddings')
    ? { status: 500, body: 'boom' }
    : chatReply(JSON.parse(opts.body))));
  const out = await mod.generateAssistantFromNl('帮我处理 Excel 表格', skills);
  assert.equal(out.display_name, '表格助手');
});

test('候选没超上限：不调向量接口', async () => {
  const mod = await import('../../src/lib/assistant-nl-create.js');
  mod.setEmbeddingModelPicker(async () => 'bge-m3');
  const calls = stubWindow((url, opts) => chatReply(JSON.parse(opts.body)));
  await mod.generateAssistantFromNl('帮我处理 Excel 表格', skills.slice(-10));
  assert.equal(calls.some((c) => c.url.endsWith('/v1/embeddings')), false);
});
