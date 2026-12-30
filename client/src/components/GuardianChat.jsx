import { useDisplayPolling } from '../hooks/usePageActivity';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useLang } from '../store/lang';
import RichText from './RichText';

function Spark({ className }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" className={className} aria-hidden>
      <path d="M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2z" />
    </svg>
  );
}

/** 静默执行只写在记录里；对话页要把做过的事和补充说明一起显示出来 */
function silentBubble(r) {
  // Older stored failures can contain raw provider errors. Keep these out of chat.
  const extra = (r.kind==='loop-failed' ? [r.advice] : [r.detail, r.advice, r.resultNote, r.status === 'failed' ? r.lastError : ''])
    .map((s) => String(s || '').trim())
    .filter((s, i, arr) => s && s !== r.title && arr.indexOf(s) === i);
  let head;
  if (r.status === 'undone') head = `这件事我撤掉了：${r.title}`;
  else if (r.status === 'failed') head = `这件事没办成：${r.title}`;
  else head = `我处理好了，你不用管：${r.title}`;
  return {
    id: `silent-${r.id}`,
    from: 'guardian',
    at: r.undoneAt || r.appliedAt || r.lastAt || r.at || 0,
    text: extra.length ? `${head}\n${extra.join('\n')}` : head,
    silent: true,
  };
}

/** 对话消息和静默执行记录按时间排在一起；旧的简报与记录重复，不再单独显示 */
function chatTimeline(messages, records) {
  const silent = (records || [])
    .filter((r) => r && r.id && r.title && ['done', 'failed', 'undone'].includes(r.status))
    .slice(0, 30)
    .map(silentBubble);
  return [...(messages || []).filter((m) => !m.brief), ...silent]
    .sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
}

/**
 * 智能管家对话页：像管家一样说话，不是表单。
 * 智能管家主动说的话、简报、用户的话都在一条对话里；只有最后一条智能管家消息下面有快捷回复（可不用，直接打字）。
 * 桌面版走 preload，Docker 走 webBridge（window.electronAPI.guardian.convo*）。
 */
