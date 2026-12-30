// client/electron/guardian/convo.js
// 智能管家和用户的对话：智能管家像管家一样说话，不是待办列表。
//  - 推送（push）：只有「需要用户」或「替用户做了个值得知道的决定」才主动说；固定模板，不调模型
//  - 简报（brief）：静默处理好的事不逐条打扰，用户打开对话时合成一段话
//  - 快捷回复（replies）：最后一条消息下面的几个选择；点了由程序直接执行，不经过模型
//  - 打字（say）：先看是不是在回答上一条的问题（由程序识别）；否则交给智能管家（才用模型）
// 存 ~/.tokenbank/guardian/messages.json，最多 300 条。
'use strict';

const store = require('./store');

const MAX = 300;
const DAILY_PUSH_CAP = 8;
const OPEN = ['info', 'suggested', 'failed'];

function guardian() {
  return require('./index');
}

function all() {
  const m = store.readJson('messages.json', []);
  return Array.isArray(m) ? m : [];
}

function save(list) {
  store.writeJson('messages.json', list.slice(-MAX));
}

function state() {
  return store.readJson('convo-state.json', {});
}

function setState(patch) {
  store.writeJson('convo-state.json', { ...state(), ...patch });
}

function newId() {
  return `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function add(msg) {
  const m = { id: newId(), at: Date.now(), ...msg };
  save([...all(), m]);
  return m;
}

function patch(id, p) {
  const list = all();
  const i = list.findIndex(x => x.id === id);
  if (i < 0) return null;
  list[i] = { ...list[i], ...p };
  save(list);
  return list[i];
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * 智能管家主动说一句。{ text, replies?, mergeKey?, topic? }
 * 同一件事（mergeKey）还没读过：更新那一条，不重复说。用户说过「这类不用告诉我」的 topic：不说。
 */
function push({ text, replies = [], mergeKey = null, topic = null } = {}) {
  if (!text || !guardian().getSettings().enabled) return null;
  const st = state();
  if (topic && (st.muted || []).includes(topic)) return null;
  const list = all();
  if (mergeKey) {
    const hit = [...list].reverse().find(m => m.from === 'guardian' && m.mergeKey === mergeKey && !m.read && !m.answered);
    if (hit) return patch(hit.id, { text, replies, at: Date.now(), count: (hit.count || 1) + 1 });
  }
  // 一天说太多就不再单独开口，留到下次简报
  const day = today();
  const used = st.pushDay === day ? (st.pushUsed || 0) : 0;
  // 带着可执行选择的消息（要用户定的事）不并掉：并掉就没法点了。只是告诉一声的才受每日上限约束
  const actionable = replies.some(r => r.op || r.nav || r.remind || r.confirmOnly);
  if (used >= DAILY_PUSH_CAP && !actionable) {
    // 今天说得够多了：不再一条条开口，并进同一条「还有几件事」（仍然算未读，不会被吞掉）
    const more = [...list].reverse().find(m => m.from === 'guardian' && m.mergeKey === '__more__' && !m.read);
    const items = [...((more && more.items) || []), text].slice(-10);
    const body = `今天还有 ${items.length} 件事：\n${items.join('\n')}`;
    return more ? patch(more.id, { text: body, items, at: Date.now() }) : add({ from: 'guardian', text: body, items, mergeKey: '__more__', read: false });
  }
  setState({ pushDay: day, pushUsed: used + 1 });
  return add({ from: 'guardian', text, replies, mergeKey, topic, read: false });
}

// Retire a stale, unread notification when its backing incident clears.
function resolveNotice(mergeKey) {
  if (!mergeKey) return;
  const list=all();
  const remaining=list.filter(m=>m.from!=='guardian' || m.mergeKey!==mergeKey || m.read || m.answered);
  if (remaining.length!==list.length) save(remaining);
}

function unread() {
  return all().filter(m => m.from === 'guardian' && !m.read).length;
}

/** 用户打开对话时：把上次之后静默处理好的事合成一段话（没有就不说） */
function brief() {
  const st = state();
  const since = st.briefAt || 0;
  const g = guardian();
  const done = g.listRecords({ limit: 300 })
    .filter(r => r.status === 'done' && (r.appliedAt || r.at) > since)
    .reverse();
  setState({ briefAt: Date.now() });
  if (!done.length) return null;
  const parts = [];
  if (done.length) {
    const shown = done.slice(0, 6).map(r => r.title);
    parts.push(done.length === 1
      ? `有一件事我处理好了，你不用管：${shown[0]}。`
      : `有 ${done.length} 件事我处理好了，你不用管：\n${shown.map(x => `- ${x}`).join('\n')}${done.length > 6 ? `\n- 还有 ${done.length - 6} 件小事` : ''}`);
    if (done.some(r => r.undo)) parts.push('哪件不合适，告诉我撤掉哪件就行。');
  }
  return add({ from: 'guardian', text: parts.join('\n'), read: true, brief: true });
}

/** 第一次打开：自我介绍 */
function greet() {
  if (state().greeted) return null;
  setState({ greeted: true });
  // 自我介绍排在最前面（在它之前可能已经有推送）
  const list = all();
  const first = {
    id: newId(), at: list.length ? list[0].at - 1 : Date.now(),
    from: 'guardian', read: true,
    text: '我是你的智能管家。告诉我想做的产品，我会跟踪每条 Loop 的产出和智能体的工作。遇到异常、需要验收或准备投产时，我会带着依据和建议来找你。',
    replies: [{ label: '新建业务', nav: { to: '/home', state: { loopGoal: true } } }, { label: '查看业务动态', nav: { to: '/home', state: { loopWatch: true } } }],
  };
  save([first, ...list]);
  return first;
}

/** 打开对话页：问候 / 简报，全部标成已读 */
function open(options) {
  greet();
  brief();
  // 工作台快照用可引用的对话条目展示，和静默记录的自动摘要分开。
  const report = options?.workspaceBrief;
  if (typeof report?.title === 'string' && Array.isArray(report.items)) {
    const items = report.items.filter(item => typeof item === 'string' && item.trim()).map(item => item.slice(0, 500));
    if (items.length) {
      const text = [report.title.slice(0, 80), ...items].join('\n');
      add({ from: 'guardian', text, items, read: true, workspaceBriefId: report.id });
    }
  }
  const list = all().map(m => (m.read ? m : { ...m, read: true }));
  save(list);
  return { messages: list.slice(-80), runtime: require('./engine').status() };
}

function norm(s) {
  return String(s || '').trim().toLowerCase().replace(/[\s。.!！，,、]+/g, '');
}

/** 最后一条还在等回答的智能管家消息 */
function awaiting() {
  const list = all();
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m.from === 'user') return null;
    if (m.from === 'guardian' && (m.replies || []).length && !m.answered) return m;
  }
  return null;
}

/** 执行一个快捷回复。返回 { ok, nav?, message } */
async function runReply(msg, reply) {
  patch(msg.id, { answered: reply.label });
  add({ from: 'user', text: reply.label });
  if (reply.say) {
    const known = answerFromData(norm(reply.say));
    if (known) { add({ from: 'guardian', read: true, text: known }); return { ok: true }; }
    return askModel(reply.say);
  }
  if (reply.mute) {
    const st = state();
    setState({ muted: [...new Set([...(st.muted || []), reply.mute])] });
    add({ from: 'guardian', read: true, text: '好，这类事以后不单独告诉你了。想恢复的话说一声。' });
    return { ok: true };
  }
  if (reply.remind) {
    const r = remind(reply.remind);
    add({ from: 'guardian', read: true, text: r.ok ? r.message : `没记成：${r.error}` });
    return { ok: !!r.ok };
  }
  if (reply.nav) {
    add({ from: 'guardian', read: true, text: reply.navNote || '带你过去了。' });
    return { ok: true, nav: reply.nav };
  }
  if (reply.op) {
    const r = await guardian().runAction(reply.op);
    if (r.ok) {
      if (reply.log) guardian().record({ ...reply.log, status: 'done', ...(r.undo || reply.undo ? { undo: r.undo || reply.undo } : {}) });
      add({ from: 'guardian', read: true, text: reply.done || r.message || '好，办好了。' });
    } else {
      add({ from: 'guardian', read: true, text: `这件事没办成：${r.error || '原因不明'}。` });
    }
    return { ok: !!r.ok };
  }
  add({ from: 'guardian', read: true, text: reply.done || '好。' });
  return { ok: true };
}

async function quick(id, index) {
  const msg = all().find(m => m.id === id);
  const reply = msg && (msg.replies || [])[Number(index) || 0];
  if (!reply || msg.answered) return { ok: false, error: 'not-applicable' };
  return runReply(msg, reply);
}

// 「撤掉 / 撤销」：不带具体对象时撤最近一次可撤销的处理（由程序直接做）
const UNDO_RE = /^(撤掉|撤销|撤回|undo)(刚才那次|上一次|最近那次|它)?$/i;

async function undoLatest() {
  const g = guardian();
  const rec = g.listRecords({ limit: 100 }).find(r => r.status === 'done' && r.undo);
  if (!rec) { add({ from: 'guardian', read: true, text: '最近没有能撤销的处理。' }); return { ok: true }; }
  const r = await g.undo(rec.id);
  add({ from: 'guardian', read: true, text: r.ok ? `撤掉了：${rec.title}。以后同样的情况我不会再自动这样做。` : `没撤成：${r.error || '原因不明'}。` });
  return { ok: !!r.ok };
}

const LOOK_OPS = {
  diagnose: '诊断',
  check: '重新检查资产',
  records: '看处理记录',
  command: '试了一条操作',
  hire: '看别人派来的任务',
};

function clipLook(s, n = 110) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

/** 从一次工具调用里抽出「看了什么」。不贴命令原文，也不带出密钥。 */
function describeLook(raw) {
  let command = '';
  const text = String(raw || '');
  try {
    const o = JSON.parse(text);
    command = String(o.command || o.cmd || o.input || '');
  } catch {
    command = text;
  }
  if (!command.trim()) return '';
  if (/agent-api\.json|Authorization|Bearer\s+[A-Za-z0-9]/i.test(command)) {
    return '调用了智能管家接口（密钥不显示）';
  }

  const home = command.replace(/\/Users\/[^/\s'"]+/g, '~');
  const op = home.match(/tb-guardian\.js["']?\s+([a-z]+)/);
  const opName = op ? LOOK_OPS[op[1]] : '';
  let action = opName;
  if (!action) {
    if (/\bsqlite3\b/.test(home)) action = '查数据库';
    else if (/\bgrep\b/.test(home)) action = '搜索';
    else if (/\bls\b/.test(home)) action = '列目录';
    else if (/\bcp\b/.test(home)) action = '复制';
    else if (/\bcat\b/.test(home)) action = '读文件';
    else if (/\bfind\b/.test(home)) action = '查找文件';
  }

  const targets = [];
  const push = (v) => {
    const t = String(v || '').replace(/\/+$/, '');
    if (!t || t === '~' || /tb-guardian\.js$/.test(t) || targets.includes(t) || targets.length >= 4) return;
    targets.push(t);
  };
  const shortPath = (p) => {
    const parts = String(p || '').replace(/\/+$/, '').split('/').filter(Boolean);
    const tilde = parts[0] === '~';
    const body = (tilde ? parts.slice(1) : parts).slice(-3);
    if (!body.length) return '';
    return `${tilde ? '~/' : ''}${body.join('/')}`;
  };
  for (const m of home.matchAll(/\bres-(?:assistant|skill|prompt)-[a-z0-9.-]+/g)) {
    push(m[0].replace(/^res-(?:assistant|skill|prompt)-/, ''));
  }
  for (const m of home.matchAll(/\b[a-z0-9]+(?:-[a-z0-9]+){2,}\b/g)) {
    if (/tb-guardian|^res-/.test(m[0])) continue;
    push(m[0]);
  }
  for (const m of home.matchAll(/(?:~\/|\.\/)[^\s'";|&$]+/g)) push(shortPath(m[0]));
  for (const m of home.matchAll(/\b[\w.-]+\.(?:json|yaml|yml|md|db)\b/g)) {
    if (/tb-guardian/.test(m[0])) continue;
    push(m[0]);
  }

  const line = [action, targets.join('、')].filter(Boolean).join(' ');
  return clipLook(line);
}

/** 还在跑、正文还没出来时说明正在看什么。思考过程多半是英文，不原样贴出来。 */
function liveLine(status) {
  const steps = Array.isArray(status?.steps) ? status.steps : [];
  const calls = steps.filter(s => (s.step_type || s.stepType) === 'tool_call');
  if (!calls.length) {
    if (steps.some(s => (s.step_type || s.stepType) === 'thinking')) return '还在想，马上说。';
    return '';
  }
  const items = [];
  const seen = new Set();
  for (const step of calls) {
    const line = describeLook(step.content);
    if (!line || seen.has(line)) continue;
    seen.add(line);
    items.push(line);
  }
  if (!items.length) return `还在查，已经看了 ${calls.length} 处。`;
  const recent = items.slice(-8);
  const head = items.length > recent.length
    ? `还在查，已经看了 ${calls.length} 处，最近这些：`
    : `还在查，已经看了 ${calls.length} 处：`;
  return `${head}\n${recent.map(x => `- ${x}`).join('\n')}`;
}

function tightText(s) {
  return String(s).replace(/\s+/g, '').toLowerCase();
}

function lineBreaks(s) {
  return (String(s).match(/\n/g) || []).length;
}

/**
 * 两段去掉空白后是同一篇（流式增量丢掉换行，文末快照才是排版稿）。
 * 短的只占长的一小段时不当成同一篇，进度句和正文仍要接在一起。
 * 返回应留下的那一份；对不上则返回 null。
 */
function collapseSameArticle(a, b) {
  const ta = tightText(a);
  const tb = tightText(b);
  if (!ta || !tb || ta.length < 24 || tb.length < 24) return null;
  if (ta !== tb && !tb.includes(ta) && !ta.includes(tb)) return null;
  const shorter = Math.min(ta.length, tb.length);
  const longer = Math.max(ta.length, tb.length);
  if (shorter / longer < 0.72) return null;
  if (lineBreaks(b) > lineBreaks(a)) return b;
  if (lineBreaks(a) > lineBreaks(b)) return a;
  return b.length >= a.length ? b : a;
}

/**
 * 把流式片段拼成一篇正文。
 * 增量接在后面；完整快照若已包含前文就换上，避免 token 和全文各贴一遍。
 * 短 token 即使前文出现过也要接上（空格、标点、重复的字）。整段重放才丢掉。
 * 快照只是同一篇的排版稿时换上那一份，不再用空行把两份接起来。
 */
function mergeChunk(prev, next, { isDelta = false, isSnapshot = false } = {}) {
  const a = String(prev || '');
  const b = String(next || '');
  if (!b) return a;
  if (!a) return b;
  if (a === b) return a;
  const same = collapseSameArticle(a, b);
  if (same) return same;
  // 一个字、一个空格常常是前文里有过的。当成重放丢掉后，正文会缺字，文末快照对不上，同一篇就再贴一遍。
  const replay = !isDelta || b.length >= 24;
  if (replay && a.startsWith(b)) return a;
  if (b.startsWith(a) || b.includes(a)) return b;
  if (replay && a.includes(b)) return a;
  if (isSnapshot && !isDelta) return `${a.replace(/\s+$/, '')}\n\n${b.replace(/^\s+/, '')}`;
  return a + b;
}

/** 整段正文被空行隔开贴了两遍时，只留排版更好的那一份。内部段落的空行对不上同一篇，留着。 */
function collapseRepeatedBody(text) {
  const raw = String(text || '').trim();
  if (raw.length < 48) return raw;
  const mid = Math.floor(raw.length / 2);
  const slack = Math.max(80, Math.floor(raw.length * 0.08));
  let from = 0;
  while (from < raw.length) {
    const cut = raw.indexOf('\n\n', from);
    if (cut < 0) break;
    if (Math.abs(cut - mid) <= slack) {
      const one = collapseSameArticle(raw.slice(0, cut), raw.slice(cut));
      if (one) return String(one).trim();
    }
    from = cut + 2;
  }
  return raw;
}

/** 失败时说人话。超时是查太久，不是执行应用没登录。 */
function explainFail(reason) {
  const s = String(reason || '').trim();
  if (/子任务超时/.test(s)) return '查了很久还没查完，我先停了。你再发一次，我接着看。';
  const brief = (s || '执行应用没有返回内容').slice(0, 200).replace(/[。.\s]+$/, '');
  return `我这次没能回答：${brief}。登录好之后再问我，或者换一个应用来运行我。`;
}

// Retain business messages in the same bounded local history as Guardian.
// Return only messages for this thread, without quoting private work logs.
function workspaceConversation({scopeId,text,context},send=false) {
  if (typeof scopeId!=='string'||scopeId.length>160) throw new Error('业务范围无效');
  const key=require('node:crypto').createHash('sha256').update(scopeId).digest('hex');
  const messages=()=>all().filter(m=>m.workspace===key).slice(-30);
  if (send) {
    const message=typeof text==='string'?text.trim():'';
    if (!message||message.length>4000) throw new Error('请填写不超过 4000 字的回复');
    const history=messages();
    const last=history.at(-1);
    if (last?.pending && Date.now()-last.at<300000) throw new Error('管家正在回复，请稍候');
    const brief=String(context||'').slice(0,1200);
    const prompt=['例程组描述产品愿景。每条 Loop 独立交付、验收，只有明确的交接才联动。请依据当前业务记录简述进展和建议，指出需要用户决定的事项。只作答，不执行命令、调用工具或更改业务。审核、重试、改进和投产由用户在工作台单独确认。',
      '业务背景（仅作参考）'+JSON.stringify(brief),'用户回复 '+message].join('\n');
    askModel(prompt,{message,key,resume:!!last&&!last.pending});
  }
  return messages().map(({id,from,at,text,pending})=>({id,from,at,text,pending:!!pending}));
}

/** 交给智能管家（用模型）。后台跑，结果回来后补进对话 */
function askModel(text, thread=null) {
  const st = require('./engine').status();
  if (!st.ready) {
    if (thread) throw new Error('请先为智能管家配置可用的执行应用。');
    add({
      from: 'guardian', read: true,
      text: '这个问题需要一个能执行命令的应用来帮我想，但你还没有纳管这样的应用。到「网关」页接入 Claude Code、Codex 这类应用后，我就能回答了。',
      replies: [{ label: '去网关页', nav: { to: '/gateway' } }],
    });
    return { ok: true };
  }
  // Business replies must not consume an unrelated shortcut in say(), or
  // continue the general Guardian session or a different business session.
  const metadata=thread?{workspace:thread.key}:{};
  const session=thread?'loop-dialog-'+thread.key:'guardian-chat';
  if (thread) add({from:'user',text:thread.message,...metadata});
  const pending = add({ from: 'guardian', read: true, text: '', pending: true, ...metadata });
  const executor = require('../agent-executor');
  const os = require('os');
  let streamed = '';
  let shown = '';
  let writeTimer = null;
  // 正文按片段写进对话；查资料还没开口时才用进度句
  const publish = (line, live) => {
    if (!line || line === shown) return;
    if (writeTimer) clearTimeout(writeTimer);
    writeTimer = setTimeout(() => {
      writeTimer = null;
      const cur = all().find(m => m.id === pending.id);
      if (!cur?.pending) return;
      patch(pending.id, { text: line, live });
      shown = line;
    }, 80);
  };
  const stopPublish = () => {
    if (writeTimer) { clearTimeout(writeTimer); writeTimer = null; }
  };
  Promise.resolve()
    .then(() => executor.dispatchAndWait(require('./chat').AGENT_ID, text, {
      workingDir: os.homedir(), sessionKey: session, continueSession: thread?thread.resume:!!state().chatStarted, clientId: session,
      onStep: (evt) => {
        if (evt.stepType !== 'output') return;
        const chunk = String(evt.content ?? '');
        // 纯换行也要拼进去。丢掉的话段落会粘成一行，文末快照对不上，同一篇会再输出一遍
        if (!chunk) return;
        streamed = mergeChunk(streamed, chunk, { isDelta: !!evt.is_delta, isSnapshot: !!evt.is_snapshot });
        if (!chunk.trim()) return;
        publish(streamed, 'text');
      },
      onProgress: (status) => {
        if (streamed) return;
        publish(liveLine(status), 'note');
      },
    }))
    .then((status) => {
      stopPublish();
      if (!thread) setState({ chatStarted: true });
      // summary 会把每个 token 用空行拼起来。已经流式拼好的正文优先
      const summary = collapseRepeatedBody(String(status?.result?.summary || status?.result?.output || '').trim());
      const out = collapseRepeatedBody(streamed.trim()) || summary;
      const failed = status?.status !== 'completed' || !out;
      patch(pending.id, {
        pending: false,
        live: undefined,
        text: failed ? explainFail(status?.error) : out,
        ...(failed ? { replies: runtimeReplies() } : {}),
      });
    })
    .catch((e) => {
      stopPublish();
      const partial = streamed.trim();
      patch(pending.id, {
        pending: false,
        live: undefined,
        text: partial ? `${partial}\n\n${explainFail(e && e.message)}` : explainFail(e && e.message),
        replies: runtimeReplies(),
      });
    });
  return { ok: true, pending: pending.id };
}

/** 换执行应用的选择（点了就生效，不需要模型） */
function runtimeReplies() {
  const st = require('./engine').status();
  return (st.runtimes || []).filter(r => r.id !== st.runtime).slice(0, 4)
    .map(r => ({ label: `换成 ${r.label}`, op: { type: 'commandSetRuntime', data: { agent: r.id } }, done: `换好了，下一句开始我就在 ${r.label} 上。` }));
}

function chooseRuntime() {
  const st = require('./engine').status();
  if (!(st.runtimes || []).length) {
    return add({ from: 'guardian', read: true, text: '你还没有纳管能执行命令的应用。到「网关」页接入一个，我就能用它来回答问题。', replies: [{ label: '去网关页', nav: { to: '/gateway' } }] });
  }
  const cur = st.runtimes.find(r => r.id === st.runtime);
  return add({
    from: 'guardian', read: true,
    text: `现在是 ${cur ? cur.label : '未设置'} 在运行我。想换的话选一个，点了就生效。`,
    replies: runtimeReplies(),
  });
}

/** 用户打了一句话。可以带上引用的那一条内容，模型就知道在说哪一件 */
async function say(input) {
  const payload = input && typeof input === 'object' ? input : { text: input };
  const t = String(payload.text || '').trim();
  const quote = String(payload.quote || '').replace(/\s+/g, ' ').trim().slice(0, 240);
  if (!t) return { ok: false, error: 'empty' };
  // 在回答上一条的问题：由程序识别，不经过模型（「确认放宽」这类也在这里核对）
  // 先看最后一条；再看最近一天里还没回答的（它问的问题可能被后来的推送压到上面去了）
  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
  const open = [awaiting(), ...all().filter(m => m.from === 'guardian' && !m.answered && (m.replies || []).length && m.at > dayAgo).reverse()].filter(Boolean);
  for (const waiting of open) {
    const hit = waiting.replies.find(r => norm(r.label) === norm(t) || (r.match || []).some(x => norm(x) === norm(t)));
    if (hit) return runReply(waiting, hit);
  }
  add({ from: 'user', text: t, ...(quote ? { quote } : {}) });
  if (UNDO_RE.test(norm(t))) return undoLatest();
  if (/^(换|更换)(一个)?(执行)?应用$|^换个应用$/.test(norm(t))) { chooseRuntime(); return { ok: true }; }
  if (/^(暂停|停用|关闭)(智能管家|管家|看护)$/.test(norm(t))) { guardian().setSettings({ enabled: false }); add({ from: 'guardian', read: true, text: '好，我先停下。想让我继续时说「恢复智能管家」。' }); return { ok: true }; }
  if (/^(恢复|开启|打开)(智能管家|管家|看护)$/.test(norm(t))) { guardian().setSettings({ enabled: true }); add({ from: 'guardian', read: true, text: '好，我回来了。' }); return { ok: true }; }
  if (/^(不用|别|不要)(再)?提醒(我)?了?$/.test(norm(t))) { cancelReminders(); add({ from: 'guardian', read: true, text: '好，不提醒了。' }); return { ok: true }; }
  const known = answerFromData(norm(t));
  if (known) { add({ from: 'guardian', read: true, text: known }); return { ok: true }; }
  // 引用只告诉模型在说哪一条，不拿去对快捷指令
  return askModel(quote ? `用户引用了这条内容：「${quote}」\n\n${t}` : t);
}

function fmtWhen(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 手头数据就能回答的问题：直接用表格 / 列表 / 图表回答，不用模型（没登录执行应用时也能答） */
function answerFromData(q) {
  const g = guardian();
  if (/(最近|这周|这几天|今天).{0,4}(做|干|处理)了?(什么|啥|哪些)/.test(q) || /^(处理)?(日志|记录)$/.test(q)) {
    const recs = g.listRecords({ limit: 300 }).filter(r => ['done', 'undone', 'failed'].includes(r.status)).slice(0, 12);
    if (!recs.length) return '最近没有需要我动手的事，一切正常。';
    const state = (r) => (r.status === 'undone' ? '已撤销' : r.status === 'failed' ? '没办成' : (r.undo ? '可撤销' : '已完成'));
    const rows = recs.map(r => `| ${fmtWhen(r.appliedAt || r.at)} | ${String(r.title).replace(/\|/g, '/')} | ${state(r)} |`);
    return `最近处理过 ${recs.length} 件事：\n\n| 时间 | 做了什么 | 状态 |\n| --- | --- | --- |\n${rows.join('\n')}\n\n想撤掉哪件，直接告诉我。`;
  }
  if (/(有|定过|记了|学了)?(哪些|什么|啥)(规则|规矩)/.test(q) || /^(规则|规矩)$/.test(q)) {
    let rules = [];
    try { rules = require('./rules').list().filter(r => r.enabled !== false).map(r => ({ text: r.text, reason: r.reason, hits: r.hits })); } catch { /* ignore */ }
    try { rules = [...rules, ...require('./judgment').list()]; } catch { /* ignore */ }
    if (!rules.length) return '你还没有给我定过规矩。遇到我处理得不对的，直接告诉我以后该怎么做。';
    return `现在记着 ${rules.length} 条：\n${rules.map(r => `- ${r.text}。用过 ${r.hits || 0} 次`).join('\n')}\n\n哪条不合适了，告诉我改成什么。`;
  }
  if (/(请求|来源|路由|模型).{0,6}(情况|统计|怎么样|稳不稳|失败)/.test(q)) {
    let rows = [];
    try { rows = require('./review-usage')._internal.routeStats(Math.floor(Date.now() / 1000) - 7 * 86400); } catch { /* ignore */ }
    if (!rows.length) return '最近 7 天网关没有请求记录。';
    const by = new Map();
    for (const r of rows) {
      const k = r.provider;
      let label = k;
      try { label = require('./review-usage')._internal.providerName(k) || k; } catch { /* 用 id */ }
      const cur = by.get(k) || { name: label, ok: 0, fail: 0 };
      cur.ok += r.calls - r.fails;
      cur.fail += r.fails;
      by.set(k, cur);
    }
    const data = [...by.values()].sort((a, b) => (b.ok + b.fail) - (a.ok + a.fail)).slice(0, 8);
    const total = data.reduce((n, d) => n + d.ok + d.fail, 0);
    const fails = data.reduce((n, d) => n + d.fail, 0);
    const worst = [...data].filter(d => d.ok + d.fail >= 5).sort((a, b) => b.fail / (b.ok + b.fail) - a.fail / (a.ok + a.fail))[0];
    const lead = `最近 7 天网关处理了 ${total} 次请求，失败 ${fails} 次。${worst && worst.fail ? `失败最多的是「${worst.name}」（${worst.fail}/${worst.ok + worst.fail}）。` : '各来源都比较稳。'}`;
    const spec = { type: 'bar', title: '最近 7 天各来源的请求', series: ['ok', 'fail'], labels: { ok: '成功', fail: '失败' }, data };
    return `${lead}\n\n\`\`\`chart\n${JSON.stringify(spec)}\n\`\`\``;
  }
  return null;
}

