'use strict';

/**
 * 雇来的一单：出租方这一侧怎么执行、守什么规矩。
 *
 * 雇佣和本人设备远程执行走同一条链路（设备通道、执行器、成品收取 task-outputs、文件清单 mesh/files），
 * 区别只在这里：
 *   权限  —— 只接出租的智能体；按雇佣方、按会话隔离的工作目录，执行器关在沙箱里（clientId=contribute）；
 *            开工前和每一步都过智能管家审查；交回前抹掉本机路径和密钥；只交这一单自己目录里的成品。
 *   积分  —— 不在这里扣。设备通道的单子做完先找云端结算（settle），云端说已取消、已到期就不交结果；
 *            云端转发的单子由服务端结算。
 *
 * 两种送法都用它：
 *   设备通道（HTTP，和本人设备同一套接口）：agent-http 收到带雇佣身份的请求时调 startHireOrder / view；
 *   云端转发（/ws/worker 的 agent_task）：agent-worker 调 startHireOrder，把进度、结果换成老的消息。
 */

const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  assertAssistantContributed,
  contributedAppRuntime,
  RENTABLE_APPS,
} = require('./contribute-assistants');
const {
  resolveConsumerKey,
  contributeSessionKey,
  resolveSessionDirKey,
  ensureContributeWorkspace,
  snapshotWorkspace,
  harvestWorkspace,
} = require('./contribute-session');

const CONFIG_PATH = path.join(os.homedir(), '.llm-agent', 'config.json');
const POLL_MS = 400;

let logger = () => {};
/** 正在跑的单子：云端任务号 / 票上的任务号 → HireRun */
const runs = new Map();
/** 开工前就被取消的单子 */
const cancelledEarly = new Set();
/** 贡献页上「正在为别人做」的列表有变化时通知 */
const board = new EventEmitter();

function setLogger(fn) { logger = typeof fn === 'function' ? fn : () => {}; }
function log(line) { try { logger(line); } catch { /* 日志出错不影响任务 */ } }

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8')); } catch { return null; }
}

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

/** 雇来的任务记进路由明细，位置固定为远程。 */
function recordCall(info) {
  try {
    const { via: _via, ...rest } = info;
    require('./local-gateway').recordAgentRouteLog({ ...rest, channel: 'ws' });
  } catch (e) {
    log(`[agent] route log failed: ${e.message}`);
  }
}

/**
 * 执行过程分段：后一句另起一段，不盖掉前一句；思考和工具各自成段。
 * 对外的样子（publicParts）已经抹过路径和密钥。
 */
class Transcript {
  constructor(redact) {
    this.parts = [];
    this.redact = redact;
  }

  closeOpen() {
    const last = this.parts[this.parts.length - 1];
    if (last && last.open) last.open = false;
  }

  /** 正文 / 思考：增量接在当前段；快照只加长当前段，对不上就新开一段 */
  segment(type, content, isDelta, isSnapshot) {
    const c = String(content || '');
    if (!c) return;
    let part = this.parts[this.parts.length - 1];
    if (!part || part.type !== type || !part.open) {
      this.closeOpen();
      part = { type, text: '', open: true };
      this.parts.push(part);
    }
    if (isDelta) { part.text += c; return; }
    if (isSnapshot) {
      if (!part.text || c.startsWith(part.text)) { part.text = c; return; }
      if (part.text.startsWith(c)) return;
      part.open = false;
      this.parts.push({ type, text: c, open: true });
      return;
    }
    if (part.text.includes(c)) return;
    part.text = part.text ? `${part.text}\n${c}` : c;
  }

  tool(step) {
    const name = String(step.tool_name || 'tool').slice(0, 80);
    const detail = String(step.content || '').slice(0, 4000);
    const last = this.parts[this.parts.length - 1];
    if (last && last.type === 'tool' && last.open && last.name === name) {
      if (detail) last.detail = detail;
      return;
    }
    this.closeOpen();
    this.parts.push({ type: 'tool', name, detail, open: true });
  }

