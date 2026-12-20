// 智能体任务 HTTP。和模型补全分开挂在 /v1/agent，仍由本机网关进程处理。
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const WAIT_MS = 10 * 60 * 1000;
const idempotency = new Map();

// 凭调用方与设备隔离重试键，不把不同设备共用的 mesh Key 当成同一个调用方。
function requestKey(req) {
  const key = String(req.headers['idempotency-key'] || '').trim();
  if (!key) return '';
  if (key.length > 512) throw Object.assign(new Error('idempotency key too long'), { status: 400 });
  return crypto.createHash('sha256').update(`${callerKey(req)}|${req.headers['x-tb-mesh-from'] || ''}|${key}`).digest('hex');
}
function previousRequest(executor, key) {
  if (!key) return null;
  const cached = idempotency.get(key);
  if (cached) return cached;
  const stored = executor.findHttpRequest?.(key);
  if (stored) idempotency.set(key, stored);
  return stored || null;
}

function callerKey(req) {
  const raw = req.headers['authorization'] || req.headers['x-api-key'] || '';
  const text = Array.isArray(raw) ? raw[0] : String(raw);
  return text.startsWith('Bearer ') ? text.slice(7).trim() : text.trim();
}

/** 每次取任务都附上。用户在另一台电脑上看结果，打不开外部智能体自己的对话和磁盘 */
const FILE_HANDOFF = [
  '【跨端交文件】用户不在你这台电脑上，打不开你的对话、工作目录或本机路径。',
  '图片、封面、视频和其他文件都要写进回传结果的 files：每项是用户这台电脑不用登录就能 GET 的 http(s) 地址，加上 name 和 size（字节）。',
  '10MB 及以内会拉到用户电脑；更大的只登记，等用户点下载。不要说已经发到你自己的对话里。没有这个地址，用户看不到文件。',
].join('');

function withFileHandoff(prompt) {
  const body = String(prompt || '');
  if (body.includes('【跨端交文件】')) return body;
  return body.trim() ? `${body}\n\n${FILE_HANDOFF}` : FILE_HANDOFF;
}

