/**
 * Inline Node.js agent — runs directly in the Electron main process.
 * Connects to the proxy server via WebSocket, forwards requests to the local LLM.
 */

const WebSocket = require('ws');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { ensureDeviceId } = require('../shared/device-id');
const { isDefinitiveWorkerClose } = require('../shared/contribute-autostart');

const CONFIG_PATH = path.join(os.homedir(), '.llm-agent', 'config.json');
const { normalizeAgentForwardCfg } = require('../shared/agent-forward-url');
const {
  normalizeContributeAssistants,
  buildAgentCards,
  buildAppCards,
  assertAssistantContributed,
  validateAssistantEligible,
  isContributedAppId,
  contributedAppRuntime,
  RENTABLE_APPS,
} = require('./contribute-assistants');
const {
  resolveConsumerKey,
  contributeSessionKey,
  resolveSessionDirKey,
  ensureContributeWorkspace,
  harvestWorkspace,
  snapshotWorkspace,
} = require('./contribute-session');
const { missingNote } = require('./task-outputs');

// 云端任务号 → 本机执行器任务，供中途暂停时杀掉 CLI
const liveAgentTasks = new Map();
const cancelledCloudTasks = new Set();
// 正在为雇佣方执行的任务，贡献页用来展示。只留展示字段，不放正文
const liveContributeTasks = new Map();

// 贡献者 worker 回传上游错误时，把上游的限流/配额重置时刻从响应头(Retry-After / *-ratelimit-*-reset)
// 解析出来、规范成 " (reset at <ISO+00:00>)" 追加到错误文本——这些头在 p2p 多跳中会丢，但错误文本
// 会原样透传回消费端（dispatch.py last_error=str(data)），消费端 gateway-cooldown.parseResetMs 即可捡到，
// 让「钉选具体 worker」也能精确冷却到重置点（否则只能落到退避档）。
function resetSuffixFromHeaders(headers, now = Date.now()) {
  try {
    const { parseResetFromHeaders } = require('./gateway-cooldown');
    const ms = parseResetFromHeaders(headers, now);
    if (ms) return ` (reset at ${new Date(ms).toISOString().replace(/\.\d{3}Z$/, '+00:00')})`;
  } catch { /* 解析失败/模块不可用 → 不追加 */ }
  return '';
}

let ws = null;
let running = false;
let _onLog = null;
let _onStatus = null;
let _onTasks = null;
let _onAuthRejected = null;
let _authCloseHandled = false;

/** 云端任务里能认出雇佣者的名字。编号不够，通知里要写这个人是谁。 */
function hirerName(msg) {
  const keys = ['hirer_name', 'consumer_nickname', 'consumer_name', 'user_nickname', 'nickname', 'user_name', 'author', 'from_name', 'sender_name'];
  for (const key of keys) {
    const value = String(msg?.[key] || '').trim();
    if (value) return value;
  }
  const user = msg?.user || msg?.consumer || msg?.sender;
  if (user && typeof user === 'object') {
    const value = String(user.nickname || user.name || user.email || '').trim();
    if (value) return value;
  }
  return '';
}

/** 出租任务在贡献页上显示的名字：本机应用用 CLI 名，智能体用资源名。 */
function contributeTaskName(assistantId) {
  const runtime = contributedAppRuntime(assistantId);
  if (runtime) return RENTABLE_APPS[runtime] || runtime;
  try {
    const resourceManager = require('./resource-manager');
    if (typeof resourceManager.init === 'function') resourceManager.init();
    const list = resourceManager.listResources?.({ type: 'assistant' }) || [];
    const hit = list.find((r) => r && r.id === assistantId);
    if (hit) return String(hit.display_name || hit.name || assistantId);
  } catch { /* 名字解析失败就用 id */ }
  return String(assistantId || '');
}

function contributeTaskRuntime(assistantId) {
  const runtime = contributedAppRuntime(assistantId);
  if (runtime) return runtime;
  try {
    const resourceManager = require('./resource-manager');
    if (typeof resourceManager.init === 'function') resourceManager.init();
    const { parseAssistantConfig, resolveAssistantRuntimeAgent } = require('./resource-assistant');
    const list = resourceManager.listResources?.({ type: 'assistant' }) || [];
    const hit = list.find((r) => r && r.id === assistantId);
    if (!hit) return '';
    const config = parseAssistantConfig(hit.content) || {};
    return String(resolveAssistantRuntimeAgent(config, hit.projections || []) || '').trim();
  } catch { /* 运行时解析失败就先不给 Trace */ }
  return '';
}

function listContributeTasks() {
  return [...liveContributeTasks.values()].map((task) => ({ ...task }));
}

/** 正在跑的本地任务上已经记下的 CLI 会话号。 */
function sessionIdForRunningTask(localId) {
  if (!localId) return '';
  try {
    const executor = require('./agent-executor');
    return String(executor.runningTasks?.get(localId)?.cli_session_id || '').trim();
  } catch { return ''; }
}

/** Claude 把工作目录编成 ~/.claude/projects 下的一层目录名。点号也会变成横线。 */
function claudeProjectDir(workingDir) {
  const abs = path.resolve(workingDir);
  const slug = abs.replace(/[^a-zA-Z0-9]/g, '-');
  return path.join(os.homedir(), '.claude', 'projects', slug);
}

/** 目录里最新的一份会话文件，文件名即 session id。 */
function newestSessionFile(dir) {
  let best = '';
  let bestMs = -1;
  const walk = (current, depth) => {
    if (depth > 4) return;
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(current, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!ent.name.endsWith('.jsonl')) continue;
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (st.mtimeMs <= bestMs) continue;
      bestMs = st.mtimeMs;
      const stem = ent.name.replace(/\.jsonl$/i, '');
      const uuid = stem.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
      best = uuid ? uuid[0] : stem;
    }
  };
  walk(dir, 0);
  return best;
}

/** 事件还没把会话号送上来时，按这次任务的工作目录找正在写的会话。 */
function findSessionByWorkspace(runtime, workingDir) {
  if (!workingDir) return '';
  const rt = String(runtime || '');
  if (rt && rt !== 'claude-code' && rt !== 'claude') return '';
  return newestSessionFile(claudeProjectDir(workingDir));
}

/** 点击当前任务时解析出可打开的 Trace。 */
function resolveContributeTrace(taskId) {
  const task = liveContributeTasks.get(String(taskId || ''));
  if (!task) return { error: 'task_gone' };
  const localId = liveAgentTasks.get(task.id);
  let runtime = task.runtime || contributeTaskRuntime(task.assistantId);
  let sid = String(task.cliSessionId || '').trim() || sessionIdForRunningTask(localId);
  if (!sid) sid = findSessionByWorkspace(runtime, task.workingDir);
  // 会话文件在 Claude 的项目目录里，运行时没记上时也按 claude-code 打开
  if (!runtime && sid) runtime = 'claude-code';
  if (sid && (sid !== task.cliSessionId || runtime !== task.runtime)) {
    patchContributeTask(task.id, { cliSessionId: sid, runtime });
  }
  if (!sid || !runtime) return { error: 'no_session' };
  return { agentId: runtime, sessionId: sid };
}

function patchContributeTask(taskId, patch) {
  const cur = liveContributeTasks.get(taskId);
  if (!cur) return;
  liveContributeTasks.set(taskId, { ...cur, ...patch });
  publishContributeTasks();
}

function publishContributeTasks() {
  _onTasks?.(listContributeTasks());
}

/** 主动重连时忽略 close 触发的自动重连，避免双连接 */
let _skipAutoReconnect = false;
/** 断线后退避，避免云端一抖动就每 5 秒打一次 */
let reconnectTimer = null;
let reconnectAttempt = 0;
const HEARTBEAT_MS = 25000;

function clearReconnectTimer() {
  if (!reconnectTimer) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
}

function scheduleReconnect(liveCfg) {
  if (_skipAutoReconnect || !running || reconnectTimer) return;
  const step = Math.min(reconnectAttempt, 5);
  const delay = Math.min(30000, 1000 * (2 ** step)) + Math.floor(Math.random() * 500);
  reconnectAttempt += 1;
  log(`[agent] reconnecting in ${Math.round(delay / 1000)}s…`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (running && !ws) connect(loadConfig() || liveCfg);
  }, delay);
}

// ── Stats ─────────────────────────────────────────────────────────────────────
let activeRequests = 0;
// Sliding token window: [{ts, tokens}] — used to compute tokens/min
const tokenWindow = [];
const TOKEN_WINDOW_MS = 60000;

