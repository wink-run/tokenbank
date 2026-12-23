// Token Bank 启动的智能体任务：先查资产，再动手。
// 提示词只能降低遗漏；这里在本轮结束后核对步骤，没查就用了其他工具则要求重做一次。
'use strict';

const LOOKUP_RE = /(?:^|__)tb_(?:list_resources|capabilities|search_memory|get_resource|call_mcp)$/;
const TB_TOOL_RE = /(?:^|__)tb_[a-z0-9_]+$/;
const MAX_LIST_CHARS = 3500;

function toolName(step) {
  return String(step?.tool_name || step?.toolName || '').trim();
}

function stepType(step) {
  return String(step?.step_type || step?.stepType || '');
}

/** 这一步是在查 Token Bank 资产或记忆 */
function isLookupStep(step) {
  if (stepType(step) !== 'tool_call') return false;
  const name = toolName(step);
  if (LOOKUP_RE.test(name)) return true;
  const blob = `${name}\n${step?.content || ''}`;
  return /tokenbank-skill/.test(blob) && /SKILL\.md|tb_get_resource/.test(blob);
}

/** 这一步在用 Token Bank 以外的工具干活 */
function isWorkStep(step) {
  if (stepType(step) !== 'tool_call') return false;
  if (isLookupStep(step)) return false;
  return !TB_TOOL_RE.test(toolName(step));
}

/**
 * 本轮用了其他工具，却从未查询资产。
 * 没有工具调用的纯对话不算遗漏。
 */
function missedAssetLookup(steps) {
  const list = Array.isArray(steps) ? steps : [];
  if (list.some(isLookupStep)) return false;
  return list.some(isWorkStep);
}

function clientIdForAgent(agentId, runtimeId) {
  try {
    if (require('./guardian/chat').isGuardianAgent(agentId)) {
      return require('./tokenbank-tools').GUARDIAN_CLIENT_ID;
    }
  } catch { /* 管家模块不可用时按运行时应用算 */ }
  return String(runtimeId || agentId || '').trim();
}

/** 这个应用当前能不能调 Token Bank 工具 */
function canQueryAssets(clientId) {
  const id = String(clientId || '').trim();
  if (!id) return false;
  try {
    if (require('./mcp-access').appLevel(id) === 'off') return false;
  } catch { /* 读不到权限时仍允许检查 */ }
  if (id === 'guardian-chat') return true;
  try {
    const server = require('./mcp-manager').getServer('tokenbank');
    const clients = server?.sync_clients;
    // 用户明确撤下全部应用时，不再拦
    if (Array.isArray(clients) && clients.length === 0) return false;
    if (Array.isArray(clients) && clients.length && !clients.includes(id)) return false;
  } catch { /* 还没纳管时按默认可查 */ }
  return true;
}

function clip(text, max) {
  const s = String(text || '').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n…`;
}

/** 启动前由 Token Bank 代查一遍，把名单放进提示，避免模型没看见资产 */
async function briefForPrompt(clientId, prompt) {
  if (!canQueryAssets(clientId)) return '';
  const tools = require('./tokenbank-tools');
  const level = (() => {
    try { return require('./mcp-access').appLevel(clientId); } catch { return 'full'; }
  })();
  const ctx = {
    clientId,
    level,
    guardian: clientId === tools.GUARDIAN_CLIENT_ID,
  };
  let assets = '';
  let memories = '';
  try {
    const listed = await tools.callTool('tb_list_resources', { type: 'all' }, ctx);
    assets = listed?.content?.[0]?.text || '';
  } catch (e) {
    assets = `资产查询失败：${e.message}`;
  }
  try {
    const query = String(prompt || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const found = await tools.callTool('tb_search_memory', { query, limit: 5 }, ctx);
    memories = found?.content?.[0]?.text || '';
  } catch { /* 没有记忆权限就不附 */ }

  return [
    '【Token Bank 资产】完成任务时优先使用用户放在 Token Bank 里的资产，记忆也是资产。',
    '下面是本轮查询结果。名单只有简介，要用时先 tb_get_resource 取详情；MCP、HTTP API、命令用 tb_call_mcp 实际调用。',
    '只有确认没有适用资产，或调用失败时，才使用其他工具。不要未查询就假定没有相关能力。',
    assets ? `资产：\n${clip(assets, MAX_LIST_CHARS)}` : '',
    memories ? `记忆：\n${clip(memories, 1200)}` : '',
  ].filter(Boolean).join('\n');
}

function retryPrompt() {
  return [
    '上一轮没有先查询 Token Bank 资产就使用了其他工具。',
    '先调用 tb_list_resources 和 tb_search_memory，命中后 tb_get_resource 取详情并实际使用。',
    '只有确认没有适用资产，或调用失败时，才使用其他工具。',
    '然后完成用户原来的任务，并在最终回复里简述用了哪些资产；若回退，说明原因。',
  ].join('');
}

module.exports = {
  isLookupStep,
  isWorkStep,
  missedAssetLookup,
  clientIdForAgent,
  canQueryAssets,
  briefForPrompt,
  retryPrompt,
};