  toolResult(step) {
    const detail = String(step.content || '').slice(0, 4000);
    const last = [...this.parts].reverse().find((p) => p.type === 'tool');
    if (!last) {
      this.parts.push({
        type: 'tool', name: String(step.tool_name || 'tool').slice(0, 80), detail: '', result: detail, error: !!step.is_error, open: false,
      });
      return;
    }
    // 参数留在 detail，结果单独放，调用方才能把工具收成完成而不是「未收到结果」
    last.result = detail;
    last.error = !!step.is_error;
    last.open = false;
  }

  text() {
    return this.parts.filter((p) => p.type === 'text' && p.text).map((p) => p.text).join('\n\n');
  }

  publicParts() {
    const out = [];
    for (const p of this.parts) {
      if (p.type === 'tool') {
        if (!p.name && !p.detail) continue;
        out.push({
          type: 'tool',
          name: String(p.name || 'tool').slice(0, 80),
          detail: this.redact(String(p.detail || '').slice(0, 4000)),
          result: p.result ? this.redact(String(p.result).slice(0, 4000)) : undefined,
          done: !p.open,
          error: !!p.error,
        });
        continue;
      }
      const text = String(p.text || '');
      if (!text.trim()) continue;
      out.push({ type: p.type, text: this.redact(text.slice(0, 80_000)) });
    }
    return out;
  }
}

/**
 * 一单。事件：
 *   'progress' { text, parts, cliSessionId, event?, tool? } 正文和过程（已抹路径），80ms 节流
 * done：Promise<Result>，结果里的成品是本机路径，按送法另行打包：
 *   { status: completed|failed|cancelled|timeout|rejected, output, error, cliSessionId, files, skipped, durationMs }
 */
class HireRun extends EventEmitter {
  constructor(order) {
    super();
    this.order = order;
    this.started = Date.now();
    this.localId = null;
    this.workingDir = '';
    this.knownCli = String(order.cliSessionId || '').trim();
    this.lastProgressAt = 0;
    this.guardStopped = null;
    this.cancelled = false;
    this.settled = null;
    this.result = null;
    this.done = new Promise((resolve) => { this._resolve = resolve; });
  }

  redact(text) {
    const guard = require('./guardian/hire-guard');
    return guard.redact(String(text || ''), { workingDir: this.workingDir });
  }

  pushProgress(extra = {}) {
    const now = Date.now();
    if (!extra.force && now - this.lastProgressAt < 80) return;
    this.lastProgressAt = now;
    this.emit('progress', {
      text: this.redact(String(this.transcript?.text() || '').slice(0, 200_000)),
      parts: this.transcript ? this.transcript.publicParts() : [],
      cliSessionId: this.knownCli || undefined,
      ...(extra.event ? { event: extra.event } : {}),
      ...(extra.tool ? { tool: extra.tool } : {}),
    });
  }

  /** 雇佣方叫停：停掉本机进程。已经做出来的部分照常收取，结不结算看云端 */
  async cancel() {
    this.cancelled = true;
    if (this.localId) {
      try { await require('./agent-executor').cancel(this.localId); } catch (e) { log(`[agent] cancel failed: ${e.message}`); }
    }
  }

  finish(result) {
    if (this.result) return;
    this.result = { ...result, durationMs: Date.now() - this.started };
    this._resolve(this.result);
  }
}

/** 这单出租方本机的样子，给贡献页 */
function boardEntry(run) {
  return {
    id: run.order.taskId,
    assistantId: run.order.assistantId,
    name: contributeTaskName(run.order.assistantId),
    runtime: contributeTaskRuntime(run.order.assistantId),
    cliSessionId: run.knownCli || '',
    workingDir: run.workingDir,
    prompt: String(run.prompt || '').replace(/\s+/g, ' ').slice(0, 160),
    startedAt: run.started,
    via: run.order.via || 'cloud',
  };
}

function listOrders() {
  return [...runs.values()].filter((r) => r.workingDir && !r.result).map(boardEntry);
}

function getRun(taskId) { return runs.get(String(taskId || '')) || null; }

/** 按本机执行器任务号找单子（贡献页点开 Trace、设备通道查进度用） */
function runByLocalId(localId) {
  for (const r of runs.values()) if (r.localId === localId) return r;
  return null;
}

