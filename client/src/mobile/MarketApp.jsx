// iOS App 市场模式：没配置自己的 Docker 后端时只用官方云端。
// 页面：欢迎（首次）→ 市场 / 我的 两个标签；智能体详情里直接发任务（对方设备执行、云端回传）；后端连接；登录。
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { MemoryRouter, Routes, Route, Navigate, useNavigate, useParams, useLocation } from 'react-router-dom';
import { ThemeProvider, useTheme } from '../store/theme';
import { LangProvider, useLang } from '../store/lang';
import { CurrencyProvider } from '../store/currency';
import { AuthProvider, useAuth } from '../store/index';
import Login from '../pages/Login';
import RichText from '../components/RichText';
import ServiceIcon from '../components/ServiceIcon';
import { resolveBrandIcon } from '../lib/brandIcons';
import { listCommunityAgents, listPublicCommunityAgents, getPublicCommunityAgent } from '../api/client';
import { getServerUrl, DEFAULT_TOKEN_SERVER_URL } from '../config';
import { isOnboarded, markOnboarded, getBackendUrl } from '../platform/native';
import BackendSettings from './BackendSettings';
import TabBarView, { TAB_ICONS } from './TabBarView';
import { useMeshDevices, withMeshAgents, deviceLabel } from '../api/meshDevices';
import logo from '../assets/logo.svg';

// ── 名片解析（与交易页一致：「某人的 XX」拆成作者 + 名字）──────────────────────

function parseAgent(a) {
  let owner = String(a?.owner_nickname || '').trim();
  const raw = String(a?.display_name || a?.name || '').trim();
  let name = raw;
  if (owner) {
    if (name.startsWith(`${owner}的`)) name = name.slice(owner.length + 1).trim();
  } else {
    const m = raw.match(/^(.+?)的(.+)$/);
    if (m && m[2]) { owner = m[1].trim(); name = m[2].trim(); }
  }
  return { name: name || String(a?.name || '').trim() || a?.id || '?', owner };
}

function appRuntime(agent) {
  const m = String(agent?.id || '').match(/(?:^|:)app:([A-Za-z0-9._-]+)/);
  return m ? m[1].split('@')[0] : '';
}

