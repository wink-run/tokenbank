import AccountPro from '../components/ProMembership';
// iOS App 的「智能体」和「我的」两栏（底部标签由 NativeShell 统一画）。
// 智能体：没连后端只有官方市场上出租的；连了后端再加上游乐场里的智能体（本机、自己其他设备、最近用过的社区智能体）。
// 详情里直接对话：市场上的经云端交给对方设备执行，游乐场里的经自己的后端执行。
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { MemoryRouter, Routes, Route, Navigate, useNavigate, useLocation, useParams } from 'react-router-dom';
import { ThemeProvider, useTheme } from '../store/theme';
import { LangProvider, useLang } from '../store/lang';
import { CurrencyProvider } from '../store/currency';
import { AuthProvider, useAuth } from '../store/index';
import Login from '../pages/Login';
import { listCommunityAgents, listPublicCommunityAgents, listJoinedCircles } from '../api/client';
import DeleteAccount from '../components/DeleteAccount';
import { getServerUrl, DEFAULT_TOKEN_SERVER_URL } from '../config';
import { getBackendUrl, setBackendUrl, markOnboarded, reloadApp } from '../platform/native';
import BackendSettings, { useCloudAddressBook, listedInAddressBook } from './BackendSettings';
import useEdgeSwipeBack, { usePushAnimation } from './useEdgeSwipeBack';
import useWideLayout from './useWideLayout';
import { useMeshDevices, withMeshAgents, deviceLabel } from '../api/meshDevices';
import { parseAgent, AgentAvatar, agentMeta, agentDesc } from './agentCards';
import AgentChat from './AgentChat';
import { CreditsLedger, inviteLink, shareInvite, useRewardHint } from './Credits';
import { useChats, isRunning, resumePending } from './chatStore';
import { takePendingLink } from './appLinks';

/** 登录时取「公开 + 圈子 + 在线」，再补上公开库里的名片，和交易页同口径 */
const agentSourceCache = new Map();
async function loadAgents(user) {
  const key = String(user?.id || 'guest');
  const cached = agentSourceCache.get(key) || [[], []];
  const results = await Promise.allSettled([
    user ? listCommunityAgents() : Promise.resolve({ data: { agents: [] } }),
    listPublicCommunityAgents(),
  ]);
  if (results.every(r => r.status === 'rejected')) throw results[0].reason;
  const list = [];
  const seen = new Set();
  for (const [index, r] of results.entries()) {
    if (r.status === 'fulfilled') cached[index] = r.value?.data?.agents || [];
    for (const agent of cached[index]) {
      if (agent?.id && !seen.has(agent.id)) { seen.add(agent.id); list.push({ ...agent, online: agent.online !== false }); }
    }
  }
  agentSourceCache.set(key, cached);
  if (agentSourceCache.size > 10) agentSourceCache.delete(agentSourceCache.keys().next().value);
  list.partialFailure = results.some(r => r.status === 'rejected');
  return list;
}

// ── 外壳 ──────────────────────────────────────────────────────────────────────

// 外层当前选中的栏：'agents' | 'me' | null（在工作台）
const OuterTabContext = React.createContext(null);

/** 栏目首页：顶部固定半透明导航栏，大标题滚上去后在导航栏里显示小标题（和系统 App 一样） */
const tabScroll = new Map(); // 栏目首页离开时的滚动位置：从下一级返回时回到原处
const PULL_AT = 64; // 下拉超过这么多松手就刷新

function TabScreen({ title, onRefresh, children }) {
  const { t } = useLang();
  const [compact, setCompact] = useState(() => (tabScroll.get(title) || 0) > 34);
  const ref = React.useRef(null);
  // 下拉刷新：在顶部往下拉，过了门槛松手刷新
  const [pull, setPull] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const startY = React.useRef(null);
  const pullHandlers = onRefresh ? {
    onTouchStart: (e) => { startY.current = ref.current?.scrollTop <= 0 && !refreshing ? e.touches[0].clientY : null; },
    onTouchMove: (e) => {
      if (startY.current == null) return;
      const dy = e.touches[0].clientY - startY.current;
      if (dy <= 0 || ref.current.scrollTop > 0) { setPull(0); return; }
      setPull(Math.min(dy * 0.5, 96));
    },
    onTouchEnd: async () => {
      const go = pull >= PULL_AT;
      startY.current = null;
      setPull(0);
      if (!go) return;
      setRefreshing(true);
      try { await onRefresh(); } finally { setRefreshing(false); }
    },
  } : {};
  const indicator = refreshing ? 44 : pull;
  // 列表是异步加载的：内容还不够高时多试几帧，直到能滚到原处（最多约 1 秒）
  React.useLayoutEffect(() => {
    const y = tabScroll.get(title);
    if (!y) return undefined;
    let n = 0;
    let raf = 0;
    const tryRestore = () => {
      const el = ref.current;
      if (!el) return;
      el.scrollTop = y;
      if (el.scrollTop < y - 1 && n++ < 60) raf = requestAnimationFrame(tryRestore);
    };
    tryRestore();
    return () => cancelAnimationFrame(raf);
  }, [title]);
  const onScroll = (e) => {
    const y = e.currentTarget.scrollTop;
    tabScroll.set(title, y);
    setCompact(y > 34);
  };
  return (
    <div ref={ref} className="h-full overflow-y-auto" onScroll={onScroll} style={onRefresh ? { overscrollBehaviorY: 'none' } : undefined} {...pullHandlers}>
      <div className={`tb-ios-navbar sticky top-0 z-20 border-b transition-colors duration-200 ${compact ? 'bg-zinc-100/80 dark:bg-zinc-950/80 backdrop-blur-xl border-zinc-900/10 dark:border-white/10' : 'border-transparent'}`}>
        <div className={`h-9 flex items-center justify-center text-[16px] font-semibold text-zinc-900 dark:text-zinc-100 transition-opacity duration-200 ${compact ? 'opacity-100' : 'opacity-0'}`}>{title}</div>
      </div>
      {onRefresh && (
        <div className={`flex items-end justify-center overflow-hidden text-[12px] text-zinc-400 ${pull ? '' : 'transition-[height] duration-200'}`} style={{ height: indicator }}>
          <div className="h-11 flex items-center">
            {refreshing ? <span className="tb-typing" aria-hidden><i /><i /><i /></span>
              : t(pull >= PULL_AT ? 'mobile.market.releaseRefresh' : 'mobile.market.pullRefresh')}
          </div>
        </div>
      )}
      <div className="px-4 flex flex-col gap-3 pb-4">
        <h1 className="-mt-1 text-[32px] leading-tight font-bold tracking-tight text-zinc-900 dark:text-zinc-100">{title}</h1>
        {children}
      </div>
    </div>
  );
}

