// iOS App 的对话页。对话和任务都在 chatStore 里：这一页只负责显示和输入，
// 离开这一页任务照样跑，回来接着看。
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { haptic } from '../platform/haptics';
import { useNavigate, useParams, useLocation } from 'react-router-dom';
import { useLang } from '../store/lang';
import { useAuth } from '../store/index';
import { getPublicCommunityAgent } from '../api/client';
import { StreamMarkdownContent } from '../components/RichMediaContent';
import { parseAgent, AgentAvatar, agentMeta } from './agentCards';
import {
  useConv, isRunning, setOpenConv, setDraft, newChat, stopChat, useHistory, openHistory, deleteHistory,
  sendMessage, regenerate, editFailed,
} from './chatStore';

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
  const text = {
    bridge: t('mobile.detail.ownUnavailable'),
    noMain: t('mobile.detail.noMainAgent'),
    other: t('mobile.chat.err.other', { msg: m.error }),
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

function Reply({ m, isLast, running, now, onRegenerate, onEdit, onSignIn }) {
  const { t } = useLang();
  const [copied, setCopied] = useState(false);
  const elapsed = (m.endedAt || now) - (m.startedAt || now);
  const meta = [m.device, m.startedAt ? formatDuration(t, elapsed) : ''].filter(Boolean).join(' · ');
  const showActions = !m.pending && !!m.content;
  return (
    <div className="self-start max-w-[92%] min-w-[40%]">
      <div className="rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 px-3 py-2 text-[15px] text-zinc-800 dark:text-zinc-100">
        <ToolSteps tools={m.tools} pending={m.pending} />
        {m.content
          ? <StreamMarkdownContent content={m.content} live={!!m.pending} density="reading" className="text-[15px]" />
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
        {m.pending && m.note && (
          <div className="mt-1 text-[12px] text-amber-600">{t(`mobile.chat.note.${m.note}`)}</div>
        )}
        {m.stopped && <div className="mt-1 text-[12px] text-zinc-400">{t('mobile.chat.stopped')}</div>}
        {m.error && <ErrorBox m={m} isLast={isLast} onRetry={onRegenerate} onEdit={onEdit} onSignIn={onSignIn} />}
      </div>
      <div className="mt-1 px-1 flex items-center gap-3 text-[12px] text-zinc-400">
        {meta && <span className="truncate">{m.pending ? t('mobile.chat.elapsed', { t: formatDuration(t, elapsed) }) + (m.device ? ` · ${m.device}` : '') : meta}</span>}
        <span className="flex-1" />
        {showActions && (
          <button type="button" className="text-zinc-500 dark:text-zinc-400 py-1"
            onClick={async () => { if (await copyText(m.content)) { setCopied(true); setTimeout(() => setCopied(false), 1500); } }}>
            {copied ? t('mobile.chat.copied') : t('mobile.chat.copy')}
          </button>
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

function historyTime(ts) {
  const d = new Date(ts || 0);
  const now = new Date();
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return hm;
  return `${d.getMonth() + 1}-${d.getDate()} ${hm}`;
}

/** 右上角「历史」打开：这个智能体以前的对话，点一段接着聊 */
function HistoryList({ chatKey, onPick }) {
  const { t } = useLang();
  const list = useHistory(chatKey);
  if (!list.length) return null;
  return (
    <div className="w-full pb-2">
      <div className="px-4 pb-1.5 text-[13px] text-zinc-500 dark:text-zinc-400">{t('mobile.chat.history', { n: list.length })}</div>
      <div className="rounded-2xl bg-white dark:bg-zinc-900 overflow-hidden">
        {list.map((h, i) => (
          <div key={h.sessionId} className="flex items-center">
            <button type="button" onClick={() => { openHistory(chatKey, h.sessionId); haptic('tap'); onPick?.(); }}
              className={`tb-press min-w-0 flex-1 text-left pl-4 py-2.5 ${i ? 'border-t border-zinc-900/[0.06] dark:border-white/10' : ''}`}>
              <div className="text-[15px] text-zinc-900 dark:text-zinc-100 truncate">{historyTitle(h)}</div>
              <div className="text-[12px] text-zinc-400">{historyTime(h.updatedAt)} · {t('mobile.chat.historyCount', { n: h.messages.length })}</div>
            </button>
            <button type="button" aria-label={t('mobile.chat.historyDelete')}
              onClick={() => { if (window.confirm(t('mobile.chat.historyDeleteConfirm'))) deleteHistory(chatKey, h.sessionId); }}
              className={`self-stretch px-4 text-[18px] text-zinc-300 dark:text-zinc-600 ${i ? 'border-t border-zinc-900/[0.06] dark:border-white/10' : ''}`}>×</button>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function AgentChat() {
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

  useEffect(() => {
    setOpenConv(key);
    return () => setOpenConv(null);
  }, [key]);
  useEffect(() => {
    if (agent || location.state?.playground) return;
    getPublicCommunityAgent(id).then((r) => setAgent(r.data?.agent || r.data || null)).catch(() => {});
  }, [id, agent]); // eslint-disable-line react-hooks/exhaustive-deps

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
  const ctx = { loggedIn: !!user };
  const signIn = () => navigate('/login', { state: { from: location.pathname } });

  function send() {
    const text = input.trim();
    if (!text || running || guestUsed || !agent) return;
    pinned.current = true;
    if (sendMessage(key, target, text, ctx)) { setInput(''); haptic('tap'); }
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
    <div className="flex flex-col h-full">
      {/* 紧凑导航栏：返回 / 名称和状态 / 简介、新对话 */}
      <div className="tb-ios-screen shrink-0 border-b border-zinc-900/5 dark:border-white/10 bg-zinc-100/85 dark:bg-zinc-950/85 backdrop-blur">
        <div className="flex items-center gap-2 px-2 pb-2">
          <button type="button" onClick={() => navigate('/market')} className="text-[17px] text-blue-600 dark:text-blue-400 px-2 py-1">‹ {t('mobile.detail.back')}</button>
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
          <button type="button" onClick={() => setShowHistory((v) => !v)} disabled={running || !history.length}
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
              {agent?.description && <div>{agent.description}</div>}
              <div className="text-[12px] text-zinc-400 mt-0.5">{agent ? agentMeta(t, agent, owner) : ''}</div>
            </div>
          </div>
        )}
      </div>

      <div className="relative flex-1 min-h-0">
        {showHistory && history.length > 0 && (
          <div className="absolute inset-0 z-20 overflow-y-auto bg-zinc-100 dark:bg-zinc-950 px-3 py-3">
            <HistoryList chatKey={key} onPick={() => setShowHistory(false)} />
          </div>
        )}
        <div ref={listRef} onScroll={onScroll} className="h-full overflow-y-auto px-3 py-3 flex flex-col gap-3">
          {!messages.length && (
            <div className="m-auto text-center px-6 flex flex-col items-center gap-3">
              <AgentAvatar agent={agent} name={name} size={56} />
              {agent?.description && <div className="text-[14px] text-zinc-700 dark:text-zinc-200">{agent.description}</div>}
              <div className="text-[13px] text-zinc-500 dark:text-zinc-400">
                {agent?.kind === 'route' ? t('mobile.detail.emptyRoute') : (own && !agent.hired) || agent?.ownPublished ? t('mobile.detail.emptyOwn') : t('mobile.detail.empty')}
              </div>
            </div>
          )}
          {messages.map((m, i) => (
            m.role === 'user' ? (
              <div key={m.id} className="self-end max-w-[85%] rounded-2xl bg-blue-600 px-3 py-2 text-[15px] text-white whitespace-pre-wrap break-words select-text">{m.content}</div>
            ) : (
              <Reply key={m.id} m={m} isLast={i === lastIdx} running={running} now={now}
                onRegenerate={() => regenerate(key, target || conv?.agent, ctx)}
                onEdit={() => { const text = editFailed(key); if (text) { setInput(text); inputRef.current?.focus(); } }}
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
        {guestUsed ? (
          <div className="flex items-center gap-3 pb-2">
            <span className="flex-1 text-[13px] text-zinc-500">{t('mobile.detail.guestOnce')}</span>
            <button type="button" onClick={signIn}
              className="rounded-full bg-blue-600 px-4 py-2 text-[14px] font-semibold text-white">
              {t('mobile.detail.signIn')}
            </button>
          </div>
        ) : (
          <div className="flex items-end gap-2 pb-2">
            <textarea
              ref={inputRef}
              rows={1}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder={t('mobile.detail.placeholder')}
              className="flex-1 resize-none rounded-2xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-zinc-900 px-3 py-2 text-[16px] leading-[22px] text-zinc-900 dark:text-zinc-100 outline-none"
            />
            {running ? (
              <button type="button" onClick={stop} aria-label={t('mobile.detail.stop')}
                className="shrink-0 w-10 h-10 rounded-full bg-zinc-900 dark:bg-white flex items-center justify-center">
                <span className="w-3.5 h-3.5 rounded-sm bg-white dark:bg-zinc-900" />
              </button>
            ) : (
              <button type="button" onClick={send} disabled={!input.trim()} aria-label={t('mobile.detail.send')}
                className="shrink-0 w-10 h-10 rounded-full bg-blue-600 text-white flex items-center justify-center disabled:opacity-30">
                <svg viewBox="0 0 24 24" className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 19V5" /><path d="m5 12 7-7 7 7" /></svg>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