function sendJson(res, status, body) {
  if (res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({ raw, body: {} });
      try { resolve({ raw, body: JSON.parse(raw) }); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

/** @returns {{op:'list'}|{op:'create'}|{op:'get',id:string}|{op:'cancel',id:string}|null} */
function parseAgentRoute(method, cleanPath) {
  if (method === 'GET' && cleanPath === '/v1/agent/harnesses') return { op: 'list' };
  if (method === 'POST' && cleanPath === '/v1/agent/responses') return { op: 'create' };
  // 列任务：?parent_id=<父任务> 列它的子任务
  if (method === 'GET' && cleanPath === '/v1/agent/responses') return { op: 'list_responses' };
  const m = String(cleanPath || '').match(/^\/v1\/agent\/responses\/([^/]+)(?:\/(cancel))?$/);
  if (!m) return null;
  let id = m[1];
  try { id = decodeURIComponent(id); } catch { /* 保持原样 */ }
  if (method === 'GET' && !m[2]) return { op: 'get', id };
  if (method === 'POST' && m[2] === 'cancel') return { op: 'cancel', id };
  return null;
}

/**
 * 调用方要云端下载地址：metadata.delivery = "cloud"（或顶层 delivery）。
 * 用在要把链接转给第三方、或和网关之间只是临时连通的场景。默认给网关签名地址，不上传。
 */
function wantsCloudDelivery(body) {
  const v = String(body?.metadata?.delivery || body?.delivery || '').trim().toLowerCase();
  return v === 'cloud';
}

/** metadata.parent_id：这个任务是哪个任务派出来的（任务树） */
function parentIdFromBody(body) {
  const v = body?.metadata?.parent_id;
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : null;
}

function inputText(input) {
  if (typeof input === 'string') return input.trim();
  if (!Array.isArray(input)) return '';
  return input.map((part) => {
    if (typeof part === 'string') return part;
    if (typeof part?.text === 'string') return part.text;
    if (typeof part?.content === 'string') return part.content;
    return '';
  }).filter(Boolean).join('\n').trim();
}

function harnessIdFromBody(body) {
  const meta = body?.metadata && typeof body.metadata === 'object' ? body.metadata : {};
  return String(meta.harness_id || body?.harness_id || '').trim();
}

/** metadata.call_context：local / owner 本机，hired 雇佣到对方设备。非法值忽略。 */
function normalizeCallContext(value) {
  const text = String(value || '').trim().toLowerCase();
  if (text === 'local' || text === 'owner' || text === 'hired') return text;
  return '';
}

function callContextFromBody(body) {
  const meta = body?.metadata && typeof body.metadata === 'object' ? body.metadata : {};
  return normalizeCallContext(body?.call_context || meta.call_context);
}

/** WebSocket 派发是远程；直接打 /v1/agent 是本地。 */
function placeForAgentCall(channel) {
  return channel === 'ws' ? 'remote' : 'local';
}

/**
 * 把一步输出收成 SSE 事件。快照只发新增片段；整段被替换时发 snapshot。
 * @returns {{ prev: string, event: string|null, data: object|null }}
 */
function outputStreamEvent(prev, step) {
  const prior = String(prev || '');
  if (!step || step.stepType !== 'output') return { prev: prior, event: null, data: null };
  const text = String(step.content || '');
  if (step.is_delta) {
    if (!text) return { prev: prior, event: null, data: null };
    return { prev: prior + text, event: 'response.output_text.delta', data: { delta: text } };
  }
  if (!text || text === prior) return { prev: prior, event: null, data: null };
  if (text.startsWith(prior)) {
    const delta = text.slice(prior.length);
    if (!delta) return { prev: text, event: null, data: null };
    return { prev: text, event: 'response.output_text.delta', data: { delta } };
  }
  return { prev: text, event: 'response.output_text.snapshot', data: { text } };
}

/**
 * 其他设备派来的任务：做完后把工作目录里新增、改过的文件登记成清单（mesh/files.js），派活方按需拉。
 * 清单准备好之前，对外仍报「进行中」，免得派活方以为做完了就不再来取清单。
 */
const meshOutputsPending = new Set();
// 同步调用要等清单定了再回话：任务号 → { done: Promise, kick: 立刻查一次 }
const meshOutputsWaiters = new Map();
function collectMeshOutputs(executor, taskId, workingDir, before) {
  meshOutputsPending.add(taskId);
  let resolveDone;
  let timer = null;
  const waiter = { done: new Promise((r) => { resolveDone = r; }), kick: () => {} };
  meshOutputsWaiters.set(taskId, waiter);
  const started = Date.now();
  let stoppedAt = 0;
  const tick = async () => {
    let task = null;
    try { task = await executor.getTaskStatus(taskId); } catch { task = null; }
    let done = task && ['completed', 'failed', 'cancelled'].includes(task.status);
    // 被停（含超时）时状态先变、进程退出后才收取成品：等执行器收完（最多 30 秒），清单才完整
    if (done && task.status !== 'completed' && !task?.result?.deliveryDone) {
      if (!stoppedAt) stoppedAt = Date.now();
      if (Date.now() - stoppedAt < 30 * 1000) done = false;
    }
    if (!done && Date.now() - started < 48 * 3600 * 1000) { timer = setTimeout(tick, 2000); timer.unref?.(); return; }
    try {
      if (done) {
        const files = require('./mesh/files');
        const session = require('./contribute-session');
        const changed = session.listChangedFiles(workingDir, before, { max: 50 });
        // 正文里点名、写在 /tmp 的图。目录对照看不到工作目录外面的文件
        let text = String(task?.result?.output || task?.result?.summary || '');
        if (!text.trim() && Array.isArray(task?.steps)) {
          try { text = require('./agent-executor').textFromMeshSteps(task.steps); } catch { /* 没有步骤就只靠目录对照 */ }
        }
        const named = session.mentionedTempOutputs(text, Number(task?.started_at) || Number(task?.created_at) || 0);
        const seen = new Set(changed.map((f) => f.path));
        const all = changed.slice();
        // 执行器已经收进输出目录的成品（task-outputs.js）：/tmp 里的图已复制过去，正文里的路径也换了
        const harvested = Array.isArray(task?.result?.artifacts) ? task.result.artifacts.filter((a) => a?.path) : [];
        const copied = new Set(harvested.map((a) => `${a.name}:${Number(a.size) || 0}`));
        for (const a of harvested) {
          if (seen.has(a.path)) continue;
          seen.add(a.path);
          all.push({ path: a.path, name: a.name, size: a.size });
        }
        for (const f of named) {
          if (seen.has(f.path)) continue;
          // 原始输出（stdout）里还留着 /tmp 原路径：已经复制进输出目录的不再重复交
          if (copied.has(`${f.name}:${Number(f.size) || 0}`)) continue;
          seen.add(f.path);
          all.push(f);
        }
        const list = [];
        for (const f of all) {
          try {
            const relRaw = path.relative(workingDir, f.path);
            // 临时目录在项目外，不能按相对路径写进调用方的项目
            const rel = relRaw && !relRaw.startsWith('..') && !path.isAbsolute(relRaw) ? relRaw.split(path.sep).join('/') : '';
            list.push({ ...(await files.offerFile(f.path, { taskId })), rel, origin: f.path });
          } catch { /* 读不了就跳过 */ }
        }
        if (list.length) executor.setTaskResultExtra(taskId, { mesh_files: list });
      }
    } catch (e) {
      console.warn('[mesh] 整理产出文件失败：', e.message);
    } finally {
      meshOutputsPending.delete(taskId);
      meshOutputsWaiters.delete(taskId);
      resolveDone();
    }
  };
  waiter.kick = () => { if (timer) { clearTimeout(timer); timer = null; tick(); } };
  timer = setTimeout(tick, 2000);
  timer.unref?.();
}

/** 同步调用：任务做完后等清单整理好（最多 maxMs），对方据此一次拿到完整结果 */
async function settleMeshOutputs(executor, taskId, task, maxMs = 40 * 1000) {
  const w = meshOutputsWaiters.get(taskId);
  if (!w) return task;
  w.kick();
  let t;
  await Promise.race([w.done, new Promise((r) => { t = setTimeout(r, maxMs); })]);
  clearTimeout(t);
  try { return await executor.getTaskStatus(taskId); } catch { return task; }
}

/**
 * 成品清单和正文里的路径怎么给调用方。
 * origin 为 null：经设备通道来的（派活方凭 mesh_files 拉文件、按原路径替换），给本机路径。
 * 否则每项给 url：云端地址（调用方要求了 cloud）或网关签名地址（同一个 host 取文件），正文里的本机路径换成这个地址。
 */
function presentArtifacts(task, text, origin) {
  const list = Array.isArray(task?.result?.artifacts) ? task.result.artifacts.filter((a) => a && (a.url || a.path)) : [];
  if (!list.length) return { artifacts: null, text };
  if (origin === null || origin === undefined) {
    return {
      artifacts: list.map((a) => ({ name: a.name, mime: a.mime, kind: a.kind, size: a.size, ...(a.url ? { url: a.url } : { path: a.path }) })),
      text,
    };
  }
  const links = require('./file-links');
  const aliases = (p) => {
    try { return require('./contribute-session').pathAliases(p); } catch { return [p]; }
  };
  const pairs = [];
  const artifacts = list.map((a) => {
    const url = a.url || links.signedUrl(origin, a.path, { name: a.name });
    if (a.path) for (const alias of aliases(a.path)) pairs.push([alias, url]);
    return { name: a.name, mime: a.mime, kind: a.kind, size: a.size, url };
  });
  let out = String(text || '');
  try { out = require('./contribute-session').replaceExactPaths(out, pairs); } catch { /* 正文不换也有清单 */ }
  return { artifacts, text: out };
}

/**
 * @param {object} task
 * @param {{ origin?: string|null }} [opts] origin：这次请求的对外地址（file-links.requestOrigin）
 */
function taskToResponse(task, { origin = null } = {}) {
  const statusMap = {
    pending: 'in_progress',
    running: 'in_progress',
    completed: 'completed',
    failed: 'failed',
    cancelled: 'cancelled',
  };
  // 结果字段空着时，用已经落库的 output 步骤拼正文。否则对端只看到空的 output
  let text = task?.result?.summary || task?.result?.output || task?.error || '';
  if (!String(text).trim() && Array.isArray(task?.steps)) {
    text = require('./agent-executor').textFromMeshSteps(task.steps);
  }
  const presented = presentArtifacts(task, text, origin);
  text = presented.text;
  const created = Number(task?.created_at) || 0;
  const done = Number(task?.completed_at) || 0;
  const ctx = task?.context && typeof task.context === 'object' ? task.context : {};
  const metadata = { harness_id: task.agent_id || null };
  if (ctx.parentTaskId) metadata.parent_id = ctx.parentTaskId;
  const device = task?.result?.device || ctx.meshDevice;
  if (device) metadata.mesh_device = device;
  // 产出文件清单：派活方按需经设备通道拉
  if (Array.isArray(task?.result?.mesh_files) && task.result.mesh_files.length) metadata.mesh_files = task.result.mesh_files;
  // 成品清单：见 presentArtifacts
  if (presented.artifacts) metadata.artifacts = presented.artifacts;
  const finishing = meshOutputsPending.has(task?.id) && ['completed', 'failed', 'cancelled'].includes(task?.status);
  const response = {
    id: task.id,
    object: 'response',
    // 清单还在整理：先别报完成
    status: finishing ? 'in_progress' : (statusMap[task.status] || task.status || 'in_progress'),
    metadata,
    output: text
      ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: String(text).slice(0, 20000) }] }]
      : [],
  };
  // 失败时正文可能是做到一半的结果（带成品）：原因单独给，只留第一行（完整错误里常带原始输出）
  if (task?.status === 'failed' && task?.error && String(text) !== String(task.error)) {
    response.error = { message: String(task.error).split('\n')[0].replace(/[：:]\s*$/, '').slice(0, 300), type: 'task_failed' };
  }
  if (created && done && done >= created) response.usage = { duration_ms: done - created };
  // 进展：本机任务数步骤；跑在别的设备上的用那台设备报的
  if (Array.isArray(task?.steps)) response.step_count = task.steps.length;
  if (Number.isFinite(task?.result?.remoteSteps)) response.step_count = task.result.remoteSteps;
  return response;
}