export default function GuardianChat({ embedded = false, initialQuestion = '', contextQuote = '', onDraft }) {
  const { t } = useLang();
  const navigate = useNavigate();
  const api = typeof window !== 'undefined' ? window.electronAPI?.guardian : null;
  const [messages, setMessages] = useState([]);
  const [records, setRecords] = useState([]);
  const [runtime, setRuntime] = useState(null);
  const [text, setText] = useState(initialQuestion);
  const [quote, setQuote] = useState(null);
  const [sending, setSending] = useState(false);
  const [sendError,setSendError] = useState('');
  const endRef = useRef(null);
  const location = useLocation();

  // 从别的页面带着问题过来：一般放进输入框由用户自己发；带 autoSend（资产页「看一下」）时直接发出，管家马上处理
  const pendingAutoSend = useRef('');
  const sendRef = useRef(null);   // 打开对话后自动发问题用（send 定义在后面）
  useEffect(() => {
    if (embedded || location.pathname !== '/guardian') return;
    const p = location.state?.prompt;
    if (typeof p === 'string' && p.trim()) {
      if (location.state?.autoSend) pendingAutoSend.current = p.trim();
      else setText(p);
      navigate(location.pathname, { replace: true, state: null });
    }
  }, [location.state]); // eslint-disable-line react-hooks/exhaustive-deps

  const apply = useCallback((r) => {
    if (!r || r.success === false) return;
    if (Array.isArray(r.messages)) setMessages(r.messages);
    if (r.runtime) setRuntime(r.runtime);
  }, []);

  const loadRecords = useCallback(async () => {
    if (!api?.listRecords) return;
    try {
      const r = await api.listRecords({ limit: 80 });
      if (Array.isArray(r?.records)) setRecords(r.records);
    } catch { /* 保持上一次 */ }
  }, [api]);

  const refresh = useCallback(async () => {
    if (!api?.convoList) return;
    try { apply(await api.convoList()); } catch { /* 保持上一次 */ }
    await loadRecords();
  }, [api, apply, loadRecords]);

  // 工作台和管家页都会缓存，每次点击查看只消费一次路由中的快照。
  const workspaceBrief = !embedded && location.pathname === '/guardian' && location.state?.workspaceBrief;
  const opened = useRef(null);
  const [localBrief, setLocalBrief] = useState(null);
  // 打开：问候 / 简报，并把消息标成已读（侧边栏的未读标记随之清掉）
  useEffect(() => {
    if (!api?.convoOpen) return;
    if (opened.current && (!workspaceBrief || opened.current === location.key)) return;
    opened.current = location.key;
    // 旧版桌面主进程会忽略打开参数。先展示快照，收到对应的持久化消息后只展示后者。
    if (workspaceBrief) {
      const { title, items } = workspaceBrief;
      setLocalBrief({ id: 'workspace-' + location.key, workspaceBriefId: location.key,
        from: 'guardian', at: Date.now(), text: [title, ...items].join('\n'), items });
      navigate(location.pathname, { replace: true, state: null });
    }
    api.convoOpen(workspaceBrief ? { workspaceBrief: { ...workspaceBrief, id: location.key } } : undefined).then((r) => {
      if (r?.success === false) throw new Error(r.error || t('board.noChat'));
      setSendError('');
      apply(r);
      loadRecords();
      if (pendingAutoSend.current) {
        const v = pendingAutoSend.current;
        pendingAutoSend.current = '';
        setTimeout(() => sendRef.current?.(v), 0);
      }
      try { window.dispatchEvent(new Event('tb-guardian-changed')); } catch { /* ignore */ }
    }).catch(err => setSendError(err.message || t('board.noChat')));
  }, [api, apply, loadRecords, workspaceBrief, location.key, location.pathname, navigate, t]);

  // 有回答在路上时跟得紧一点，正文才能一段段长出来；平时慢一点看有没有新推送
  const waiting = messages.some(m => m.pending);
  useDisplayPolling(refresh, waiting ? 1000 : 15000);

  const showLocal = localBrief && !messages.some(m => m.workspaceBriefId === localBrief.workspaceBriefId);
  const timeline = chatTimeline(showLocal ? [...messages, localBrief] : messages, records);
  const lastId = timeline.at(-1)?.id;
  const lastLen = timeline.length ? String(timeline[timeline.length - 1]?.text || '').length : 0;
  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' }); }, [timeline.length, waiting, lastLen, lastId]);

  if (!api?.convoOpen) return null;

  const after = async (r) => {
    await refresh();
    if (r && r.nav && r.nav.to) navigate(r.nav.to, r.nav.state ? { state: r.nav.state } : undefined);
  };

  const cite = (raw) => {
    const t = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!t) return;
    setQuote({ text: t.length > 180 ? `${t.slice(0, 180)}…` : t });
  };
  const send = async (value) => {
    const v = String(value == null ? text : value).trim();
    if (!v || sending) return;
    const cited = quote?.text || contextQuote;
    setSending(true);
    setText('');
    setQuote(null);
    setMessages(list => [...list, { id: `local-${Date.now()}`, from: 'user', text: v, ...(cited ? { quote: cited } : {}) }]);
    setSendError('');
    try {
      const reply = await api.convoSay(cited ? { text: v, quote: cited } : v);
      if (reply?.success===false || reply?.ok===false) throw new Error(reply.error || t('board.noChat'));
      await after(reply);
    } catch (err) {
      setSendError(err.message || t('board.noChat'));
      setText(current=>current || v);
      await refresh();
    } finally { setSending(false); }
  };
  sendRef.current = send;

  const pick = async (m, i) => {
    if (sending) return;
    setSending(true);
    try { await after(await api.convoQuick(m.id, i)); } finally { setSending(false); }
  };

  const changeRuntime = async () => {
    await api.convoRuntime();
    await refresh();
  };

  // 你还没回答的问题都留着它的选择（可能被后来的消息压到上面）；你说过话之后，更早的就不再显示
  const spoken = messages.filter((m) => !m.brief);
  const last = spoken[spoken.length - 1];
  let lastUserIdx = -1;
  timeline.forEach((m, i) => { if (m.from === 'user') lastUserIdx = i; });
  const cur = runtime && (runtime.runtimes || []).find(r => r.id === runtime.runtime);

  return (
    <div className="flex flex-col h-full w-full max-w-[720px] mx-auto px-4 py-4">
      <header className="flex items-center gap-2 pb-3">
        <h1 className="tb-page-title text-lg font-semibold tracking-tight text-zinc-900 dark:text-zinc-50">{t('guardian.chat.title')}</h1>
        <button type="button" onClick={changeRuntime}
          className="ml-auto text-xs text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 px-1 py-2">
          {cur ? t('guardian.chat.poweredBy', { name: cur.label }) : t('guardian.chat.noRuntime')} · <span className="text-blue-600 dark:text-blue-400">{t('guardian.chat.change')}</span>
        </button>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto space-y-5 pb-4" role="log" aria-live="polite">
        {timeline.map((m, idx) => (m.from === 'user' ? (
          <div key={m.id} className="flex justify-end">
            <div className="max-w-[78%] rounded-2xl bg-blue-600 text-white px-4 py-2 text-[15px] leading-relaxed whitespace-pre-wrap">
              {m.quote && <p className="mb-1 border-l-2 border-white/60 pl-2 text-xs leading-snug text-white/80">{m.quote}</p>}
              {m.text}
            </div>
          </div>
        ) : (
          <div key={m.id} className="flex items-start gap-3">
            <span className="shrink-0 mt-0.5 w-7 h-7 rounded-full bg-white dark:bg-zinc-800 flex items-center justify-center text-amber-600 dark:text-amber-400">
              <Spark className="w-3.5 h-3.5" />
            </span>
            <div className="min-w-0 flex-1 space-y-2">
              {m.pending && m.live !== 'text' ? (
                <p className="text-[15px] leading-relaxed text-zinc-600 dark:text-zinc-300 whitespace-pre-wrap">{m.text || t('guardian.chat.thinking')}</p>
              ) : (Array.isArray(m.items) && m.items.length) ? (
                <div className="space-y-2">
                  <p className="m-0">{String(m.text || '').split('\n')[0]}</p>
                  <ul className="m-0 p-0 list-none space-y-2">
                    {m.items.map((it, j) => (
                      <li key={j} className="flex items-start gap-2">
                        <p className="m-0 flex-1 min-w-0 whitespace-pre-wrap">{it}</p>
                        <button type="button" onClick={() => cite(it)} className="shrink-0 text-xs text-zinc-400 hover:text-blue-600 dark:hover:text-blue-400">{t('guardian.chat.quote')}</button>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <div className="space-y-1">
                  <RichText text={m.text} />
                  {onDraft && m.topic!=='loop-watch' && !m.pending && !m.silent && m.text && m.text.length<=20000 && idx>lastUserIdx &&
                    <button type="button" className="mr-4 text-sm text-blue-600 dark:text-blue-400" onClick={()=>onDraft(m.text)}>{t('board.useDraft')}</button>}
                  {m.text && <button type="button" onClick={() => cite(m.text)} className="text-xs text-zinc-400 hover:text-blue-600 dark:hover:text-blue-400">{t('guardian.chat.quote')}</button>}
                </div>
              )}
              {!m.silent && !m.answered && (m.replies || []).length > 0 && (m.id === last?.id || idx > lastUserIdx) && (
                <div className="flex flex-wrap gap-2 pt-0.5">
                  {m.replies.map((r, i) => (
                    <button key={i} type="button" disabled={sending} onClick={() => pick(m, i)}
                      className="min-h-[36px] px-4 rounded-full border border-zinc-300 dark:border-zinc-600 text-sm text-zinc-800 dark:text-zinc-100 hover:bg-white dark:hover:bg-zinc-800 disabled:opacity-50">
                      {r.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        )))}
        <div ref={endRef} />
      </div>

      <form onSubmit={(e) => { e.preventDefault(); send(); }}
        className="rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200/70 dark:border-zinc-700 px-4 py-2">
        {sendError && <p role="alert" className="text-sm break-words text-red-600">{sendError}</p>}
        {quote && (
          <div className="mb-1.5 flex items-start gap-2 border-l-2 border-zinc-300 dark:border-zinc-600 pl-2">
            <p className="m-0 flex-1 min-w-0 text-xs leading-snug text-zinc-500 line-clamp-2">{quote.text}</p>
            <button type="button" onClick={() => setQuote(null)} aria-label={t('guardian.chat.clearQuote')} className="shrink-0 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200">×</button>
          </div>
        )}
        <div className="flex items-end gap-2">
          <label htmlFor={embedded?'board-say':'guardian-say'} className="sr-only">{t('guardian.chat.placeholder')}</label>
          <textarea id={embedded?'board-say':'guardian-say'} rows={1} value={text} onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }}
            placeholder={t('guardian.chat.placeholder')}
            className="flex-1 resize-none bg-transparent outline-none text-[15px] leading-relaxed py-1.5 text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400" />
          <button type="submit" disabled={sending || !text.trim()} aria-label={t('guardian.chat.send')}
            className="w-9 h-9 rounded-full bg-blue-600 text-white flex items-center justify-center disabled:opacity-40">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className="w-4 h-4" aria-hidden><path d="M12 19V5M5 12l7-7 7 7" /></svg>
          </button>
        </div>
      </form>
    </div>
  );
}