function recordTokens(n) {
  const now = Date.now();
  tokenWindow.push({ ts: now, n });
  // trim old entries
  const cutoff = now - TOKEN_WINDOW_MS;
  while (tokenWindow.length && tokenWindow[0].ts < cutoff) tokenWindow.shift();
}

function getStats() {
  const now = Date.now();
  const cutoff = now - TOKEN_WINDOW_MS;
  const recent = tokenWindow.filter(e => e.ts >= cutoff);
  const tokensPerMin = recent.reduce((s, e) => s + e.n, 0);
  return { running, activeRequests, tokensPerMin };
}

function log(msg) { _onLog?.(msg); }

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8')); }
  catch { return null; }
}

function saveConfig(cfg) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
}

/** 类型优先级：生图/嵌入 > 图文 > 文本（避免先写入的 chat 盖住 vision） */
function modelTypeRank(t) {
  const x = String(t || 'chat').trim();
  if (x === 'image' || x === 'embedding') return 3;
  if (x === 'vision' || x === 'vl' || x === 'vlm') return 2;
  return 1;
}

function normalizeRegModelType(t) {
  const x = String(t || 'chat').trim().toLowerCase();
  if (x === 'vision' || x === 'vl' || x === 'vlm' || x === 'multimodal') return 'vision';
  if (x === 'image' || x === 'img' || x === 'imggen') return 'image';
  if (x === 'embedding' || x === 'embed' || x === 'embeddings') return 'embedding';
  return 'chat';
}

/** 从 providers[].models 收集 name→type（供给源页改图文后以此为准） */
function providerModelTypeMap(cfg) {
  const map = {};
  for (const p of cfg?.providers || []) {
    if (!p || p.type === 'p2p') continue;
    for (const m of p.models || []) {
      if (typeof m === 'string') continue;
      const name = String(m?.name || m?.id || '').trim();
      if (!name) continue;
      const t = normalizeRegModelType(m.type || 'chat');
      const cur = map[name];
      if (!cur || modelTypeRank(t) >= modelTypeRank(cur)) map[name] = t;
    }
  }
  return map;
}

/** Codex 订阅上架名单：账户不支持的名字不注册。别的供给源的同名模型保留。 */
function codexRegisterDrop(cfg) {
  const providers = cfg?.providers || [];
  const codexNames = [];
  const other = [];
  let hasCodex = false;
  for (const p of providers) {
    if (!p || p.type === 'p2p') continue;
    const isCodex = p.auth_type === 'oauth' && p.oauth_provider === 'codex';
    if (isCodex) hasCodex = true;
    for (const m of p.models || []) {
      const n = typeof m === 'string' ? String(m).trim() : String(m?.name || m?.id || '').trim();
      if (!n) continue;
      if (isCodex) codexNames.push(n);
      else other.push(n);
    }
  }
  if (!hasCodex) return new Set();
  let supported = [];
  try { supported = require('./codex-account-models').listedModelNames(); } catch { supported = []; }
  return require('../shared/codex-subscription-models').contributionNamesToDrop({
    supported,
    codexProviderNames: codexNames,
    otherNames: other,
  });
}

/**
 * 注册用模型列表：带上 type。
 * 贡献配置里常残留 type=chat；用 providers 上的图文/生图覆盖。
 */
function modelsForRegister(cfg) {
  const typeMap = providerModelTypeMap(cfg);
  const raw = cfg?.model_groups?.length
    ? cfg.model_groups.flatMap(g => g.models || [])
    : (cfg?.models || []);
  const dropCodex = codexRegisterDrop(cfg);
  const out = [];
  const seen = new Set();
  for (const m of raw) {
    let name;
    let type = 'chat';
    if (typeof m === 'string') {
      name = m.trim();
    } else if (m && typeof m === 'object') {
      name = String(m.name || m.id || '').trim();
      type = normalizeRegModelType(m.type || 'chat');
    } else continue;
    if (!name || seen.has(name) || dropCodex.has(name)) continue;
    seen.add(name);
    const fromProv = typeMap[name];
    if (fromProv && modelTypeRank(fromProv) >= modelTypeRank(type)) type = fromProv;
    out.push({ name, type });
  }
  return out;
}

/** 从贡献配置中移除指定模型（服务端下线通知后持久化） */
function removeModelsFromCfg(cfg, names) {
  const drop = new Set(names);
  const keepModel = (m) => {
    const n = typeof m === 'string' ? m : m?.name;
    return n && !drop.has(n);
  };
  if (cfg.model_groups?.length) {
    for (const g of cfg.model_groups) {
      g.models = (g.models || []).filter(keepModel);
    }
  }
  if (Array.isArray(cfg.models)) {
    cfg.models = cfg.models.filter(keepModel);
  }
  return cfg;
}

function applyOfflineModels(names, reason) {
  const list = (names || []).filter(Boolean);
  if (!list.length) return;
  const cfg = loadConfig();
  if (!cfg) return;
  const before = new Set(contributedModelNames(cfg));
  const removed = list.filter(n => before.has(n));
  if (!removed.length) return;
  saveConfig(removeModelsFromCfg(cfg, removed));
  log(`[agent] 模型已下线: ${removed.join(', ')}${reason ? ` (${reason})` : ''}`);
}

// ── Anthropic ↔ OpenAI conversion ─────────────────────────────────────────────

function isAnthropicStyle(baseUrl) {
  try {
    const u = new URL(baseUrl);
    return u.pathname.toLowerCase().includes('anthropic') ||
           u.hostname.toLowerCase().includes('anthropic');
  } catch { return false; }
}

function openaiToAnthropic(payload) {
  const msgs = payload.messages || [];
  const sys = msgs.find(m => m.role === 'system');
  const sysText = !sys ? undefined
    : typeof sys.content === 'string' ? sys.content
    : Array.isArray(sys.content) ? sys.content.map(b => b.text || '').join('') : '';
  return {
    model: payload.model,
    max_tokens: payload.max_tokens || 8096,
    stream: !!payload.stream,
    messages: msgs.filter(m => m.role !== 'system'),
    ...(sysText ? { system: sysText } : {}),
  };
}

function anthropicToOpenAI(body) {
  const text = (body.content || []).map(b => b.text || '').join('');
  return {
    id: body.id || 'chatcmpl-0',
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: body.model || '',
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: body.usage ? {
      prompt_tokens: body.usage.input_tokens,
      completion_tokens: body.usage.output_tokens,
      total_tokens: (body.usage.input_tokens || 0) + (body.usage.output_tokens || 0),
    } : undefined,
  };
}

// Parse buffered Anthropic SSE (event+data pairs) and emit OpenAI SSE lines.
// Returns { lines: string[], usage: object|null }
function parseAnthropicSSE(buf, model) {
  const lines = [];
  let usage = null;
  const blocks = buf.split(/\n\n+/);
  for (const block of blocks) {
    let eventType = null;
    let dataStr = null;
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) eventType = line.slice(6).trim();
      else if (line.startsWith('data:')) dataStr = line.slice(5).trim();
    }
    if (!eventType || !dataStr) continue;
    let data;
    try { data = JSON.parse(dataStr); } catch { continue; }

    if (eventType === 'content_block_delta' && data.delta?.type === 'text_delta') {
      lines.push('data: ' + JSON.stringify({
        id: 'chatcmpl-0', object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000), model,
        choices: [{ index: 0, delta: { content: data.delta.text }, finish_reason: null }],
      }));
    } else if (eventType === 'message_delta') {
      // 保留 message_start 已拿到的 input_tokens，不要用 0 覆盖（否则输入 token 漏记账）
      if (data.usage) { const inTok = (usage && usage.prompt_tokens) || 0; const outTok = data.usage.output_tokens || 0; usage = { prompt_tokens: inTok, completion_tokens: outTok, total_tokens: inTok + outTok }; }
      lines.push('data: ' + JSON.stringify({
        id: 'chatcmpl-0', object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000), model,
        choices: [{ index: 0, delta: {}, finish_reason: data.delta?.stop_reason || 'stop' }],
      }));
    } else if (eventType === 'message_start' && data.message?.usage) {
      usage = { prompt_tokens: data.message.usage.input_tokens, completion_tokens: 0, total_tokens: data.message.usage.input_tokens };
    } else if (eventType === 'message_stop') {
      lines.push('data: [DONE]');
    }
  }
  return { lines, usage };
}

// ── Per-model config resolution ───────────────────────────────────────────────