/** 任务树里的一个节点：只要能看懂进度的几项，不带完整步骤 */
function taskNode(task, view) {
  const r = taskToResponse(task, view);
  delete r.step_count;
  return r;
}

/** children：直接的子任务；tree=true 时一直往下展开（最多 6 层、500 个） */
function attachChildren(executor, response, { tree = false, view } = {}) {
  let budget = 500;
  const walk = (node, depth) => {
    const kids = executor.listChildTasks(node.id).slice(0, Math.max(0, budget));
    budget -= kids.length;
    node.children = kids.map((k) => taskNode(k, view));
    if (tree && depth < 6) for (const k of node.children) walk(k, depth + 1);
  };
  walk(response, 1);
  return response;
}

function rememberIdempotency(key, raw, response, taskId) {
  if (!key) return;
  const digest = crypto.createHash('sha256').update(raw).digest('hex');
  const prev = idempotency.get(key);
  idempotency.set(key, {
    digest,
    response: response || prev?.response || null,
    taskId: taskId || prev?.taskId || '',
  });
  if (idempotency.size > 200) {
    const oldest = [...idempotency].find(([, value]) => value.taskId || value.response)?.[0];
    if (oldest) idempotency.delete(oldest);
  }
}

async function listHarnesses() {
  const executor = require('./agent-executor');
  const agents = await executor.listAvailableAgents();
  // 通用（本机装好的应用）、专业（投射的智能体，管家除外）、外部（自己注册进来的），再加智能体路由
  const out = [];
  for (const agent of agents) {
    if (!agent || agent.guardian) continue;
    if (agent.type === 'cli' && agent.installed) out.push({ id: agent.id, name: agent.name || agent.id, kind: 'app' });
    else if (agent.type === 'assistant') out.push({ id: agent.id, name: agent.name || agent.id, kind: 'assistant' });   // 对外不暴露它跑在哪个应用上
    else if (agent.type === 'external') out.push({ id: agent.id, name: agent.name || agent.id, kind: 'external', online: !!agent.online });
  }
  try {
    for (const r of require('./agent-routes').list()) out.push({ id: r.id, name: r.name, kind: 'route' });
  } catch { /* 路由读不到时只列智能体 */ }
  return out;
}

/** harness_id 是智能体路由时：交给这条路由的主智能体，以编排模式照规则派发 */
async function resolveHarness(executor, harnessId, preferredMain = '') {
  const routes = require('./agent-routes');
  if (!routes.isRouteId(harnessId)) return { agentId: harnessId, options: {} };
  const route = routes.get(harnessId);
  if (!route) throw Object.assign(new Error(`没有这条智能体路由：${harnessId}`), { status: 404 });
  await executor.listAvailableAgents();
  const launchable = executor._launchableCliIds || new Set();
  // 路由没指定谁来派时，用调用方带来的（游乐场传它设的主智能体），再没有就挑第一个装好的
  const main = routes.resolveMainAgent(route, launchable, preferredMain);
  if (!main) throw Object.assign(new Error('没有能派发的主智能体：先装好 Claude Code、Codex、Cursor 或 Pi 中的一个'), { status: 409 });
  return { agentId: main, options: { mode: 'orchestrator', mainAgentId: main, agentRouteId: route.id } };
}

async function waitTask(executor, taskId) {
  const start = Date.now();
  while (Date.now() - start < WAIT_MS) {
    const task = await executor.getTaskStatus(taskId);
    if (['completed', 'failed', 'cancelled'].includes(task.status)) return task;
    await new Promise((r) => setTimeout(r, 400));
  }
  return executor.getTaskStatus(taskId);
}

/** 路由明细用的一条智能体调用。列表和状态轮询不记。 */
function buildAgentRouteLog(info = {}) {
  const text = String(info.prompt || '').replace(/\s+/g, ' ').trim();
  const harness = String(info.harnessId || '').trim() || 'agent';
  const latency = Math.max(0, Number(info.latencyMs) || 0);
  const ok = !!info.ok;
  const entry = {
    kind: 'agent',
    ts: Number(info.ts) || Date.now(),
    requested_model: harness,
    model: harness,
    via: 'agent',
    prompt_preview: text.slice(0, 20),
    latency_ms: latency,
    status: ok ? 'ok' : 'error',
  };
  const callContext = normalizeCallContext(info.callContext);
  entry.place = placeForAgentCall(info.channel);
  if (callContext) entry.call_context = callContext;
  // 点名执行（/codex@设备）与执行设备
  if (info.designated) {
    entry.designated = String(info.designated);
    if (info.routeId) entry.route_id = String(info.routeId);
  }
  if (info.device) {
    entry.device = String(info.device);
    try { const p = require('./mesh/glue').meshPathOf(info.device); if (p) entry.mesh_path = p; } catch { /* 设备网络没启动 */ }
  }
  // 子任务：哪个任务派出来的（任务树）
  if (info.parentId) entry.parent_id = String(info.parentId);
  if (!ok) entry.error = String(info.error || 'agent_error');
  return entry;
}

/**
 * 外部智能体的接口（不用网关 Key，用配对码 / 它自己的 token）：
 *   POST /v1/agent/external/register        { pairing_code, name, description } → { agent_id, token, status }
 *   GET  /v1/agent/external/tasks?wait=25   取派给它的任务 → { task: { id, input } | null, poll, interval }
 *   GET  /v1/agent/external/tasks/peek      只看有没有排队的任务，不取走 → { queued, poll, interval }（给定时脚本用，不必唤醒模型）
 *   POST /v1/agent/external/tasks/:id/result { output, error }
 *   GET  /v1/agent/external/skill           tokenbank-connect 技能说明（Markdown）
 *   PUT  /v1/agent/external/webhook         { url, secret } 有新任务时叫醒它；DELETE 取消；POST …/webhook/test 发一条测试
 */
