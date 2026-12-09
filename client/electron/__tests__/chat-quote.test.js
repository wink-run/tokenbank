const { test } = require('node:test');
const assert = require('node:assert/strict');

test('quoteSnippet strips markdown, html and code, and trims long text', async () => {
  const { quoteSnippet } = await import('../../src/lib/chat-quote.js');
  assert.equal(quoteSnippet('## 标题\n**第二点**：先拆[图层](https://a.b)\n```js\ncode()\n```'), '标题 第二点：先拆图层');
  assert.equal(quoteSnippet('看 <video src="x.mp4"></video> 这里 ![图](a.png)'), '看 这里');
  const long = quoteSnippet('字'.repeat(500));
  assert.equal(long.length, 301);
  assert.ok(long.endsWith('…'));
  assert.equal(quoteSnippet(''), '');
});

test('withQuote puts a markdown quote block before the message', async () => {
  const { withQuote } = await import('../../src/lib/chat-quote.js');
  assert.equal(withQuote('展开说说', '第二点\n先拆图层'), '> 第二点\n> 先拆图层\n\n展开说说');
  assert.equal(withQuote('只有正文', ''), '只有正文');
});

test('quoteSnippet keeps underscores in paths and drops list markers', async () => {
  const { quoteSnippet } = await import('../../src/lib/chat-quote.js');
  assert.equal(quoteSnippet('- **PNG:** `/data/mesh_dev/a_b.png`\n> 引用'), 'PNG: /data/mesh_dev/a_b.png 引用');
});
