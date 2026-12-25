// iOS App 的对话：每个智能体一条会话，存在本机。
// 任务在这里跑，不跟着页面走：离开对话页、切到别的智能体、切底部栏都不会停；
// 只有用户点「停止」才取消。重开 App 后，没跑完的按任务号接上。
//   自己的智能体（游乐场里的）：经后端 bridge 执行，订阅执行步骤逐字显示，再按任务号查状态兜底。
//   市场上的：经云端 /api/agent-tasks 流式执行，断了从 /api/agent-tasks/{id}/events 接上。
import { useSyncExternalStore } from 'react';
import { withQuote } from '../lib/chat-quote';
import { haptic } from '../platform/haptics';
import { getServerUrl, DEFAULT_TOKEN_SERVER_URL } from '../config';
import { mergeStreamText } from '../../shared/stream-text-merge.js';

const STORE_KEY = 'tb.mobile.chats.v1';
// 点「新对话」时，旧的那段存进这个智能体的历史，默认每个智能体留最近 20 段
const HISTORY_KEY = 'tb.mobile.chatHistory.v1';
export const MAX_HISTORY = 20;
const EMPTY = [];
const NO_SHARE = { shareId: '', shareUrl: '', foreignTurn: null };
const MAX_CONVS = 60;
const MAX_MESSAGES = 120;
const POLL_MS = 1500;

let state = load();
let history = loadHistory(); // agentKey → [{ sessionId, messages, updatedAt }]，新的在前
const listeners = new Set();
const runners = new Map(); // agentKey → { stop(), resume?() }
let openKey = null; // 正在看的对话：它的新回复不算未读
let saveTimer = null;

function load() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    if (raw && typeof raw === 'object' && raw.convs) return raw;
  } catch { /* 坏数据就从空开始 */ }
  return { convs: {} };
}

function loadHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || 'null');
    if (raw && typeof raw === 'object') return raw;
  } catch { /* 坏数据就从空开始 */ }
  return {};
}

function saveHistory() {
  // 存不下时从最旧的开始丢，直到放得下
  const all = Object.entries(history).flatMap(([k, list]) => list.map((h) => [k, h]))
    .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
  for (let n = all.length; n >= 0; n -= Math.max(1, Math.ceil(n / 4))) {
    const keep = {};
    for (const [k, h] of all.slice(0, n)) (keep[k] ||= []).push(h);
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(keep));
      if (n < all.length) history = keep;
      return;
    } catch { /* 太大，少存一些再试 */ }
    if (n === 0) return;
  }
}

function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      const entries = Object.entries(state.convs)
        .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
        .slice(0, MAX_CONVS)
        .map(([k, c]) => [k, { ...c, messages: (c.messages || []).slice(-MAX_MESSAGES) }]);
      localStorage.setItem(STORE_KEY, JSON.stringify({ convs: Object.fromEntries(entries) }));
    } catch { /* 存满了也不影响当前对话 */ }
  }, 400);
}

function emit() {
  save();
  for (const fn of [...listeners]) fn();
}

function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

function setConv(key, fn) {
  const prev = state.convs[key] || { sessionId: newId('s'), messages: [], draft: '' };
  const next = { ...prev, ...fn(prev) };
  state = { ...state, convs: { ...state.convs, [key]: next } };
  emit();
}

function patchMessage(key, msgId, patch) {
  // 删账号后对话已经清掉，旧任务的回调不能再写回来
  if (!state.convs[key]) return;
  setConv(key, (c) => ({
    messages: c.messages.map((m) => (m.id === msgId ? { ...m, ...(typeof patch === 'function' ? patch(m) : patch) } : m)),
    updatedAt: Date.now(),
  }));
}

/** 回复结束：不在看这条对话就记未读 */
function finishMessage(key, msgId, patch) {
  if (!state.convs[key]) return;
  let failed = false;
  patchMessage(key, msgId, (m) => {
    const p = typeof patch === 'function' ? patch(m) : patch;
    failed = !!(p?.error || p?.stopped);
    return { ...p, pending: false, endedAt: Date.now() };
  });
  // 出错和用户主动停的不震
  if (!failed) haptic('success');
  if (openKey !== key) setConv(key, () => ({ unread: true }));
  const ctl = runners.get(key);
  runners.delete(key);
  if (ctl?.share) finishTurn(key, ctl.share, !failed);
}

/**
 * 任务成品存进对话：只留名字、类型和地址（path 是执行那台机器上的位置，url 是云端中转）。
 * 不存 data URL，免得把本机存储撑满。
 */
export function keepArtifacts(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const a of list) {
    if (!a || typeof a !== 'object') continue;
    const path = typeof a.path === 'string' ? a.path : '';
    const url = typeof a.url === 'string' ? a.url : '';
    if (!path && !url) continue;
    out.push({
      name: String(a.name || '').slice(0, 160),
      ...(a.mime ? { mime: String(a.mime).slice(0, 100) } : {}),
      ...(a.kind ? { kind: String(a.kind).slice(0, 20) } : {}),
      ...(Number(a.size) > 0 ? { size: Number(a.size) } : {}),
      ...(path ? { path } : {}),
      ...(url ? { url } : {}),
    });
    if (out.length >= 32) break;
  }
  return out;
}

// ── 订阅 ──────────────────────────────────────────────────────────────────────

function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useChats() {
  return useSyncExternalStore(subscribe, () => state);
}

export function useConv(key) {
  const s = useChats();
  return s.convs[key] || null;
}

export function isRunning(conv) {
  return !!conv?.messages?.some((m) => m.role === 'assistant' && m.pending);
}

export function setOpenConv(key) {
  openKey = key;
  if (key && state.convs[key]?.unread) setConv(key, () => ({ unread: false }));
}

export function setDraft(key, draft) {
  if ((state.convs[key]?.draft || '') === (draft || '')) return;
  setConv(key, () => ({ draft }));
}