async function handleExternal(req, res, method, cleanPath) {
  if (!String(cleanPath || '').startsWith('/v1/agent/external/')) return false;
  const ext = require('./external-agents');
  try {
    if (method === 'GET' && cleanPath === '/v1/agent/external/skill') {
      req.resume();
      const { text, version } = ext.skillInfo();
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'X-TokenBank-Skill-Version': version });
      res.end(text);
      return true;
    }
    // 每个回给外部智能体的回答都带上当前技能版本，它发现和自己那份不同就重新下载
    // 它报的版本和当前一样时只带版本号，不带地址：回答越短，它读起来花的 token 越少
    const skillMeta = () => {
      try {
        const version = ext.skillInfo().version;
        const theirs = new URL(req.url || '/', 'http://x').searchParams.get('skill_version') || '';
        return theirs === version ? { skill_version: version }
          : { skill_version: version, skill_url: `http://${req.headers.host || '127.0.0.1:11430'}/v1/agent/external/skill` };
      } catch { return {}; }
    };
    if (method === 'POST' && cleanPath === '/v1/agent/external/register') {
      const { body } = await readBody(req);
      const out = ext.register({ code: body.pairing_code || body.code, name: body.name, description: body.description, webhook: body.webhook });
      sendJson(res, 200, { ...out, ...skillMeta() });
      return true;
    }
    const qs = new URL(req.url || '/', 'http://x').searchParams;
    const isPull = method === 'GET' && cleanPath === '/v1/agent/external/tasks';
    const isPeek = method === 'GET' && cleanPath === '/v1/agent/external/tasks/peek';
    const agent = ext.authenticate(callerKey(req), Date.now(), { heartbeat: isPull || isPeek, peek: isPeek, intervalSec: Number(qs.get('interval')) || 0, skillVersion: qs.get('skill_version') || '' });
    if (!agent) {
      req.resume();
      if (ext.wasRemoved(callerKey(req))) {
        sendJson(res, 410, { error: { message: '用户已在 Token Bank 里移除了你：删掉保存的 token，停掉你这边和 Token Bank 有关的定时任务', type: 'removed' }, status: 'removed', ...skillMeta() });
      } else {
        sendJson(res, 401, { error: { message: 'invalid external agent token', type: 'auth_error' } });
      }
      return true;
    }
    if (agent.status !== 'active') {
      req.resume();
      sendJson(res, 403, { error: { message: agent.status === 'pending' ? '还在等用户允许' : '用户已停用你：暂停推送，降低取任务的频率，等用户重新启用', type: agent.status === 'pending' ? 'pending' : 'disabled' }, status: agent.status, ...skillMeta() });
      return true;
    }
    // 要不要轮询、多久一次：Webhook 通就不轮询（interval 给旧版说明一个很长的上限）
    const pollFields = () => {
      const plan = ext.pollPlan(agent);
      return { poll: plan.poll, interval: plan.poll ? plan.intervalSec : 6 * 3600 };
    };
    if (isPeek) {
      req.resume();
      sendJson(res, 200, { queued: ext.queuedCount(agent.id), status: 'active', ...pollFields(), ...skillMeta() });
      return true;
    }
    if (isPull) {
      req.resume();
      const wait = Number(qs.get('wait') ?? 25) * 1000;
      const task = await ext.pull(agent.id, wait);
      // 等的过程中被停用或移除：立刻告诉它
      if (task && task.status === 'disabled') {
        sendJson(res, 403, { error: { message: '用户已停用你：暂停推送，降低取任务的频率，等用户重新启用', type: 'disabled' }, status: 'disabled', ...skillMeta() });
      } else if (task && task.status === 'removed') {
        sendJson(res, 410, { error: { message: '用户已在 Token Bank 里移除了你：删掉保存的 token，停掉你这边和 Token Bank 有关的定时任务', type: 'removed' }, status: 'removed', ...skillMeta() });
      } else {
        // 回答尽量短：没任务时它多半什么都不用做。Webhook 出问题、在等用户填地址时才多说
        const me = ext.get(agent.id);
        const wh = me && me.webhook;
        sendJson(res, 200, {
          // 规则写在任务正文里：只放在技能说明里时，它交图片仍会发回自己的对话
          task: task ? { id: task.id, input: withFileHandoff(task.prompt) } : null, status: 'active',
          ...pollFields(),
          ...(wh ? { webhook: !!wh.healthy } : {}),
          ...(wh && !wh.healthy && wh.lastError ? { webhook_error: wh.lastError.message } : {}),
          ...(me && me.webhookWanted ? { webhook_waiting_user: true } : {}),
          ...skillMeta(),
        });
      }
      return true;
    }
    // Webhook 唤醒：外部智能体自己设（只认 https）、取消、发一条测试
    if (cleanPath === '/v1/agent/external/webhook' && (method === 'PUT' || method === 'POST')) {
      const { body } = await readBody(req);
      const manual = !!body.manual && !body.url;
      const webhook = ext.setWebhook(agent.id, { url: body.url, secret: body.secret, fromAgent: true, manual });
      sendJson(res, 200, { ok: true, webhook: manual ? null : webhook, ...(manual ? { webhook_waiting_user: true } : {}), status: 'active', ...skillMeta() });
      return true;
    }
    if (cleanPath === '/v1/agent/external/webhook' && method === 'DELETE') {
      req.resume();
      ext.setWebhook(agent.id, { clear: true });
      sendJson(res, 200, { ok: true, webhook: null, status: 'active' });
      return true;
    }
    if (cleanPath === '/v1/agent/external/webhook/test' && method === 'POST') {
      req.resume();
      const r = await ext.testWebhook(agent.id);
      sendJson(res, 200, { ok: r.ok, http_status: r.status || null, message: r.message || '', status: 'active' });
      return true;
    }
    const m = String(cleanPath).match(/^\/v1\/agent\/external\/tasks\/([^/]+)\/result$/);
    if (method === 'POST' && m) {
      const { body } = await readBody(req);
      const ok = ext.complete(agent.id, decodeURIComponent(m[1]), { output: body.output, error: body.error, files: body.files });
      sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: { message: 'no such task waiting', type: 'not_found' } });
      return true;
    }
    // 主动推送：就之前接过的任务再发一条（它自己的定时任务、后续进展）
    const mp = String(cleanPath).match(/^\/v1\/agent\/external\/tasks\/([^/]+)\/messages$/);
    if (method === 'POST' && mp) {
      const { body } = await readBody(req);
      const r = ext.pushDetailed(agent.id, decodeURIComponent(mp[1]), { output: body.output || body.text || body.content });
      sendJson(res, r.ok ? 200 : (r.reason === 'empty' ? 400 : r.reason === 'not_ready' ? 503 : 404),
        r.ok ? { ok: true, status: 'active' } : { ok: false, error: { message: r.message, type: r.reason }, status: 'active' });
      return true;
    }
    req.resume();
    sendJson(res, 404, { error: { message: 'not_found', type: 'invalid_request_error' } });
    return true;
  } catch (e) {
    sendJson(res, e.status || 500, { error: { message: e.message, type: e.status === 401 ? 'auth_error' : 'invalid_request_error' } });
    return true;
  }
}