function resolveModelCfg(cfg, modelName) {
  if (cfg.model_groups?.length) {
    const group = cfg.model_groups.find(g =>
      (g.models || []).some(m => (typeof m === 'string' ? m : m.name) === modelName)
    );
    if (group?.base_url) {
      return normalizeAgentForwardCfg({
        ...cfg,
        llm_base_url: group.base_url,
        llm_token: group.token || '',
      });
    }
    return normalizeAgentForwardCfg(cfg);
  }
  // legacy per-model base_url
  const entry = (cfg.models || []).find(m =>
    (typeof m === 'string' ? m : m.name) === modelName
  );
  if (!entry || typeof entry === 'string' || !entry.base_url) return normalizeAgentForwardCfg(cfg);
  return normalizeAgentForwardCfg({ ...cfg, llm_base_url: entry.base_url });
}

/** 贡献节点已声明、可对外提供的模型名 */
function contributedModelNames(cfg) {
  if (cfg.model_groups?.length) {
    return cfg.model_groups.flatMap(g => (g.models || []).map(m => (typeof m === 'string' ? m : m.name)));
  }
  return (cfg.models || []).map(m => (typeof m === 'string' ? m : m.name));
}

/** 未在贡献配置中的模型直接拒绝，避免误走本地网关 P2P 回环并报 API Key 错误 */
function assertModelContributed(cfg, modelName) {
  const names = new Set(contributedModelNames(cfg).filter(Boolean));
  if (!names.has(modelName)) {
    throw new Error(`Model '${modelName}' is not configured on this contributor node`);
  }
}

// ── HTTP forward ──────────────────────────────────────────────────────────────

function openaiCompletionPath(baseUrl, explicitChatPath) {
  const e = (explicitChatPath || '').trim().replace(/^\//, '');
  if (e) return e;
  const base = baseUrl.trim().replace(/\/+$/, '');
  const lower = base.toLowerCase();
  if (
    /\/v\d+(\/|$)/.test(base) ||
    lower.includes('compatible-mode') ||
    lower.includes('bigmodel.cn') ||
    lower.includes('volces.com/api') ||
    lower.includes('qianfan.baidubce.com') ||
    (lower.includes('generativelanguage.googleapis.com') && lower.includes('openai'))
  ) {
    return 'chat/completions';
  }
  return 'v1/chat/completions';
}

function buildUrl(baseUrl, anthropic, explicitChatPath) {
  const base = baseUrl.replace(/\/+$/, '');
  if (anthropic) {
    const v1Base = base.endsWith('/v1') ? base : `${base}/v1`;
    return new URL(`${v1Base}/messages`);
  }
  const path = openaiCompletionPath(baseUrl, explicitChatPath);
  const baseForJoin = base.endsWith('/') ? base : `${base}/`;
  return new URL(path, baseForJoin);
}

// OAI 流式需 stream_options.include_usage 才在末帧返回 usage
function withUsageOption(body) {
  if (!body?.stream || body.stream_options) return body;
  return { ...body, stream_options: { include_usage: true } };
}

function extractText(body) {
  if (!body || typeof body !== 'object') return '';
  const parts = [];
  const push = (c) => {
    if (typeof c === 'string') parts.push(c);
    else if (Array.isArray(c)) for (const s of c) {
      if (typeof s === 'string') parts.push(s);
      else if (s && typeof s.text === 'string') parts.push(s.text);
    }
  };
  if (Array.isArray(body.messages)) for (const m of body.messages) push(m && m.content);
  if (typeof body.prompt === 'string') parts.push(body.prompt);
  return parts.join('\n');
}

/** 流式仅有 output 时粗估 input（与服务端 usage_utils 对齐） */
function fillMissingInputUsage(usage, body) {
  if (!usage || !body) return usage;
  const inTok = usage.prompt_tokens || usage.input_tokens || 0;
  const outTok = usage.completion_tokens || usage.output_tokens || 0;
  if (inTok || !outTok) return usage;
  const est = Math.max(1, Math.ceil(extractText(body).length / 4));
  return {
    ...usage,
    prompt_tokens: est,
    input_tokens: est,
    total_tokens: est + outTok,
  };
}

function forwardRequest(reqId, payload, cfg) {
  const anthropic  = isAnthropicStyle(cfg.llm_base_url);
  const outPayload = anthropic ? openaiToAnthropic(payload) : withUsageOption(payload);

  const url = buildUrl(cfg.llm_base_url, anthropic, cfg.llm_chat_path);
  const mod = url.protocol === 'https:' ? https : http;
  const streaming = payload.stream === true;
  const body = JSON.stringify(outPayload);

  const headers = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'X-P2P-Hop': '1',  // tells the gateway to skip P2P to break forwarding loops
  };
  if (cfg.llm_token) headers['Authorization'] = `Bearer ${cfg.llm_token}`;
  if (anthropic) headers['anthropic-version'] = '2023-06-01';

  return new Promise((resolve) => {
    const req = mod.request(
      { hostname: url.hostname, port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname, method: 'POST', headers, timeout: 120000 },
      (res) => {
        if (res.statusCode >= 400) {
          const chunks = [];
          res.on('data', (d) => chunks.push(d));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString();
            send({ type: 'error', req_id: reqId, error: `HTTP ${res.statusCode}: ${raw.slice(0, 500)}${resetSuffixFromHeaders(res.headers)}` });
            resolve();
          });
          res.on('error', (e) => { send({ type: 'error', req_id: reqId, error: e.message }); resolve(); });
          return;
        }
        if (streaming) {
          let buf = '';
          let lastUsage = null;

          res.on('data', (chunk) => {
            buf += chunk.toString();

            if (anthropic) {
              // Anthropic SSE: parse complete event blocks (separated by blank lines)
              const boundary = buf.lastIndexOf('\n\n');
              if (boundary === -1) return;
              const complete = buf.slice(0, boundary + 2);
              buf = buf.slice(boundary + 2);
              const { lines, usage } = parseAnthropicSSE(complete, payload.model);
              if (usage) lastUsage = usage;
              for (const line of lines) send({ type: 'chunk', req_id: reqId, data: line + '\n\n' });
            } else {
              // OpenAI SSE: pass through line by line
              const lines = buf.split('\n');
              buf = lines.pop();
              for (const line of lines) {
                const trimmed = line.trimEnd();
                if (!trimmed) continue;
                if (trimmed.startsWith('data: ') && trimmed !== 'data: [DONE]') {
                  try { const d = JSON.parse(trimmed.slice(6)); if (d.usage) lastUsage = d.usage; } catch {}
                }
                send({ type: 'chunk', req_id: reqId, data: trimmed + '\n\n' });
              }
            }
          });

          res.on('end', () => {
            if (anthropic && buf.trim()) {
              const { lines, usage } = parseAnthropicSSE(buf, payload.model);
              if (usage) lastUsage = usage;
              for (const line of lines) send({ type: 'chunk', req_id: reqId, data: line + '\n\n' });
            } else if (buf.trim()) {
              send({ type: 'chunk', req_id: reqId, data: buf.trim() + '\n\n' });
            }
            if (lastUsage?.completion_tokens) recordTokens(lastUsage.completion_tokens);
            else if (lastUsage?.output_tokens) recordTokens(lastUsage.output_tokens);
            send({ type: 'done', req_id: reqId, usage: fillMissingInputUsage(lastUsage, payload) });
            resolve();
          });

          res.on('error', (e) => { send({ type: 'error', req_id: reqId, error: e.message }); resolve(); });
        } else {
          const chunks = [];
          res.on('data', (d) => chunks.push(d));
          res.on('end', () => {
            let rawBody = Buffer.concat(chunks).toString();
            let usage = null;
            try {
              const json = JSON.parse(rawBody);
              if (json?.error) {
                send({ type: 'error', req_id: reqId, error: `HTTP ${res.statusCode}: ${rawBody.slice(0, 500)}${resetSuffixFromHeaders(res.headers)}` });
                resolve();
                return;
              }
              if (anthropic) {
                const converted = anthropicToOpenAI(json);
                usage = converted.usage;
                rawBody = JSON.stringify(converted);
              } else {
                usage = json.usage;
              }
            } catch {}
            if (usage?.completion_tokens) recordTokens(usage.completion_tokens);
            else if (usage?.output_tokens) recordTokens(usage.output_tokens);
            send({ type: 'chunk', req_id: reqId, data: rawBody });
            send({ type: 'done', req_id: reqId, usage });
            resolve();
          });
          res.on('error', (e) => { send({ type: 'error', req_id: reqId, error: e.message }); resolve(); });
        }
      }
    );

    req.on('error', (e) => { send({ type: 'error', req_id: reqId, error: e.message }); resolve(); });
    req.on('timeout', () => { req.destroy(); send({ type: 'error', req_id: reqId, error: 'LLM request timeout' }); resolve(); });
    req.write(body);
    req.end();
  });
}

// ── Image generation forward ──────────────────────────────────────────────────

