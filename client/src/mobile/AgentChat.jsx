import { useAgentMention } from '../components/AgentMention';
// iOS App 的对话页。对话和任务都在 chatStore 里：这一页只负责显示和输入，
// 离开这一页任务照样跑，回来接着看。
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { haptic } from '../platform/haptics';
import { useNavigate, useParams, useLocation } from 'react-router-dom';
import { useLang } from '../store/lang';
import { useAuth } from '../store/index';
import { getPublicCommunityAgent } from '../api/client';
import { isNativeApp } from '../platform/native';
import { StreamMarkdownContent, ZoomImage, LinkifiedText } from '../components/RichMediaContent';
import { TaskArtifacts } from '../components/ExecutionResult';
import LocalFilePreviewHost from '../components/LocalFilePreview';
import { leftoverArtifacts } from '../lib/inline-artifacts';
import { quoteSnippet } from '../lib/chat-quote';
import { parseAgent, AgentAvatar, agentMeta, agentDesc } from './agentCards';
import {
  useConv, isRunning, setOpenConv, setDraft, newChat, stopChat, useHistory, openHistory, deleteHistory,
  sendMessage, regenerate, editFailed, shareConv, syncShare, listShares, openShare, fetchShare,
  fillRouteExecutors, formatExecutorNames, formatExecutorDevices,
} from './chatStore';

// 和网页同样的数量：图片 3 张，其他文件 4 个、每个 8MB。
// 图片发出前缩到长边 2048 的 JPEG，手机原图再大也能发；服务端每张收 5.5M 字符的 data URL
const IMAGE_MAX = 3;
const FILE_MAX = 4;
const IMAGE_SRC_MAX_BYTES = 40 * 1024 * 1024;
const IMAGE_SEND_MAX_CHARS = 5_400_000;
const FILE_MAX_BYTES = 8 * 1024 * 1024;

function readDataUrl(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || ''));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

/** 把图缩到长边 side 以内并转成 JPEG；读不了时返回空串 */
function scaleImage(dataUrl, side, quality) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, side / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.width * k));
      c.height = Math.max(1, Math.round(img.height * k));
      const g = c.getContext('2d');
      g.fillStyle = '#fff';
      g.fillRect(0, 0, c.width, c.height);
      g.drawImage(img, 0, 0, c.width, c.height);
      try { resolve(c.toDataURL('image/jpeg', quality)); } catch { resolve(''); }
    };
    img.onerror = () => resolve('');
    img.src = dataUrl;
  });
}

/** 对话里存的缩略图：长边 320，存在本机不占地方 */
const makeThumb = (dataUrl) => scaleImage(dataUrl, 320, 0.7);

/** 发给智能体的图：长边 2048，还嫌大就再缩一档 */
async function shrinkForSend(dataUrl) {
  for (const [side, q] of [[2048, 0.85], [1600, 0.8], [1200, 0.75]]) {
    const out = await scaleImage(dataUrl, side, q);
    if (out && out.length <= IMAGE_SEND_MAX_CHARS) return out;
  }
  return '';
}

/** 自己在分享里的署名：昵称，没有就用邮箱 @ 前一段（和服务端同口径） */
function authorLabel(user) {
  return String(user?.nickname || String(user?.email || '').split('@')[0] || '').trim();
}

function formatDuration(t, ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return t('mobile.chat.sec', { s });
  return t('mobile.chat.min', { m: Math.floor(s / 60), s: s % 60 });
}

/** 执行中每秒刷新一次已用时间 */
function useNow(active) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return undefined;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

function copyText(text) {
  return navigator.clipboard.writeText(String(text || '')).then(() => { haptic('tap'); return true; }, () => false);
}