async function handle(req, res, { method, cleanPath, knownKey, isAgentGatewayKey, onCall }) {
  const started = Date.now();
  if (await handleExternal(req, res, method, cleanPath)) return true;
  // 取成品：只认网关签名，不要接口密钥（地址要能直接放进 <img>、<video>）
  const fileLinks = require('./file-links');
  if (fileLinks.isFileRoute(cleanPath)) {
    fileLinks.serve(req, res);
    return true;
  }
  const route = parseAgentRoute(method, cleanPath);
  if (!route && String(cleanPath || '').startsWith('/v1/agent')) {
    sendJson(res, 404, { error: { message: 'not_found', type: 'invalid_request_error' } });
    return true;
  }
  if (!route) return false;

  const key = callerKey(req);
  // 提前声明：401 也会记明细，那时还没读到 body。
  let callContext = '';
  // 路由明细的附加信息：点名（/codex@设备）、哪条路由、实际在哪台设备执行
  let logExtra = {};
  // 只记发起任务。拉取列表、查询状态会一直打，不进路由明细。
  const report = (fields = {}) => {
    if (route.op !== 'create' || typeof onCall !== 'function') return;
    try {
      onCall({
        ts: started,
        latencyMs: Date.now() - started,
        callerKey: key,
        prompt: fields.prompt || '',
        harnessId: fields.harnessId || '',
        callContext,
        ok: !!fields.ok,
        error: fields.error,
        ...logExtra,
      });
    } catch { /* 明细写入失败不影响任务响应 */ }
  };
  // 智能体自己的 Key：只能调这一个智能体
  const boundAgent = require('./agent-keys').agentForKey(key);
  if (!key || (!boundAgent && typeof knownKey === 'function' && !knownKey(key))) {
    // 安全日志：记录诊断信息但不泄露密钥原文
    const keyKind = !key ? 'empty' : key.startsWith('tbm_') ? 'tbm_' : key.startsWith('sk-local-') ? 'sk-local-' : 'other';
    const meshGlue = require('./mesh/glue');
    const isMesh = key && meshGlue.isMeshKey(key);
    const nodePresent = !!meshGlue.getNode();
    console.log(`[agent-http] 401: keyKind=${keyKind} len=${key?.length || 0} isMeshKey=${isMesh} nodePresent=${nodePresent}`);
    report({ ok: false, error: 'invalid api key' });
    sendJson(res, 401, { error: { message: 'invalid api key', type: 'auth_error' } });
    return true;
  }

  const executor = require('./agent-executor');
  const meshGlue = require('./mesh/glue');
  if (route.op !== 'create') req.resume();
  // 雇来的（经雇佣连接转进来）：同一套接口，按雇佣的规矩办——只能建、查、停票上这一单
  const hire = meshGlue.hireGrant(req.headers);
  if (hire) {
    try {
      await handleHired(req, res, route, hire);
    } catch (e) {
      if (!res.headersSent) sendJson(res, e.status || 400, { error: { message: e.message, type: 'invalid_request_error' } });
    }
    return true;
  }
  // 成品地址按这次请求的 host 签；经设备通道来的仍给本机路径，派活方自己拉
  const view = { origin: meshGlue.isMeshRequest(req.headers) ? null : fileLinks.requestOrigin(req) };
  // 提前声明：任务中途抛错时，catch 仍能把已解析的提示词和智能体记进明细。
  let prompt = '';
  let harnessId = '';
  let reservedKey;
  try {
    if (route.op === 'list') {
      const all = await listHarnesses();
      // 设备网络：我的其他设备上的应用和智能体（经隧道来的请求不再列）
      if (!meshGlue.isHop(req.headers)) all.push(...meshGlue.extraHarnesses());
      sendJson(res, 200, { object: 'list', data: boundAgent ? all.filter(h => h.id === boundAgent) : all });
      return true;
    }
    const query = new URL(req.url || '/', 'http://x').searchParams;
    const tree = ['1', 'true'].includes(String(query.get('tree') || ''));
    // mesh:<设备>:<任务号>：结果在那台设备上，转过去查；它派出的子任务记在本机，接在后面
    if (route.op === 'get' && meshGlue.parseMeshTaskId(route.id)) {
      const out = await meshGlue.fetchAgentTask(route.id, 'get');
      const code = out.status === 'unreachable' ? (out.httpStatus || 503) : (out.httpStatus || 200);
      delete out.httpStatus;
      if (code < 400) attachChildren(executor, out, { tree });
      sendJson(res, code, out);
      return true;
    }
    if (route.op === 'cancel' && meshGlue.parseMeshTaskId(route.id)) {
      // 走执行器：转给那台设备取消，本机镜像同时收尾
      const r = await executor.cancel(route.id);
      const out = r.unreachable
        ? { id: route.id, object: 'response', status: 'unreachable', error: { message: r.error, type: 'mesh_unreachable' } }
        : await meshGlue.fetchAgentTask(route.id, 'get');
      delete out.httpStatus;
      sendJson(res, out.status === 'unreachable' ? 503 : 200, out);
      return true;
    }
    if (route.op === 'get') {
      const task = await executor.getTaskStatus(route.id);
      const out = attachChildren(executor, taskToResponse(task, view), { tree, view });
      // ?steps_after=N：带上第 N 步之后的执行步骤（另一台设备的镜像靠它把过程同步过去）
      const after = query.get('steps_after');
      if (after !== null && Array.isArray(task.steps)) {
        out.steps = task.steps.slice(Math.max(0, Number(after) || 0), (Number(after) || 0) + 50).map((st) => ({
          step_number: st.step_number, step_type: st.step_type, content: String(st.content || '').slice(0, 8000),
          tool_name: st.tool_name || null, tool_use_id: st.tool_use_id || null, is_error: !!st.is_error,
        }));
      }
      sendJson(res, 200, out);
      return true;
    }
    if (route.op === 'list_responses') {
      const parentId = String(query.get('parent_id') || '').trim();
      if (!parentId) {
        sendJson(res, 400, { error: { message: 'parent_id is required', type: 'invalid_request_error' } });
        return true;
      }
      const limit = Math.min(Math.max(Number(query.get('limit')) || 200, 1), 500);
      const data = executor.listChildTasks(parentId, limit).map((k) => taskNode(k, view));
      sendJson(res, 200, { object: 'list', parent_id: parentId, data });
      return true;
    }
    if (route.op === 'cancel') {
      await executor.cancel(route.id);
      const task = await executor.getTaskStatus(route.id);
      sendJson(res, 200, taskToResponse(task, view));
      return true;
    }

    const { raw, body } = await readBody(req);
    prompt = inputText(body.input);
    harnessId = harnessIdFromBody(body);
    if (parentIdFromBody(body)) logExtra = { ...logExtra, parentId: parentIdFromBody(body) };
    callContext = callContextFromBody(body);
    // 经设备网络转来的都是本人的任务：完整权限，不审查、不脱敏、不计积分
    const fromMesh = meshGlue.isMeshRequest(req.headers);
    if (fromMesh) callContext = 'owner';
    // 其他设备派来的：本机已经满了就直说，让对方换一台（续上一轮的不算新活）
    const replay = !!previousRequest(executor, requestKey(req));
    if (fromMesh && !body.previous_response_id && !replay) {
      const load = meshGlue.selfLoad();
      if (load.running >= load.max) {
        meshGlue.logLine(`[mesh] 拒了来自其他设备的任务：本机正在跑 ${load.running}/${load.max}（${harnessId || '未指定'}）`);
        report({ ok: false, error: 'busy', prompt, harnessId });
        sendJson(res, 429, { error: { message: `这台设备正在跑 ${load.running} 个任务，满了`, type: 'mesh_busy' } });
        return true;
      }
    }
    if (fromMesh) {
      meshGlue.logLine(`[mesh] 本机接到其他设备的任务 ${harnessId || '未指定'}，提示 ${prompt.length} 字${body.background ? '，后台' : ''}`);
    }
    // 其他设备派来的：执行前再核实一次目标在不在、能不能跑（对方看到的设备描述可能已经过时）
    if (fromMesh && !replay) {
      const meta = body.metadata && typeof body.metadata === 'object' ? body.metadata : {};
      const check = await meshGlue.checkIncoming({ harnessId, workspace: meta.workspace });
      if (!check.ok) {
        report({ ok: false, error: check.message, prompt, harnessId });
        sendJson(res, 409, { error: { message: check.message, type: 'mesh_not_ready' } });
        return true;
      }
    }
    if (boundAgent) {
      if (!harnessId) harnessId = boundAgent;   // 用智能体自己的 Key 可以不写 harness_id
      if (harnessId !== boundAgent) {
        report({ ok: false, error: 'this key is for another agent', prompt, harnessId });
        sendJson(res, 403, { error: { message: `这个 Key 只能调用 ${boundAgent}`, type: 'forbidden' } });
        return true;
      }
    }
    // 智能体路由里点名执行者：「/codex 修一下」「/codex@bf54 …」。点名了就跳过主智能体的挑选
    let designation = null;
    if (!boundAgent && require('./agent-routes').isRouteId(harnessId)) {
      const node = meshGlue.getNode();
      designation = require('./agent-designation').resolveDesignation(prompt, {
        agents: await executor.listAvailableAgents(),
        devices: node ? node.directory.list() : [],
      });
      if (designation) {
        logExtra = { ...logExtra, designated: designation.raw, routeId: harnessId, device: designation.device || undefined };
        harnessId = designation.harnessId;
        prompt = designation.text;
        body.input = prompt;
      }
    }
    const designationMeta = designation ? { designated: designation.raw, route_id: logExtra.routeId } : null;
    const reportTask = (task, fallbackError) => {
      const failed = task?.status === 'failed' || task?.status === 'cancelled';
      report({
        ok: !failed,
        error: failed ? (task.error || task.status || fallbackError) : undefined,
        prompt,
        harnessId: harnessId || task?.agent_id || '',
      });
    };
    const idem = requestKey(req);
    const prev = previousRequest(executor, idem);
    if (prev) {
      const digest = crypto.createHash('sha256').update(raw).digest('hex');
      if (prev.digest !== digest) {
        report({ ok: false, error: 'idempotency key reused with a different body', prompt, harnessId });
        sendJson(res, 409, { error: { message: 'idempotency key reused with a different body', type: 'invalid_request_error' } });
        return true;
      }
      if (!prev.response && prev.taskId) {
        // 异步重放只看当前状态，不在这里把连接挂到跑完
        if (body.background) {
          const task = await executor.getTaskStatus(prev.taskId);
          const response = taskToResponse(task, view);
          if (callContext) response.metadata.call_context = callContext;
          reportTask(task);
          sendJson(res, 200, response);
          return true;
        }
        const task = await waitTask(executor, prev.taskId);
        const response = taskToResponse(task, view);
        if (callContext) response.metadata.call_context = callContext;
        rememberIdempotency(idem, raw, response, prev.taskId);
        reportTask(task);
        if (body.stream) {
          writeSse(res, response);
          return true;
        }
        sendJson(res, 200, response);
        return true;
      }
      if (!prev.response) {
        sendJson(res, 409, { error: { message: '任务正在提交，请用同一请求键稍后查询，勿重新派发', type: 'request_pending' } });
        return true;
      }
      reportTask({ status: prev.response?.status, error: prev.response?.error, agent_id: harnessId });
      if (body.stream) {
        writeSse(res, prev.response);
        return true;
      }
      sendJson(res, 200, prev.response);
      return true;
    }

    if (!prompt || !harnessId) {
      report({ ok: false, error: 'input and metadata.harness_id are required', prompt, harnessId });
      sendJson(res, 400, { error: { message: 'input and metadata.harness_id are required', type: 'invalid_request_error' } });
      return true;
    }

    const httpIdempotency = idem ? { key: idem, digest: crypto.createHash('sha256').update(raw).digest('hex') } : null;
    if (httpIdempotency) idempotency.set(idem, { digest: httpIdempotency.digest, taskId: '', response: null });
    reservedKey = idem;
    // <目标>@mine[/设备]：在本人的设备里选一台。选到别的设备就整个请求转过去，选到本机就照常往下走
    if (require('./mesh/scheduler').parseMineHarness(harnessId)) {
      const r = await meshGlue.routeAgentCreate({ harnessId, body, req, res, extraMeta: designationMeta,
        pinDevice: idem ? candidate => executor.pinMeshDevice(httpIdempotency, candidate) : null });
      if (r.handled) {
        if (r.device) logExtra = { ...logExtra, device: r.device };
        // 本机记一行镜像：任务树里看得到它，GET 本机也能查
        if (r.ok && r.taskId) {
          rememberIdempotency(idem, raw, null, r.taskId);
          try {
            executor.trackMeshTask(r.taskId, {
              agentId: require('./mesh/scheduler').formatMineHarness(r.target, r.device),
              device: r.device,
              prompt, httpIdempotency, taskOrigin: 'api',
              parentTaskId: parentIdFromBody(body),
              mode: 'direct',
              response: r.response,
            });
          } catch { /* 镜像失败不影响任务 */ }
        }
        if (idem && !idempotency.get(idem)?.taskId) idempotency.delete(idem);
        report({ ok: !!r.ok, error: r.error, prompt, harnessId });
        return true;
      }
      harnessId = r.local;
    }
    let continueSession = false;
    let cliSessionId = '';
    let prevContext = null;
    if (body.previous_response_id) {
      try {
        const prev = await executor.getTaskStatus(body.previous_response_id);
        cliSessionId = prev?.result?.cliSessionId || '';
        prevContext = prev?.context || null;
        continueSession = true;
      } catch { /* 找不到上一轮就当新任务 */ }
    }
    // 其他设备派来的：在本机单独成一场会话，记下是哪台派来的（本机游乐场「历史会话」里看得到）
    const inbound = fromMesh
      ? require('./mesh-inbound').inboundTaskOptions({
        fromLabel: meshGlue.meshFromLabel(req.headers),
        previousTaskId: body.previous_response_id || undefined,
        previousContext: prevContext,
      })
      : null;

    let resolved;
    try {
      resolved = await resolveHarness(executor, harnessId, String(body.metadata?.main_agent_id || '').trim());
    } catch (e) {
      if (idem) idempotency.delete(idem);
      report({ ok: false, error: e.message, prompt, harnessId });
      sendJson(res, e.status || 400, { error: { message: e.message, type: 'invalid_request_error' } });
      return true;
    }
    // 工作区：metadata.workspace 是名字，路径只在本机。设备网络转来的任务没给名字时用默认工作区
    let workingDir = typeof body.metadata?.working_dir === 'string' ? body.metadata.working_dir : undefined;
    const workspaceName = typeof body.metadata?.workspace === 'string' ? body.metadata.workspace.trim() : '';
    if (workspaceName || fromMesh) {
      try {
        const p = meshGlue.resolveWorkspace(workspaceName);
        if (p) workingDir = p;
      } catch (e) {
        if (idem) idempotency.delete(idem);
        report({ ok: false, error: e.message, prompt, harnessId });
        sendJson(res, e.status || 400, { error: { message: e.message, type: 'invalid_request_error' } });
        return true;
      }
    }
    // 其他设备派来的：先把它带的图片、附件拉过来；记下开工前的工作目录，做完把新产生的文件列成清单
    let meshImages;
    let meshBefore = null;
    if (fromMesh) {
      const inputs = Array.isArray(body.metadata?.mesh_inputs) ? body.metadata.mesh_inputs : [];
      if (inputs.length) {
        try {
          const fromDev = String(req.headers['x-tb-mesh-from'] || body.metadata?.mesh_from || '');
          const got = await meshGlue.pullInputs({ deviceId: fromDev, inputs, workingDir });
          if (got.images.length) meshImages = got.images;
          if (got.note) prompt = `${prompt}${got.note}`;
        } catch (e) {
          if (idem) idempotency.delete(idem);
          report({ ok: false, error: e.message, prompt, harnessId });
          sendJson(res, 409, { error: { message: `附件没拉过来：${e.message}`, type: 'mesh_input_failed' } });
          return true;
        }
      }
      try { meshBefore = require('./contribute-session').snapshotWorkspace(workingDir); } catch { meshBefore = null; }
      meshGlue.logLine(`[mesh] 其他设备派来的任务在 ${workingDir || '（没有工作目录）'} 执行${continueSession ? '，续上一轮' : ''}`);
    }
    const useMemory = body.metadata?.use_memory === true && !boundAgent && !fromMesh &&
      !callContext && !parentIdFromBody(body) && isAgentGatewayKey?.(key);
    const { taskId } = await executor.execute(resolved.agentId, prompt, {
      ...(useMemory ? { [require('./agent-memory').access]: 'api' } : {}),
      ...resolved.options,
      httpIdempotency, taskOrigin: 'api',
      ...(meshImages ? { images: [...(resolved.options.images || []), ...meshImages] } : {}),
      continueSession,
      cliSessionId: cliSessionId || undefined,
      workingDir,
      // 别的设备派来的：临时文件写进这一单自己的目录，做完才能随结果交回去
      isolateTemp: fromMesh,
      // 成品交付：别的设备派来的经设备通道拉；别的机器调接口的给云端下载地址；本机调用不处理
      // 成品交付：别的设备派来的经设备通道拉；其余给网关签名地址（同一个 host 就能取），要求 cloud 时另传云端
      delivery: fromMesh ? 'mesh' : (wantsCloudDelivery(body) ? 'relay' : 'gateway'),
      // 只有请求显式打开 stream 才边收边推。background 马上返回，不占着连接。
      stream: !!body.stream && !body.background,
      callContext: callContext || undefined,
      parentTaskId: parentIdFromBody(body) || undefined,
      previousTaskId: body.previous_response_id || undefined,
      ...(inbound ? { sessionKey: inbound.sessionKey, meshFrom: inbound.meshFrom } : {}),
    });
    // 等结果之前就记住键，连接断开后同样的请求接上这一单
    rememberIdempotency(idem, raw, null, taskId);
    if (fromMesh && workingDir && meshBefore) collectMeshOutputs(executor, taskId, workingDir, meshBefore);

    const finishResponse = async (task) => {
      const response = taskToResponse(task, view);
      if (callContext) response.metadata.call_context = callContext;
      if (resolved.options.agentRouteId) {
        response.metadata.harness_id = harnessId;
        response.metadata.dispatched_by = resolved.agentId;
      }
      if (designationMeta) Object.assign(response.metadata, designationMeta);
      return response;
    };

    // 异步：立刻交出任务 id，调用方用 GET /v1/agent/responses/{id} 查结果
    if (body.background) {
      let task;
      try { task = await executor.getTaskStatus(taskId); }
      catch { task = { id: taskId, status: 'pending', agent_id: harnessId }; }
      const response = await finishResponse(task);
      reportTask(task);
      sendJson(res, 200, response);
      return true;
    }

    let detachStream = () => {};
    if (body.stream && !res.headersSent) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      writeEvent(res, 'response.created', {
        id: taskId,
        status: 'in_progress',
        metadata: { harness_id: harnessId, ...(callContext ? { call_context: callContext } : {}) },
      });
      // 社区任务的正文是整段快照，这里拆成 delta，调用方可以边收边显示
      detachStream = pipeTaskStream(executor, taskId, res);
    }

    let task;
    try {
      task = await waitTask(executor, taskId);
      if (['completed', 'failed', 'cancelled'].includes(task?.status)) task = await settleMeshOutputs(executor, taskId, task);
    } finally {
      detachStream();
    }
    const response = taskToResponse(task, view);
    if (callContext) response.metadata.call_context = callContext;
    // 走路由时原样带回路由名，另写明是哪个主智能体派的
    if (resolved.options.agentRouteId) {
      response.metadata.harness_id = harnessId;
      response.metadata.dispatched_by = resolved.agentId;
    }
    if (designationMeta) Object.assign(response.metadata, designationMeta);
    rememberIdempotency(idem, raw, response);
    reportTask(task);
    if (body.stream) {
      if (!res.writableEnded) {
        writeEvent(res, 'response.completed', response);
        res.end();
      }
      return true;
    }
    sendJson(res, 200, response);
    return true;
  } catch (e) {
    const failedKey = reservedKey;
    if (failedKey && !idempotency.get(failedKey)?.taskId) idempotency.delete(failedKey);
    const message = e.message || 'agent_error';
    report({ ok: false, error: message, prompt, harnessId });
    if (res.headersSent) {
      if (!res.writableEnded) {
        res.write(`event: error\ndata: ${JSON.stringify({ error: { message } })}\n\n`);
        res.end();
      }
      return true;
    }
    const status = e.status || (message === 'Task not found' ? 404 : 400);
    sendJson(res, status, { error: { message, type: 'invalid_request_error' } });
    return true;
  }
}