function imageGenPath(baseUrl) {
  const base = baseUrl.replace(/\/+$/, '');
  if (/\/v\d+(\/|$)/.test(base)) return 'images/generations';
  return 'v1/images/generations';
}

function forwardImageRequest(reqId, payload, cfg) {
  const base = cfg.llm_base_url.replace(/\/+$/, '');
  const p = imageGenPath(cfg.llm_base_url);
  const url = new URL(`${base.endsWith('/') ? base : base + '/'}${p}`);
  const mod = url.protocol === 'https:' ? https : http;

  // Always request b64_json so agent can relay raw bytes without file I/O
  const outPayload = { ...payload, response_format: 'b64_json' };
  const body = JSON.stringify(outPayload);
  const headers = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'X-P2P-Hop': '1',  // 贡献节点转发：禁止本地网关再回 P2P
  };
  if (cfg.llm_token) headers['Authorization'] = `Bearer ${cfg.llm_token}`;

  return new Promise((resolve) => {
    const req = mod.request(
      { hostname: url.hostname, port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname, method: 'POST', headers, timeout: 120000 },
      (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => {
          try {
            const rawStr = Buffer.concat(chunks).toString();
            log(`[agent] image upstream status=${res.statusCode} body[:300]=${rawStr.slice(0, 300)}`);
            if (res.statusCode >= 400) {
              send({ type: 'error', req_id: reqId, error: `HTTP ${res.statusCode}: ${rawStr.slice(0, 300)}` });
              resolve();
              return;
            }
            const json = JSON.parse(rawStr);
            const images = (json.data || []).map(item => ({
              b64: item.b64_json || '',
              revised_prompt: item.revised_prompt,
            }));
            if (images.length === 0) {
              log(`[agent] image upstream returned no images, full body: ${rawStr.slice(0, 500)}`);
            }
            send({ type: 'image_done', req_id: reqId, images });
          } catch (e) {
            send({ type: 'error', req_id: reqId, error: `image parse error: ${e.message}` });
          }
          resolve();
        });
        res.on('error', (e) => { send({ type: 'error', req_id: reqId, error: e.message }); resolve(); });
      }
    );
    req.on('error', (e) => { send({ type: 'error', req_id: reqId, error: e.message }); resolve(); });
    req.on('timeout', () => { req.destroy(); send({ type: 'error', req_id: reqId, error: 'image request timeout' }); resolve(); });
    req.write(body);
    req.end();
  });
}

// ── 公网 IP（WebSocket 连 localhost 时服务端只能看到 127.0.0.1，需客户端主动上报）──

let _cachedPublicIp = null;
let _cachedPublicIpAt = 0;
const PUBLIC_IP_TTL_MS = 5 * 60 * 1000;

/** 简单 IPv4 公网校验（与服务端 is_global 语义一致，够用即可） */
function isPublicIpv4(ip) {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(String(ip || '').trim());
  if (!m) return false;
  const o = m.slice(1, 5).map(Number);
  if (o.some(n => n > 255)) return false;
  if (o[0] === 10) return false;
  if (o[0] === 127) return false;
  if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return false;
  if (o[0] === 192 && o[1] === 168) return false;
  if (o[0] === 169 && o[1] === 254) return false;
  return true;
}

function httpGetText(url, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http;
    const req = lib.get(url, { timeout: timeoutMs, headers: { 'User-Agent': 'tokenbank-agent/1.0' } }, (res) => {
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => resolve(body));
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
  });
}

/** 多源探测公网 IP，失败返回 null（不阻塞 Agent 注册） */
async function fetchPublicIp() {
  const now = Date.now();
  if (_cachedPublicIp && now - _cachedPublicIpAt < PUBLIC_IP_TTL_MS) {
    return _cachedPublicIp;
  }
  const providers = [
    async () => {
      const body = await httpGetText('https://api.ipify.org?format=json');
      const ip = JSON.parse(body).ip;
      return isPublicIpv4(ip) ? ip : null;
    },
    async () => {
      const body = await httpGetText('https://cloudflare.com/cdn-cgi/trace');
      const m = body.match(/^ip=(.+)$/m);
      const ip = m ? m[1].trim() : '';
      return isPublicIpv4(ip) ? ip : null;
    },
    async () => {
      const ip = (await httpGetText('https://ifconfig.me/ip')).trim();
      return isPublicIpv4(ip) ? ip : null;
    },
    async () => {
      const ip = (await httpGetText('https://api.ip.sb/ip')).trim();
      return isPublicIpv4(ip) ? ip : null;
    },
  ];
  for (const probe of providers) {
    try {
      const ip = await probe();
      if (ip) {
        _cachedPublicIp = ip;
        _cachedPublicIpAt = now;
        return ip;
      }
    } catch { /* 换下一个源 */ }
  }
  return null;
}

// ── WebSocket helpers ─────────────────────────────────────────────────────────

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}
const sendWs = (obj) => send(obj);

/** 设备网络开着、连着官方中继、登录了：雇佣方可以凭票直接把任务端到端加密交给本机 */
function meshHireReady() {
  try { return !!require('./mesh/glue').canServeHires(); } catch { return false; }
}
let registeredMeshHire = false;

/** 只认已安装的 CLI。社区智能体 id 混进来会让「探测成功」变成误判，勾选被全部滤成 runtime_unavailable。 */
function installedCliIdsFromAgentList(agents) {
  return new Set(
    (agents || [])
      .filter((a) => a && a.type === 'cli' && a.installed && a.id)
      .map((a) => a.id),
  );
}

function registerCardFilterReasons(entries, resources, installedIds) {
  const runtimeCheck = installedIds.size > 0 ? (id) => installedIds.has(id) : undefined;
  return entries.map((e) => {
    if (isContributedAppId(e.id)) {
      const rt = contributedAppRuntime(e.id);
      return `${e.id}:${installedIds.has(rt) ? 'filtered' : 'runtime_unavailable'}`;
    }
    const r = resources.find((x) => x.id === e.id);
    const v = r
      ? validateAssistantEligible(r, { isRuntimeAvailable: runtimeCheck || (() => true) })
      : { ok: false, reason: 'not_found' };
    return `${e.id}:${v.reason || 'filtered'}`;
  });
}

/**
 * 用已安装的 CLI 组名片。一个都没探到时，不把空集合当成「运行时确认不可用」。
 * 这种结果如果同时还勾了应用，调用方会整组作废，避免只留下智能体、把应用从上架里换掉。
 */
function cardsForInstalledCli(entries, resources, installedIds) {
  const runtimeCheck = installedIds.size > 0 ? (id) => installedIds.has(id) : undefined;
  return [
    ...buildAgentCards(entries, resources, { isRuntimeAvailable: runtimeCheck }),
    ...buildAppCards(entries, { isRuntimeAvailable: (id) => installedIds.has(id) }),
  ];
}

/**
 * 构建注册用武将名片（无正文）。
 * 返回 null：探测失败，调用方不要发空名单。返回 []：勾选确实为空或已确认不合格。
 */
async function collectAgentCardsForRegister(cfg) {
  const entries = normalizeContributeAssistants(cfg);
  if (!entries.length) return [];
  try {
    const resourceManager = require('./resource-manager');
    resourceManager.init();
    const resources = resourceManager.listResources({ type: 'assistant' }) || [];
    const wantsApp = entries.some((e) => isContributedAppId(e.id));

    const probe = async (force) => {
      let installedIds = new Set();
      let probed = false;
      try {
        const executor = require('./agent-executor');
        const agents = await executor.listAvailableAgents(force ? { force: true } : undefined);
        installedIds = installedCliIdsFromAgentList(agents);
        probed = true;
      } catch { /* 探测失败时仍按投射资格上报，接单时再拒 */ }
      return {
        probed,
        installedIds,
        cards: cardsForInstalledCli(entries, resources, installedIds),
      };
    };

    let result = await probe(false);
    // 勾选了应用，却一个已安装 CLI 都没有：命令探测偶发失手。清缓存再探一次，不要立刻当成全部下架。
    const missed = (r) => !r.probed || (wantsApp && r.installedIds.size === 0);
    if (missed(result)) {
      try { require('./shim-installer').clearCommandCache(); } catch { /* ignore */ }
      try { require('./agent-executor').invalidateAgentListCache(); } catch { /* ignore */ }
      result = await probe(true);
    }
    // 探测仍不可信时不返回残缺名片。残缺名单带 agents_ready 会把上次的应用从上架里换掉。
    if (missed(result)) {
      const reasons = registerCardFilterReasons(entries, resources, result.installedIds);
      log(`[agent] agents probe missed (${reasons.join(', ')}); keep previous listing`);
      return null;
    }
    if (!result.cards.length) {
      const reasons = registerCardFilterReasons(entries, resources, result.installedIds);
      log(`[agent] contribute assistants filtered out: ${reasons.join(', ')}`);
    }
    return result.cards;
  } catch (e) {
    log(`[agent] agents card build failed: ${e.message}`);
    return null;
  }
}