/** 把当前这段（有内容的话）存进历史，最新的在前，最多 MAX_HISTORY 段 */
function archive(key) {
  const c = state.convs[key];
  const messages = (c?.messages || []).filter((m) => !m.pending);
  if (!messages.length) return;
  const item = {
    sessionId: c.sessionId,
    messages: messages.slice(-MAX_MESSAGES),
    updatedAt: c.updatedAt || Date.now(),
    ...(c.shareId ? { shareId: c.shareId, shareUrl: c.shareUrl || '' } : {}),
  };
  const rest = (history[key] || []).filter((h) => h.sessionId !== item.sessionId);
  history = { ...history, [key]: [item, ...rest].slice(0, MAX_HISTORY) };
  saveHistory();
}

/** 新对话：旧的存进历史，换一个会话标识，旧上下文不再带过去 */
export function newChat(key) {
  if (runners.has(key)) return;
  archive(key);
  setConv(key, () => ({ sessionId: newId('s'), messages: [], unread: false, updatedAt: Date.now(), ...NO_SHARE }));
}

/** 这个智能体的历史对话，新的在前 */
export function useHistory(key) {
  const h = useSyncExternalStore(subscribe, () => history);
  return h[key] || EMPTY;
}

/** 接着聊历史里的一段：当前这段先存进历史，再把那段换回来，沿用它原来的会话标识 */
export function openHistory(key, sessionId) {
  if (runners.has(key)) return;
  const item = (history[key] || []).find((h) => h.sessionId === sessionId);
  if (!item) return;
  archive(key);
  history = { ...history, [key]: (history[key] || []).filter((h) => h.sessionId !== sessionId) };
  saveHistory();
  setConv(key, () => ({
    sessionId: item.sessionId,
    messages: item.messages,
    unread: false,
    updatedAt: Date.now(),
    ...NO_SHARE,
    ...(item.shareId ? { shareId: item.shareId, shareUrl: item.shareUrl || '' } : {}),
  }));
}

/** 删账号时清掉这台设备上的对话。进行中的任务不再把内容写回。 */
export function clearLocalChats() {
  for (const ctl of runners.values()) {
    ctl.stopped = true;
    try { ctl.ctrl?.abort(); } catch { /* 取消不了也继续清 */ }
    try { ctl.off?.(); } catch { /* 没有步骤订阅 */ }
    clearTimeout(ctl.timer);
    try { ctl.reader?.cancel?.(); } catch { /* 流已经结束 */ }
  }
  runners.clear();
  clearTimeout(saveTimer);
  state = { convs: {} };
  history = {};
  try {
    localStorage.removeItem(STORE_KEY);
    localStorage.removeItem(HISTORY_KEY);
  } catch { /* 存储不可用也不拦删账号 */ }
  for (const fn of [...listeners]) fn();
}

export function deleteHistory(key, sessionId) {
  history = { ...history, [key]: (history[key] || []).filter((h) => h.sessionId !== sessionId) };
  saveHistory();
  emit();
}

export function stopChat(key) {
  runners.get(key)?.stop();
}

// ── 发送 ──────────────────────────────────────────────────────────────────────