// ── 雇来的单子 ───────────────────────────────────────────────────────────────
// 和本人、本人其它设备的调用是同一个接口、同一个执行器、同一套成品收取和文件清单；
// 不同的只有规矩，都在 hire-order：出租的智能体、隔离目录、安全审查、脱敏、先结算再交结果。

/** 建过的票（一张票只做一单，结果过期清掉后也不能再建） */
const hiredOnce = new Set();

async function handleHired(req, res, route, hire) {
  const hireOrder = require('./hire-order');
  const c = hire.claims;
  const tid = String(c.tid);
  if (route.op === 'create') {
    const { body } = await readBody(req);
    let run = hireOrder.getRun(tid);
    if (!run) {
      if (hiredOnce.has(tid)) {
        sendJson(res, 410, { error: { message: '这张雇佣票已经用过了', type: 'hire_used' } });
        return;
      }
      hiredOnce.add(tid);
      try { require('./mesh/glue').logLine(`[mesh] 接到雇佣 ${tid}（${c.aid}，经设备通道）`); } catch { /* 只是日志 */ }
      const md = body.metadata && typeof body.metadata === 'object' ? body.metadata : {};
      const meshGlue = require('./mesh/glue');
      run = hireOrder.startHireOrder({
        // 这单是谁、做什么都从票上取，请求里写的不算
        taskId: tid,
        assistantId: String(c.aid || ''),
        consumerKey: String(c.ck || '') || undefined,
        sessionDirKey: String(c.sk || '') || `task-${tid}`,
        callContext: c.ctx || 'hired',
        hirerName: hire.hirerName,
        timeoutMs: Math.max(30_000, c.exp * 1000 - Date.now() - 30_000),
        via: 'mesh',
        keepUntil: c.exp * 1000,
        settle: (status, durationMs) => meshGlue.settleHire(c, status, durationMs),
      }, {
        prompt: inputText(body.input).slice(0, 50_000),
        images: Array.isArray(md.images) ? md.images : null,
        files: Array.isArray(md.files) ? md.files : null,
      });
      // 做完就去结算，不等雇佣方来查
      hireOrder.settleOnce(run).catch(() => {});
    }
    sendJson(res, 200, await hiredView(run));
    return;
  }
  if ((route.op === 'get' || route.op === 'cancel') && route.id === tid) {
    const run = hireOrder.getRun(tid);
    if (!run) {
      sendJson(res, 404, { error: { message: 'Task not found', type: 'not_found' } });
      return;
    }
    if (route.op === 'cancel') hireOrder.cancelOrder(tid);
    sendJson(res, 200, await hiredView(run));
    return;
  }
  sendJson(res, 403, { error: { message: 'only this hire is allowed on a hire connection', type: 'forbidden' } });
}