const AVATAR_COLORS = ['bg-indigo-500', 'bg-rose-500', 'bg-amber-500', 'bg-emerald-500', 'bg-sky-500', 'bg-fuchsia-500', 'bg-teal-500'];
function avatarColor(label) {
  let h = 0;
  for (const ch of String(label)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

function AgentAvatar({ agent, name, size = 44 }) {
  const rt = appRuntime(agent);
  if (rt && resolveBrandIcon(rt)) {
    return <ServiceIcon id={rt} name={name} boxClass="w-11 h-11" imgClass="w-6 h-6" className="!rounded-xl ring-1 ring-black/5 dark:ring-white/10" />;
  }
  const label = String(name || '?').trim() || '?';
  return (
    <div
      style={{ width: size, height: size }}
      className={`shrink-0 rounded-xl flex items-center justify-center text-white font-semibold ${avatarColor(label)}`}
      aria-hidden
    >
      {label[0].toUpperCase()}
    </div>
  );
}

/** 登录时取「公开 + 圈子 + 在线」，再补上公开库里的名片，和交易页同口径 */
async function loadAgents(loggedIn) {
  let list = [];
  if (loggedIn) {
    try { list = (await listCommunityAgents()).data?.agents || []; } catch { list = []; }
  }
  const pub = (await listPublicCommunityAgents()).data?.agents || [];
  const seen = new Set(list.map((a) => a?.id).filter(Boolean));
  for (const a of pub) {
    if (a?.id && !seen.has(a.id)) { seen.add(a.id); list.push(a); }
  }
  return list;
}

// ── 外壳 ──────────────────────────────────────────────────────────────────────

// 连了后端时由外层原生壳传入：{ tab }。底部标签由外层统一显示，这里不再画
const EmbedContext = React.createContext(null);

function TabBar() {
  const { t } = useLang();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const tabs = [
    { key: '/market', label: t('mobile.tab.market'), icon: TAB_ICONS.market },
    { key: '/me', label: t('mobile.tab.me'), icon: TAB_ICONS.me },
  ];
  const active = tabs.find((tab) => pathname.startsWith(tab.key))?.key;
  return <TabBarView tabs={tabs} active={active} onSelect={(key) => navigate(key)} />;
}

function TabScreen({ children }) {
  const embed = React.useContext(EmbedContext);
  return (
    <div className="flex flex-col h-full">
      <div className="flex-1 min-h-0 overflow-y-auto">{children}</div>
      {!embed && <TabBar />}
    </div>
  );
}

/** 外层标签切到「市场」或「我的」时跟着换页 */
function FollowOuterTab() {
  const embed = React.useContext(EmbedContext);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const tab = embed?.tab;
  useEffect(() => {
    if (!tab) return;
    const want = tab === 'me' ? '/me' : '/market';
    // 已在这一栏（含市场里的详情页）就不动
    if (!pathname.startsWith(want)) navigate(want);
  }, [tab]); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}

// ── 自己的智能体（连了后端：本机 + 设备网络里自己的其他设备）──────────────────

const isGuardianEntry = (a) => !!a && (a.guardian || a.id === 'assistant:tb-guardian');

function useOwnAgents() {
  const embed = React.useContext(EmbedContext);
  const mesh = useMeshDevices({ intervalMs: 30000 });
  const [local, setLocal] = useState([]);
  useEffect(() => {
    if (!embed || !window.electronAPI?.agent?.list) return;
    let alive = true;
    window.electronAPI.agent.list({}).then((r) => {
      if (alive && r?.success) setLocal(r.agents || []);
    }).catch(() => {});
    return () => { alive = false; };
  }, [!!embed]); // eslint-disable-line react-hooks/exhaustive-deps
  return useMemo(() => {
    if (!embed) return [];
    const selfLabel = mesh.self ? deviceLabel(mesh.self) : '';
    const all = mesh.enabled ? withMeshAgents(local, mesh.devices) : local;
    return all
      .filter((a) => a && !isGuardianEntry(a) && a.installed !== false)
      .map((a) => ({
        id: a.id,
        name: a.name || a.id,
        description: a.description || '',
        runtime: a.runtimeAgentId || '',
        own: true,
        device: a.mesh?.device?.label || selfLabel,
        online: a.mesh ? !!a.mesh.device?.online && !a.mesh.why : true,
        raw: a,
      }));
  }, [!!embed, local, mesh.enabled, mesh.devices, mesh.self]); // eslint-disable-line react-hooks/exhaustive-deps
}

// ── 欢迎 ──────────────────────────────────────────────────────────────────────

function Welcome() {
  const { t } = useLang();
  const navigate = useNavigate();
  return (
    <div className="tb-ios-screen flex flex-col h-full justify-center gap-3 px-7">
      <img src={logo} alt="" className="w-16 h-16 mx-auto rounded-2xl" />
      <div className="text-center">
        <div className="text-[24px] font-bold tracking-tight text-zinc-900 dark:text-zinc-100">Token Bank</div>
        <div className="text-[13px] text-zinc-500 dark:text-zinc-400">{t('mobile.tagline')}</div>
      </div>
      <div className="h-8" />
      <button type="button" onClick={() => { markOnboarded(); navigate('/market', { replace: true }); }}
        className="tb-press rounded-xl bg-zinc-900 dark:bg-white py-3 text-[15px] font-semibold text-white dark:text-zinc-900">
        {t('mobile.welcome.market')}
      </button>
      <button type="button" onClick={() => navigate('/backend', { state: { from: '/welcome' } })}
        className="tb-press rounded-xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-zinc-900 py-3 text-[15px] font-semibold text-zinc-800 dark:text-zinc-100">
        {t('mobile.welcome.backend')}
      </button>
      <div className="text-center text-[12px] text-zinc-500 dark:text-zinc-400">{t('mobile.welcome.later')}</div>
    </div>
  );
}

// ── 市场 ──────────────────────────────────────────────────────────────────────

// 回到市场时先显示上次的列表，后台再刷新，不再每次闪骨架屏
let cachedAgents = null;

function Market() {
  const { t } = useLang();
  const navigate = useNavigate();
  const { user } = useAuth();
  const [agents, setAgents] = useState(() => cachedAgents || []);
  const [loading, setLoading] = useState(!cachedAgents);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState('');
  const [sortBy, setSortBy] = useState('popular');
  const own = useOwnAgents();

  async function refresh() {
    if (!cachedAgents) setLoading(true);
    setFailed(false);
    try {
      cachedAgents = await loadAgents(!!user);
      setAgents(cachedAgents);
    } catch {
      if (!cachedAgents) setFailed(true);
    } finally {
      setLoading(false);
    }
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 登录状态变了重新拉
  useEffect(() => { refresh(); }, [user]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    // 自己的在前，市场的在后：两边合在一个列表里，一起搜、一起按在线筛
    let list = [...own, ...agents].filter((a) => {
      if (!q) return true;
      const { name, owner } = parseAgent(a);
      return [name, owner, a.description, a.runtime].some((s) => String(s || '').toLowerCase().includes(q));
    });
    if (sortBy === 'online') list = list.filter((a) => a.online);
    return [...list].sort((a, b) => (Number(!!b.own) - Number(!!a.own))
      || (Number(!!b.online) - Number(!!a.online))
      || ((b.hire_count || 0) - (a.hire_count || 0)));
  }, [own, agents, query, sortBy]);

  return (
    <TabScreen>
      <div className="tb-ios-screen px-4 flex flex-col gap-3 pb-4">
        <h1 className="text-[28px] font-bold tracking-tight text-zinc-900 dark:text-zinc-100">{t('mobile.market.title')}</h1>
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('mobile.market.search')}
          className="w-full rounded-xl bg-zinc-200/70 dark:bg-white/10 px-3 py-2 text-[15px] text-zinc-900 dark:text-zinc-100 outline-none placeholder:text-zinc-500"
        />
        <div className="flex gap-2">
          {['popular', 'online'].map((k) => (
            <button key={k} type="button" onClick={() => setSortBy(k)}
              className={`rounded-full px-3 py-1 text-[12px] ${sortBy === k ? 'bg-zinc-900 text-white dark:bg-white dark:text-zinc-900' : 'bg-white dark:bg-zinc-900 text-zinc-600 dark:text-zinc-300 border border-zinc-200 dark:border-white/10'}`}>
              {t(`mobile.market.sort.${k}`)}
            </button>
          ))}
        </div>

        {loading && !agents.length && [0, 1, 2].map((i) => (
          <div key={i} className="h-[68px] rounded-2xl bg-white dark:bg-zinc-900 animate-pulse" />
        ))}
        {failed && (
          <button type="button" onClick={refresh} className="rounded-2xl bg-white dark:bg-zinc-900 p-4 text-[13px] text-zinc-500">
            {t('mobile.market.loadFailed')}
          </button>
        )}
        {!loading && !failed && !shown.length && (
          <div className="rounded-2xl bg-white dark:bg-zinc-900 p-4 text-center text-[13px] text-zinc-500">
            {agents.length || own.length ? t('mobile.market.noMatch') : t('mobile.market.empty')}
          </div>
        )}
        {shown.map((a) => {
          const { name, owner } = parseAgent(a);
          return (
            <button
              key={a.id}
              type="button"
              onClick={() => navigate(`/market/${encodeURIComponent(a.id)}`, { state: { agent: a, own: !!a.own } })}
              className="tb-press text-left flex items-center gap-3 rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 p-3"
            >
              <AgentAvatar agent={a} name={name} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-[15px] text-zinc-900 dark:text-zinc-100 truncate">{name}</span>
                  <span className={`shrink-0 rounded-full px-2 py-px text-[10px] ${a.online ? 'bg-green-100 text-green-700 dark:bg-green-500/15 dark:text-green-400' : 'bg-zinc-100 text-zinc-500 dark:bg-white/10'}`}>
                    {a.online ? t('mobile.market.online') : t('mobile.market.offline')}
                  </span>
                </div>
                <div className="text-[12px] text-zinc-500 dark:text-zinc-400 truncate">{a.description || a.runtime}</div>
                <div className="text-[11px] text-zinc-400 truncate">
                  {a.own
                    ? (a.device ? t('mobile.market.ownOn', { device: a.device }) : t('mobile.market.own'))
                    : `${owner ? `${t('mobile.detail.by', { owner })} · ` : ''}${t('mobile.market.hired', { n: a.hire_count || 0 })} · ${t('mobile.market.paid')}`}
                </div>
              </div>
            </button>
          );
        })}

        {!getBackendUrl() && (
          <button type="button" onClick={() => navigate('/backend', { state: { from: '/market' } })}
            className="tb-press text-left rounded-2xl bg-zinc-900 dark:bg-white p-3 text-white dark:text-zinc-900">
            <div className="text-[13px] font-semibold">{t('mobile.market.bannerTitle')}</div>
            <div className="text-[12px] opacity-75">{t('mobile.market.bannerDesc')}</div>
          </button>
        )}
      </div>
    </TabScreen>
  );
}

// ── 详情 + 发任务 ────────────────────────────────────────────────────────────

/** 多轮对话压成一句 prompt（云端 agent-tasks 只收字符串，与公开页同格式） */
function buildPrompt(history, next) {
  const prior = history.filter((m) => !m.pending && m.content);
  if (!prior.length) return next;
  const lines = prior.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`);
  return `Conversation so far:\n${lines.join('\n\n')}\n\nUser: ${next}\n\nAssistant:`;
}

function mergeStreamText(prev, next) {
  const a = String(prev || '');
  const b = String(next || '');
  if (!b) return a;
  if (!a || b.startsWith(a)) return b;
  if (a.startsWith(b) || a.includes(b)) return a;
  return `${a}\n\n${b}`;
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

function AgentDetail() {
  const { t } = useLang();
  const navigate = useNavigate();
  const location = useLocation();
  const { id } = useParams();
  const { user } = useAuth();
  const [agent, setAgent] = useState(location.state?.agent || null);
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [running, setRunning] = useState(false);
  const abortRef = useRef(null);
  const endRef = useRef(null);

  useEffect(() => {
    if (agent || location.state?.own) return;
    getPublicCommunityAgent(id).then((r) => setAgent(r.data?.agent || r.data || null)).catch(() => {});
  }, [id, agent]);
  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' }); }, [messages]);
  useEffect(() => () => abortRef.current?.abort(), []);

  const { name, owner } = parseAgent(agent || { id });
  // 自己的智能体在自己的设备上跑，不花积分、不限访客；市场上别人的按次扣积分
  const own = !!agent?.own;
  // 访客只能试一轮：已经有一轮完成的回答就要求登录
  const guestUsed = !own && !user && messages.some((m) => m.role === 'assistant' && !m.pending);
  const ownTaskRef = useRef(null);

  function patchLast(patch) {
    setMessages((list) => {
      const next = [...list];
      const i = next.length - 1;
      if (i >= 0) next[i] = { ...next[i], ...(typeof patch === 'function' ? patch(next[i]) : patch) };
      return next;
    });
  }

  /** 自己的智能体：经后端的 bridge 交给本机或自己其他设备执行，轮询到结束 */
  async function sendOwn(text, history) {
    const api = window.electronAPI?.agent;
    const stop = { stopped: false };
    abortRef.current = { abort: () => {
      stop.stopped = true;
      if (ownTaskRef.current) api?.cancel?.(ownTaskRef.current).catch(() => {});
    } };
    try {
      if (!api?.execute) throw new Error(t('mobile.detail.ownUnavailable'));
      const raw = agent.raw || agent;
      let workingDir = '';
      try { workingDir = localStorage.getItem('tokenbank.agentWorkingDir') || ''; } catch { /* 用默认 */ }
      const r = await api.execute({
        agentId: raw.id,
        prompt: buildPrompt(history, text),
        options: {
          mode: 'direct',
          // 本机的命令行智能体要工作目录；别的设备上的用那台的默认目录
          workingDir: raw.mesh ? undefined : (workingDir || '/workspace'),
          sessionKey: `ios-market:${raw.id}`,
        },
      });
      if (!r?.success) throw new Error(r?.error || 'failed');
      ownTaskRef.current = r.taskId;
      for (let i = 0; i < 1800 && !stop.stopped; i++) {
        await new Promise((res) => setTimeout(res, 1000));
        const st = await api.getTaskStatus(r.taskId).catch(() => null);
        const task = st?.success ? st.status : null;
        if (!task || !['completed', 'failed', 'cancelled'].includes(task.status)) continue;
        const out = String(task.result?.summary || task.result?.output || '').trim();
        if (task.status === 'completed') patchLast({ content: out, pending: false });
        else patchLast({ content: out, pending: false, error: task.status === 'cancelled' ? null : (task.error || task.result?.error || task.status) });
        return;
      }
      patchLast((m) => ({ pending: false, content: m.content }));
    } catch (e) {
      patchLast((m) => ({ pending: false, content: m.content, error: e?.message || 'failed' }));
    } finally {
      ownTaskRef.current = null;
      setRunning(false);
      abortRef.current = null;
    }
  }

  async function send() {
    const text = input.trim();
    if (!text || running || guestUsed) return;
    const history = messages;
    setInput('');
    setMessages([...history, { role: 'user', content: text }, { role: 'assistant', content: '', pending: true }]);
    setRunning(true);
    if (own) { await sendOwn(text, history); return; }
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const token = localStorage.getItem('token');
    const headers = { 'Content-Type': 'application/json', Accept: 'text/event-stream' };
    if (token) headers.Authorization = `Bearer ${token}`;
    try {
      const base = getServerUrl() || DEFAULT_TOKEN_SERVER_URL;
      const res = await fetch(`${base}/api/agent-tasks`, {
        method: 'POST',
        headers,
        signal: ctrl.signal,
        body: JSON.stringify({
          assistant_id: agent?.id || id,
          prompt: user ? buildPrompt(history, text) : text,
          worker_id: agent?.worker_id || undefined,
          stream: true,
        }),
      });
      const ctype = (res.headers.get('content-type') || '').toLowerCase();
      if (!res.ok || !ctype.includes('text/event-stream')) {
        const body = await res.json().catch(() => null);
        if (res.ok) {
          patchLast({ content: String(body?.output || ''), pending: false });
        } else {
          patchLast({ content: '', pending: false, error: errorText(body, `HTTP ${res.status}`) });
        }
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let finished = false;
      while (!finished) {
        const { done, value } = await reader.read();
        buf += done ? decoder.decode() : decoder.decode(value, { stream: true });
        const blocks = buf.split('\n\n');
        buf = done ? '' : (blocks.pop() || '');
        for (const block of blocks) {
          const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
          if (!data || data === '[DONE]') continue;
          let ev;
          try { ev = JSON.parse(data); } catch { continue; }
          if (ev.event === 'progress') {
            const fromParts = textOfParts(ev.parts);
            patchLast((m) => ({ content: fromParts || mergeStreamText(m.content, ev.text) }));
          } else if (ev.event === 'done') {
            patchLast((m) => ({ content: String(ev.output || m.content || ''), pending: false }));
            finished = true;
          } else if (ev.event === 'error') {
            patchLast((m) => ({ content: String(ev.output || m.content || ''), pending: false, error: errorText(ev, 'failed') }));
            finished = true;
          }
        }
        if (done) break;
      }
      patchLast((m) => (m.pending ? { pending: false } : {}));
    } catch (e) {
      patchLast((m) => ({ pending: false, error: e?.name === 'AbortError' ? null : (e?.message || 'network error'), content: m.content }));
    } finally {
      setRunning(false);
      abortRef.current = null;
    }
  }

  return (
    <div className="flex flex-col h-full">
      <div className="tb-ios-screen shrink-0 px-4 pb-2 border-b border-zinc-900/5 dark:border-white/10">
        <div className="flex items-center justify-between">
          <button type="button" onClick={() => navigate('/market')} className="text-[15px] text-blue-600 dark:text-blue-400 py-1 -ml-1">‹ {t('mobile.detail.back')}</button>
          {messages.length > 0 && !running && (
            <button type="button" onClick={() => setMessages([])} className="text-[13px] text-blue-600 dark:text-blue-400 py-1">{t('mobile.detail.newChat')}</button>
          )}
        </div>
        <div className="flex items-center gap-3 mt-1">
          <AgentAvatar agent={agent} name={name} size={48} />
          <div className="min-w-0">
            <div className="text-[18px] font-bold text-zinc-900 dark:text-zinc-100 truncate">{name}</div>
            <div className="text-[12px] text-zinc-500 dark:text-zinc-400 truncate">
              {own
                ? (agent.device ? t('mobile.market.ownOn', { device: agent.device }) : t('mobile.market.own'))
                : [owner && t('mobile.detail.by', { owner }), agent?.runtime].filter(Boolean).join(' · ')}
            </div>
          </div>
        </div>
        {agent?.description && <div className="mt-2 text-[13px] text-zinc-600 dark:text-zinc-300">{agent.description}</div>}
        {agent && agent.online === false && <div className="mt-1 text-[12px] text-amber-600">{t('mobile.detail.offline')}</div>}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3 flex flex-col gap-2">
        {!messages.length && <div className="m-auto text-center text-[13px] text-zinc-500 dark:text-zinc-400 px-6">{own ? t('mobile.detail.emptyOwn') : t('mobile.detail.empty')}</div>}
        {messages.map((m, i) => (
          m.role === 'user' ? (
            <div key={i} className="self-end max-w-[85%] rounded-2xl bg-zinc-900 dark:bg-white px-3 py-2 text-[14px] text-white dark:text-zinc-900 whitespace-pre-wrap">{m.content}</div>
          ) : (
            <div key={i} className="self-start max-w-[92%] rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 px-3 py-2 text-[14px] text-zinc-800 dark:text-zinc-100">
              {m.content ? <RichText text={m.content} /> : (m.pending && <span className="text-zinc-400">{t('mobile.detail.working')}</span>)}
              {m.error && <div className="mt-1 text-[12px] text-red-600">{t('mobile.detail.failed', { msg: m.error })}</div>}
            </div>
          )
        ))}
        <div ref={endRef} />
      </div>

      <div className="tb-ios-composer shrink-0 border-t border-zinc-900/5 dark:border-white/10 bg-white/90 dark:bg-zinc-950/90 px-3 pt-2">
        {guestUsed ? (
          <div className="flex items-center gap-3 pb-2">
            <span className="flex-1 text-[13px] text-zinc-500">{t('mobile.detail.guestOnce')}</span>
            <button type="button" onClick={() => navigate('/login', { state: { from: location.pathname } })}
              className="rounded-xl bg-zinc-900 dark:bg-white px-4 py-2 text-[14px] font-semibold text-white dark:text-zinc-900">
              {t('mobile.detail.signIn')}
            </button>
          </div>
        ) : (
          <div className="flex items-end gap-2 pb-2">
            <textarea
              rows={1}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder={t('mobile.detail.placeholder')}
              className="flex-1 max-h-32 resize-none rounded-xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-zinc-900 px-3 py-2 text-[15px] text-zinc-900 dark:text-zinc-100 outline-none"
            />
            {running ? (
              <button type="button" onClick={() => abortRef.current?.abort()} className="rounded-xl bg-zinc-200 dark:bg-white/10 px-4 py-2 text-[14px] font-semibold text-zinc-800 dark:text-zinc-100">
                {t('mobile.detail.stop')}
              </button>
            ) : (
              <button type="button" onClick={send} disabled={!input.trim()} className="rounded-xl bg-zinc-900 dark:bg-white px-4 py-2 text-[14px] font-semibold text-white dark:text-zinc-900 disabled:opacity-40">
                {t('mobile.detail.send')}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ── 我的 ──────────────────────────────────────────────────────────────────────

function Me() {
  const { t, lang, setLang } = useLang();
  const { theme, setTheme } = useTheme();
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const server = getServerUrl() || DEFAULT_TOKEN_SERVER_URL;
  const row = 'flex items-center justify-between py-3 text-[15px] text-zinc-900 dark:text-zinc-100';
  const select = 'bg-transparent text-right text-[14px] text-zinc-500 dark:text-zinc-400 outline-none';
  const credits = user?.credits_balance;
  return (
    <TabScreen>
      <div className="tb-ios-screen px-4 flex flex-col gap-3 pb-4">
        <h1 className="text-[28px] font-bold tracking-tight text-zinc-900 dark:text-zinc-100">{t('mobile.me.title')}</h1>
        <div className="flex items-center gap-3 rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 p-3">
          <div className="w-11 h-11 rounded-full bg-gradient-to-br from-indigo-300 to-fuchsia-300" />
          <div className="min-w-0 flex-1">
            <div className="font-semibold text-zinc-900 dark:text-zinc-100 truncate">{user ? (user.nickname || user.email) : t('mobile.me.guest')}</div>
            <div className="text-[12px] text-zinc-500 dark:text-zinc-400 truncate">
              {user ? (credits != null ? t('mobile.me.credits', { n: Math.round(Number(credits) * 100) / 100 }) : user.email) : t('mobile.me.guestHint')}
            </div>
          </div>
          {user ? (
            <button type="button" onClick={() => logout()} className="text-[13px] text-red-600 px-2">{t('mobile.me.signOut')}</button>
          ) : (
            <button type="button" onClick={() => navigate('/login', { state: { from: '/me' } })}
              className="rounded-xl bg-zinc-900 dark:bg-white px-3 py-1.5 text-[13px] font-semibold text-white dark:text-zinc-900">
              {t('mobile.me.signIn')}
            </button>
          )}
        </div>
        <div className="rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 px-3 divide-y divide-zinc-900/5 dark:divide-white/10">
          <button type="button" onClick={() => navigate('/backend', { state: { from: '/me' } })} className={`${row} w-full`}>
            <span>{t('mobile.me.backend')}</span>
            <span className="text-[14px] text-zinc-500 truncate ml-3">{getBackendUrl().replace(/^https?:\/\//, '') || t('mobile.me.backendNone')} ›</span>
          </button>
          <label className={row}>
            <span>{t('mobile.me.lang')}</span>
            <select value={lang} onChange={(e) => setLang(e.target.value)} className={select}>
              <option value="zh">中文</option>
              <option value="en">English</option>
            </select>
          </label>
          <label className={row}>
            <span>{t('mobile.me.theme')}</span>
            <select value={theme} onChange={(e) => setTheme(e.target.value)} className={select}>
              {['system', 'light', 'dark'].map((k) => <option key={k} value={k}>{t(`mobile.me.theme.${k}`)}</option>)}
            </select>
          </label>
          <div className={row}>
            <span>{t('mobile.me.server')}</span>
            <span className="text-[13px] text-zinc-500 truncate ml-3">{server.replace(/^https?:\/\//, '')}</span>
          </div>
        </div>
      </div>
    </TabScreen>
  );
}

function BackendRoute() {
  const navigate = useNavigate();
  const location = useLocation();
  const from = location.state?.from || '/me';
  return (
    <div className="h-full overflow-y-auto">
      <BackendSettings onBack={() => navigate(from, { replace: true })} />
    </div>
  );
}

function LoginRoute() {
  const navigate = useNavigate();
  const location = useLocation();
  const from = location.state?.from || '/me';
  return (
    <div className="h-full overflow-y-auto tb-ios-screen">
      <button type="button" onClick={() => navigate(from, { replace: true })} className="mx-4 text-[15px] text-blue-600 dark:text-blue-400 py-1">‹</button>
      <Login />
    </div>
  );
}

function Shell() {
  const { loading } = useAuth();
  if (loading) return <div className="h-full flex items-center justify-center text-zinc-400">…</div>;
  return (
    <div className="tb-ios-root h-full bg-zinc-100 dark:bg-zinc-950">
      <FollowOuterTab />
      <Routes>
        <Route path="/welcome" element={<Welcome />} />
        <Route path="/market" element={<Market />} />
        <Route path="/market/:id" element={<AgentDetail />} />
        <Route path="/me" element={<Me />} />
        <Route path="/backend" element={<BackendRoute />} />
        <Route path="/login" element={<LoginRoute />} />
        <Route path="*" element={<Navigate to="/market" replace />} />
      </Routes>
    </div>
  );
}

/**
 * embed：连了后端时由外层原生壳传入 { tab: 'market' | 'me' }。
 * 底部标签由外层统一显示；列表里多出自己的智能体，在这里直接对话，不花积分。
 */
export default function MarketApp({ embed = null } = {}) {
  return (
    <EmbedContext.Provider value={embed}>
      <MemoryRouter initialEntries={[embed ? (embed.tab === 'me' ? '/me' : '/market') : (isOnboarded() ? '/market' : '/welcome')]}>
        <ThemeProvider>
          <LangProvider>
            <CurrencyProvider>
              <AuthProvider>
                <Shell />
              </AuthProvider>
            </CurrencyProvider>
          </LangProvider>
        </ThemeProvider>
      </MemoryRouter>
    </EmbedContext.Provider>
  );
}