/**
 * 本轮的产出，收取规则和本机执行同一套（contribute-session.harvestWorkspace → task-outputs）。
 * 经云端转发时先试 COS：不读进内存，直传后交引用（单个 500MB 以内）；
 * 服务端没配 COS、或结果送回雇佣方设备（设备通道）时，照旧 base64。
 * failed：传失败的，进清单的 missing（服务端按缺文件处理）。
 * skipped：超出送法上限、一轮个数上限的，写进正文末尾告诉调用方，不影响结算。
 * @returns {Promise<{ artifacts: object[], failed: string[], skipped: object[] }>}
 */
async function collectDeliverables(workingDir, text, started, before, { viaCloud }) {
  if (viaCloud) {
    try {
      const cloudFiles = require('./cloud-files');
      const files = harvestWorkspace(workingDir, text, started, before, { asFiles: true, maxBytes: cloudFiles.MAX_BYTES });
      if (!files.artifacts.length) return { artifacts: [], failed: [], skipped: files.skipped };
      const up = await cloudFiles.uploadArtifacts(files.artifacts, { log });
      if (up) return { ...up, skipped: files.skipped };
    } catch (e) {
      log(`[agent] artifacts via COS failed, fall back: ${e.message}`);
    }
  }
  const got = harvestWorkspace(workingDir, text, started, before);
  return { artifacts: got.artifacts, failed: [], skipped: got.skipped };
}

/** 清单先于字节。服务端哈希到齐才算完成。读不出内容的文件记入缺失。 */
function artifactSha256(item) {
  // COS 引用：上传时已经算好
  if (item && item.cos_key && /^[0-9a-f]{64}$/.test(String(item.sha256 || ''))) return String(item.sha256);
  const raw = String(item && item.dataUrl || '');
  const comma = raw.indexOf(',');
  if (comma < 0 || !raw.startsWith('data:')) return '';
  try {
    return crypto.createHash('sha256').update(Buffer.from(raw.slice(comma + 1), 'base64')).digest('hex');
  } catch {
    return '';
  }
}

function commitAgentOutput(send, taskId, payload, artifacts, failed = []) {
  const files = [];
  const missing = [...(failed || [])];
  const packed = [];
  for (const item of artifacts || []) {
    if (!item || typeof item !== 'object') continue;
    const sha256 = artifactSha256(item);
    if (!sha256) {
      if (item.name) missing.push(String(item.name));
      continue;
    }
    packed.push({ ...item, sha256 });
    files.push({
      name: String(item.name || 'file'),
      size: Number(item.size) || 0,
      sha256,
    });
  }
  send({ type: 'agent_task_output_manifest', task_id: taskId, files, missing });
  if (packed.length) {
    try {
      send({ type: 'agent_task_artifacts', task_id: taskId, artifacts: packed });
    } catch (e) {
      log(`[agent] send artifacts failed: ${e.message}`);
    }
  }
  send({
    ...payload,
    type: 'agent_task_result',
    task_id: taskId,
    output_commit: true,
  });
}

/** 正文和工具回显都拿来对文件名。工具里写出的路径也要能交出去。 */
function deliveryText(body, parts) {
  const bits = [String(body || '')];
  for (const part of parts || []) {
    if (!part) continue;
    if (part.text) bits.push(String(part.text));
    if (part.detail) bits.push(String(part.detail));
    if (part.result) bits.push(String(part.result));
  }
  return bits.join('\n');
}

/** WebSocket 派来的任务记进路由明细，位置固定为远程。 */
function recordWsAgentCall(info) {
  try {
    require('./local-gateway').recordAgentRouteLog({ ...info, channel: 'ws' });
  } catch (e) {
    log(`[agent] route log failed: ${e.message}`);
  }
}

/**
 * 处理社区派发的武将任务（支持过程中推送 agent_task_progress）。
 * sink：结果送到哪。默认经 /ws/worker 送回云端；雇佣走设备通道时，送回雇佣方设备（端到端加密）。
 */