/** 外层标签切到「智能体」或「我的」时跟着换页 */
function FollowOuterTab({ onPushed, split }) {
  const tab = React.useContext(OuterTabContext);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  useEffect(() => {
    if (!tab) return;
    const want = tab === 'me' ? '/me' : '/market';
    // 已在这一栏（含智能体详情页）就不动
    if (!pathname.startsWith(want)) navigate(want);
  }, [tab]); // eslint-disable-line react-hooks/exhaustive-deps
  // 不在两个首页上就算进了下一级，外层据此藏底部栏。展开并排时对话不算下一级
  useEffect(() => {
    const home = pathname === '/market' || pathname === '/me' || (split && pathname.startsWith('/market/'));
    onPushed?.(!home);
  }, [pathname, onPushed, split]);
  return null;
}

/** 当前打开的智能体：/market/:id，没有就是空 */
function openAgentId(pathname) {
  const mark = '/market/';
  const i = pathname.indexOf(mark);
  if (i < 0) return '';
  try { return decodeURIComponent(pathname.slice(i + mark.length)); } catch { return ''; }
}

// ── 游乐场的智能体（连了后端：本机、自己其他设备上的、最近用过的社区智能体）──────────

const isGuardianEntry = (a) => !!a && (a.guardian || a.id === 'assistant:tb-guardian');
const isHired = (a) => a?.type === 'community' || a?.community === true || String(a?.id || '').startsWith('community:');

/** 和工作台的分类一致：通用（命令行应用）/ 专业 / 外部；社区智能体单独算 */
function kindOf(a) {
  if (isHired(a)) return 'hired';
  if (a?.type === 'external' || String(a?.id || '').startsWith('external:')) return 'external';
  if (a?.type === 'cli') return 'general';
  return 'pro';
}

const MAIN_AGENT_KEY = 'tokenbank.mainAgentId';

/** 智能体路由用哪个主智能体编排：路由里指定的 → 游乐场设的 → 第一个装好的命令行智能体 */
function pickMainAgent(route, local) {
  const ok = (id) => local.some((a) => a.id === id && !a.custom && a.installed !== false);
  if (route.mainAgentId && ok(route.mainAgentId)) return route.mainAgentId;
  let saved = '';
  try { saved = localStorage.getItem(MAIN_AGENT_KEY) || ''; } catch { /* 用默认 */ }
  if (saved && ok(saved)) return saved;
  return local.find((a) => a.type === 'cli' && a.installed !== false)?.id || '';
}

/** 和游乐场同一个来源：后端的 agent.list（并上自己其他设备的）和网关里配的智能体路由 */
function usePlaygroundAgents() {
  const backend = !!getBackendUrl();
  const mesh = useMeshDevices({ intervalMs: 30000 });
  const [local, setLocal] = useState([]);
  const [routes, setRoutes] = useState([]);
  const reload = React.useCallback(() => {
    const api = window.electronAPI?.agent;
    if (!backend || !api?.list) return Promise.resolve();
    mesh.refresh();
    return Promise.all([
      api.list({}).then((r) => { if (r?.success) setLocal(r.agents || []); }).catch(() => {}),
      Promise.resolve(api.routesList?.()).then((r) => { if (r?.success) setRoutes(r.routes || []); }).catch(() => {}),
    ]);
  }, [backend]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { reload(); }, [reload]);
  const agents = useMemo(() => {
    if (!backend) return [];
    const selfLabel = mesh.self ? deviceLabel(mesh.self) : '';
    const all = mesh.enabled ? withMeshAgents(local, mesh.devices) : local;
    const agents = all
      .filter((a) => a && !isGuardianEntry(a) && !(a.type === 'cli' && a.installed === false))
      .map((a) => {
        const kind = kindOf(a);
        const hired = kind === 'hired';
        return {
          id: a.id,
          name: a.name || a.id,
          description: a.description || '',
          runtime: a.runtimeAgentId || '',
          // 经自己的后端执行；社区智能体在对方设备上跑、按次扣积分，其余是自己的、不花积分
          playground: true,
          kind,
          hired,
          owner_nickname: hired ? (a.owner || '') : '',
          assistantId: a.assistantId || '',
          device: hired ? '' : (a.mesh?.device?.label || selfLabel),
          online: a.mesh ? !!a.mesh.device?.online && !a.mesh.why : true,
          raw: a,
        };
      });
    // 智能体路由：交给主智能体按路由规则派给合适的智能体，和工作台「路由」里的是同一份
    const routeEntries = routes.map((r) => ({
      id: `route:${r.id}`,
      name: r.name || r.id,
      description: (r.rules || []).join('；'),
      playground: true,
      kind: 'route',
      route: r,
      mainAgentId: pickMainAgent(r, local),
      online: true,
      raw: { id: pickMainAgent(r, local) },
    }));
    return [...routeEntries, ...mergeDevices(agents)];
  }, [backend, local, routes, mesh.enabled, mesh.devices, mesh.self]);
  return { agents, reload };
}