// ── 跟进提醒：只限管家在对话里说过「到时候再提醒你」的事。到点说一次，用户说不用就取消 ───────────
let remindTimer = null;

function reminders() {
  const r = store.readJson('reminders.json', []);
  return Array.isArray(r) ? r : [];
}

function armReminders() {
  if (remindTimer) { clearTimeout(remindTimer); remindTimer = null; }
  const list = reminders();
  if (!list.length) return;
  const due = Math.min(...list.map(r => r.at));
  remindTimer = setTimeout(fireReminders, Math.max(1000, Math.min(due - Date.now(), 24 * 60 * 60 * 1000)));
  if (remindTimer.unref) remindTimer.unref();
}

function fireReminders() {
  const now = Date.now();
  const list = reminders();
  const due = list.filter(r => r.at <= now);
  store.writeJson('reminders.json', list.filter(r => r.at > now));
  for (const r of due) push({ text: `之前说好提醒你的：${r.text}`, mergeKey: `remind|${r.id}`, topic: 'reminder', replies: r.nav ? [{ label: r.navLabel || '带我去', nav: r.nav }] : [] });
  armReminders();
}

/** 记一个跟进提醒。{ text, minutes, nav?, navLabel? }；最短 1 分钟，最长 7 天 */
function remind({ text, minutes = 240, nav = null, navLabel = null } = {}) {
  if (!text) return { ok: false, error: '要说清楚提醒什么' };
  const mins = Math.min(7 * 24 * 60, Math.max(1, Number(minutes) || 240));
  const r = { id: newId(), text: String(text).slice(0, 200), at: Date.now() + mins * 60 * 1000, nav, navLabel };
  store.writeJson('reminders.json', [...reminders(), r].slice(-20));
  armReminders();
  return { ok: true, at: r.at, message: `好，${mins >= 60 ? `${Math.round(mins / 60)} 小时` : `${mins} 分钟`}后提醒你。` };
}

function cancelReminders() {
  store.writeJson('reminders.json', []);
  armReminders();
  return { ok: true };
}

function list({ limit = 80 } = {}) {
  return all().slice(-limit);
}

module.exports = { workspaceConversation, push, resolveNotice, open, list, say, quick, unread, brief, chooseRuntime, add, remind, cancelReminders, armReminders, _internal: { all, state, setState, awaiting, OPEN, liveLine, explainFail, mergeChunk, collapseRepeatedBody, describeLook } };