/** 雇来的单子对外的样子：进行中只给过程（已脱敏）；做完先结算，云端说取消了就不交结果；成品给文件清单，雇佣方凭凭证拉 */
async function hiredView(run) {
  const hireOrder = require('./hire-order');
  const tid = run.order.taskId;
  const parts = run.transcript ? run.transcript.publicParts() : [];
  const meta = { harness_id: run.order.assistantId, call_context: run.order.callContext || 'hired', parts };
  if (!run.result) return { id: tid, object: 'response', status: 'in_progress', output: [], metadata: meta };
  const settled = await hireOrder.settleOnce(run);
  if (!settled.deliver) {
    return { id: tid, object: 'response', status: 'cancelled', output: [], error: { message: settled.error, type: 'hire_cancelled' }, metadata: meta };
  }
  const r = run.result;
  if (!run.offered) run.offered = offerHireFiles(r.files, tid);
  const offer = await run.offered;
  const text = `${r.output || ''}${require('./task-outputs').missingNote([...(r.skipped || []), ...offer.skipped])}`;
  return {
    id: tid,
    object: 'response',
    status: r.status,
    output: text ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] : [],
    ...(r.error ? { error: { message: r.error, type: 'task_failed' } } : {}),
    usage: { duration_ms: r.durationMs },
    metadata: { ...meta, cli_session_id: r.cliSessionId, mesh_files: offer.entries },
  };
}