/**
 * 同一个智能体装在几台设备上：合成一行，各台设备放进 variants，对话页里再选在哪台执行。
 * 这一行用本机那项的 id（没有本机的就用第一台的），对话跟着它走，不会因为换设备换掉。
 */
function mergeDevices(list) {
  const groups = new Map();
  const order = [];
  for (const a of list) {
    if (a.hired) { order.push({ single: a }); continue; }
    const key = `${a.kind}|${a.raw?.mesh?.base || a.id}`;
    if (!groups.has(key)) { groups.set(key, []); order.push({ key }); }
    groups.get(key).push(a);
  }
  return order.map(({ single, key }) => {
    if (single) return single;
    const variants = groups.get(key);
    if (variants.length === 1) return variants[0];
    const primary = variants.find((v) => !v.raw?.mesh) || variants[0];
    return {
      ...primary,
      description: primary.description || variants.find((v) => v.description)?.description || '',
      online: variants.some((v) => v.online),
      variants: [primary, ...variants.filter((v) => v !== primary)],
    };
  });
}

// ── 市场 ──────────────────────────────────────────────────────────────────────

/** 列表里的一行：名称、状态、最近一句（没有就是简介）、类型和设备 */
function AgentRow({ agent: a, conv, first }) {
  const { t } = useLang();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { name, owner } = parseAgent(a);
  const busy = isRunning(conv);
  const last = conv?.messages?.length ? conv.messages[conv.messages.length - 1] : null;
  const lastText = last && !last.pending ? String(last.content || '').replace(/\s+/g, ' ').trim() : '';
  const selected = openAgentId(pathname) === a.id;
  return (
    <button
      type="button"
      aria-current={selected ? 'true' : undefined}
      onClick={() => navigate(`/market/${encodeURIComponent(a.id)}`, { state: { agent: a, playground: !!a.playground } })}
      className={`tb-press w-full text-left flex items-center gap-3 pl-3 ${selected ? 'bg-blue-50 dark:bg-blue-500/15' : ''}`}
    >
      <AgentAvatar agent={a} name={name} online={a.kind === 'route' ? undefined : !!a.online} />
      {/* iOS 分组列表：分隔线从文字开始，不穿过头像 */}
      <div className={`min-w-0 flex-1 py-2.5 pr-3 ${first ? '' : 'border-t border-zinc-900/[0.06] dark:border-white/10'}`}>
      <div className={a.kind !== 'route' && !a.online ? 'opacity-55' : ''}>
        <div className="flex items-center gap-2">
          <span className="font-semibold text-[15px] text-zinc-900 dark:text-zinc-100 truncate">{name}</span>
          {busy && (
            <span className="shrink-0 rounded-full px-2 py-px text-[10px] bg-blue-100 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300">{t('mobile.market.running')}</span>
          )}
          {!busy && conv?.unread && <span className="shrink-0 w-2 h-2 rounded-full bg-blue-600" aria-label="unread" />}
          {/* 圈子里的：右上角写是哪个圈子 */}
          {a.circleNames?.length > 0 && (
            <span className="ml-auto shrink-0 max-w-[45%] truncate text-[11px] text-zinc-400">{a.circleNames.join('、')}</span>
          )}
        </div>
        <div className={`text-[12px] truncate ${conv?.unread ? 'text-zinc-800 dark:text-zinc-200' : 'text-zinc-500 dark:text-zinc-400'}`}>{lastText || agentDesc(a, t) || a.runtime}</div>
        <div className="text-[11px] text-zinc-400 truncate">{agentMeta(t, a, owner)}</div>
      </div>
      </div>
    </button>
  );
}

/** 市场名单还在路上：按名片的样子占位，灰条闪动，避免底下三块空白 */
function AgentListSkeleton({ label }) {
  return (
    <div className="rounded-2xl bg-white dark:bg-zinc-900 overflow-hidden" aria-busy="true" aria-label={label}>
      {[0, 1, 2].map((i) => (
        <div key={i} className="flex items-center gap-3 pl-3">
          <div className="w-11 h-11 rounded-xl bg-zinc-200/90 dark:bg-white/10 animate-pulse shrink-0" />
          <div className={`min-w-0 flex-1 py-2.5 pr-3 space-y-2 ${i ? 'border-t border-zinc-900/[0.06] dark:border-white/10' : ''}`}>
            <div className="h-3.5 w-28 rounded-md bg-zinc-200/90 dark:bg-white/10 animate-pulse" />
            <div className="h-2.5 w-3/5 rounded-md bg-zinc-100 dark:bg-white/[0.06] animate-pulse" />
            <div className="h-2.5 w-24 rounded-md bg-zinc-100 dark:bg-white/[0.06] animate-pulse" />
          </div>
        </div>
      ))}
    </div>
  );
}

// 回到市场时先显示上次的列表，后台再刷新，不再每次闪骨架屏
let cachedAgents = null;
// 最近一次的游乐场智能体（已按设备合并）：工作台「试一下」按 id 找到要打开的那个
let lastMine = [];
let lastReloadMine = null;
// 上次选的范围：全部 / 我的 / 圈子 / 公开
let lastScope = '';