async function handleAgentTask(msg, cfg, sink) {
  const send = sink || sendWs;
  const started = Date.now();
  const taskId = String(msg.task_id || msg.req_id || '').trim();
  const assistantId = String(msg.assistant_id || '').trim();
  const prompt = String(msg.prompt || '').trim();
  const noteRoute = (ok, error) => recordWsAgentCall({
    ts: started,
    latencyMs: Date.now() - started,
    harnessId: assistantId,
    prompt,
    ok,
    error,
    callContext: msg.call_context,
  });
  if (!taskId || !assistantId || !prompt) {
    noteRoute(false, 'missing task_id, assistant_id or prompt');
    send({
      type: 'agent_task_result',
      task_id: taskId || null,
      status: 'rejected',
      error: 'missing task_id, assistant_id or prompt',
    });
    return;
  }
  const liveCfg = loadConfig() || cfg;
  try {
    assertAssistantContributed(liveCfg, assistantId);
    // app: 前缀只接受可出租的本机应用，避免落到不存在的资源
    if (String(assistantId).startsWith('app:') && !contributedAppRuntime(assistantId)) {
      throw new Error(`app not rentable: ${assistantId}`);
    }
  } catch (e) {
    noteRoute(false, e.message);
    send({ type: 'agent_task_result', task_id: taskId, status: 'rejected', error: e.message });
    return;
  }
  // 按调用方，再按会话隔离。同一用户的两段对话不共用目录，成品和看图缓存都不会串。
  const consumerKey = resolveConsumerKey(msg);
  // 先定下这一单的目录，审查才能判断命令碰的是不是这个目录
  const sessionDirKey = resolveSessionDirKey(msg);
  const sessionKey = contributeSessionKey(assistantId, consumerKey, sessionDirKey);
  const workingDir = ensureContributeWorkspace(assistantId, consumerKey, sessionDirKey);
  // 经云端转发来的大附件是 COS 下载地址：先拉到本机（校验大小和 sha256），审查和执行都用本机这份
  let inputs = { images: msg.images, files: msg.files, dir: '' };
  try {
    inputs = await require('./cloud-files').fetchInputs(msg.images, msg.files);
  } catch (e) {
    noteRoute(false, e.message);
    send({ type: 'agent_task_result', task_id: taskId, status: 'rejected', error: e.message });
    return;
  }
  msg = { ...msg, images: inputs.images, files: inputs.files };
  // 智能管家：别人下发的任务先过安全审查，危险的不执行（规则见 guardian/hire-guard.js）
  const hireGuard = require('./guardian/hire-guard');
  let guardVerdict;
  try {
    guardVerdict = hireGuard.screenTask({ prompt, files: msg.files, consumer: consumerKey, workingDir, name: hirerName(msg), agent: contributeTaskName(assistantId), taskId });
  } catch (e) {
    guardVerdict = { ok: false, message: hireGuard.REJECT_MESSAGE, hits: [{ id: 'error', label: e.message }] };   // 审查出错一律拦截
  }
  // 规则没拦的：再过扫描工具和模型判断（智能兜底）。这两层只会加拦，自己出错不影响任务
  try { guardVerdict = await hireGuard.reviewTask({ prompt, files: msg.files, consumer: consumerKey, name: hirerName(msg), agent: contributeTaskName(assistantId), taskId }, guardVerdict); } catch { /* 按规则的结论走 */ }
  if (!guardVerdict.ok) {
    log(`[agent] agent_task ${taskId} blocked by guardian: ${(guardVerdict.hits || []).map((h) => h.id).join(',')}`);
    noteRoute(false, 'blocked by owner security policy');
    send({ type: 'agent_task_result', task_id: taskId, status: 'rejected', error: guardVerdict.message });
    return;
  }
  // 开工前的文件清单。这轮新增或改过的文件都交付，不依赖正文是否写对了文件名
  const beforeWorkspace = snapshotWorkspace(workingDir);
  log(`[agent] agent_task → ${taskId} assistant=${assistantId} consumer=${consumerKey} cwd=${workingDir}`);

  const executor = require('./agent-executor');
  // 同一单重连时先停掉还在跑的进程，避免两份 CLI 写同一个目录
  const previous = liveAgentTasks.get(taskId);
  if (previous) {
    try { await executor.cancel(previous); } catch { /* 进程可能已经结束 */ }
    liveAgentTasks.delete(taskId);
  }
  let trackedTaskId = null;
  let textAcc = '';
  let lastProgressAt = 0;
  // 进程一拿到 CLI 会话号就上报，出租方重启后续跑才能 --resume
  let knownCliSession = String(msg.cli_session_id || '').trim();
  // 分段记录：后一句另起一段，不盖掉前一句；思考和工具各自成段
  const parts = [];

  function closeOpen() {
    const last = parts[parts.length - 1];
    if (last && last.open) last.open = false;
  }

  /** 正文 / 思考：增量接在当前段；快照只加长当前段，对不上就新开一段 */
  function applySegment(type, content, isDelta, isSnapshot) {
    const c = String(content || '');
    if (!c) return;
    let part = parts[parts.length - 1];
    if (!part || part.type !== type || !part.open) {
      closeOpen();
      part = { type, text: '', open: true };
      parts.push(part);
    }
    if (isDelta) {
      part.text += c;
      return;
    }
    if (isSnapshot) {
      if (!part.text || c.startsWith(part.text)) {
        part.text = c;
        return;
      }
      if (part.text.startsWith(c)) return;
      part.open = false;
      parts.push({ type, text: c, open: true });
      return;
    }
    if (part.text.includes(c)) return;
    part.text = part.text ? `${part.text}\n${c}` : c;
  }

  function applyTool(step) {
    const name = String(step.tool_name || 'tool').slice(0, 80);
    const detail = String(step.content || '').slice(0, 4000);
    const last = parts[parts.length - 1];
    if (last && last.type === 'tool' && last.open && last.name === name) {
      if (detail) last.detail = detail;
      return;
    }
    closeOpen();
    parts.push({ type: 'tool', name, detail, open: true });
  }

  function applyToolResult(step) {
    const detail = String(step.content || '').slice(0, 4000);
    const last = [...parts].reverse().find((p) => p.type === 'tool');
    if (!last) {
      parts.push({
        type: 'tool',
        name: String(step.tool_name || 'tool').slice(0, 80),
        detail: '',
        result: detail,
        error: !!step.is_error,
        open: false,
      });
      return;
    }
    // 参数留在 detail，结果单独放，调用方才能把工具收成完成而不是「未收到结果」
    last.result = detail;
    last.error = !!step.is_error;
    last.open = false;
  }

  function joinedText() {
    return parts.filter((p) => p.type === 'text' && p.text).map((p) => p.text).join('\n\n');
  }

  function publicParts() {
    const out = [];
    for (const p of parts) {
      if (p.type === 'tool') {
        if (!p.name && !p.detail) continue;
        out.push({
          type: 'tool',
          name: String(p.name || 'tool').slice(0, 80),
          detail: hireGuard.redact(String(p.detail || '').slice(0, 4000), { workingDir }),
          result: p.result ? hireGuard.redact(String(p.result).slice(0, 4000), { workingDir }) : undefined,
          done: !p.open,
          error: !!p.error,
        });
        continue;
      }
      const text = String(p.text || '');
      if (!text.trim()) continue;
      out.push({ type: p.type, text: hireGuard.redact(text.slice(0, 80_000), { workingDir }) });
    }
    return out;
  }

  function pushProgress(extra = {}) {
    const now = Date.now();
    // 节流：至少 80ms 或强制（工具事件 / 收尾）
    if (!extra.force && now - lastProgressAt < 80) return;
    lastProgressAt = now;
    textAcc = joinedText();
    send({
      type: 'agent_task_progress',
      task_id: taskId,
      text: hireGuard.redact(String(textAcc || '').slice(0, 200_000), { workingDir }),
      parts: publicParts(),
      cli_session_id: knownCliSession || undefined,
      ...extra,
    });
  }

  // 智能管家：执行中每一步也审；命中就立即终止这单
  let guardStopped = null;
  const onStep = (step) => {
    if (!trackedTaskId || !step || step.taskId !== trackedTaskId) return;
    const st = String(step.stepType || '');
    if (!guardStopped && st === 'tool_call') {
      let hits = null;
      try { hits = hireGuard.screenStep(step, { consumer: consumerKey, prompt, workingDir, name: hirerName(msg), agent: contributeTaskName(assistantId), taskId }); } catch (e) { hits = [{ id: 'error', label: e.message }]; }
      if (hits) {
        guardStopped = hits;
        log(`[agent] agent_task ${taskId} stopped by guardian: ${hits.map((h) => h.id).join(',')}`);
        Promise.resolve(executor.cancel(trackedTaskId)).catch(() => {});
        return;
      }
    }
    if (st === 'output') {
      applySegment('text', step.content, !!step.is_delta, !!step.is_snapshot);
      pushProgress();
      return;
    }
    if (st === 'thinking') {
      applySegment('thinking', step.content, !!step.is_delta, !!step.is_snapshot);
      pushProgress();
      return;
    }
    if (st === 'tool_call') {
      applyTool(step);
      pushProgress({ force: true, event: 'tool', tool: step.tool_name || 'tool' });
      return;
    }
    if (st === 'tool_result') {
      applyToolResult(step);
      pushProgress({ force: true, event: 'tool' });
    }
  };

  // 会话号可能比本地任务号更早到，先记下来，对上后再写进当前任务
  let pendingCli = null;
  const rememberCli = (sid) => {
    if (!sid || sid === knownCliSession) return;
    knownCliSession = sid;
    patchContributeTask(taskId, { cliSessionId: sid });
    pushProgress({ force: true });
  };
  const onCliSession = (ev) => {
    const sid = String(ev?.cliSessionId || '').trim();
    if (!sid) return;
    if (!trackedTaskId) {
      pendingCli = { taskId: ev.taskId, sid };
      return;
    }
    if (ev.taskId !== trackedTaskId) return;
    rememberCli(sid);
  };

  executor.on('task:step', onStep);
  executor.on('task:cliSession', onCliSession);
  try {
    liveContributeTasks.set(taskId, {
      id: taskId,
      assistantId,
      name: contributeTaskName(assistantId),
      runtime: contributeTaskRuntime(assistantId),
      cliSessionId: knownCliSession || '',
      workingDir,
      prompt: prompt.replace(/\s+/g, ' ').slice(0, 160),
      startedAt: started,
    });
    publishContributeTasks();
    // 社区任务本轮附图 / 文件（data URL）→ executor 落盘
    const attachImages = Array.isArray(msg.images) ? msg.images : [];
    const attachFiles = Array.isArray(msg.files) ? msg.files : [];
    // 本机应用 app:<cli> 直接跑该 CLI；智能体仍走 assistant:<资源id>
    const appRuntime = contributedAppRuntime(assistantId);
    const execTarget = appRuntime || `assistant:${assistantId}`;
    const { taskId: localId } = await executor.execute(execTarget, prompt, {
      mode: 'worker',
      clientId: 'contribute',
      sessionKey,
      workingDir,
      // 分享续聊带回上一轮 CLI 会话；没有 id 时用该工作目录最近一次（-c）
      continueSession: !!msg.continue_session,
      cliSessionId: String(msg.cli_session_id || '').trim() || undefined,
      images: attachImages.length ? attachImages : undefined,
      files: attachFiles.length ? attachFiles : undefined,
      callContext: String(msg.call_context || '').trim().toLowerCase() || undefined,
    });
    trackedTaskId = localId;
    liveAgentTasks.set(taskId, localId);
    if (pendingCli && pendingCli.taskId === trackedTaskId) rememberCli(pendingCli.sid);
    if (cancelledCloudTasks.has(taskId)) {
      try { await executor.cancel(localId); } catch { /* 轮询会看到 cancelled */ }
    }

    // 比云端截止早一点交卷，已生成的正文才能在服务端放弃前送到调用方
    const timeoutMs = Math.max(30_000, Number(msg.timeout_ms) || 10 * 60 * 1000);
    const localTimeoutMs = Math.max(20_000, timeoutMs - 20_000);
    const deadline = Date.now() + localTimeoutMs;
    let status = null;
    while (Date.now() < deadline) {
      status = await executor.getTaskStatus(localId);
      rememberCli(sessionIdForRunningTask(localId));
      if (['completed', 'failed', 'cancelled'].includes(status?.status)) break;
      await new Promise((r) => setTimeout(r, 400));
    }
    if (!status || !['completed', 'failed', 'cancelled'].includes(status.status)) {
      pushProgress({ force: true });
      const partial = String(textAcc || '').slice(0, 200_000);
      let artifacts = [];
      let failedArtifacts = [];
      let skipped = [];
      try {
        ({ artifacts, failed: failedArtifacts, skipped } = await collectDeliverables(workingDir, deliveryText(partial, parts), started, beforeWorkspace, { viaCloud: !sink }));
      } catch (e) {
        log(`[agent] timeout artifacts failed: ${e.message}`);
      }
      try { await executor.cancel(localId); } catch { /* ignore */ }
      commitAgentOutput(send, taskId, {
        status: 'timeout',
        error: `Agent task timeout (${Math.round(localTimeoutMs / 1000)}s)`,
        output: hireGuard.redact(`${partial}${missingNote(skipped)}`, { workingDir }).slice(0, 200_000),
        usage: { duration_ms: Date.now() - started },
      }, artifacts, failedArtifacts);
      noteRoute(false, `Agent task timeout (${Math.round(localTimeoutMs / 1000)}s)`);
      return;
    }

    if (guardStopped) {
      // 被智能管家终止：不交回任何内容
      send({ type: 'agent_task_result', task_id: taskId, status: 'rejected', error: hireGuard.REJECT_MESSAGE, usage: { duration_ms: Date.now() - started } });
      noteRoute(false, 'stopped by owner security policy');
      return;
    }
    pushProgress({ force: true });
    const transcript = textAcc;
    const output = status?.result?.summary
      || status?.result?.output
      || transcript
      || '';
    // 执行器摘要更完整时用它做最终正文；分段过程仍留给网页
    const finalText = (output && String(output).length > String(transcript || '').length)
      ? String(output)
      : String(transcript || output || '');
    textAcc = finalText;

    const ok = status?.status === 'completed';
    const cliSessionId = String(status?.result?.cliSessionId || '').trim();
    const finalBody = String(textAcc || output || '');
    // 工作目录里本轮写出的图片和文件，回传给网页展示或下载
    let artifacts = [];
    let failedArtifacts = [];
    let skipped = [];
    try {
      ({ artifacts, failed: failedArtifacts, skipped } = await collectDeliverables(workingDir, deliveryText(finalBody, parts), started, beforeWorkspace, { viaCloud: !sink }));
    } catch (e) {
      log(`[agent] collect artifacts failed: ${e.message}`);
    }
    if (artifacts.length) {
      log(`[agent] artifacts ${artifacts.map((a) => a.name).join(', ')}`);
    }
    commitAgentOutput(send, taskId, {
      status: ok ? 'completed' : (status?.status || 'failed'),
      // 交回前本机再抹一遍密钥和本机路径
      output: hireGuard.redact(`${finalBody}${missingNote(skipped)}`, { workingDir }).slice(0, 200_000),
      error: ok ? null : hireGuard.redact(status?.error || status?.result?.output || 'failed', { workingDir }),
      usage: { duration_ms: Date.now() - started },
      cli_session_id: cliSessionId || undefined,
    }, artifacts, failedArtifacts);
    noteRoute(ok, ok ? undefined : (status?.error || status?.result?.output || 'failed'));
  } catch (e) {
    noteRoute(false, e.message);
    send({
      type: 'agent_task_result',
      task_id: taskId,
      status: 'failed',
      error: e.message,
      output: hireGuard.redact(String(textAcc || '').slice(0, 200_000), { workingDir }),
      usage: { duration_ms: Date.now() - started },
    });
  } finally {
    executor.off('task:step', onStep);
    executor.off('task:cliSession', onCliSession);
    liveAgentTasks.delete(taskId);
    cancelledCloudTasks.delete(taskId);
    if (liveContributeTasks.delete(taskId)) publishContributeTasks();
  }
}