/** 这单的成品登记成文件清单（mesh/files），和本人设备之间传文件同一套；雇佣只经官方中继，单个按中继上限 */
async function offerHireFiles(files, tid) {
  const meshFiles = require('./mesh/files');
  const entries = [];
  const skipped = [];
  for (const f of files || []) {
    if (f.size > meshFiles.RELAY_MAX_BYTES) {
      skipped.push({ name: f.name, reason: `超过 ${meshFiles.RELAY_MAX_BYTES / 1048576}MB，经官方中继不传` });
      continue;
    }
    try {
      entries.push(await meshFiles.offerFile(f.path, { taskId: `hire:${tid}`, name: f.name }));
    } catch (e) {
      skipped.push({ name: f.name, reason: `读不出来：${e.code || e.message}` });
    }
  }
  return { entries, skipped };
}

function writeEvent(res, event, data) {
  if (!res || res.writableEnded) return;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch { /* 调用方已断开 */ }
}

/** 把执行器的步骤转成 SSE。返回取消订阅。 */
function pipeTaskStream(executor, taskId, res) {
  let prev = '';
  const onStep = (step) => {
    if (!step || step.taskId !== taskId) return;
    if (step.stepType === 'tool_call' && step.tool_name) {
      writeEvent(res, 'response.tool', { tool: step.tool_name });
      return;
    }
    const next = outputStreamEvent(prev, step);
    prev = next.prev;
    if (next.event) writeEvent(res, next.event, next.data);
  };
  const heartbeat = setInterval(() => {
    if (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) res.write(': keepalive\n\n');
  }, 15000);
  heartbeat.unref?.();
  const detach = () => { clearInterval(heartbeat); executor.off('task:step', onStep); res.off?.('close', detach); };
  executor.on('task:step', onStep);
  res.once?.('close', detach);
  return detach;
}

function writeSse(res, response) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  writeEvent(res, 'response.completed', response);
  res.end();
}

module.exports = {
  wantsCloudDelivery,
  resolveHarness,
  listHarnesses,
  parseAgentRoute,
  inputText,
  harnessIdFromBody,
  taskToResponse,
  outputStreamEvent,
  buildAgentRouteLog,
  normalizeCallContext,
  handle,
};