function Market() {
  const { t } = useLang();
  const navigate = useNavigate();
  const { user } = useAuth();
  const [agents, setAgents] = useState(() => cachedAgents || []);
  const [loading, setLoading] = useState(!cachedAgents);
  const [failed, setFailed] = useState(false);
  const [partialFailure, setPartialFailure] = useState(false);
  const [query, setQuery] = useState('');
  const [onlineOnly, setOnlineOnly] = useState(false);
  const [scope, setScopeState] = useState(() => lastScope || 'all');
  const setScope = (v) => { lastScope = v; setScopeState(v); };
  const { agents: mine, reload: reloadMine } = usePlaygroundAgents();
  lastMine = mine;
  lastReloadMine = reloadMine;
  const chats = useChats();
  // 我所在的圈子：圈子智能体按 id 写出是哪个圈子的
  const [circleNames, setCircleNames] = useState(() => new Map());
  useEffect(() => {
    if (!user) { setCircleNames(new Map()); return; }
    listJoinedCircles()
      .then((r) => setCircleNames(new Map((r.data?.circles || []).map((c) => [Number(c.id), String(c.name || '')]))))
      .catch(() => {});
  }, [user]);

  async function refresh() {
    if (!cachedAgents) setLoading(true);
    setFailed(false);
    try {
      cachedAgents = await loadAgents(user);
      setPartialFailure(!!cachedAgents.partialFailure);
      setAgents(cachedAgents);
    } catch {
      if (!cachedAgents) setFailed(true);
      else setPartialFailure(true);
    } finally {
      setLoading(false);
    }
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 登录状态变了重新拉
  useEffect(() => { refresh(); }, [user]);

  // 平铺分组，按「谁的」分：路由 + 我的（自己设备上的，不花积分）/ 圈子 / 公开（别人共享的，按次扣积分）。
  // 筛选条只挑范围，不换页；在线可叠加。
  // 最近用过的社区智能体就是别人的智能体，按它原来的可见范围放进圈子或公开，市场里同一个不再重复出现
  const scopeOf = (a) => (a.visibility === 'circle' ? 'circle' : 'public');
  const sections = useMemo(() => {
    const q = query.trim().toLowerCase();
    const hiredKey = (aid, owner) => `${aid || ''}|${String(owner || '').toLowerCase()}`;
    const marketCard = new Map(agents.map((a) => [hiredKey(a.assistant_id || a.id, a.owner_nickname), a]));
    // 圈子智能体带上圈子名（只认得出自己所在的圈子）
    const withCircles = (a, ids) => {
      const names = [...new Set((ids || []).map((id) => circleNames.get(Number(id))).filter(Boolean))];
      return names.length ? { ...a, circleNames: names } : a;
    };
    const hiredKeys = new Set(mine.filter((a) => a.hired && a.assistantId).map((a) => hiredKey(a.assistantId, a.owner_nickname)));
    // 认出自己发布出去的（账号名和服务端同口径：昵称，没有就用邮箱 @ 前一段）
    const self = String(user?.nickname || String(user?.email || '').split('@')[0] || '').trim().toLowerCase();
    const isSelf = (a) => !!self && String(a.owner_nickname || parseAgent(a).owner || '').trim().replace(/^@/, '').toLowerCase() === self;
    // 没连后端时「我的智能体」只能从云端名片里来：对话经云端交给自己的设备执行，不扣积分
    // 同一个智能体从几台设备发布、或同时发在圈子和公开：按名字（和可见范围）合成一行，在线的那份优先（云端按账号自动选设备）
    const mergeOwn = (list, withScope) => {
      const byKey = new Map();
      for (const a of list) {
        const k = `${withScope ? scopeOf(a) : ''}|${parseAgent(a).name.toLowerCase()}`;
        const prev = byKey.get(k);
        const ids = [...(prev?.circle_ids || []), ...(a.circle_ids || [])];
        if (!prev || (!prev.online && a.online)) byKey.set(k, { ...a, circle_ids: ids, kind: 'market', ownPublished: true });
        else prev.circle_ids = ids;
      }
      return [...byKey.values()];
    };
    const published = getBackendUrl() ? [] : mergeOwn(agents.filter(isSelf), false);
    const market = agents
      .filter((a) => !isSelf(a))
      .filter((a) => !hiredKeys.has(hiredKey(a.assistant_id || a.id, a.owner_nickname)))
      .map((a) => withCircles({ ...a, kind: 'market' }, a.circle_ids));
    // 最近用过的：在线、调用次数、简介跟市场里那张名片走（本机记录里没有），对方下线了就显示离线
    const hired = mine.filter((a) => a.hired).map((a) => {
      const card = marketCard.get(hiredKey(a.assistantId, a.owner_nickname));
      return withCircles({
        ...a,
        description: card?.description || a.description,
        runtime: card?.runtime || a.runtime,
        online: card ? !!card.online : a.online,
        call_count: card?.call_count,
        visibility: card?.visibility || a.raw?.visibility || 'public',
      }, card?.circle_ids);
    });
    const keep = (a) => {
      if (onlineOnly && !a.online) return false;
      if (!q) return true;
      const { name, owner } = parseAgent(a);
      return [name, owner, a.description, a.runtime, ...(a.variants || []).map((v) => v.device), ...(a.circleNames || [])]
        .some((x) => String(x || '').toLowerCase().includes(q));
    };
    // 同组内：最近用过的在前（本机会话的时间，或后端记的最近使用时间；老会话没有 lastUsedAt 就看它最后更新的时间），没用过的再按在线、热度
    const usedAt = (a) => {
      const c = chats.convs[a.id];
      return Math.max(c?.lastUsedAt || (c?.messages?.length ? c.updatedAt || 0 : 0), Number(a.raw?.lastUsedAt) || 0);
    };
    const sort = (list) => [...list].sort((a, b) => (usedAt(b) - usedAt(a))
      || (Number(!!b.online) - Number(!!a.online))
      || ((Number(b.call_count) || 0) - (Number(a.call_count) || 0)));
    const own = [...mine.filter((a) => !a.hired && a.kind !== 'route'), ...published];
    // 「全部」里自己发布的只出现在「我的」；单独筛圈子或公开时也列出来，看得到自己往哪里发了什么
    const selfShared = scope === 'circle' || scope === 'public'
      ? mergeOwn(agents.filter(isSelf), true).map((a) => (scopeOf(a) === 'circle' ? withCircles(a, a.circle_ids) : a))
      : [];
    const others = [...hired, ...market, ...selfShared];
    return [
      { key: 'route', scope: 'mine', items: sort(mine.filter((a) => a.kind === 'route').filter(keep)) },
      { key: 'mine', scope: 'mine', items: sort(own.filter(keep)) },
      { key: 'circle', scope: 'circle', items: sort(others.filter((a) => scopeOf(a) === 'circle').filter(keep)) },
      { key: 'public', scope: 'public', items: sort(others.filter((a) => scopeOf(a) === 'public').filter(keep)) },
    ].filter((g) => g.items.length && (scope === 'all' || g.scope === scope));
  }, [mine, agents, query, onlineOnly, scope, user, chats, circleNames]);
  const total = sections.reduce((n, g) => n + g.items.length, 0);
  const onRefresh = () => Promise.all([refresh(), reloadMine()]);

  return (
    <TabScreen title={t('mobile.market.title')} onRefresh={onRefresh}>
        {partialFailure && <p role="status" className="text-sm text-amber-700 dark:text-amber-300">{t('reliability.partialFailure')} <button className="underline" onClick={refresh}>{t('reliability.retry')}</button></p>}
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('mobile.market.search')}
          className="w-full rounded-xl bg-zinc-200/70 dark:bg-white/10 px-3 py-2 text-[15px] text-zinc-900 dark:text-zinc-100 outline-none placeholder:text-zinc-500"
        />
        {/* 筛选：范围单选，在线可叠加 */}
        <div className="tb-tabrow flex items-center gap-2 overflow-x-auto -mx-1 px-1 text-[13px]">
          {['all', 'mine', 'circle', 'public'].map((k) => (
            <button key={k} type="button" aria-pressed={scope === k} onClick={() => setScope(k)}
              className={`shrink-0 rounded-full px-3 py-1 ${scope === k ? 'bg-zinc-900 text-white dark:bg-white dark:text-zinc-900' : 'bg-zinc-200/70 dark:bg-white/10 text-zinc-600 dark:text-zinc-300'}`}>
              {t(`mobile.market.scope.${k}`)}
            </button>
          ))}
          <span className="shrink-0 w-px h-4 bg-zinc-300 dark:bg-white/15" aria-hidden />
          <button type="button" onClick={() => setOnlineOnly((v) => !v)} aria-pressed={onlineOnly}
            className={`shrink-0 rounded-full px-3 py-1 inline-flex items-center gap-1.5 ${onlineOnly ? 'bg-green-600 text-white' : 'bg-zinc-200/70 dark:bg-white/10 text-zinc-600 dark:text-zinc-300'}`}>
            <span className={`w-1.5 h-1.5 rounded-full ${onlineOnly ? 'bg-white' : 'bg-green-500'}`} aria-hidden />
            {t('mobile.market.sort.online')}
          </button>
        </div>

        {!loading && !failed && !total && !(scope === 'mine' && !getBackendUrl()) && (
          <div className="rounded-2xl bg-white dark:bg-zinc-900 p-4 text-center text-[13px] text-zinc-500">
            {query.trim() || onlineOnly ? t('mobile.market.noMatch') : t(scope === 'all' ? 'mobile.market.empty' : `mobile.market.emptyScope.${scope === 'circle' && user ? 'circleIn' : scope}`)}
          </div>
        )}
        {sections.map((g) => (
          <section key={g.key} className="flex flex-col gap-1.5">
            {sections.length > 1 && (
              <h2 className="px-4 pt-2 text-[13px] text-zinc-500 dark:text-zinc-400">{t(`mobile.market.section.${g.key}`)}</h2>
            )}
            <div className="rounded-2xl bg-white dark:bg-zinc-900 overflow-hidden">
              {g.items.map((a, i) => <AgentRow key={a.id} agent={a} conv={chats.convs[a.id]} first={i === 0} />)}
            </div>
          </section>
        ))}

        {/* 市场还在加载：占位放在游乐场的智能体下面 */}
        {scope !== 'mine' && loading && !agents.length && <AgentListSkeleton label={t('common.loading')} />}
        {scope !== 'mine' && failed && (
          <button type="button" onClick={refresh} className="rounded-2xl bg-white dark:bg-zinc-900 p-4 text-[13px] text-zinc-500">
            {t('mobile.market.loadFailed')}
          </button>
        )}
        {(scope === 'all' || scope === 'mine') && !getBackendUrl() && (
          <button type="button" onClick={() => navigate('/backend', { state: { from: '/market' } })}
            className="tb-press text-left rounded-2xl bg-zinc-900 dark:bg-white p-3 text-white dark:text-zinc-900">
            <div className="text-[13px] font-semibold">{t('mobile.market.bannerTitle')}</div>
            <div className="text-[12px] opacity-75">{t('mobile.market.bannerDesc')}</div>
          </button>
        )}
    </TabScreen>
  );
}