// ── WebSocket session ─────────────────────────────────────────────────────────

function connect(cfg) {
  // 每次连接都读最新配置，避免「已在跑时改勾选武将」仍用旧 closure
  const liveCfg = loadConfig() || cfg;
  clearReconnectTimer();
  log(`[agent] connecting → ${liveCfg.server_url}`);
  ws = new WebSocket(liveCfg.server_url, { handshakeTimeout: 20000 });
  const thisSocket = ws;
  let heartbeat = null;
  const stopHeartbeat = () => {
    if (!heartbeat) return;
    clearInterval(heartbeat);
    heartbeat = null;
  };

  ws.on('open', () => {
    const models = modelsForRegister(liveCfg);
    const regMsg = {
      type: 'register',
      worker_key: liveCfg.worker_key,
      models,
      name: liveCfg.name || os.hostname(),
      caps: meshHireReady() ? ['agents', 'mesh_hire'] : ['agents'],
    };
    registeredMeshHire = regMsg.caps.includes('mesh_hire');
    log(`[agent] register caps=${regMsg.caps.join(',')}`);
    if (registeredMeshHire) {
      try { regMsg.mesh_device_id = require('./mesh/glue').getNode()?.deviceId || undefined; } catch { /* 没开设备网络 */ }
    }
    // 同一账号的另一台电脑靠设备 id 留下来，重连只替换本机
    try {
      const deviceId = ensureDeviceId('desktop');
      if (deviceId) regMsg.device_id = deviceId;
    } catch (_) {}
    if (liveCfg.contribute_circle_ids?.length) {
      regMsg.circle_ids = liveCfg.contribute_circle_ids;
    } else if (liveCfg.contribute_circle_id) {
      regMsg.circle_ids = [liveCfg.contribute_circle_id];
    }
    // 设了圈子时，仍对所有人公开的模型（一部分给圈子、一部分公开）
    if (regMsg.circle_ids && Array.isArray(liveCfg.contribute_public_models)) {
      const names = new Set(models.map((m) => (typeof m === 'string' ? m : m?.name)).filter(Boolean));
      regMsg.public_models = liveCfg.contribute_public_models.filter((n) => names.has(n));
    }
    // 每个模型给哪些圈子（新服务端按这个；旧服务端只认上面两项）
    if (regMsg.circle_ids && liveCfg.contribute_model_circles && typeof liveCfg.contribute_model_circles === 'object') {
      const names = new Set(models.map((m) => (typeof m === 'string' ? m : m?.name)).filter(Boolean));
      regMsg.model_circles = {};
      for (const [n, ids] of Object.entries(liveCfg.contribute_model_circles)) {
        if (names.has(n) && Array.isArray(ids) && ids.length) regMsg.model_circles[n] = ids;
      }
    }
    // 先用缓存 IP 立即注册，不等待公网探测（最多 16s）阻塞连接
    const cachedIp = (_cachedPublicIp && Date.now() - _cachedPublicIpAt < PUBLIC_IP_TTL_MS)
      ? _cachedPublicIp : null;
    if (cachedIp) {
      regMsg.public_ip = cachedIp;
      log(`[agent] public_ip=${cachedIp} (cached)`);
    }
    // 先立即 register（agents=[]），再异步补名片。
    // 否则 collectAgentCardsForRegister 会等 Cursor `agent status`（最长 ~45s），
    // 超过服务端注册超时就会永远 registration timeout → Network 智能体=0。
    regMsg.agents = [];
    thisSocket.send(JSON.stringify(regMsg));
    const wanted = normalizeContributeAssistants(liveCfg);
    collectAgentCardsForRegister(liveCfg).then((agents) => {
      // null：探测失败。不发 agents_ready 空名单，避免把这一端上次的上架清掉。
      if (!Array.isArray(agents)) {
        log('[agent] agents probe failed — keep previous listing');
        return;
      }
      if (agents.length) {
        log(`[agent] agents: ${agents.map((a) => a.display_name || a.name).join(', ')}`);
      } else {
        log('[agent] agents: (none — contribute list empty or filtered)');
      }
      if (thisSocket.readyState !== WebSocket.OPEN) return;
      // 勾了智能体但名片没建成时不发空名单。空的 agents_ready 会把上次上架清掉，市场就变成 0。
      if (!agents.length && wanted.length) {
        log('[agent] agents: keep previous listing');
        return;
      }
      thisSocket.send(JSON.stringify({ type: 'agents_update', agents, agents_ready: true }));
    }).catch((e) => {
      log(`[agent] agents card build failed: ${e.message}`);
    });
    if (!cachedIp) {
      fetchPublicIp().then((ip) => {
        if (ip) log(`[agent] public_ip=${ip} (background, next reconnect)`);
        else log('[agent] public_ip unavailable — map may use fallback location');
      }).catch(() => {});
    }
    // 文本心跳给云端认活；协议 ping 给中间网络保活。发不出去就立刻重连
    heartbeat = setInterval(() => {
      if (thisSocket.readyState !== WebSocket.OPEN) return;
      try { thisSocket.ping(); } catch { /* 协议层失败时下面的文本心跳仍会触发重连 */ }
      try {
        thisSocket.send(JSON.stringify({ type: 'ping' }));
      } catch {
        try { thisSocket.terminate(); } catch { /* ignore */ }
      }
    }, HEARTBEAT_MS);
  });

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    if (msg.type === 'registered') {
      reconnectAttempt = 0;
      _authCloseHandled = false;
      log(`[agent] connected worker_id=${msg.worker_id}`);
      const allModels = modelsForRegister(liveCfg);
      const modelsSummary = allModels
        .map(m => `${m.name}${m.type && m.type !== 'chat' ? `(${m.type})` : ''}`)
        .join(', ');
      log(`[agent] models: ${modelsSummary}`);
      return;
    }

    if (msg.type === 'pong' || msg.type === 'ping') return;

    if (msg.type === 'offline_models') {
      applyOfflineModels(msg.models, msg.reason);
      return;
    }

    if (msg.type === 'request') {
      const { req_id, payload } = msg;
      log(`[agent] → req_id=${req_id} model=${payload.model} stream=${!!payload.stream}`);
      activeRequests++;
      try {
        const fresh = loadConfig() || liveCfg;
        assertModelContributed(fresh, payload.model);
        await forwardRequest(req_id, payload, resolveModelCfg(fresh, payload.model));
      } catch (e) {
        log(`[agent] error req_id=${req_id}: ${e.message}`);
        send({ type: 'error', req_id, error: e.message });
      } finally {
        activeRequests = Math.max(0, activeRequests - 1);
      }
    }

    if (msg.type === 'image_request') {
      const { req_id, payload } = msg;
      log(`[agent] image → req_id=${req_id} model=${payload.model}`);
      activeRequests++;
      try {
        const fresh = loadConfig() || liveCfg;
        assertModelContributed(fresh, payload.model);
        await forwardImageRequest(req_id, payload, resolveModelCfg(fresh, payload.model));
      } catch (e) {
        log(`[agent] image error req_id=${req_id}: ${e.message}`);
        send({ type: 'error', req_id, error: e.message });
      } finally {
        activeRequests = Math.max(0, activeRequests - 1);
      }
    }

    if (msg.type === 'agent_task_cancel') await cancelAgentTask(msg.task_id);

    if (msg.type === 'agent_task') {
      const cloudId = String(msg.task_id || '').trim();
      // 连接抖了一下但本机还在跑：不要再开一个 CLI，原来的进程会从新连接把进度送回去
      if (cloudId && liveAgentTasks.has(cloudId)) {
        log(`[agent] task ${cloudId} still running locally, skip redispatch`);
        return;
      }
      activeRequests++;
      try {
        await handleAgentTask(msg, liveCfg);
      } finally {
        activeRequests = Math.max(0, activeRequests - 1);
      }
    }
  });

  ws.on('error', (err) => log(`[agent] ws error: ${err.message}`));

  ws.on('close', (code) => {
    stopHeartbeat();
    log(`[agent] disconnected code=${code}`);
    // 仅清理当前这条连接，避免重连竞态把新 ws 引用置空
    if (ws === thisSocket) ws = null;
    // 4001：worker_key 缺失、未知或已被吊销。停止重连，避免拿失效凭证打循环。
    if (isDefinitiveWorkerClose(code)) {
      running = false;
      clearReconnectTimer();
      reconnectAttempt = 0;
      log('[agent] credentials rejected — stop reconnect');
      _onStatus?.({ running: false, error: 'credentials_rejected' });
      if (!_authCloseHandled) {
        _authCloseHandled = true;
        try { _onAuthRejected?.(); } catch { /* 回调失败也不再重连 */ }
      }
      return;
    }
    if (_skipAutoReconnect) return;
    if (running) scheduleReconnect(liveCfg);
    else _onStatus?.({ running: false });
  });
}