/**
 * 接一单。立即返回 HireRun；做完 run.done 落定。
 * @param {object} order 这单是谁、做什么。来自云端消息或雇佣票，调用方保证可信：
 *   { taskId, assistantId, consumerKey?, consumer_user_id?, sessionDirKey?, callContext, hirerName, timeoutMs,
 *     continueSession, cliSessionId, via: 'cloud'|'mesh', settle?: (status, durationMs) => Promise<{ok,status}> }
 * @param {{ prompt: string, images?: object[], files?: object[] }} input
 */
function startHireOrder(order, input) {
  const taskId = String(order.taskId || '').trim();
  const run = new HireRun({ ...order, taskId });
  run.prompt = String(input?.prompt || '').trim();
  if (taskId) {
    const previous = runs.get(taskId);
    // 同一单重连：先停掉还在跑的进程，避免两份 CLI 写同一个目录
    if (previous && !previous.result) previous.cancel().catch(() => {});
    runs.set(taskId, run);
  }
  execute(run, input).catch((e) => {
    log(`[agent] hire ${taskId} failed: ${e.message}`);
    run.finish({ status: 'failed', error: e.message, output: run.redact(String(run.transcript?.text() || '').slice(0, 200_000)), files: [], skipped: [] });
  }).finally(() => {
    board.emit('change');
    // 结果留一会儿：设备通道的雇佣方还要来取。云端转发的单子交完就没人再查
    const keepMs = order.via === 'mesh' ? Math.max(30 * 60 * 1000, (Number(order.keepUntil) || 0) - Date.now()) : 0;
    const drop = () => { if (runs.get(taskId) === run) runs.delete(taskId); };
    if (keepMs) setTimeout(drop, keepMs).unref?.(); else drop();
  });
  return run;
}