// ── 我的 ──────────────────────────────────────────────────────────────────────

/** App 版本号（原生壳的），网页里拿不到就不显示 */
function useAppVersion() {
  const [v, setV] = useState('');
  useEffect(() => {
    import('@capacitor/app').then(({ App }) => App.getInfo())
      .then((i) => setV(i.build && i.build !== i.version ? `${i.version} (${i.build})` : i.version))
      .catch(() => {});
  }, []);
  return v;
}

/** 多久以前：秒数 → 「5 分钟」「3 小时」「2 天」 */
function agoText(t, sec) {
  const n = Math.max(0, Number(sec) || 0);
  if (n < 3600) return t('mobile.me.dev.min', { n: Math.round(n / 60) });
  if (n < 86400) return t('mobile.me.dev.hour', { n: Math.round(n / 3600) });
  return t('mobile.me.dev.day', { n: Math.round(n / 86400) });
}

/** 「我的设备」展开后的一台：在线状态、怎么连上的、延迟、系统和版本、IP */
function DeviceInfo({ d }) {
  const { t } = useLang();
  const live = d.self || d.online;
  let conn;
  if (d.self) conn = t('mobile.me.dev.thisOne');
  else if (!d.online) conn = d.last_seen_sec_ago >= 60 ? t('mobile.me.dev.lastSeen', { ago: agoText(t, d.last_seen_sec_ago) }) : t('mobile.me.dev.offline');
  else if (d.connection === 'direct') conn = d.addr_kind ? t(`mesh.direct.${d.addr_kind}`) : t('mobile.me.dev.direct');
  else if (d.connection === 'relay') conn = d.via?.kind === 'official' ? t('mesh.viaOfficial') : t('mesh.viaDevice', { name: d.via?.label || '' });
  else conn = t('mobile.me.dev.online');
  const rtt = !d.self && d.online && d.rtt_ms != null ? `${Math.round(d.rtt_ms)} ms` : '';
  const sys = [d.platform, d.version ? `v${d.version}` : '', d.ip].filter(Boolean).join(' · ');
  return (
    <div className="rounded-xl bg-zinc-100/80 dark:bg-white/5 px-3 py-2">
      <div className="flex items-center gap-2 min-w-0">
        <span className={`w-2 h-2 rounded-full shrink-0 ${live ? 'bg-green-500' : 'bg-zinc-300 dark:bg-zinc-600'}`} aria-hidden />
        <span className="text-[14px] font-medium text-zinc-900 dark:text-zinc-100 truncate">{deviceLabel(d)}</span>
        {d.self && <span className="shrink-0 text-[10px] px-1.5 rounded-full bg-zinc-900/[0.06] dark:bg-white/10 text-zinc-500 dark:text-zinc-300">{t('mesh.self')}</span>}
      </div>
      <div className={`mt-0.5 pl-4 text-[12px] ${live ? 'text-zinc-600 dark:text-zinc-300' : 'text-zinc-400'}`}>
        {conn}{rtt ? ` · ${rtt}` : ''}
      </div>
      {sys && <div className="pl-4 text-[11px] text-zinc-400 truncate">{sys}</div>}
    </div>
  );
}