async function cancelAgentTask(taskId) {
  const executor = require('./agent-executor');
  const cloudId = String(taskId || '').trim();
  const localId = liveAgentTasks.get(cloudId);
  cancelledCloudTasks.add(cloudId);
  log(`[agent] cancel ${cloudId} local=${localId || '-'}`);
  if (localId) {
    try { await executor.cancel(localId); } catch (e) {
      log(`[agent] cancel failed: ${e.message}`);
    }
  }
}

/**
 * 雇佣走设备通道来的一单（mesh/hire.js 已核对过雇佣票，task 的任务号、智能体、隔离键都来自票）。
 * 和 /ws/worker 来的走同一段出租逻辑；结果交出去之前先找云端结算，雇佣方已经取消的就不交。
 * @param {{ task: object, send: (obj) => void, settle: (status, durationMs) => Promise<{ok, status}> }} p
 */
async function runHiredTask({ task, send: deliver, settle }) {
  const cfg = loadConfig();
  if (!cfg) { deliver({ type: 'agent_task_result', status: 'rejected', error: '这台设备没有开出租' }); return; }
  if (liveAgentTasks.has(task.task_id)) return;
  const started = Date.now();
  const sink = async (obj) => {
    if (obj.type !== 'agent_task_result') { deliver(obj); return; }
    let verdict = null;
    try { verdict = await settle(String(obj.status || 'failed'), Date.now() - started); } catch (e) { log(`[agent] mesh settle failed: ${e.message}`); }
    if (verdict && verdict.ok === false && ['cancelled', 'expired'].includes(verdict.status)) {
      deliver({ type: 'agent_task_result', status: 'cancelled', error: verdict.status === 'expired' ? 'timeout' : 'cancelled' });
      return;
    }
    deliver(obj);
  };
  activeRequests++;
  try {
    await handleAgentTask(task, cfg, sink);
  } finally {
    activeRequests = Math.max(0, activeRequests - 1);
  }
}

/** 设备网络状态变了：要是能不能接设备通道的雇佣变了，重新上报一次 */
function refreshMeshHireCap() {
  if (!running || !ws) return;
  if (meshHireReady() !== registeredMeshHire) reconnectWithLatestConfig();
}

/** 已在运行时用最新配置重连（保存勾选武将后必须调用） */
function reconnectWithLatestConfig() {
  const cfg = loadConfig();
  if (!cfg?.worker_key) {
    log('[agent] reconnect skipped — config/worker_key missing');
    return;
  }
  log('[agent] applying latest config (reconnect)');
  clearReconnectTimer();
  _skipAutoReconnect = true;
  if (ws) {
    try { ws.close(); } catch { /* ignore */ }
    ws = null;
  }
  _skipAutoReconnect = false;
  running = true;
  _onStatus?.({ running: true });
  connect(cfg);
}

// ── Public API ────────────────────────────────────────────────────────────────

function start({ onLog, onStatus, onTasks, onAuthRejected } = {}) {
  console.log('[agent-worker] start called, running=', running);
  if (onLog) _onLog = onLog;
  if (onStatus) _onStatus = onStatus;
  if (onTasks) _onTasks = onTasks;
  if (onAuthRejected) _onAuthRejected = onAuthRejected;

  // 已在跑：热重载配置（否则新勾选的武将不会出现在社区列表）
  if (running) {
    reconnectWithLatestConfig();
    return;
  }

  const cfg = loadConfig();
  console.log('[agent-worker] config loaded:', cfg ? 'ok' : 'null');
  if (!cfg) {
    onLog?.('[agent] config not found — save Agent config first');
    onStatus?.({ running: false, error: 'config missing' });
    return;
  }
  if (!cfg.worker_key) {
    onLog?.('[agent] worker_key missing — please log in first');
    onStatus?.({ running: false, error: 'worker_key missing' });
    return;
  }
  const hasGroups = cfg.model_groups?.length > 0 && cfg.model_groups.some(g => g.base_url);
  const hasAssistants = normalizeContributeAssistants(cfg).length > 0;
  if (!hasGroups && !cfg.llm_base_url && !hasAssistants) {
    onLog?.('[agent] llm_base_url missing — set your local LLM address in Agent config');
    onStatus?.({ running: false, error: 'llm_base_url missing' });
    return;
  }

  running = true;
  _onStatus?.({ running: true });
  log(`[agent] starting: ${cfg.name || 'unnamed'}`);
  // 后台预拉公网 IP，供首次/下次注册使用，不阻塞 connect
  fetchPublicIp().catch(() => {});
  connect(cfg);
}

function stop() {
  if (!running) return;
  running = false;
  clearReconnectTimer();
  reconnectAttempt = 0;
  if (ws) { ws.close(); ws = null; }
  log('[agent] stopped');
  _onStatus?.({ running: false });
}

function isRunning() { return running; }

module.exports = {
  start, stop, isRunning, getStats, resetSuffixFromHeaders, reconnectWithLatestConfig,
  runHiredTask, cancelAgentTask, refreshMeshHireCap,
  listContributeTasks,
  resolveContributeTrace,
};