async function execute(run, input) {
  const { order } = run;
  const { taskId, assistantId } = order;
  const prompt = run.prompt;
  const note = (ok, error) => recordCall({
    ts: run.started, latencyMs: Date.now() - run.started, harnessId: assistantId, prompt, ok, error, callContext: order.callContext, via: order.via,
  });
  const reject = (error) => {
    note(false, error);
    run.finish({ status: 'rejected', error, output: '', files: [], skipped: [] });
  };
  if (!taskId || !assistantId || !prompt) { reject('missing task_id, assistant_id or prompt'); return; }
  try {
    assertAssistantContributed(loadConfig() || order.cfg || {}, assistantId);
    // app: 前缀只接受可出租的本机应用，避免落到不存在的资源
    if (String(assistantId).startsWith('app:') && !contributedAppRuntime(assistantId)) throw new Error(`app not rentable: ${assistantId}`);
  } catch (e) { reject(e.message); return; }

  // 按调用方，再按会话隔离。同一用户的两段对话不共用目录，成品和看图缓存都不会串
  const consumerKey = order.consumerKey || resolveConsumerKey({ consumer_user_id: order.consumer_user_id, task_id: taskId });
  const sessionDirKey = order.sessionDirKey || resolveSessionDirKey({ task_id: taskId });
  const sessionKey = contributeSessionKey(assistantId, consumerKey, sessionDirKey);
  const workingDir = ensureContributeWorkspace(assistantId, consumerKey, sessionDirKey);
  run.workingDir = workingDir;

  // 经云端转发来的大附件是 COS 下载地址：先拉到本机（校验大小和 sha256），审查和执行都用本机这份
  let inputs;
  try {
    inputs = await require('./cloud-files').fetchInputs(input.images, input.files);
  } catch (e) { reject(e.message); return; }

  // 智能管家：别人下发的任务先过安全审查，危险的不执行（规则见 guardian/hire-guard.js）
  const hireGuard = require('./guardian/hire-guard');
  const who = { consumer: consumerKey, name: order.hirerName || '', agent: contributeTaskName(assistantId), taskId };
  let verdict;
  try {
    verdict = hireGuard.screenTask({ prompt, files: inputs.files, workingDir, ...who });
  } catch (e) {
    verdict = { ok: false, message: hireGuard.REJECT_MESSAGE, hits: [{ id: 'error', label: e.message }] };
  }
  try { verdict = await hireGuard.reviewTask({ prompt, files: inputs.files, ...who }, verdict); } catch { /* 按规则的结论走 */ }
  if (!verdict.ok) {
    log(`[agent] agent_task ${taskId} blocked by guardian: ${(verdict.hits || []).map((h) => h.id).join(',')}`);
    reject(verdict.message);
    return;
  }

  // 开工前的文件清单。这轮新增或改过的文件都交付，不依赖正文是否写对了文件名
  const before = snapshotWorkspace(workingDir);
  log(`[agent] agent_task → ${taskId} assistant=${assistantId} consumer=${consumerKey} via=${order.via || 'cloud'} cwd=${workingDir}`);
  const executor = require('./agent-executor');
  run.transcript = new Transcript((t) => run.redact(t));

  let pendingCli = null;
  const rememberCli = (sid) => {
    if (!sid || sid === run.knownCli) return;
    run.knownCli = sid;
    board.emit('change');
    run.pushProgress({ force: true });
  };
  // 智能管家：执行中每一步也审；命中就立即终止这单
  const onStep = (step) => {
    if (!run.localId || !step || step.taskId !== run.localId) return;
    const st = String(step.stepType || '');
    if (!run.guardStopped && st === 'tool_call') {
      let hits = null;
      try { hits = hireGuard.screenStep(step, { prompt, workingDir, ...who }); } catch (e) { hits = [{ id: 'error', label: e.message }]; }
      if (hits) {
        run.guardStopped = hits;
        log(`[agent] agent_task ${taskId} stopped by guardian: ${hits.map((h) => h.id).join(',')}`);
        Promise.resolve(executor.cancel(run.localId)).catch(() => {});
        return;
      }
    }
    const t = run.transcript;
    if (st === 'output') { t.segment('text', step.content, !!step.is_delta, !!step.is_snapshot); run.pushProgress(); return; }
    if (st === 'thinking') { t.segment('thinking', step.content, !!step.is_delta, !!step.is_snapshot); run.pushProgress(); return; }
    if (st === 'tool_call') { t.tool(step); run.pushProgress({ force: true, event: 'tool', tool: step.tool_name || 'tool' }); return; }
    if (st === 'tool_result') { t.toolResult(step); run.pushProgress({ force: true, event: 'tool' }); }
  };
  // 会话号可能比本地任务号更早到，先记下来，对上后再写进当前任务
  const onCliSession = (ev) => {
    const sid = String(ev?.cliSessionId || '').trim();
    if (!sid) return;
    if (!run.localId) { pendingCli = { taskId: ev.taskId, sid }; return; }
    if (ev.taskId === run.localId) rememberCli(sid);
  };
  executor.on('task:step', onStep);
  executor.on('task:cliSession', onCliSession);
  const runningCli = () => {
    try { return String(executor.runningTasks?.get(run.localId)?.cli_session_id || '').trim(); } catch { return ''; }
  };
  try {
    board.emit('change');
    // 本机应用 app:<cli> 直接跑该 CLI；智能体仍走 assistant:<资源id>
    const appRuntime = contributedAppRuntime(assistantId);
    const { taskId: localId } = await executor.execute(appRuntime || `assistant:${assistantId}`, prompt, {
      mode: 'worker',
      clientId: 'contribute',
      sessionKey,
      workingDir,
      // 分享续聊带回上一轮 CLI 会话；没有 id 时用该工作目录最近一次（-c）
      continueSession: !!order.continueSession,
      cliSessionId: run.knownCli || undefined,
      images: inputs.images?.length ? inputs.images : undefined,
      files: inputs.files?.length ? inputs.files : undefined,
      callContext: String(order.callContext || '').trim().toLowerCase() || undefined,
    });
    run.localId = localId;
    if (pendingCli && pendingCli.taskId === localId) rememberCli(pendingCli.sid);
    if (run.cancelled || cancelledEarly.delete(taskId)) {
      run.cancelled = true;
      try { await executor.cancel(localId); } catch { /* 轮询会看到 cancelled */ }
    }

    // 比云端截止早一点交卷，已生成的正文才能在服务端放弃前送到调用方
    const timeoutMs = Math.max(30_000, Number(order.timeoutMs) || 10 * 60 * 1000);
    const localTimeoutMs = Math.max(20_000, timeoutMs - 20_000);
    const deadline = Date.now() + localTimeoutMs;
    let status = null;
    while (Date.now() < deadline) {
      status = await executor.getTaskStatus(localId);
      rememberCli(runningCli());
      if (['completed', 'failed', 'cancelled'].includes(status?.status)) break;
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
    const timedOut = !status || !['completed', 'failed', 'cancelled'].includes(status.status);
    if (timedOut) {
      run.pushProgress({ force: true });
      try { await executor.cancel(localId); } catch { /* ignore */ }
    }
    if (run.guardStopped) {
      // 被智能管家终止：不交回任何内容
      note(false, 'stopped by owner security policy');
      run.finish({ status: 'rejected', error: hireGuard.REJECT_MESSAGE, output: '', files: [], skipped: [] });
      return;
    }
    run.pushProgress({ force: true });
    const transcript = run.transcript.text();
    let body;
    if (timedOut) {
      body = transcript;
    } else {
      const output = status?.result?.summary || status?.result?.output || transcript || '';
      // 执行器摘要更完整时用它做最终正文；分段过程仍留给网页
      body = (output && String(output).length > String(transcript || '').length) ? String(output) : String(transcript || output || '');
    }
    // 工作目录里本轮写出的图片和文件（只给路径，送法由调用方决定）
    let files = [];
    let skipped = [];
    try {
      ({ artifacts: files, skipped } = harvestWorkspace(workingDir, deliveryText(body, run.transcript.parts), run.started, before, { asFiles: true, maxBytes: Infinity }));
    } catch (e) {
      log(`[agent] collect artifacts failed: ${e.message}`);
    }
    if (files.length) log(`[agent] artifacts ${files.map((a) => a.name).join(', ')}`);
    const ok = !timedOut && status?.status === 'completed';
    const statusName = timedOut ? 'timeout' : (ok ? 'completed' : (status?.status || 'failed'));
    const error = timedOut
      ? `Agent task timeout (${Math.round(localTimeoutMs / 1000)}s)`
      : (ok ? null : run.redact(status?.error || status?.result?.output || 'failed'));
    note(ok, ok ? undefined : error);
    run.finish({
      status: statusName,
      // 交回前本机再抹一遍密钥和本机路径
      output: run.redact(String(body || '')).slice(0, 200_000),
      error,
      cliSessionId: String(status?.result?.cliSessionId || run.knownCli || '').trim() || undefined,
      files,
      skipped,
    });
  } finally {
    executor.off('task:step', onStep);
    executor.off('task:cliSession', onCliSession);
  }
}

/**
 * 叫停一单。还没开工就记下，开工时直接停。
 * @returns {boolean} 找到了正在跑的这一单
 */
function cancelOrder(taskId) {
  const id = String(taskId || '').trim();
  const run = runs.get(id);
  log(`[agent] cancel ${id} local=${run?.localId || '-'}`);
  if (run && !run.result) { run.cancel().catch(() => {}); return true; }
  if (!run) cancelledEarly.add(id);
  return false;
}

/**
 * 设备通道的单子做完：先找云端结算，云端说已取消、已到期就不交结果。只结一次。
 * @returns {Promise<{ deliver: boolean, status: string }>}
 */
function settleOnce(run) {
  if (run.settled) return run.settled;
  run.settled = (async () => {
    const r = await run.done;
    if (typeof run.order.settle !== 'function') return { deliver: true, status: r.status };
    let verdict = null;
    try { verdict = await run.order.settle(String(r.status || 'failed'), r.durationMs); } catch (e) { log(`[agent] settle failed: ${e.message}`); }
    if (verdict && verdict.ok === false && ['cancelled', 'expired'].includes(verdict.status)) {
      return { deliver: false, status: 'cancelled', error: verdict.status === 'expired' ? 'timeout' : 'cancelled' };
    }
    return { deliver: true, status: r.status };
  })();
  return run.settled;
}

module.exports = {
  startHireOrder,
  cancelOrder,
  settleOnce,
  getRun,
  runByLocalId,
  listOrders,
  board,
  setLogger,
  hirerName,
  contributeTaskName,
  contributeTaskRuntime,
  deliveryText,
  Transcript,
};