/** 没连后端时「我的设备」改用云端账号下的设备列表（和工作台同一份），登录后才拉 */
function useAccountDevices(enabled) {
  const [devices, setDevices] = useState([]);
  const load = React.useCallback(async () => {
    if (!enabled) { setDevices([]); return; }
    let token = '';
    try { token = localStorage.getItem('token') || ''; } catch { token = ''; }
    if (!token) { setDevices([]); return; }
    try {
      const r = await fetch(`${getServerUrl() || DEFAULT_TOKEN_SERVER_URL}/user/devices`, { headers: { Authorization: `Bearer ${token}` } });
      const data = r.ok ? await r.json() : null;
      // 离线又没报过地址的旧记录不列，和工作台一致
      setDevices((data?.devices || [])
        .filter((d) => d.online || (d.admin_urls || []).length)
        .map((d) => ({ device_id: d.id, name: d.name || d.id, online: !!d.online, platform: d.platform || '', version: d.version || '' })));
    } catch { /* 拉不到就先不显示 */ }
  }, [enabled]);
  useEffect(() => { load(); }, [load]);
  return { devices, refresh: load };
}

function Me() {
  const { t, lang, setLang } = useLang();
  const { theme, setTheme } = useTheme();
  const { user, logout, refreshUser } = useAuth();
  const navigate = useNavigate();
  const backend = getBackendUrl();
  const mesh = useMeshDevices({ intervalMs: 30000 });
  // 连着后端用后端的设备网络（带连接方式、延迟）；没连就用账号下的设备列表
  const cloud = useAccountDevices(!!user && !backend);
  // 云端地址簿为准。mesh 目录会把换了账号的设备再留很久，不在地址簿里的不列。
  const book = useCloudAddressBook(!!user);
  const rawDevices = backend ? (mesh.enabled ? mesh.devices : []) : cloud.devices;
  const devList = rawDevices.filter((d) => listedInAddressBook(d, book));
  // 截图时直接展开设备；平时从收起开始
  const [devicesOpen, setDevicesOpen] = useState(() => window.__tbDevicesOpen === true);
  const version = useAppVersion();
  const server = getServerUrl() || DEFAULT_TOKEN_SERVER_URL;
  const card = 'rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 px-3 divide-y divide-zinc-900/5 dark:divide-white/10';
  const row = 'flex items-center justify-between py-3 text-[15px] text-zinc-900 dark:text-zinc-100';
  const value = 'text-[14px] text-zinc-500 dark:text-zinc-400 truncate ml-3';
  const select = 'bg-transparent text-right text-[14px] text-zinc-500 dark:text-zinc-400 outline-none';
  const credits = user?.credits_balance;
  const online = devList.filter((d) => d.online || d.self).length;
  const signOut = () => { if (window.confirm(t('mobile.me.signOutConfirm'))) logout(); };
  const [inviteMsg, setInviteMsg] = useState('');
  const rewardHint = useRewardHint(!!user);
  const pill = (on) => `ml-2 shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${on
    ? 'bg-amber-100 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300'
    : 'bg-zinc-100 text-zinc-500 dark:bg-white/10 dark:text-zinc-400'}`;
  const invite = async () => {
    const msg = await shareInvite({ link: inviteLink(server, user?.referral_code), code: user?.referral_code, t });
    if (msg) { setInviteMsg(msg); setTimeout(() => setInviteMsg(''), 2000); }
  };
  const onRefresh = () => Promise.all([refreshUser?.().catch(() => {}), book.refresh(), !user ? null : backend ? mesh.refresh() : cloud.refresh()]);
  return (
    <TabScreen title={t('mobile.me.title')} onRefresh={onRefresh}>
        <div className="flex items-center gap-3 rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 p-3">
          <div className="w-11 h-11 rounded-full bg-gradient-to-br from-indigo-300 to-fuchsia-300" />
          <div className="min-w-0 flex-1">
            <div className="font-semibold text-zinc-900 dark:text-zinc-100 truncate">{user ? (user.nickname || user.email) : t('mobile.me.guest')}</div>
            <div className="text-[12px] text-zinc-500 dark:text-zinc-400 truncate">{user ? user.email : t('mobile.me.guestHint')}</div>
          </div>
          {!user && (
            <button type="button" onClick={() => navigate('/login', { state: { from: '/me' } })}
              className="rounded-xl bg-zinc-900 dark:bg-white px-3 py-1.5 text-[13px] font-semibold text-white dark:text-zinc-900">
              {t('mobile.me.signIn')}
            </button>
          )}
        </div>

        {user && <AccountPro key={user.id} />}
        {/* 积分、设备都只在登录后显示：没登录时整张卡片不占位 */}
        <div className={`${card} empty:hidden`}>
          {user && (
            <button type="button" onClick={() => navigate('/credits', { state: { from: '/me' } })} className={`${row} w-full`}>
              <span className="flex items-center min-w-0">
                <span className="shrink-0">{t('mobile.me.creditsLabel')}</span>
                {rewardHint.text && <span className={pill(rewardHint.ready)}>{rewardHint.text}</span>}
              </span>
              <span className={value}>{credits != null ? Math.round(Number(credits) * 100) / 100 : '—'} ›</span>
            </button>
          )}
          {/* 后端连接在工作台「后端」卡片里切换，这里不再放入口 */}
          {/* 设备是账号名下的：只在登录后列出 */}
          {user && devList.length > 0 && (
            <div>
              <button type="button" onClick={() => setDevicesOpen((v) => !v)} aria-expanded={devicesOpen} className={`${row} w-full`}>
                <span>{t('mobile.me.devices')}</span>
                <span className={value}>
                  {t('mobile.me.devicesOnline', { n: online, total: devList.length })}
                  <span className={`inline-block ml-1 transition-transform ${devicesOpen ? 'rotate-90' : ''}`} aria-hidden>›</span>
                </span>
              </button>
              {devicesOpen && (
                <div className="pb-2 flex flex-col gap-2">
                  {[...devList].sort((a, b) => (b.self - a.self) || ((b.online ? 1 : 0) - (a.online ? 1 : 0))).map((d) => (
                    <DeviceInfo key={d.device_id} d={d} />
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {user && user.referral_code && (
          <div className={card}>
            <button type="button" onClick={invite} className={`${row} w-full`}>
              <span className="flex items-center min-w-0">
                <span className="shrink-0">{t('mobile.credits.invite')}</span>
                <span className={pill(true)}>{t('mobile.credits.inviteHint')}</span>
              </span>
              <span className={value}>{inviteMsg || <span className="font-mono tracking-wider">{user.referral_code}</span>} ›</span>
            </button>
          </div>
        )}

        <div className={card}>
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
        </div>

        {user && (
          <button type="button" onClick={signOut}
            className="rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 py-3 text-[15px] text-red-600">
            {t('mobile.me.signOut')}
          </button>
        )}
        <DeleteAccount variant="mobile" />

        {/* 说明信息，不可点 */}
        <div className="px-1 pt-1 text-center text-[12px] leading-5 text-zinc-400">
          <div>{t('mobile.me.server')} · {server.replace(/^https?:\/\//, '')}</div>
          {version && <div>{t('mobile.me.version', { v: version })}</div>}
        </div>
    </TabScreen>
  );
}

/** 换了智能体就换一个对话页实例，不沿用上一个的状态 */
function KeyedChat() {
  const { id } = useParams();
  const { agents } = usePlaygroundAgents();
  return <AgentChat key={id} agents={agents} />;
}

/** 展开后右边还没选智能体 */
function PickHint() {
  const { t } = useLang();
  return (
    <div className="h-full flex items-center justify-center px-8 text-center text-[15px] leading-6 text-zinc-400">
      {t('mobile.detail.pick')}
    </div>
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

function CreditsRoute() {
  const navigate = useNavigate();
  const location = useLocation();
  return <CreditsLedger onBack={() => navigate(location.state?.from || '/me', { replace: true })} />;
}

function LoginRoute() {
  const navigate = useNavigate();
  const location = useLocation();
  const from = location.state?.from || '/me';
  return (
    <div className="h-full overflow-y-auto tb-ios-screen flex flex-col">
      <div className="shrink-0 px-2">
        <button type="button" onClick={() => navigate(from, { replace: true })} aria-label="back"
          className="w-11 h-11 flex items-center justify-center text-blue-600 dark:text-blue-400">
          <svg viewBox="0 0 24 24" className="w-6 h-6" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="m15 18-6-6 6-6" /></svg>
        </button>
      </div>
      <div className="flex-1 flex flex-col"><Login mobile /></div>
    </div>
  );
}

function Shell({ onPushed }) {
  const { loading, user } = useAuth();
  // 退出登录（或登录失效）时一起断开后端：后端是那个账号的，留着会继续看到他的设备和智能体
  const hadUser = useRef(false);
  useEffect(() => {
    if (loading) return;
    if (user) { hadUser.current = true; return; }
    if (hadUser.current && getBackendUrl()) {
      setBackendUrl('');
      markOnboarded();
      reloadApp();
    }
    hadUser.current = false;
  }, [user, loading]);
  const location = useLocation();
  const wide = useWideLayout();
  // 展开且停在智能体：左列表、右对话。合上或切到「我的」仍整页
  const split = wide && (location.pathname === '/market' || location.pathname.startsWith('/market/'));
  const swipe = useEdgeSwipeBack(!split && location.pathname.startsWith('/market/') ? '/market'
    : (location.pathname === '/backend' || location.pathname === '/login' || location.pathname === '/credits') ? (location.state?.from || '/me')
      : null);
  const pageRef = useRef(null);
  usePushAnimation(pageRef, split || /^\/(market|me)\/?$/.test(location.pathname) ? 1 : 2);
  // 上次没跑完的任务：按任务号接上
  useEffect(() => { resumePending(); }, []);
  // 外壳的「连不上后端」提示点了修改：直接到后端设置
  const navigate = useNavigate();
  useEffect(() => {
    // 等外层切到「我的」、FollowOuterTab 先跳到 /me 之后再进下一级
    const open = () => setTimeout(() => navigate('/backend', { state: { from: '/me' } }), 120);
    window.addEventListener('tb:open-backend', open);
    return () => window.removeEventListener('tb:open-backend', open);
  }, [navigate]);
  // 工作台「登录」：同样等切到「我的」后再进登录页，登录完回到「我的」
  useEffect(() => {
    const open = () => setTimeout(() => navigate('/login', { state: { from: '/me' } }), 120);
    window.addEventListener('tb:open-login', open);
    return () => window.removeEventListener('tb:open-login', open);
  }, [navigate]);
  // 工作台「试一下」：打开这个智能体的对话（合并过的按设备找到那一行，并默认选中那台设备）
  useEffect(() => {
    const open = (e) => {
      const id = e.detail?.id || '';
      const find = () => lastMine.find((a) => a.id === id || a.variants?.some((v) => v.id === id));
      const go = (hit) => setTimeout(() => {
        if (!hit) { navigate('/market'); return; }
        navigate(`/market/${encodeURIComponent(hit.id)}`, { state: { agent: hit, playground: true, deviceId: id } });
      }, 120);
      const hit = find();
      // 交易页市场里刚点开的社区智能体：后端已记进「最近用过」，重新拉一次列表再找
      if (hit || !id.startsWith('community:') || !lastReloadMine) { go(hit); return; }
      Promise.resolve(lastReloadMine()).catch(() => {}).then(() => setTimeout(() => go(find()), 60));
    };
    window.addEventListener('tb:open-agent', open);
    return () => window.removeEventListener('tb:open-agent', open);
  }, [navigate]);
  // 截图构建：先等外层切好底部栏，再进对话或积分，避免被拉回栏目首页
  useEffect(() => {
    const onShot = (e) => {
      const shot = e.detail;
      const go = () => {
        if (shot === 'chat') navigate(`/market/${encodeURIComponent('pro:writer')}`);
        else if (shot === 'credits') navigate('/credits', { state: { from: '/me' } });
        else if (shot === 'me') navigate('/me');
        else if (shot === 'agents') navigate('/market');
      };
      setTimeout(go, shot === 'credits' ? 280 : 80);
    };
    window.addEventListener('tb:shot', onShot);
    return () => window.removeEventListener('tb:shot', onShot);
  }, [navigate]);
  // 分享链接唤起 App：打开这个智能体的对话，带分享就接着那段聊
  useEffect(() => {
    const open = () => {
      const link = takePendingLink();
      if (!link) return;
      navigate(`/market/${encodeURIComponent(link.agentId)}`, { state: link.shareId ? { shareId: link.shareId } : null });
    };
    open();
    window.addEventListener('tb:app-link', open);
    return () => window.removeEventListener('tb:app-link', open);
  }, [navigate]);
  if (loading) return <div className="h-full flex items-center justify-center text-zinc-400">…</div>;
  const pages = (
    <Routes>
      <Route path="/market" element={split ? <PickHint /> : <Market />} />
      <Route path="/market/:id" element={<KeyedChat />} />
      <Route path="/me" element={<Me />} />
      <Route path="/backend" element={<BackendRoute />} />
      <Route path="/login" element={<LoginRoute />} />
      <Route path="/credits" element={<CreditsRoute />} />
      <Route path="*" element={<Navigate to="/market" replace />} />
    </Routes>
  );
  return (
    <div className={`tb-ios-root h-full bg-zinc-100 dark:bg-zinc-950 overflow-hidden${split ? ' tb-duo-split' : ''}`} {...swipe.handlers}>
      <FollowOuterTab onPushed={onPushed} split={split} />
      <div ref={pageRef} className={`h-full min-h-0 bg-zinc-100 dark:bg-zinc-950${split ? ' flex' : ''}`} style={split ? undefined : swipe.style}>
        {split && (
          <div className="tb-duo-list h-full min-h-0 overflow-hidden border-r border-zinc-900/10 dark:border-white/10">
            <Market />
          </div>
        )}
        <div className={split ? 'tb-duo-chat h-full min-h-0 overflow-hidden bg-white dark:bg-zinc-950' : 'h-full'}>
          {pages}
        </div>
      </div>
    </div>
  );
}

/** tab：外层选中的栏（'agents' | 'me' | null） */
export default function MarketApp({ tab = 'agents', onPushed } = {}) {
  return (
    <OuterTabContext.Provider value={tab}>
      <MemoryRouter initialEntries={[tab === 'me' ? '/me' : '/market']}>
        <ThemeProvider>
          <LangProvider>
            <CurrencyProvider>
              <AuthProvider>
                <Shell onPushed={onPushed} />
              </AuthProvider>
            </CurrencyProvider>
          </LangProvider>
        </ThemeProvider>
      </MemoryRouter>
    </OuterTabContext.Provider>
  );
}