/** 多轮对话压成一句 prompt（云端 agent-tasks 只收字符串，与公开页同格式） */
function buildPrompt(history, next) {
  const prior = history.filter((m) => !m.pending && !m.error && m.content);
  if (!prior.length) return next;
  const lines = prior.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.role === 'user' ? withQuote(m.content, m.quote) : m.content}`);
  return `Conversation so far:\n${lines.join('\n\n')}\n\nUser: ${next}\n\nAssistant:`;
}

/** 智能体要存进会话的那部分：恢复时靠它找回怎么执行 */
function agentSnapshot(agent) {
  return {
    id: agent.id,
    ...(agent.assignedIds ? { assignedIds: agent.assignedIds } : {}),
    name: agent.name || agent.display_name || '',
    display_name: agent.display_name || '',
    owner_nickname: agent.owner_nickname || '',
    playground: !!agent.playground,
    kind: agent.kind || '',
    hired: !!agent.hired,
    device: agent.device || '',
    worker_id: agent.worker_id || '',
    mainAgentId: agent.mainAgentId || '',
    route: agent.route ? { id: agent.route.id } : null,
    raw: agent.raw ? { id: agent.raw.id, mesh: !!agent.raw.mesh } : null,
  };
}

/**
 * 发一句话。retryOf：重新生成 / 重试时替换掉的那条回复。
 * ctx: { loggedIn }
 */
// 附件原件只放内存：本机只存缩略图和文件名，重新生成时还能再发一次
const attachMem = new Map(); // 用户消息 id → [{ kind, dataUrl, name }]

export function sendMessage(key, agent, text, ctx = {}) {
  const atts = Array.isArray(ctx.attachments) ? ctx.attachments.filter((a) => a?.dataUrl) : [];
  const imgs = atts.filter((a) => a.kind === 'image');
  const files = atts.filter((a) => a.kind !== 'image');
  // 只发了附件：补一句说明，不然命令行智能体收不到任务描述
  const body = String(text || '').trim()
    || (files.length ? ctx.fileOnlyText : imgs.length ? ctx.imageOnlyText : '') || '';
  if (!body || runners.has(key)) return false;
  const quote = String(ctx.quote || '').trim();
  // 发给智能体的这句：有引用时引用块在前
  const said = withQuote(body, quote);
  const assigned = agent.playground && ctx.assignment;
  const executor = assigned || agent;
  const conv = state.convs[key];
  const history = (conv?.messages || []).filter((m) => !m.pending && !m.assignment && !m.assignedTo);
  const userMsg = {
    id: newId('u'),
    role: 'user',
    content: assigned ? ctx.token + ' ' + body : body,
    ...(assigned ? { assignment: agentSnapshot(assigned), token: ctx.token } : {}),
    at: Date.now(),
    ...(imgs.length ? { images: imgs.map((a) => a.thumb || a.dataUrl) } : {}),
    ...(files.length ? { files: files.map((a) => ({ name: a.name || 'file' })) } : {}),
    ...(ctx.author ? { author: ctx.author } : {}),
    ...(quote ? { quote } : {}),
  };
  if (atts.length) attachMem.set(userMsg.id, atts);
  const payload = {
    images: imgs.length ? imgs.map((a) => ({ dataUrl: a.dataUrl, name: a.name || 'image' })) : undefined,
    files: files.length ? files.map((a) => ({ dataUrl: a.dataUrl, name: a.name || 'file' })) : undefined,
    // 点名交给别的智能体：这一轮单独开，不续上一轮的命令行会话
    assigned: !!assigned,
  };
  const reply = {
    id: newId('a'),
    role: 'assistant',
    content: '',
    pending: true,
    tools: [],
    startedAt: Date.now(),
    own: !!agent.playground,
    device: executor.device || '',
    ...(assigned ? { assignedTo: assigned.id } : {}),
    // 智能体路由：底部要显示实际执行的智能体和设备
    ...((agent.kind === 'route' || String(agent.id || '').startsWith('route:'))
      ? { routeTurn: true, executors: seedExecutors(agent, assigned, ctx.agents) }
      : {}),
  };
  setConv(key, (c) => ({
    agent: agentSnapshot(agent),
    messages: [...c.messages, userMsg, reply],
    draft: '',
    updatedAt: Date.now(),
    // 列表按它排「最近使用」：只有自己发话才算，收到回复、打开看不算
    lastUsedAt: Date.now(),
  }));
  const sessionId = state.convs[key].sessionId;
  if (agent.playground) runOwn(key, reply.id, executor, assigned ? said : buildPrompt(history, said), sessionId, { ...payload, agents: ctx.agents, author: ctx.author, turnText: body });
  else runCloud(key, reply.id, agent, ctx.loggedIn || conv?.shareId ? buildPrompt(history, said) : said, payload, { ...ctx, turnText: body });
  return true;
}

/** 重新生成最后一条回复，或重试失败的那一轮：去掉它和它的提问，再发一次 */
export function regenerate(key, agent, ctx = {}) {
  const conv = state.convs[key];
  if (!conv || runners.has(key)) return;
  const msgs = conv.messages;
  let i = msgs.length - 1;
  while (i >= 0 && msgs[i].role !== 'user') i -= 1;
  if (i < 0) return;
  const { assignment, token, content } = msgs[i];
  const text = assignment ? content.slice(token.length).trimStart() : content;
  const attachments = attachMem.get(msgs[i].id);
  setConv(key, () => ({ messages: msgs.slice(0, i) }));
  sendMessage(key, agent, text, { ...ctx, assignment, token, attachments, quote: msgs[i].quote });
}

/** 删掉失败的那一轮，返回原话和它的引用给页面放回输入框，方便改了再发 */
export function editFailed(key) {
  const conv = state.convs[key];
  if (!conv || runners.has(key)) return null;
  const msgs = conv.messages;
  let i = msgs.length - 1;
  while (i >= 0 && msgs[i].role !== 'user') i -= 1;
  if (i < 0) return null;
  setConv(key, () => ({ messages: msgs.slice(0, i), draft: msgs[i].content }));
  return { text: msgs[i].content, quote: msgs[i].quote || '' };
}

// ── 错误归类：给用户看的说法和能做的事在页面上按 kind 出 ────────────────────────

export function classifyError(raw, status) {
  const s = String(raw || '').toLowerCase();
  if (status === 401 || s.includes('sign in') || s.includes('unauthorized') || s.includes('guest trial')) return 'auth';
  if (status === 402 || s.includes('credit') || s.includes('积分')) return 'credits';
  if (status === 504 || s.includes('timeout') || s.includes('超时')) return 'timeout';
  if (s.includes('no online') || s.includes('offline') || s.includes('离线') || s.includes('不在线') || s.includes('失联') || s.includes('unreachable')) return 'offline';
  if (s.includes('network') || s.includes('failed to fetch') || s.includes('load failed') || s.includes('backend not configured')) return 'network';
  return 'other';
}

// ── 自己的智能体：后端 bridge ─────────────────────────────────────────────────

/** 列表里找出这个执行 id（含各台设备上的 variants） */
function findListedAgent(list, id) {
  const want = String(id || '');
  if (!want) return null;
  for (const row of list || []) {
    if (row?.id === want) return row;
    for (const v of row?.variants || []) if (v?.id === want) return v;
  }
  return null;
}

/** 任务上的设备名：远程设备优先，本机任务常常没有这一项 */
function deviceOfTask(task) {
  const d = task?.context?.meshDevice || task?.result?.device;
  if (!d) return '';
  if (typeof d === 'string') return d;
  return String(d.label || d.name || '');
}

/** 把执行 id 收成底部要显示的一条：名称 + 设备 */
function executorOf(id, agents, extra = {}) {
  const raw = String(id || '');
  // codex@mine/mac-mini → 本机名单里的 codex，设备用后面那段
  const mine = raw.match(/^(.+)@mine(?:\/(.+))?$/);
  const baseId = mine ? mine[1] : raw;
  const listed = findListedAgent(agents, raw) || findListedAgent(agents, baseId);
  // 列表里的显示名优先，避免底部只露出 claude-code 这种 id
  const listedName = listed?.display_name || listed?.name || '';
  const name = extra.name || listedName || baseId || raw;
  const device = extra.device || listed?.device || (mine && mine[2]) || '';
  return { id: raw || listed?.id || '', name, device };
}

/** 这一轮一开始就能确定的执行方：点名的、或路由的主智能体 */
function seedExecutors(agent, assignment, agents) {
  if (assignment?.assignedIds?.length) {
    return assignment.assignedIds.map((id) => executorOf(id, agents));
  }
  if (assignment) {
    return [executorOf(assignment.id, agents, { name: assignment.name, device: assignment.device })];
  }
  if (agent?.kind === 'route' || String(agent?.id || '').startsWith('route:')) {
    const mainId = agent.mainAgentId || agent.raw?.id;
    return mainId ? [executorOf(mainId, agents)] : [];
  }
  return [];
}

/** 派出去之后，实际干活的是子任务，不再显示主智能体 */
function addWorker(prev, step, agents) {
  const one = {
    ...executorOf(step.agentId, agents, { name: step.agentName, device: step.device }),
    delegated: true,
  };
  const kept = (prev || []).filter((e) => e.delegated && e.id !== one.id);
  return [...kept, one];
}

/** 用任务状态更新实际执行方：有子任务就用子任务，否则用这一轮自己 */
function executorsFromTask(task, agents) {
  if (!task) return [];
  const kids = Array.isArray(task.children) ? task.children : [];
  if (kids.length) {
    return kids.map((k) => ({
      ...executorOf(k.agent_id, agents, { device: deviceOfTask(k) }),
      delegated: true,
    }));
  }
  if (task.agent_id === 'multi-assignment') {
    return (task.context?.assignedIds || []).map((id) => executorOf(id, agents));
  }
  const id = task.agent_id || task.context?.mainAgentId;
  if (!id) return [];
  return [executorOf(id, agents, { device: deviceOfTask(task) })];
}

function nextExecutors(m, task, agents) {
  const fromTask = executorsFromTask(task, agents);
  // 子任务已经出来：以库里的为准（设备名更全）
  if ((task?.children || []).length) return fromTask;
  // 事件流已经记下派给了谁，轮询时子任务还没挂上，先留着
  if ((m.executors || []).some((e) => e.delegated)) return m.executors;
  return fromTask.length ? fromTask : (m.executors || []);
}

/** 显示时用当前名单补名称和设备，名单晚到也能改过来 */
function filledExecutors(list, agents) {
  return (list || []).map((e) => (
    agents?.length ? executorOf(e.id, agents, { name: e.name && e.name !== e.id ? e.name : '', device: e.device }) : e
  ));
}

/** 消息左上角：Claude Code、Codex */
export function formatExecutorNames(list, agents) {
  return filledExecutors(list, agents).map((e) => e.name).filter(Boolean).join('、');
}

/** 底部设备：和直连对话同一位置；多台去重 */
export function formatExecutorDevices(list, agents) {
  const seen = new Set();
  const out = [];
  for (const e of filledExecutors(list, agents)) {
    if (e.device && !seen.has(e.device)) {
      seen.add(e.device);
      out.push(e.device);
    }
  }
  return out.join('、');
}

/** 执行步骤 → 回复：正文按流合并，工具调用和派活记成一行一行 */
function applyStep(m, step) {
  const type = step.stepType || step.step_type || 'output';
  if (type === 'output') {
    return { content: mergeStreamText(m.content, step.content, { isDelta: !!step.is_delta, isSnapshot: !!step.is_snapshot }) };
  }
  if (type === 'thinking') {
    // 思考过程不进正文，只在还没有正文时给个预览，让人知道它在干活
    return { thinking: true, thinkingText: mergeStreamText(m.thinkingText, step.content, { isDelta: !!step.is_delta, isSnapshot: !!step.is_snapshot }).slice(-2000) };
  }
  if (type === 'tool_call') {
    const name = step.tool_name || String(step.content || '').split('\n')[0].slice(0, 60) || 'tool';
    return { thinking: false, tools: [...(m.tools || []), { name, detail: String(step.content || '').slice(0, 400), done: false }] };
  }
  if (type === 'tool_result') {
    const tools = [...(m.tools || [])];
    const i = tools.map((x) => !x.done).lastIndexOf(true);
    if (i >= 0) tools[i] = { ...tools[i], done: true, failed: !!step.is_error };
    return { tools };
  }
  if (type === 'delegation' && step.phase !== 'complete') {
    const who = String(step.agentName || step.agentId || step.content || '').slice(0, 60);
    return { tools: [...(m.tools || []), { name: who, delegate: true, done: false }] };
  }
  if (type === 'delegation' && step.phase === 'complete') {
    const tools = (m.tools || []).map((x) => (x.delegate && !x.done ? { ...x, done: true } : x));
    return { tools };
  }
  return {};
}

/** 查状态时用库里存的步骤重建（重开 App 或事件流断过之后） */
function rebuildFromSteps(steps) {
  let m = { content: '', tools: [], thinkingText: '' };
  for (const s of steps || []) m = { ...m, ...applyStep(m, { ...s, stepType: s.step_type, tool_name: s.tool_name, is_error: !!s.is_error }) };
  return m;
}

function runOwn(key, msgId, agent, prompt, sessionId, payload = {}) {
  const api = window.electronAPI?.agent;
  const ctl = { stopped: false, taskId: null, off: null, timer: null, share: null, agents: payload.agents || [] };
  const cleanup = () => { ctl.off?.(); clearTimeout(ctl.timer); };
  ctl.stop = () => {
    ctl.stopped = true;
    if (ctl.taskId) api?.cancel?.(ctl.taskId).catch(() => {});
    cleanup();
    finishMessage(key, msgId, { stopped: true });
    pickUpAfterStop(key, msgId, ctl.taskId);
  };
  runners.set(key, ctl);

  (async () => {
    try {
      if (!api?.execute) throw Object.assign(new Error('bridge'), { kind: 'bridge' });
      // 分享出去的对话：先抢这一轮，别人正在说就停
      const claimed = await claimShareTurn(key, payload, ctl);
      if (claimed === 'stop') return;
      if (claimed === 'busy') return;
      const raw = agent.raw || agent;
      let workingDir = '';
      try { workingDir = localStorage.getItem('tokenbank.agentWorkingDir') || ''; } catch { /* 用默认 */ }
      const isRoute = agent.kind === 'route';
      if (isRoute && !agent.mainAgentId) throw Object.assign(new Error('noMain'), { kind: 'noMain' });
      const sessionKey = `ios:${agent.id}:${sessionId}`;
      // 同一段对话接着上一轮：执行端才会续上命令行会话，桌面历史也归成一场。
      // 点名那一轮、以及新对话的第一句，都单独开。
      const prior = payload.assigned ? null : [...(state.convs[key]?.messages || [])]
        .reverse()
        .find((m) => m.role === 'assistant' && m.id !== msgId && !m.assignedTo);
      const continueOpts = prior ? {
        continueSession: true,
        ...(prior.taskId ? { previousTaskId: prior.taskId } : {}),
      } : {};
      const r = await api.execute({
        agentId: raw.id,
        prompt,
        options: isRoute ? {
          // 智能体路由：主智能体编排，按路由规则派活，和游乐场聚合入口一样
          mode: 'orchestrator',
          mainAgentId: agent.mainAgentId,
          agentRouteId: agent.route.id,
          mcpProfile: 'development',
          workingDir: workingDir || undefined,
          sessionKey,
          ...continueOpts,
          images: payload.images,
          files: payload.files,
        } : {
          mode: 'direct',
          assignedIds: agent.assignedIds,
          // 没选过目录就不传，执行的那台用自己的默认工作区
          workingDir: raw.mesh ? undefined : (workingDir || undefined),
          sessionKey,
          ...continueOpts,
          images: payload.images,
          files: payload.files,
        },
      });
      if (ctl.stopped) { if (r?.taskId) api.cancel?.(r.taskId).catch(() => {}); return; }
      if (!r?.success) throw new Error(r?.error || 'failed');
      ctl.taskId = r.taskId;
      patchMessage(key, msgId, { taskId: r.taskId });
      // 分享里的这一轮：让打开链接的人也能接上正在写的回复
      if (ctl.share) {
        cloudJson(`/api/agent-chats/shares/${encodeURIComponent(ctl.share.id)}/turn/task`, {
          method: 'POST', body: { token: ctl.share.token, task_id: ctl.taskId },
        }).catch(() => {});
      }
      followOwn(key, msgId, ctl);
    } catch (e) {
      cleanup();
      if (ctl.stopped) return;
      finishMessage(key, msgId, { error: e?.message || 'failed', errorKind: e?.kind || classifyError(e?.message) });
    }
  })();
}

/**
 * 用户点了停止：消息马上结束，但执行那边停下后还会把已经做出来的文件收上来。
 * 后台再查一会儿任务，等收取完（result.deliveryDone）把成品补进这条消息。
 */
const LATE_PICKUP_MS = 30000;
function pickUpAfterStop(key, msgId, taskId) {
  const api = window.electronAPI?.agent;
  if (!taskId || !api?.getTaskStatus) return;
  const deadline = Date.now() + LATE_PICKUP_MS;
  const tick = async () => {
    const st = await api.getTaskStatus(taskId).catch(() => null);
    const task = st?.success ? st.status : null;
    const ended = task && ['completed', 'failed', 'cancelled'].includes(task.status);
    if (ended && (task.result?.deliveryDone || task.result?.artifacts)) {
      const artifacts = keepArtifacts(task.result?.artifacts);
      const out = String(task.result?.summary || '').trim();
      if (artifacts.length) {
        patchMessage(key, msgId, (m) => ({
          artifacts,
          // 正文里的本机临时路径已换成收取后的位置；比现在显示的更完整才替换
          ...(out && out.length >= String(m.content || '').trim().length * 0.5 ? { content: out } : {}),
        }));
      }
      return;
    }
    if (Date.now() < deadline) setTimeout(tick, POLL_MS);
  };
  setTimeout(tick, POLL_MS);
}

/** 跟一个已经发出去的任务：事件流逐字更新，定时查状态拿结果（也负责事件流断了的情况） */
function followOwn(key, msgId, ctl) {
  const api = window.electronAPI?.agent;
  const taskId = ctl.taskId;
  ctl.off = api?.onStep?.((step) => {
    if (!step || ctl.stopped) return;
    if (step.taskId !== taskId && step.parentTaskId !== taskId) return;
    // 子任务的正文不混进主回复，只记「派给了谁」
    if (step.parentTaskId === taskId && step.taskId !== taskId && (step.stepType || 'output') !== 'delegation') return;
    patchMessage(key, msgId, (m) => {
      const next = applyStep(m, step);
      // 路由这一轮：派出去时立刻改成实际接手的智能体
      if ((m.routeTurn || String(key).startsWith('route:')) && (step.stepType || step.step_type) === 'delegation' && step.phase !== 'complete' && step.agentId) {
        next.executors = addWorker(m.executors, step, ctl.agents);
      }
      return next;
    });
  }) || null;

  let misses = 0;
  const tick = async () => {
    if (ctl.stopped) return;
    const st = await api?.getTaskStatus?.(taskId).catch(() => null);
    if (ctl.stopped) return;
    const task = st?.success ? st.status : null;
    if (!task) {
      // 查不到：后端重启丢了任务，连续多次才算失败
      misses += 1;
      if (misses >= 20 || /not found/i.test(String(st?.error || ''))) {
        ctl.off?.();
        finishMessage(key, msgId, (m) => ({ content: m.content, error: st?.error || 'lost', errorKind: 'lost' }));
        return;
      }
    } else {
      misses = 0;
      const device = task.context?.meshDevice?.label || task.context?.meshDevice?.name || task.result?.device?.label || '';
      if (['completed', 'failed', 'cancelled'].includes(task.status)) {
        ctl.off?.();
        const out = String(task.result?.summary || task.result?.output || '').trim();
        const artifacts = keepArtifacts(task.result?.artifacts);
        // 社区智能体才有这个数（自己的为 0）；本机智能体没有，不显示
        const credits = task.status === 'completed' ? creditsOf(task.result) : null;
        finishMessage(key, msgId, (m) => ({
          content: out && out.length >= String(m.content || '').trim().length * 0.5 ? out : (m.content || out),
          ...(artifacts.length ? { artifacts } : {}),
          ...(credits != null ? { credits } : {}),
          ...(device ? { device } : {}),
          ...((m.routeTurn || String(key).startsWith('route:')) ? { routeTurn: true, executors: nextExecutors(m, task, ctl.agents) } : {}),
          ...(task.status === 'cancelled' ? { stopped: true } : {}),
          ...(task.status === 'failed' ? { error: task.error || task.result?.error || 'failed', errorKind: classifyError(task.error || task.result?.error) } : {}),
          tools: (m.tools || []).map((x) => ({ ...x, done: true })),
          thinking: false,
          thinkingText: '',
        }));
        return;
      }
      // 事件流漏掉的（重开 App、断线）：库里的步骤比现在显示的多就用库里的
      const rebuilt = rebuildFromSteps(task.steps);
      patchMessage(key, msgId, (m) => ({
        ...(rebuilt.content.length > String(m.content || '').length ? { content: rebuilt.content } : {}),
        ...(rebuilt.tools.length > (m.tools || []).length ? { tools: rebuilt.tools } : {}),
        ...(!m.thinkingText && rebuilt.thinkingText ? { thinking: true, thinkingText: rebuilt.thinkingText } : {}),
        ...(device && !m.device ? { device } : {}),
        ...((m.routeTurn || String(key).startsWith('route:')) ? { routeTurn: true, executors: nextExecutors(m, task, ctl.agents) } : {}),
        note: task.status === 'unreachable' ? 'unreachable' : '',
      }));
    }
    ctl.timer = setTimeout(tick, POLL_MS);
  };
  ctl.timer = setTimeout(tick, POLL_MS);
}

// ── 市场上的智能体：云端 ──────────────────────────────────────────────────────

function cloudBase() {
  return getServerUrl() || DEFAULT_TOKEN_SERVER_URL;
}

function authHeaders(extra = {}) {
  const headers = { ...extra };
  try {
    const token = localStorage.getItem('token');
    if (token) headers.Authorization = `Bearer ${token}`;
  } catch { /* 未登录 */ }
  return headers;
}

function textOfParts(parts) {
  if (!Array.isArray(parts)) return '';
  return parts.filter((p) => p && p.type === 'text' && p.text).map((p) => p.text).join('\n\n').trim();
}

function errorText(body, fallback) {
  const d = body?.detail ?? body;
  if (typeof d === 'string') return d;
  return String(d?.error || d?.message || fallback);
}

/** 这次执行扣的积分：结果里带了才算（社区智能体，自己的为 0），没带返回 null */
function creditsOf(r) {
  const v = r?.credits_charged;
  if (v == null || v === '' || !Number.isFinite(Number(v))) return null;
  return Math.max(0, Number(v));
}

/** 读 SSE：started / progress / done / error。返回是否收到了结束事件 */
async function readCloudStream(res, key, msgId, ctl) {
  const reader = res.body.getReader();
  ctl.reader = reader;
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    buf += done ? decoder.decode() : decoder.decode(value, { stream: true });
    const blocks = buf.split('\n\n');
    buf = done ? '' : (blocks.pop() || '');
    for (const block of blocks) {
      const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
      if (!data || data === '[DONE]') continue;
      let ev;
      try { ev = JSON.parse(data); } catch { continue; }
      if (ev.task_id && !ctl.taskId) {
        ctl.taskId = String(ev.task_id);
        patchMessage(key, msgId, { taskId: ctl.taskId });
        // 分享里的这一轮：让打开链接的人也能接上正在写的回复
        if (ctl.share) {
          cloudJson(`/api/agent-chats/shares/${encodeURIComponent(ctl.share.id)}/turn/task`, {
            method: 'POST', body: { token: ctl.share.token, task_id: ctl.taskId },
          }).catch(() => {});
        }
      }
      if (ev.event === 'progress') {
        const fromParts = textOfParts(ev.parts);
        patchMessage(key, msgId, (m) => ({
          content: fromParts || mergeStreamText(m.content, ev.text, { isSnapshot: true }),
          ...(ev.tool ? { activeTool: String(ev.tool).slice(0, 60) } : {}),
        }));
      } else if (ev.event === 'done') {
        const artifacts = keepArtifacts(ev.artifacts);
        // 社区智能体这次扣的积分（失败会退，不显示）
        const credits = ev.ok !== false ? creditsOf(ev) : null;
        finishMessage(key, msgId, (m) => ({
          content: String(ev.output || m.content || ''), activeTool: '',
          ...(artifacts.length ? { artifacts } : {}),
          ...(credits != null ? { credits } : {}),
        }));
        return true;
      } else if (ev.event === 'error') {
        const msg = errorText(ev, 'failed');
        finishMessage(key, msgId, (m) => ({ content: String(ev.output || m.content || ''), error: msg, errorKind: classifyError(msg), activeTool: '' }));
        return true;
      }
    }
    if (done) return false;
  }
}

function runCloud(key, msgId, agent, prompt, payload = {}, ctx = {}) {
  const ctl = { stopped: false, taskId: null, ctrl: null, retries: 0, share: null };
  ctl.stop = () => {
    ctl.stopped = true;
    ctl.ctrl?.abort();
    if (ctl.taskId) {
      fetch(`${cloudBase()}/api/agent-tasks/${encodeURIComponent(ctl.taskId)}/cancel`, {
        method: 'POST', headers: authHeaders(),
      }).catch(() => {});
    }
    finishMessage(key, msgId, { stopped: true, activeTool: '' });
  };
  runners.set(key, ctl);

  (async () => {
    ctl.ctrl = new AbortController();
    try {
      // 分享出去的对话：先抢这一轮的发言权，别人正在说就等他说完（和网页同一套）
      const claimed = await claimShareTurn(key, ctx, ctl);
      if (claimed === 'stop' || claimed === 'busy') return;
      const res = await fetch(`${cloudBase()}/api/agent-tasks`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json', Accept: 'text/event-stream' }),
        signal: ctl.ctrl.signal,
        body: JSON.stringify({
          assistant_id: agent.id,
          prompt,
          worker_id: agent.worker_id || undefined,
          stream: true,
          images: payload.images,
          files: payload.files,
          share_id: ctl.share?.id || undefined,
        }),
      });
      const ctype = (res.headers.get('content-type') || '').toLowerCase();
      if (!res.ok || !ctype.includes('text/event-stream')) {
        const body = await res.json().catch(() => null);
        if (res.ok) finishMessage(key, msgId, { content: String(body?.output || ''), ...(creditsOf(body) != null ? { credits: creditsOf(body) } : {}) });
        else {
          const msg = errorText(body, `HTTP ${res.status}`);
          finishMessage(key, msgId, { error: msg, errorKind: classifyError(msg, res.status) });
        }
        return;
      }
      const ended = await readCloudStream(res, key, msgId, ctl);
      if (!ended && !ctl.stopped) resumeCloud(key, msgId, ctl);
    } catch (e) {
      if (ctl.stopped) return;
      // 断网、退到后台：有任务号就接着等，没有就算失败
      if (ctl.taskId) resumeCloud(key, msgId, ctl);
      else finishMessage(key, msgId, { error: e?.message || 'network error', errorKind: 'network' });
    }
  })();
}

/** 从断点接上云端任务：回到前台立刻试，否则隔几秒试一次 */
function resumeCloud(key, msgId, ctl) {
  if (ctl.stopped) return;
  runners.set(key, ctl);
  patchMessage(key, msgId, { note: 'reconnecting' });
  const attempt = async () => {
    if (ctl.stopped || ctl.attempting) return;
    if (document.visibilityState === 'hidden') return; // 回到前台再试
    ctl.attempting = true;
    ctl.ctrl = new AbortController();
    try {
      const res = await fetch(`${cloudBase()}/api/agent-tasks/${encodeURIComponent(ctl.taskId)}/events`, {
        headers: authHeaders({ Accept: 'text/event-stream' }),
        signal: ctl.ctrl.signal,
      });
      if (res.status === 404) {
        document.removeEventListener('visibilitychange', onVisible);
        finishMessage(key, msgId, (m) => ({ content: m.content, error: 'lost', errorKind: 'lost', note: '' }));
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      patchMessage(key, msgId, { note: '' });
      ctl.retries = 0;
      const ended = await readCloudStream(res, key, msgId, ctl);
      if (ended) { document.removeEventListener('visibilitychange', onVisible); return; }
    } catch { /* 下面重试 */ } finally {
      ctl.attempting = false;
    }
    if (ctl.stopped) return;
    ctl.retries += 1;
    patchMessage(key, msgId, { note: 'reconnecting' });
    ctl.timer = setTimeout(attempt, Math.min(30000, 2000 * ctl.retries));
  };
  const onVisible = () => { if (document.visibilityState === 'visible') { clearTimeout(ctl.timer); attempt(); } };
  document.addEventListener('visibilitychange', onVisible);
  const prevStop = ctl.stop;
  ctl.stop = () => { document.removeEventListener('visibilitychange', onVisible); clearTimeout(ctl.timer); prevStop(); };
  attempt();
}

// ── 分享和续聊：和网页 /a/{id} 同一套接口 ─────────────────────────────────────────
// 分享后这段对话存成云端的一条记录，链接给别人，对方打开能看也能接着聊；
// 谁要说话先抢这一轮，说完把这一问一答写回记录，下一个人再抢。

async function cloudJson(path, { method = 'GET', body } = {}) {
  const res = await fetch(`${cloudBase()}${path}`, {
    method,
    headers: authHeaders(body ? { 'Content-Type': 'application/json' } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { res, data };
}

/** 写进云端记录的样子（附件原件不上传，只留文件名） */
function toShareMessages(messages) {
  return (messages || []).filter((m) => !m.pending && !m.error && (m.content || m.files?.length)).map((m) => {
    const o = { role: m.role, content: String(m.content || '') };
    if (m.role === 'user') {
      if (m.at) o.at = m.at;
      if (m.author) o.author = m.author;
      if (m.quote) o.quote = m.quote;
      if (m.files?.length) o.files = m.files;
    } else {
      if (m.startedAt) o.startedAt = m.startedAt;
      if (m.endedAt) {
        o.finishedAt = m.endedAt;
        if (m.startedAt) o.durationMs = m.endedAt - m.startedAt;
      }
      // 对方能打开的成品只留中转地址
      const arts = (m.artifacts || []).filter((f) => f?.url).map((f) => ({
        name: f.name || 'file', mime: f.mime || '', kind: f.kind === 'image' ? 'image' : 'file', url: f.url,
      }));
      if (arts.length) o.artifacts = arts;
    }
    return o;
  });
}

function fromShareMessages(list) {
  return (Array.isArray(list) ? list : [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
    .map((m) => ({
      id: newId(m.role === 'user' ? 'u' : 'a'),
      role: m.role,
      content: String(m.content || ''),
      ...(m.at ? { at: Number(m.at) } : {}),
      ...(m.author ? { author: String(m.author) } : {}),
      ...(m.role === 'user' && m.quote ? { quote: String(m.quote) } : {}),
      ...(Array.isArray(m.files) && m.files.length ? { files: m.files } : {}),
      ...(Array.isArray(m.images) && m.images.length ? { images: m.images } : {}),
      ...(Array.isArray(m.artifacts) && m.artifacts.length ? { artifacts: m.artifacts } : {}),
      ...(m.startedAt ? { startedAt: Number(m.startedAt) } : {}),
      ...(m.finishedAt ? { endedAt: Number(m.finishedAt) } : {}),
    }));
}

/** 云端比本机多（别人接着聊过）才换成云端的，不然留着本机的（本机有缩略图） */
function absorbShare(key, list) {
  const remote = fromShareMessages(list);
  const c = state.convs[key];
  if (!c || isRunning(c)) return;
  const local = (c.messages || []).filter((m) => !m.error);
  if (remote.length > local.length) setConv(key, () => ({ messages: remote, updatedAt: Date.now() }));
}

function shareLink(agentId, shareId) {
  return `${cloudBase()}/a/${encodeURIComponent(agentId)}?share=${encodeURIComponent(shareId)}`;
}

/** 分享当前对话：已经分享过就沿用同一条。返回 { url } 或 { error: 'auth' | 'fail' } */
export async function shareConv(key, agentId, author) {
  const c = state.convs[key];
  if (!c?.messages?.length) return { error: 'fail' };
  if (c.shareId) return { url: c.shareUrl || shareLink(agentId, c.shareId) };
  // 自己说的话标上名字，别人打开链接分得清谁说的
  if (author) {
    setConv(key, (p) => ({ messages: p.messages.map((m) => (m.role === 'user' && !m.author ? { ...m, author } : m)) }));
  }
  try {
    const { res, data } = await cloudJson('/api/agent-chats/shares', {
      method: 'POST', body: { assistant_id: agentId, messages: toShareMessages(state.convs[key].messages) },
    });
    if (res.status === 401) return { error: 'auth' };
    if (!state.convs[key]) return { error: 'fail' };
    if (!res.ok || !data?.id) return { error: 'fail' };
    const url = data.url || shareLink(agentId, data.id);
    setConv(key, () => ({ shareId: data.id, shareUrl: url }));
    return { url };
  } catch {
    return { error: 'fail' };
  }
}

/** 打开对话时、看着的时候定时拉一次：别人接着说的补进来，别人正在说就标出来 */
export async function syncShare(key) {
  const c = state.convs[key];
  if (!c?.shareId) return;
  try {
    const { res, data } = await cloudJson(`/api/agent-chats/shares/${encodeURIComponent(c.shareId)}`);
    if (!state.convs[key] || state.convs[key].shareId !== c.shareId) return;
    if (res.status === 404) { setConv(key, () => NO_SHARE); return; }
    if (!res.ok || !data) return;
    absorbShare(key, data.messages);
    const turn = data.turn && !data.turn.mine ? { author: data.turn.author || '', text: data.turn.text || '' } : null;
    const prev = state.convs[key]?.foreignTurn || null;
    if (JSON.stringify(prev) !== JSON.stringify(turn)) setConv(key, () => ({ foreignTurn: turn }));
  } catch { /* 网络不好下次再拉 */ }
}

/**
 * 分享对话里抢这一轮发言权。
 * 返回 'stop'（已取消）、'busy'（别人正在说）或 null（没分享 / 已抢到 / 分享已删）。
 */
async function claimShareTurn(key, ctx, ctl) {
  const shareId = state.convs[key]?.shareId;
  if (!shareId) return null;
  const token = newId('t');
  const { res: tr, data: td } = await cloudJson(`/api/agent-chats/shares/${encodeURIComponent(shareId)}/turn`, {
    method: 'POST', body: { token, author: ctx.author || '', text: ctx.turnText || '' },
  });
  if (ctl.stopped) return 'stop';
  const msgId = (state.convs[key]?.messages || []).filter((m) => m.pending).slice(-1)[0]?.id;
  if (tr.status === 409) {
    const who = td?.turn?.author || td?.detail?.turn?.author || '';
    if (msgId) finishMessage(key, msgId, { error: who, errorKind: 'turnBusy' });
    return 'busy';
  }
  if (!state.convs[key]) return 'stop';
  if (tr.status === 404) setConv(key, () => NO_SHARE); // 分享被删了，接着当普通对话聊
  else if (tr.ok) ctl.share = { id: shareId, token };
  return null;
}

/** 这一轮结束：成功就把这一问一答写回记录，交出发言权 */
async function finishTurn(key, share, commit) {
  const tail = commit ? toShareMessages(state.convs[key]?.messages).slice(-2) : [];
  try {
    const { res, data } = await cloudJson(`/api/agent-chats/shares/${encodeURIComponent(share.id)}/turn/finish`, {
      method: 'POST', body: { token: share.token, messages: tail },
    });
    if (res.ok && state.convs[key]?.shareId === share.id) absorbShare(key, data?.messages);
  } catch { /* 锁过期后别人也能重新抢 */ }
}

/** 这个智能体分享过的对话（自己的；智能体是自己的就是所有人的），新的在前 */
export async function listShares(agentId) {
  try {
    const { res, data } = await cloudJson(`/api/agent-chats/shares?assistant_id=${encodeURIComponent(agentId)}`);
    if (!res.ok) return [];
    return (data?.shares || []).filter((x) => x?.id && Array.isArray(x.messages) && x.messages.length)
      .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  } catch {
    return [];
  }
}

/** 按分享 id 取一条分享（点分享链接唤起 App 时用）；取不到返回 null */
export async function fetchShare(shareId) {
  try {
    const { res, data } = await cloudJson(`/api/agent-chats/shares/${encodeURIComponent(shareId)}`);
    if (!res.ok || !data?.id) return null;
    return data;
  } catch {
    return null;
  }
}

/** 接着聊一条分享：当前这段先存进历史 */
export function openShare(key, agentId, share) {
  if (runners.has(key) || !share?.id) return;
  const cur = state.convs[key];
  if (cur?.shareId === share.id) return;
  archive(key);
  setConv(key, () => ({
    sessionId: newId('s'),
    messages: fromShareMessages(share.messages),
    unread: false,
    updatedAt: Date.now(),
    ...NO_SHARE,
    shareId: share.id,
    shareUrl: shareLink(agentId, share.id),
  }));
}

// ── 重开 App：接上没跑完的 ─────────────────────────────────────────────────────

/** 打开路由对话时，给已经跑完、当时没记下执行方的回复补上智能体和设备 */
const fillingExec = new Set();
export async function fillRouteExecutors(key, agents) {
  const conv = state.convs[key];
  const api = window.electronAPI?.agent;
  if (!conv || !api?.getTaskStatus) return;
  for (const m of conv.messages || []) {
    if (m.role !== 'assistant' || !m.taskId || m.pending) continue;
    // 只有 id、没有设备名时再查一次，名单加载完成后能补全
    if (m.executors?.length && m.executors.every((e) => e.name && e.name !== e.id && e.device)) continue;
    if (fillingExec.has(m.id)) continue;
    fillingExec.add(m.id);
    try {
      const st = await api.getTaskStatus(m.taskId).catch(() => null);
      const task = st?.success ? st.status : null;
      if (!task) continue;
      const executors = nextExecutors({ ...m, routeTurn: true }, task, agents);
      if (executors.length) patchMessage(key, m.id, { routeTurn: true, executors });
    } finally {
      fillingExec.delete(m.id);
    }
  }
}

let resumed = false;
export function resumePending() {
  if (resumed) return;
  resumed = true;
  for (const [key, conv] of Object.entries(state.convs)) {
    const m = conv.messages?.find((x) => x.role === 'assistant' && x.pending);
    if (!m) continue;
    if (!m.taskId) {
      // 还没拿到任务号就被关掉了：不知道发没发出去
      patchMessage(key, m.id, { pending: false, error: 'interrupted', errorKind: 'interrupted', endedAt: Date.now() });
      continue;
    }
    if (m.own) {
      const ctl = { stopped: false, taskId: m.taskId, off: null, timer: null, agents: [] };
      const api = window.electronAPI?.agent;
      ctl.stop = () => {
        ctl.stopped = true;
        api?.cancel?.(ctl.taskId).catch(() => {});
        ctl.off?.(); clearTimeout(ctl.timer);
        finishMessage(key, m.id, { stopped: true });
        pickUpAfterStop(key, m.id, ctl.taskId);
      };
      runners.set(key, ctl);
      followOwn(key, m.id, ctl);
    } else {
      const ctl = { stopped: false, taskId: m.taskId, ctrl: null, retries: 0 };
      ctl.stop = () => {
        ctl.stopped = true;
        ctl.ctrl?.abort();
        fetch(`${cloudBase()}/api/agent-tasks/${encodeURIComponent(ctl.taskId)}/cancel`, { method: 'POST', headers: authHeaders() }).catch(() => {});
        finishMessage(key, m.id, { stopped: true, activeTool: '' });
      };
      resumeCloud(key, m.id, ctl);
    }
  }
}