/** 工具调用：折成一行「n 步操作」，点开逐条看 */
function ToolSteps({ tools, pending }) {
  const { t } = useLang();
  const [open, setOpen] = useState(false);
  if (!tools?.length) return null;
  const last = tools[tools.length - 1];
  const label = (x) => (x.delegate ? t('mobile.chat.delegate', { name: x.name }) : x.name);
  return (
    <div className="mb-1.5">
      <button type="button" onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-1.5 text-[12px] text-zinc-500 dark:text-zinc-400 max-w-full">
        <span className={`inline-block transition-transform ${open ? 'rotate-90' : ''}`}>›</span>
        <span className="shrink-0">{t('mobile.chat.tools', { n: tools.length })}</span>
        {pending && !last.done && <span className="truncate">· {label(last)}</span>}
      </button>
      {open && (
        <div className="mt-1 ml-3 flex flex-col gap-0.5 border-l border-zinc-200 dark:border-white/10 pl-2">
          {tools.map((x, i) => (
            <div key={i} className="text-[12px] text-zinc-500 dark:text-zinc-400 truncate">
              <span className={x.failed ? 'text-red-500' : x.done ? 'text-green-600' : 'text-amber-500'}>{x.failed ? '✕' : x.done ? '✓' : '…'}</span>{' '}
              {label(x)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** 失败了说人话，并给出能做的事 */
function ErrorBox({ m, isLast, onRetry, onEdit, onSignIn }) {
  const { t } = useLang();
  const kind = m.errorKind || 'other';
  // 原始错误可能带着整段智能体输出：只说第一行；已经交了一部分就别说「没有拿到结果」
  const msg = String(m.error || '').split('\n')[0].replace(/[：:]\s*$/, '').slice(0, 300);
  const partial = !!(m.content || m.artifacts?.length);
  const text = {
    bridge: t('mobile.detail.ownUnavailable'),
    noMain: t('mobile.detail.noMainAgent'),
    other: t(partial ? 'mobile.chat.err.partial' : 'mobile.chat.err.other', { msg }),
    turnBusy: t('mobile.chat.err.turnBusy', { who: m.error || t('mobile.chat.someone') }),
  }[kind] || t(`mobile.chat.err.${kind}`);
  return (
    <div className="mt-1.5 rounded-xl bg-red-50 dark:bg-red-500/10 px-2.5 py-2 text-[13px] text-red-700 dark:text-red-300">
      <div>{text}</div>
      {isLast && (
        <div className="mt-1.5 flex gap-3 text-[13px] font-medium">
          {kind === 'auth'
            ? <button type="button" onClick={onSignIn}>{t('mobile.detail.signIn')}</button>
            : <button type="button" onClick={onRetry}>{t('mobile.chat.retry')}</button>}
          <button type="button" onClick={onEdit}>{t('mobile.chat.edit')}</button>
        </div>
      )}
    </div>
  );
}

/** 一小段被引用的话：左边一道竖线，最多两行 */
function QuoteLine({ text, className = '' }) {
  return <div className={`border-l-2 border-zinc-300 dark:border-zinc-600 pl-2 text-[12px] leading-[17px] text-zinc-500 dark:text-zinc-400 line-clamp-2 break-words ${className}`}>{text}</div>;
}

function Reply({ m, isLast, running, now, routeChat, agents, onRegenerate, onEdit, onSignIn, onQuote }) {
  const { t } = useLang();
  const [copied, setCopied] = useState(false);
  const elapsed = (m.endedAt || now) - (m.startedAt || now);
  // 路由这一轮：名称在气泡外侧左上角，设备仍放底部，和直连对话同一位置
  const routed = !!(m.routeTurn || routeChat);
  const names = routed ? formatExecutorNames(m.executors, agents) : '';
  const device = routed ? (formatExecutorDevices(m.executors, agents) || m.device || '') : (m.device || '');
  const duration = m.startedAt ? formatDuration(t, elapsed) : '';
  const credits = m.credits > 0 ? t('mobile.chat.credits', { n: m.credits }) : m.credits === 0 ? t('mobile.chat.creditsFree') : '';
  const meta = [msgTime(t, m.startedAt), device, duration, credits].filter(Boolean).join(' · ');
  const showActions = !m.pending && !!m.content;
  const leftover = !m.pending ? leftoverArtifacts(m.content, m.artifacts) : [];
  return (
    <div className="self-start max-w-[92%] min-w-[40%]">
      {/* 路由回复：实际执行的智能体名称放在气泡外侧左上角 */}
      {names && <div className="px-1 mb-0.5 text-[11px] text-zinc-500 dark:text-zinc-400 truncate">{names}</div>}
      <div className="rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 px-3 py-2 text-[15px] text-zinc-800 dark:text-zinc-100">
        <ToolSteps tools={m.tools} pending={m.pending} />
        {m.content
          ? <StreamMarkdownContent content={m.content} live={!!m.pending} density="reading" className="text-[15px]" artifacts={!m.pending ? m.artifacts : undefined} />
          : m.pending && (
            <>
              <div className="flex items-center gap-2 text-[14px] text-zinc-400">
                <span className="tb-typing" aria-hidden><i /><i /><i /></span>
                {m.activeTool ? m.activeTool : m.thinking ? t('mobile.chat.thinking') : t('mobile.detail.working')}
              </div>
              {m.thinkingText && (
                <div className="mt-1.5 text-[12px] leading-[17px] text-zinc-400 whitespace-pre-wrap break-words line-clamp-4 italic">
                  {m.thinkingText.slice(-400).replace(/^\S*\s/, '…')}
                </div>
              )}
            </>
          )}
        {leftover.length > 0 && <TaskArtifacts artifacts={leftover} />}
        {m.pending && m.note && (
          <div className="mt-1 text-[12px] text-amber-600">{t(`mobile.chat.note.${m.note}`)}</div>
        )}
        {m.stopped && <div className="mt-1 text-[12px] text-zinc-400">{t('mobile.chat.stopped')}</div>}
        {m.error && <ErrorBox m={m} isLast={isLast} onRetry={onRegenerate} onEdit={onEdit} onSignIn={onSignIn} />}
      </div>
      <div className="mt-1 px-1 flex items-center gap-3 text-[12px] text-zinc-400">
        {meta && <span className="truncate">{m.pending ? t('mobile.chat.elapsed', { t: formatDuration(t, elapsed) }) + (device ? ` · ${device}` : '') : meta}</span>}
        <span className="flex-1" />
        {showActions && (
          <button type="button" className="text-zinc-500 dark:text-zinc-400 py-1"
            onClick={async () => { if (await copyText(m.content)) { setCopied(true); setTimeout(() => setCopied(false), 1500); } }}>
            {copied ? t('mobile.chat.copied') : t('mobile.chat.copy')}
          </button>
        )}
        {showActions && (
          <button type="button" className="text-zinc-500 dark:text-zinc-400 py-1" onClick={onQuote}>{t('mobile.chat.quote')}</button>
        )}
        {showActions && isLast && !running && !m.error && (
          <button type="button" className="text-zinc-500 dark:text-zinc-400 py-1" onClick={onRegenerate}>{t('mobile.chat.regenerate')}</button>
        )}
      </div>
    </div>
  );
}

function historyTitle(h) {
  const first = h.messages.find((m) => m.role === 'user');
  return String(first?.content || h.messages[0]?.content || '').replace(/\s+/g, ' ').trim() || '…';
}

/** 今天只写时分，昨天写「昨天」，更早写月-日；不是今年的带上年 */
function msgTime(t, ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (d.toDateString() === now.toDateString()) return hm;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `${t('mobile.chat.yesterday')} ${hm}`;
  const md = `${d.getMonth() + 1}-${d.getDate()}`;
  return `${d.getFullYear() === now.getFullYear() ? md : `${d.getFullYear()}-${md}`} ${hm}`;
}

/** 执行中点开历史：只读看那段对话，不换掉正在跑的会话 */
function HistoryPreview({ title, messages, onBack }) {
  const { t } = useLang();
  return (
    <div className="w-full pb-2 flex flex-col gap-3">
      <button type="button" onClick={onBack}
        className="self-start px-1 text-[15px] text-blue-600 dark:text-blue-400">
        ‹ {t('mobile.chat.historyBack')}
      </button>
      {title && <div className="px-1 text-[13px] text-zinc-500 dark:text-zinc-400 truncate">{title}</div>}
      {(messages || []).map((m, i) => (
        m.role === 'user' ? (
          <div key={m.id || i} className="self-end max-w-[85%]">
            <div className="rounded-2xl px-3 py-2 text-[15px] whitespace-pre-wrap break-words bg-blue-600 text-white">
              <LinkifiedText text={m.content} />
            </div>
          </div>
        ) : (
          <div key={m.id || i} className="self-start max-w-[92%]">
            <div className="rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 px-3 py-2 text-[15px] text-zinc-800 dark:text-zinc-100">
              {m.content
                ? <StreamMarkdownContent content={m.content} density="reading" className="text-[15px]" />
                : <span className="text-zinc-400">…</span>}
            </div>
          </div>
        )
      ))}
    </div>
  );
}

/** 右上角「历史」打开：这个智能体以前的对话。空闲时点一段接着聊；执行中只查看 */
function HistoryList({ chatKey, agentId, shares, onPick, running }) {
  const { t } = useLang();
  const list = useHistory(chatKey);
  const [preview, setPreview] = useState(null); // { title, messages }，执行中查看用
  if (preview) {
    return <HistoryPreview title={preview.title} messages={preview.messages} onBack={() => setPreview(null)} />;
  }
  return (
    <div className="w-full pb-2 flex flex-col gap-4">
      {shares?.length > 0 && (
        <div>
          <div className="px-4 pb-1.5 text-[13px] text-zinc-500 dark:text-zinc-400">{t('mobile.chat.shared', { n: shares.length })}</div>
          <div className="rounded-2xl bg-white dark:bg-zinc-900 overflow-hidden">
            {shares.map((x, i) => (
              <button key={x.id} type="button" onClick={() => {
                haptic('tap');
                // 执行中只看分享内容，不把当前会话换掉
                if (running) { setPreview({ title: x.preview || '…', messages: x.messages }); return; }
                openShare(chatKey, agentId, x); onPick?.();
              }}
                className={`tb-press w-full text-left px-4 py-2.5 ${i ? 'border-t border-zinc-900/[0.06] dark:border-white/10' : ''}`}>
                <div className="text-[15px] text-zinc-900 dark:text-zinc-100 truncate">{x.preview || '…'}</div>
                <div className="text-[12px] text-zinc-400 truncate">
                  {[x.mine ? t('mobile.chat.sharedMine') : x.author, msgTime(t, Date.parse(x.created_at || '') || 0), t('mobile.chat.historyCount', { n: x.messages.length })].filter(Boolean).join(' · ')}
                </div>
              </button>
            ))}
          </div>
        </div>
      )}
      {list.length > 0 && (
    <div>
      <div className="px-4 pb-1.5 text-[13px] text-zinc-500 dark:text-zinc-400">{t('mobile.chat.history', { n: list.length })}</div>
      <div className="rounded-2xl bg-white dark:bg-zinc-900 overflow-hidden">
        {list.map((h, i) => (
          <div key={h.sessionId} className="flex items-center">
            <button type="button" onClick={() => {
              haptic('tap');
              // 执行中只读打开，避免换会话打断当前任务
              if (running) { setPreview({ title: historyTitle(h), messages: h.messages }); return; }
              openHistory(chatKey, h.sessionId); onPick?.();
            }}
              className={`tb-press min-w-0 flex-1 text-left pl-4 py-2.5 ${i ? 'border-t border-zinc-900/[0.06] dark:border-white/10' : ''}`}>
              <div className="text-[15px] text-zinc-900 dark:text-zinc-100 truncate">{historyTitle(h)}</div>
              <div className="text-[12px] text-zinc-400">{msgTime(t, h.updatedAt)} · {t('mobile.chat.historyCount', { n: h.messages.length })}</div>
            </button>
            <button type="button" aria-label={t('mobile.chat.historyDelete')}
              onClick={() => { if (window.confirm(t('mobile.chat.historyDeleteConfirm'))) deleteHistory(chatKey, h.sessionId); }}
              className={`self-stretch px-4 text-[18px] text-zinc-300 dark:text-zinc-600 ${i ? 'border-t border-zinc-900/[0.06] dark:border-white/10' : ''}`}>×</button>
          </div>
        ))}
      </div>
    </div>
      )}
    </div>
  );
}

export default function AgentChat({ agents = [] }) {
  const { t } = useLang();
  const navigate = useNavigate();
  const location = useLocation();
  const { id } = useParams();
  const { user } = useAuth();
  const key = id;
  const conv = useConv(key);
  const [agent, setAgent] = useState(location.state?.agent || conv?.agent || null);
  const [showInfo, setShowInfo] = useState(false);
  const history = useHistory(key);
  const [showHistory, setShowHistory] = useState(false);
  const messages = conv?.messages || [];
  const running = isRunning(conv);
  const now = useNow(running);
  const listRef = useRef(null);
  const inputRef = useRef(null);
  const pinned = useRef(true);
  const [jump, setJump] = useState(false);
  const [input, setInput] = useState(conv?.draft || '');
  const [quote, setQuote] = useState(''); // 这句话要引用的上文
  const [atts, setAtts] = useState([]); // 待发的附件 [{ id, kind, dataUrl, thumb, name }]
  const [attErr, setAttErr] = useState('');
  const fileRef = useRef(null);
  const [shares, setShares] = useState([]);
  const [shareNote, setShareNote] = useState('');

  useEffect(() => {
    setOpenConv(key);
    return () => setOpenConv(null);
  }, [key]);
  useEffect(() => {
    if (agent || location.state?.playground) return;
    // 分享链接用的是 assistantId 或本机 id，先在自己的智能体里对上
    const local = agents.find((a) => a.id === id || a.assistantId === id);
    if (local) { setAgent(local); return; }
    getPublicCommunityAgent(id).then((r) => setAgent(r.data?.agent || r.data || null)).catch(() => {});
  }, [id, agent, agents]); // eslint-disable-line react-hooks/exhaustive-deps

  // 草稿：打开时读一次，打字时存回去；之后只有本页自己改输入框，避免和打字抢
  useEffect(() => {
    const id2 = setTimeout(() => setDraft(key, input), 300);
    return () => clearTimeout(id2);
  }, [input]); // eslint-disable-line react-hooks/exhaustive-deps

  // 输入框随内容长高，最多约 6 行
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 150)}px`;
    const list = listRef.current;
    if (list && pinned.current) list.scrollTop = list.scrollHeight;
  }, [input]);

  // 只有停在底部时才跟着新内容走；往上翻了就出「↓ 新内容」
  const onScroll = () => {
    const el = listRef.current;
    if (!el) return;
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (pinned.current) setJump(false);
  };
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (pinned.current) el.scrollTop = el.scrollHeight;
    else setJump(true);
  }, [messages]);
  // 键盘弹出、输入框变高时可视区变小：停在底部的继续停在底部
  useEffect(() => {
    const el = listRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => { if (pinned.current) el.scrollTop = el.scrollHeight; });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const toBottom = () => {
    const el = listRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    pinned.current = true;
    setJump(false);
  };

  const { name, owner } = parseAgent(agent || conv?.agent || { id });
  const own = !!agent?.playground;
  // 路由对话的 id 是 route:…；从历史恢复时 kind 可能还没带上
  const routeChat = agent?.kind === 'route' || String(id || '').startsWith('route:');
  // 路由对话：已完成的回复补上实际执行的智能体和设备
  useEffect(() => {
    if (!routeChat || !agents.length) return;
    fillRouteExecutors(key, agents);
  }, [routeChat, key, agents]);
  const mention = useAgentMention(agents, inputRef, input, setInput, own);
  // 同一个智能体装在几台设备上：默认在线的那台（列表里本机排第一），可以在导航栏里换
  const variants = agent?.variants?.length > 1 ? agent.variants : null;
  const [deviceId, setDeviceId] = useState(() => {
    if (!variants) return '';
    const asked = location.state?.deviceId;
    if (asked && variants.some((v) => v.id === asked)) return asked;
    return (variants.find((v) => v.online) || variants[0]).id;
  });
  const target = (variants && variants.find((v) => v.id === deviceId)) || agent;
  // 访客只能试一轮：已经有一轮完成的回答就要求登录
  const guestUsed = !own && !user && messages.some((m) => m.role === 'assistant' && !m.pending && !m.error);
  const offline = target && target.kind !== 'route' && target.online === false;
  // 市场上的经云端执行；自己的会话也可以分享出去给别人看
  const cloud = !!agent && !own && agent.kind !== 'route';
  const shareAgentId = agent?.assistantId || agent?.id || id;
  const me = authorLabel(user);
  const ctx = {
    loggedIn: !!user,
    author: conv?.shareId ? me : '',
    imageOnlyText: t('mobile.chat.imageOnly'),
    fileOnlyText: t('mobile.chat.fileOnly'),
    agents,
  };
  const signIn = () => navigate('/login', { state: { from: location.pathname } });
  const foreign = conv?.foreignTurn || null;

  // 从分享链接唤起 App：拉这段分享，接着聊
  const linkShare = location.state?.shareId || '';
  useEffect(() => {
    if (!linkShare || conv?.shareId === linkShare) return undefined;
    let alive = true;
    fetchShare(linkShare).then((share) => {
      if (alive && share && (!share.assistant_id || share.assistant_id === id || share.assistant_id === shareAgentId)) {
        openShare(key, shareAgentId, share);
      }
    });
    return () => { alive = false; };
  }, [linkShare]); // eslint-disable-line react-hooks/exhaustive-deps

  // 分享出去的对话：打开时拉一次，看着的时候每 3 秒拉一次，别人接着说的能看到
  useEffect(() => {
    if (!conv?.shareId) return undefined;
    syncShare(key);
    const id2 = setInterval(() => { if (document.visibilityState === 'visible') syncShare(key); }, 3000);
    return () => clearInterval(id2);
  }, [key, conv?.shareId]);

  // 打开历史时顺带拉一下云端分享过的对话
  useEffect(() => {
    if (!showHistory || !user || !shareAgentId) return;
    let alive = true;
    listShares(shareAgentId).then((list) => { if (alive) setShares(list); });
    return () => { alive = false; };
  }, [showHistory, user, shareAgentId]);

  async function addFiles(fileList) {
    setAttErr('');
    const next = atts.slice();
    for (const file of Array.from(fileList || [])) {
      const isImage = String(file.type || '').startsWith('image/');
      const have = next.filter((a) => (a.kind === 'image') === isImage).length;
      if (have >= (isImage ? IMAGE_MAX : FILE_MAX)) { setAttErr(t('mobile.chat.attachLimit')); continue; }
      if (file.size > (isImage ? IMAGE_SRC_MAX_BYTES : FILE_MAX_BYTES)) { setAttErr(t('mobile.chat.attachSize')); continue; }
      try {
        let dataUrl = await readDataUrl(file);
        if (!dataUrl.startsWith('data:')) continue;
        const kind = isImage && dataUrl.startsWith('data:image/') ? 'image' : 'file';
        if (kind === 'image') {
          dataUrl = await shrinkForSend(dataUrl);
          if (!dataUrl) { setAttErr(t('mobile.chat.attachSize')); continue; }
        }
        next.push({
          id: `${Date.now()}${Math.random().toString(36).slice(2, 6)}`,
          kind,
          dataUrl,
          thumb: kind === 'image' ? await makeThumb(dataUrl) : '',
          name: file.name || (kind === 'image' ? 'image' : 'file'),
        });
      } catch { setAttErr(t('mobile.chat.attachSize')); }
    }
    setAtts(next);
  }

  function send() {
    const text = input.trim();
    if ((!text && !atts.length) || running || guestUsed || !agent || foreign) return;
    pinned.current = true;
    if (mention.selected?.invalid) return;
    const assignment = mention.selected?.agent;
    if (sendMessage(key, target, mention.selected?.body ?? text, { ...ctx, assignment, token: mention.selected?.token, attachments: atts, quote })) {
      setInput(''); setQuote(''); setAtts([]); setAttErr(''); haptic('tap');
    }
  }

  async function share() {
    if (!user) { signIn(); return; }
    setShareNote('');
    const r = await shareConv(key, shareAgentId, me);
    if (r.error === 'auth') { signIn(); return; }
    if (!r.url) { setShareNote(t('mobile.chat.shareFail')); return; }
    haptic('tap');
    // 发出去的是一段引导语加链接，对方先知道这是谁的对话
    const intro = me
      ? t('mobile.chat.shareIntro', { who: me })
      : t('mobile.chat.shareIntroPlain');
    const text = `${intro}\n${r.url}`;
    try {
      // App 里系统分享面板经常不弹，和邀请好友一样直接复制
      if (!isNativeApp() && navigator.share) { await navigator.share({ title: name, text: intro, url: r.url }); return; }
    } catch (e) {
      if (e?.name === 'AbortError') return; // 用户关掉了分享面板
    }
    const ok = await navigator.clipboard?.writeText(text).then(() => true, () => false);
    setShareNote(ok ? t('mobile.chat.shareCopied') : text);
    setTimeout(() => setShareNote(''), 2500);
  }
  function stop() {
    if (window.confirm(t('mobile.chat.stopConfirm'))) stopChat(key);
  }

  const status = running
    ? t('mobile.chat.running')
    : own || agent?.ownPublished ? agentMeta(t, target, owner)
      : [owner && t('mobile.detail.by', { owner }), agent?.runtime].filter(Boolean).join(' · ');
  const lastIdx = messages.length - 1;

  return (
    <div className="tb-ios-chat flex flex-col h-full">
      {/* 紧凑导航栏：返回 / 名称和状态 / 简介、新对话 */}
      <div className="tb-ios-screen shrink-0 border-b border-zinc-900/5 dark:border-white/10 bg-zinc-100/85 dark:bg-zinc-950/85 backdrop-blur">
        <div className="flex items-center gap-2 px-2 pb-2">
          <button type="button" onClick={() => navigate('/market')} className="tb-chat-back text-[17px] text-blue-600 dark:text-blue-400 px-2 py-1">‹ {t('mobile.detail.back')}</button>
          <div className="flex-1 min-w-0 text-center">
            <button type="button" onClick={() => setShowInfo((v) => !v)} className="block w-full text-[16px] font-semibold text-zinc-900 dark:text-zinc-100 truncate">{name}</button>
            {variants && !running ? (
              // 选设备：系统滚轮选择器，不另开面板
              <label className={`relative inline-flex max-w-full items-center gap-0.5 text-[11px] ${offline ? 'text-amber-600' : 'text-blue-600 dark:text-blue-400'}`}>
                <span className="truncate">{offline ? `${target.device} · ${t('mobile.market.offline')}` : status}</span>
                <span aria-hidden>▾</span>
                <select value={deviceId} onChange={(e) => setDeviceId(e.target.value)} aria-label={t('mobile.chat.device')}
                  className="absolute inset-0 w-full opacity-0">
                  {variants.map((v) => (
                    <option key={v.id} value={v.id}>{v.device || v.name}{v.online ? '' : ` · ${t('mobile.market.offline')}`}</option>
                  ))}
                </select>
              </label>
            ) : (
              <div className={`text-[11px] truncate ${running ? 'text-blue-600 dark:text-blue-400' : offline ? 'text-amber-600' : 'text-zinc-500 dark:text-zinc-400'}`}>
                {offline && !running ? t('mobile.market.offline') : status}
              </div>
            )}
          </div>
          {!!agent && (
            <button type="button" onClick={share} disabled={running || !messages.length}
              aria-label={t('mobile.chat.share')}
              className={`w-9 h-9 flex items-center justify-center disabled:opacity-30 ${conv?.shareId ? 'text-green-600 dark:text-green-400' : 'text-blue-600 dark:text-blue-400'}`}>
              <svg viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 15V3" /><path d="m7 8 5-5 5 5" /><path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7" /></svg>
            </button>
          )}
          <button type="button" onClick={() => setShowHistory((v) => !v)} disabled={!history.length && !user}
            aria-label={t('mobile.chat.historyOpen')} aria-pressed={showHistory}
            className={`w-9 h-9 flex items-center justify-center rounded-full disabled:opacity-30 ${showHistory ? 'bg-blue-600 text-white' : 'text-blue-600 dark:text-blue-400'}`}>
            <svg viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5" /><path d="M12 7v5l3 2" /></svg>
          </button>
          <button type="button" onClick={() => { newChat(key); setShowHistory(false); haptic('tap'); }} disabled={running || !messages.length}
            aria-label={t('mobile.detail.newChat')}
            className="w-9 h-9 flex items-center justify-center text-blue-600 dark:text-blue-400 disabled:opacity-30">
            <svg viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg>
          </button>
        </div>
        {showInfo && (
          <div className="flex gap-3 px-4 pb-3">
            <AgentAvatar agent={agent} name={name} size={40} />
            <div className="min-w-0 text-[13px] text-zinc-600 dark:text-zinc-300">
              {agent?.description && <div>{agentDesc(agent, t)}</div>}
              <div className="text-[12px] text-zinc-400 mt-0.5">{agent ? agentMeta(t, agent, owner) : ''}</div>
            </div>
          </div>
        )}
      </div>

      <div className="relative flex-1 min-h-0">
        {showHistory && (
          <div className="absolute inset-0 z-20 overflow-y-auto bg-zinc-100 dark:bg-zinc-950 px-3 py-3">
            <HistoryList chatKey={key} agentId={shareAgentId} shares={shares} running={running} onPick={() => setShowHistory(false)} />
            {!history.length && !shares.length && (
              <div className="pt-10 text-center text-[13px] text-zinc-500">{t('mobile.chat.historyEmpty')}</div>
            )}
          </div>
        )}
        {shareNote && (
          <div className="absolute top-2 left-1/2 -translate-x-1/2 z-30 max-w-[90%] truncate rounded-full bg-zinc-900/85 dark:bg-white/90 px-3 py-1.5 text-[13px] text-white dark:text-zinc-900 shadow-lg">{shareNote}</div>
        )}
        <div ref={listRef} onScroll={onScroll} className="h-full overflow-y-auto px-3 py-3 flex flex-col gap-3">
          {!messages.length && (
            <div className="m-auto text-center px-6 flex flex-col items-center gap-3">
              <AgentAvatar agent={agent} name={name} size={56} />
              {agent?.description && <div className="text-[14px] text-zinc-700 dark:text-zinc-200">{agentDesc(agent, t)}</div>}
              <div className="text-[13px] text-zinc-500 dark:text-zinc-400">
                {agent?.kind === 'route' ? t('mobile.detail.emptyRoute') : (own && !agent.hired) || agent?.ownPublished ? t('mobile.detail.emptyOwn') : user ? t('mobile.detail.emptySignedIn') : t('mobile.detail.empty')}
              </div>
              {/* 起手示例：点了填进输入框，改一改再发（与网页端一致） */}
              {!guestUsed && !foreign && (
                <div className="mt-2 w-full grid grid-cols-2 gap-2 text-left">
                  {[1, 2, 3, 4].map((n) => {
                    // 路由用分派案例，其他智能体仍用通用起手示例
                    const sug = routeChat ? `mobile.chat.routeSug${n}` : `mobile.chat.sug${n}`;
                    return (
                    <button key={n} type="button"
                      onClick={() => { setInput(t(`${sug}.d`)); inputRef.current?.focus(); }}
                      className="tb-press rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 px-3 py-2.5">
                      <div className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">{t(`${sug}.t`)}</div>
                      <div className="mt-0.5 text-[12px] leading-[16px] text-zinc-500 dark:text-zinc-400 line-clamp-2">{t(`${sug}.d`)}</div>
                    </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
          {messages.map((m, i) => (
            m.role === 'user' ? (
              <div key={m.id} className="self-end max-w-[85%] flex flex-col items-end gap-1">
                {/* 分享里别人说的：标出是谁 */}
                {m.author && m.author !== me && <div className="px-1 text-[11px] text-zinc-500">{m.author}</div>}
                {m.images?.length > 0 && (
                  <div className="flex flex-wrap justify-end gap-1">
                    {m.images.map((src, j) => <ZoomImage key={j} src={src} alt="" className="w-24 h-24 rounded-xl object-cover bg-zinc-200 dark:bg-zinc-800" />)}
                  </div>
                )}
                {m.files?.length > 0 && (
                  <div className="flex flex-wrap justify-end gap-1">
                    {m.files.map((f, j) => (
                      <span key={j} className="max-w-[200px] truncate rounded-lg bg-zinc-200 dark:bg-zinc-800 px-2 py-1 text-[12px] text-zinc-700 dark:text-zinc-200">📄 {f.name}</span>
                    ))}
                  </div>
                )}
                {m.quote && <QuoteLine text={m.quote} className="max-w-full" />}
                <div className={`rounded-2xl px-3 py-2 text-[15px] whitespace-pre-wrap break-words select-text ${m.author && m.author !== me ? 'bg-zinc-200 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100' : 'bg-blue-600 text-white'}`}><LinkifiedText text={m.content} /></div>
                {m.at ? <div className="px-1 text-[11px] text-zinc-400">{msgTime(t, m.at)}</div> : null}
              </div>
            ) : (
              <Reply key={m.id} m={m} isLast={i === lastIdx} running={running} now={now} routeChat={routeChat} agents={agents}
                onRegenerate={() => regenerate(key, target || conv?.agent, ctx)}
                onEdit={() => { const back = editFailed(key); if (back) { setInput(back.text); setQuote(back.quote); inputRef.current?.focus(); } }}
                onQuote={() => { const q = quoteSnippet(m.content); if (q) { setQuote(q); inputRef.current?.focus(); } }}
                onSignIn={signIn} />
            )
          ))}
        </div>
        {jump && (
          <button type="button" onClick={toBottom}
            className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full bg-zinc-900/85 dark:bg-white/90 px-3 py-1.5 text-[13px] text-white dark:text-zinc-900 shadow-lg">
            {t('mobile.chat.newContent')}
          </button>
        )}
      </div>

      <div className="tb-ios-composer shrink-0 border-t border-zinc-900/5 dark:border-white/10 bg-white/90 dark:bg-zinc-950/90 px-3 pt-2">
        {offline && !guestUsed && (
          <div className="mb-2 text-[12px] text-amber-600">{own ? t('mobile.chat.offlineOwn') : t('mobile.detail.offline')}</div>
        )}
        {foreign && !running && (
          <div className="mb-2 flex items-center gap-2 text-[12px] text-blue-600 dark:text-blue-400">
            <span className="tb-typing" aria-hidden><i /><i /><i /></span>
            <span className="truncate">{t('mobile.chat.foreignTurn', { who: foreign.author || t('mobile.chat.someone') })}{foreign.text ? `：${foreign.text}` : ''}</span>
          </div>
        )}
        {(atts.length > 0 || attErr) && (
          <div className="mb-2 flex items-center gap-2 overflow-x-auto">
            {atts.map((a) => (
              <div key={a.id} className="relative shrink-0">
                {a.kind === 'image'
                  ? <img src={a.thumb || a.dataUrl} alt="" className="w-14 h-14 rounded-xl object-cover" />
                  : <div className="w-28 h-14 rounded-xl bg-zinc-100 dark:bg-zinc-800 px-2 flex items-center text-[12px] text-zinc-700 dark:text-zinc-200"><span className="line-clamp-2 break-all">📄 {a.name}</span></div>}
                <button type="button" aria-label={t('mobile.chat.attachRemove')} onClick={() => setAtts((v) => v.filter((x) => x.id !== a.id))}
                  className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-zinc-900/80 text-white text-[12px] leading-5 text-center">×</button>
              </div>
            ))}
            {attErr && <span className="shrink-0 text-[12px] text-red-500">{attErr}</span>}
          </div>
        )}
        {guestUsed ? (
          <div className="flex items-center gap-3 pb-2">
            <span className="flex-1 text-[13px] text-zinc-500">{t('mobile.detail.guestOnce')}</span>
            <button type="button" onClick={signIn}
              className="rounded-full bg-blue-600 px-4 py-2 text-[14px] font-semibold text-white">
              {t('mobile.detail.signIn')}
            </button>
          </div>
        ) : (
          <>
          {quote && (
            <div className="mb-2 flex items-start gap-2">
              <QuoteLine text={quote} className="flex-1 min-w-0" />
              <button type="button" onClick={() => setQuote('')} aria-label={t('mobile.chat.clearQuote')}
                className="shrink-0 w-6 h-6 -mt-0.5 rounded-full text-zinc-400 text-[16px] leading-6 text-center">×</button>
            </div>
          )}
          {mention.panel}
          <div className="flex items-end gap-2 pb-2">
            <input ref={fileRef} type="file" multiple className="hidden"
              onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }} />
            <button type="button" onClick={() => fileRef.current?.click()} disabled={running}
              aria-label={t('mobile.chat.attach')}
              className="shrink-0 w-10 h-10 rounded-full text-zinc-500 dark:text-zinc-400 flex items-center justify-center disabled:opacity-30">
              <svg viewBox="0 0 24 24" className="w-6 h-6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M12 5v14" /><path d="M5 12h14" /></svg>
            </button>
            <textarea
              ref={inputRef}
              rows={1}
              value={input}
              {...mention.events}
              onKeyDown={mention.keyDown}
              // 智能体路由：默认策略执行，也可 @ 指派；直连某个智能体不显示这句
              placeholder={routeChat ? mention.hint : t('mobile.detail.placeholder')}
              className="flex-1 resize-none rounded-2xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-zinc-900 px-3 py-2 text-[16px] leading-[22px] text-zinc-900 dark:text-zinc-100 outline-none"
            />
            {running ? (
              <button type="button" onClick={stop} aria-label={t('mobile.detail.stop')}
                className="shrink-0 w-10 h-10 rounded-full bg-zinc-900 dark:bg-white flex items-center justify-center">
                <span className="w-3.5 h-3.5 rounded-sm bg-white dark:bg-zinc-900" />
              </button>
            ) : (
              <button type="button" onClick={send} disabled={mention.selected?.invalid || (!(mention.selected?.body ?? input).trim() && !atts.length) || !!foreign} aria-label={t('mobile.detail.send')}
                className="shrink-0 w-10 h-10 rounded-full bg-blue-600 text-white flex items-center justify-center disabled:opacity-30">
                <svg viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 19V5" /><path d="m5 12 7-7 7 7" /></svg>
              </button>
            )}
          </div>
          </>
        )}
      </div>
      {/* HTML / Markdown 点开后全屏预览页面 */}
      <LocalFilePreviewHost />
    </div>
  );
}
