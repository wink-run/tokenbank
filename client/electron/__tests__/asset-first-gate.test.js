'use strict';
// 资产优先门禁：没查 Token Bank 就用了其他工具，算遗漏；查过或纯对话不算。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const gate = require('../asset-first-gate');

test('查过资产或只说话，不算遗漏', () => {
  assert.equal(gate.missedAssetLookup([]), false);
  assert.equal(gate.missedAssetLookup([
    { step_type: 'output', content: '你好' },
  ]), false);
  assert.equal(gate.missedAssetLookup([
    { step_type: 'tool_call', tool_name: 'mcp__tokenbank__tb_list_resources', content: '{}' },
    { step_type: 'tool_call', tool_name: 'Bash', content: 'curl example' },
  ]), false);
  assert.equal(gate.missedAssetLookup([
    { stepType: 'tool_call', tool_name: 'tb_call_mcp', content: '{}' },
  ]), false);
});

test('没查资产就跑命令或其他 MCP，算遗漏', () => {
  assert.equal(gate.missedAssetLookup([
    { step_type: 'tool_call', tool_name: 'Bash', content: 'curl https://example.com' },
  ]), true);
  assert.equal(gate.missedAssetLookup([
    { step_type: 'tool_call', tool_name: 'mcp__browser__open', content: '{}' },
  ]), true);
  assert.equal(gate.isLookupStep({
    step_type: 'tool_call',
    tool_name: 'Read',
    content: '/Users/me/.agents/skills/tokenbank-skill/SKILL.md',
  }), true);
});

test('重做说明要求先查再实际使用', () => {
  assert.match(gate.retryPrompt(), /tb_list_resources/);
  assert.match(gate.retryPrompt(), /tb_search_memory/);
  assert.match(gate.retryPrompt(), /实际使用/);
});
