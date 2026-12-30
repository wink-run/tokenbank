// Agent 左侧竖排列表：聚合入口 + 各 Agent；可指定主 Agent（编排层）
// 选中态遵循材料层次：侧栏偏重、Hub 用实心强调色、条目用抬升面（非描边）
// 右缘可左右拖动调宽（记忆到 localStorage）
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { resolveBrandIcon } from '../lib/brandIcons';
import KimiAvatar from './KimiAvatar';
import { useLang } from '../store/lang';
import { DeviceChip } from './DeviceChips';
import { deviceLabel } from '../api/meshDevices';

/** 未命中品牌时的文字回退 */
const FALLBACK_ICON = {
  'claude-code': 'CC',
  codex: 'CX',
  cursor: 'CR',
  'kimi-code': 'KM',
};

const WEB_NARROW_MQ = '(max-width: 767px)';
const SIDEBAR_W_KEY = 'tokenbank.debug.agentSidebarWidth';
const SIDEBAR_W_DEFAULT = 176; // ≈ Tailwind w-44
const SIDEBAR_W_MIN = 140;
const SIDEBAR_W_MAX = 360;

function readSidebarWidth() {
  try {
    const v = Number(localStorage.getItem(SIDEBAR_W_KEY));
    if (Number.isFinite(v) && v >= SIDEBAR_W_MIN && v <= SIDEBAR_W_MAX) return Math.round(v);
  } catch { /* ignore */ }
  return SIDEBAR_W_DEFAULT;
}

/** 网页窄屏（Docker 手机）。不写入 localStorage，避免影响桌面侧栏宽度。 */
function useWebNarrow() {
  const [narrow, setNarrow] = useState(() => {
    if (typeof document === 'undefined') return false;
    return document.documentElement.classList.contains('tb-web')
      && window.matchMedia(WEB_NARROW_MQ).matches;
  });
  useEffect(() => {
    const mq = window.matchMedia(WEB_NARROW_MQ);
    const sync = () => {
      setNarrow(document.documentElement.classList.contains('tb-web') && mq.matches);
    };
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);
  return narrow;
}

function clampSidebarWidth(w) {
  const max = Math.min(SIDEBAR_W_MAX, Math.floor(window.innerWidth * 0.45));
  return Math.max(SIDEBAR_W_MIN, Math.min(max, Math.round(w)));
}

/** 默认出租应用：community:app:claude-code@用户 → claude-code */
function rentedAppRuntime(agent) {
  const id = String(agent?.assistantId || agent?.id || '');
  const m = id.match(/(?:^|:)app:([A-Za-z0-9._-]+)/);
  return m ? m[1].split('@')[0] : '';
}

/** 内置 Agent 和出租的默认应用用品牌 logo；自定义智能体保持文字回退 */
function AgentBrandIcon({ agent, isCustom }) {
  // 内置智能管家：和侧边栏 logo 旁的智能管家小绿点一致
  if (agent?.guardian) return <span className="w-2 h-2 rounded-full bg-emerald-500" aria-hidden />;
  const appRt = rentedAppRuntime(agent);
  if (isCustom && !appRt) return <InitialAvatar name={agent?.name} />;
  const hay = appRt || `${agent.id || ''} ${agent.name || ''}`;
  // Kimi 用组件渲染（与 @lobehub/icons Kimi.Avatar 同构），避免 img 裂图
  if (/kimi|moonshot/i.test(hay)) {
    return <KimiAvatar size={14} />;
  }
  const brand = resolveBrandIcon(hay);
  if (brand) {
    return (
      <img
        src={brand}
        alt=""
        className="w-3.5 h-3.5 object-contain"
        draggable={false}
      />
    );
  }
  return FALLBACK_ICON[agent.id]
    ? <span className="text-[9px] font-mono leading-none text-zinc-500">{FALLBACK_ICON[agent.id]}</span>
    : <InitialAvatar name={agent?.name} />;
}

const AVATAR_TONES = ['bg-violet-500', 'bg-sky-500', 'bg-emerald-500', 'bg-amber-500', 'bg-rose-500', 'bg-indigo-500', 'bg-teal-500'];
/** 智能体首字头像：颜色按名字固定 */
function InitialAvatar({ name }) {
  const s = String(name || '?').trim() || '?';
  let h = 0;
  for (const ch of s) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return (
    <span className={`w-4 h-4 rounded-full ${AVATAR_TONES[h % AVATAR_TONES.length]} text-white text-[9px] font-semibold leading-none flex items-center justify-center`} aria-hidden>
      {[...s][0].toUpperCase()}
    </span>
  );
}

/** 运行中提示：实心绿点（无 ping，避免监控态抢注意力） */
function RunningDot({ label }) {
  return (
    <span className="tb-live-dot" title={label} aria-label={label} />
  );
}

/** 按下即时反馈；颜色变化短、无弹跳 */
const pressCls = 'tb-press';

export default function AgentTabBar({
  agents,
  selectedAgent,
  mainAgentId,
  onSelect,
  onSetMainAgent,
  loading,
  /** Set / 数组：正在执行的 session key（含 __hub__） */
  runningKeys,
  /** 游乐场一键安装 / 登录 Cursor Agent CLI */
  onInstallCursorCli,
  installingCursorCli,
  onLoginCursorCli,
  loggingInCursorCli,
  /** 游乐场「和谁说话」：最上面一项直接和模型说话 { active, onSelect } */
  modelChat = null,
  /** 列表底部「去市场找一个」 */
  onHireMore = null,
  /** 社区智能体：移出「最近用过」 */
  onForgetCommunity = null,
  /** 我有多台设备时传入设备列表：每项标上所在设备 */
  meshDevices = null,
  /** 游乐场可选的已发布 Loop；点一项进入该 Loop 的试跑 */
  loops = [],
  selectedLoopId = '',
  onSelectLoop = null,
}) {
  const { t } = useLang();
  const narrow = useWebNarrow();
  // 手机上列表盖在对话上面：默认收起，选完一个就收起
  const [listCollapsed, setListCollapsed] = useState(true);
  const [query, setQuery] = useState('');
  const pick = (fn) => (...args) => { fn?.(...args); if (narrow) setListCollapsed(true); };
  const [width, setWidth] = useState(readSidebarWidth);
  const [dragging, setDragging] = useState(false);
  const widthRef = useRef(width);
  widthRef.current = width;

  // 右缘拖拽：向右拉变宽，向左拉变窄
  const onResizeStart = useCallback((e) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = widthRef.current;
    setDragging(true);
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev) => {
      const next = clampSidebarWidth(startW + (ev.clientX - startX));
      widthRef.current = next;
      setWidth(next);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
      setDragging(false);
      try { localStorage.setItem(SIDEBAR_W_KEY, String(widthRef.current)); } catch { /* ignore */ }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }, []);

  const running = runningKeys instanceof Set
    ? runningKeys
    : new Set(Array.isArray(runningKeys) ? runningKeys : []);

  const hideList = narrow && listCollapsed;
  const shellCls = `tb-agent-tabs relative shrink-0 flex min-h-0 ${hideList ? 'tb-agent-tabs--collapsed' : ''} ${dragging ? 'select-none' : ''}`;
  // 隐式拖拽热区：无蓝线/分割条，仅 cursor 提示可左右调宽
  const resizeHandle = (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-valuenow={width}
      aria-valuemin={SIDEBAR_W_MIN}
      aria-valuemax={SIDEBAR_W_MAX}
      aria-label={t('debug.preview.resize')}
      title={t('debug.preview.resize')}
      onMouseDown={onResizeStart}
      className="absolute right-0 top-0 bottom-0 z-10 w-2 translate-x-1/2 cursor-col-resize bg-transparent"
    />
  );

  if (loading) {
    return (
      <div className={shellCls} style={{ width }}>
        <aside className="w-full border-r border-white/40 dark:border-white/[0.06] bg-white/25 dark:bg-zinc-950/40 backdrop-blur-xl p-2 space-y-1.5 animate-pulse">
          {[1, 2, 3].map(i => (
            <div key={i} className="h-8 w-full bg-zinc-200/80 dark:bg-zinc-800 rounded-lg" />
          ))}
        </aside>
        {resizeHandle}
      </div>
    );
  }

  if (!agents?.length) {
    return (
      <div className={shellCls} style={{ width }}>
        <aside className="w-full border-r border-white/40 dark:border-white/[0.06] bg-white/25 dark:bg-zinc-950/40 backdrop-blur-xl p-3 space-y-3">
          {modelChat && (
            <button type="button" onClick={pick(modelChat.onSelect)} aria-pressed={!!modelChat.active}
              className={`w-full text-left px-2.5 py-1.5 text-[13px] rounded-lg ${pressCls} ${modelChat.active ? 'tb-soft-bubble font-medium' : 'font-medium hover:bg-black/[0.05] dark:hover:bg-white/[0.06]'}`}>
              <span className="block truncate">{t('debug.tabs.modelChat')}</span>
              <span className="block text-[11px] font-normal text-zinc-400 truncate mt-0.5">{t('debug.tabs.modelChatHint')}</span>
            </button>
          )}
          <p className="text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">
            {t('debug.tabs.noAgents')}
          </p>
        </aside>
        {resizeHandle}
      </div>
    );
  }

  const mainAgent = agents.find(a => a.id === mainAgentId && !a.custom && a.type !== 'assistant' && a.installed !== false);
  const hubActive = !selectedAgent && !modelChat?.active && !selectedLoopId;
  // 分组：通用（应用本身）、投射的智能体、最近用过的社区智能体。组内保持原顺序
  const isExternal = (a) => a.type === 'external' || String(a.id || '').startsWith('external:');
  const groupOf = (a) => ((a.type === 'community' || a.community) ? 'hired' : isExternal(a) ? 'external' : (a.custom || a.type === 'assistant') ? 'projected' : 'general');
  const GROUP_ORDER = { general: 0, projected: 1, external: 2, hired: 3 };
  // 没装、也没法在这里一键装的应用：收进「未安装」折叠，不占列表
  const notInstalled = (a) => groupOf(a) === 'general' && a.installed === false && !(a.id === 'cursor' && a.canInstallCli);
  // 设备名也能搜到：一行里可能挂着好几台
  const matches = (a) => {
    if (!query.trim()) return true;
    const q = query.trim().toLowerCase();
    const devices = (a.variants || []).map((v) => v.mesh?.device?.label || '').join(' ');
    return `${a.name || ''} ${devices} ${a.mesh?.device?.label || ''} ${a.id || ''}`.toLowerCase().includes(q);
  };
  const hiddenApps = agents.filter(a => notInstalled(a) && matches(a));
  const orderedAgents = agents.filter(a => !notInstalled(a) && matches(a)).map((a, i) => [a, i])
    .sort((x, y) => (GROUP_ORDER[groupOf(x[0])] - GROUP_ORDER[groupOf(y[0])]) || (x[1] - y[1]))
    .map(([a]) => a);
  const groupHead = (g) => (
    <p key={`h-${g}`} className="px-2.5 pt-2.5 pb-1 text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">{t(`debug.tabs.group.${g}`)}</p>
  );
  const selectedLoop = loops.find(loop => loop.id === selectedLoopId);
  const currentName = modelChat?.active ? t('debug.tabs.modelChat') : selectedLoop
    ? selectedLoop.name
    : selectedAgent
    ? (selectedAgent.guardian ? t('debug.tabs.guardian') : selectedAgent.name)
    : t('debug.tabs.hub');
  const visibleLoops = loops.filter(loop => {
    if (!query.trim()) return true;
    const q = query.trim().toLowerCase();
    return `${loop.name || ''} ${loop.id || ''}`.toLowerCase().includes(q);
  });

  return (
    /* 侧栏：偏重材料，与主内容玻璃顶栏分层，避免轻材质叠轻材质 */
    <div className={shellCls} style={{ width }}>
    <aside className={`w-full flex flex-col min-h-0 min-w-0 ${
      narrow
        ? 'overflow-visible bg-white/90 dark:bg-zinc-950/95'
        : 'border-r border-white/40 dark:border-white/[0.06] bg-white/25 dark:bg-zinc-950/40 backdrop-blur-xl'
    }`}>
      {narrow ? (
        <button
          type="button"
          onClick={() => setListCollapsed((v) => !v)}
          aria-expanded={!hideList}
          className="shrink-0 w-full flex flex-nowrap items-center gap-2 px-3 py-2.5 text-left"
        >
          <span className="text-[11px] font-semibold tracking-[0.04em] text-zinc-500 dark:text-zinc-400">
            {t('debug.tabs.agents')}
          </span>
          <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-700 dark:text-zinc-200">{currentName}</span>
          <span className="shrink-0 text-[10px] text-zinc-400">
            {hideList ? t('debug.tabs.expandAgents') : t('debug.tabs.collapseAgents')}
          </span>
        </button>
      ) : (
        <div className="shrink-0 px-3 pt-4 pb-2">
          <p className="text-[11px] font-semibold tracking-[0.04em] text-zinc-500 dark:text-zinc-400">
            {t('debug.tabs.agents')}
          </p>
        </div>
      )}

      {!hideList && (
      /* 窄屏：列表脱离文档流，盖住对话；不透明底，避免气泡从缝里透出来 */
      <div className={narrow
        ? 'absolute left-0 right-0 top-full z-20 max-h-[min(22rem,calc(100dvh-14rem))] overflow-y-auto overscroll-contain px-2 py-2 space-y-0.5 rounded-b-2xl border border-zinc-200/90 bg-white shadow-[0_16px_40px_rgb(15_23_42/0.14)] dark:border-zinc-700 dark:bg-zinc-950'
        : 'flex-1 overflow-y-auto px-2 pb-2 space-y-0.5 tb-scroll-layer'
      }>
        <input type="search" aria-label={t('reliability.searchAgents')} placeholder={t('reliability.searchAgents')} value={query} onChange={e => setQuery(e.target.value)} className="w-full min-w-0 mb-2 px-2.5 py-2 text-xs rounded-lg bg-white/60 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 text-zinc-900 dark:text-zinc-100" />
        {modelChat && (
          <>
            <p className="px-2.5 pt-1 pb-1 text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">{t('debug.tabs.group.model')}</p>
            <button
              type="button"
              onClick={pick(modelChat.onSelect)}
              aria-pressed={!!modelChat.active}
              className={`w-full text-left px-2.5 py-1.5 text-[13px] rounded-lg ${pressCls} ${modelChat.active
                ? 'tb-soft-bubble text-zinc-900 dark:text-zinc-100 font-medium'
                : 'text-zinc-800 dark:text-zinc-200 font-medium hover:bg-black/[0.05] dark:hover:bg-white/[0.06]'}`}
            >
              <span className="block truncate">{t('debug.tabs.modelChat')}</span>
              <span className="block text-[11px] font-normal text-zinc-400 dark:text-zinc-500 truncate mt-0.5">{t('debug.tabs.modelChatHint')}</span>
            </button>
            <div className="mx-1.5 my-2 border-t border-zinc-200/90 dark:border-zinc-800" />
          </>
        )}
        {/* Hub：选中与列表项同一玻璃高亮，避免实心蓝跳出体系 */}
        <button
          type="button"
          onClick={pick(() => onSelect(null))}
          className={`
            w-full flex items-center gap-1.5 text-left px-2.5 py-1.5 text-[13px] rounded-lg ${pressCls}
            ${hubActive
              ? 'tb-soft-bubble text-zinc-900 dark:text-zinc-100 font-medium'
              : 'text-zinc-800 dark:text-zinc-200 font-medium hover:bg-black/[0.05] dark:hover:bg-white/[0.06]'
            }
          `}
        >
          {/* 和网关路由列表同一套分派图标 */}
          <span className="relative shrink-0 flex items-center justify-center w-4 h-4">
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"
              className="w-3.5 h-3.5 text-violet-500" aria-hidden>
              <circle cx="5" cy="12" r="2" /><circle cx="19" cy="5" r="2" /><circle cx="19" cy="12" r="2" /><circle cx="19" cy="19" r="2" />
              <path d="M7 12h10M7 11l10-5M7 13l10 5" />
            </svg>
          </span>
          <span className="min-w-0 flex-1 truncate">{t('debug.tabs.hub')}</span>
          {running.has('__hub__') && <RunningDot label={t('debug.tabs.orchestrating')} />}
        </button>
        {mainAgent && hubActive && (
          <p className="px-2.5 pt-1 pb-2 text-[11px] text-zinc-500 dark:text-zinc-400 leading-snug">
            {t('debug.tabs.mainDispatch', { name: mainAgent.name })}
          </p>
        )}

        {/* 游乐场里直接选 Loop，不必先回到例程页 */}
        {onSelectLoop && (
          <>
            <div className="mx-1.5 my-2.5 border-t border-zinc-200/90 dark:border-zinc-800" />
            <p className="px-2.5 pt-1 pb-1 text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">{t('debug.tabs.group.loop')}</p>
            {visibleLoops.length === 0 && !query.trim() && (
              <p className="px-2.5 py-1.5 text-[12px] text-zinc-400">{t('debug.tabs.noLoops')}</p>
            )}
            {visibleLoops.map(loop => {
              const active = selectedLoopId === loop.id;
              return (
                <button
                  key={loop.id}
                  type="button"
                  onClick={pick(() => onSelectLoop(loop))}
                  aria-pressed={active}
                  className={`w-full text-left px-2.5 py-1.5 text-[13px] rounded-lg ${pressCls} ${active
                    ? 'tb-soft-bubble text-zinc-900 dark:text-zinc-100 font-medium'
                    : 'text-zinc-800 dark:text-zinc-200 font-medium hover:bg-black/[0.05] dark:hover:bg-white/[0.06]'}`}
                >
                  <span className="block truncate">{loop.name}</span>
                  {!loop.enabled && <span className="block text-[11px] font-normal text-zinc-400 truncate mt-0.5">{t('debug.tabs.loopPaused')}</span>}
                </button>
              );
            })}
          </>
        )}

        {/* 分隔用留白+细线，弱化硬分割 */}
        <div className="mx-1.5 my-2.5 border-t border-zinc-200/90 dark:border-zinc-800" />

        {orderedAgents.map((agent, idx) => {
          const g = groupOf(agent);
          const head = (idx === 0 || groupOf(orderedAgents[idx - 1]) !== g) ? groupHead(g) : null;
          const active = !modelChat?.active && !selectedLoopId && selectedAgent?.id === agent.id;
          const isMain = agent.id === mainAgentId && !agent.custom;
          const isCommunity = agent.type === 'community' || !!agent.community;
          const isCustom = !isCommunity && (agent.custom || agent.type === 'assistant');
          const isRunning = running.has(agent.id);
          // 内置 CLI 未安装 → 灰色（对齐网关工具箱）
          const missing = !isCustom && !isCommunity && agent.installed === false;
          // Cursor：缺独立 Agent CLI（可一键装）；或已装未登录
          const cursorNeedCli = missing && agent.id === 'cursor' && !!agent.canInstallCli;
          const cursorNeedLogin = !missing && agent.id === 'cursor' && agent.needsCliLogin;
          const installing = cursorNeedCli && !!installingCursorCli;
          const loggingIn = cursorNeedLogin && !!loggingInCursorCli;
          // 只在一台设备上：标出本机或那台设备。多台的已经并成一行，设备在对话框里换
          const remote = agent.mesh?.device || null;
          const remoteOff = !!remote && !remote.online;
          const remoteBlocked = !!remote && remote.online && !!agent.mesh?.why;
          const selfDev = Array.isArray(meshDevices) ? meshDevices.find((d) => d.self) : null;
          const deviceTag = meshDevices && groupOf(agent) !== 'hired'
            ? (remote || { label: deviceLabel(selfDev), self: true, online: true, device_id: selfDev?.device_id || 'self' })
            : null;
          const dimmed = (missing && !cursorNeedCli) || cursorNeedLogin || remoteOff || remoteBlocked;
          const versionLabel = !missing && !cursorNeedLogin && !isCommunity && !isCustom && agent.version
            ? `v${agent.version}`
            : '';
          // 多台设备收成一行，设备在对话框里换；这里只标有几台
          const onDevices = (agent.variants?.length || 0) > 1;
          const subLine = missing
            ? (cursorNeedCli ? t('debug.tabs.cursorNeedCli') : t('debug.tabs.notInstalled'))
            : cursorNeedLogin
              ? t('debug.tabs.cursorNeedLogin')
            : remoteBlocked
              ? agent.mesh.why
            : isCommunity
              ? t('debug.tabs.communityRemote')
              : (isCustom && agent.runtimeName)
                ? `→ ${agent.runtimeName}`
                : '';
          return (
            <React.Fragment key={agent.id}>
            {head}
            <div className={`relative group ${dimmed && !cursorNeedCli && !cursorNeedLogin ? 'opacity-45' : cursorNeedLogin ? 'opacity-70' : ''}`}>
              <button
                type="button"
                onClick={pick(() => onSelect(agent))}
                title={
                  missing
                    ? (cursorNeedCli
                      ? t('debug.tabs.cursorNeedCliHint')
                      : t('debug.tabs.notInstalledHint', { name: agent.name }))
                    : cursorNeedLogin
                    ? t('debug.tabs.cursorNeedLoginHint')
                    : remoteBlocked
                    ? t('debug.tabs.meshBlocked', { device: remote.label, why: agent.mesh.why })
                    : isCommunity
                    ? (agent.description || t('debug.tabs.communityHint'))
                    : isCustom && agent.runtimeName
                    ? (agent.execRuntimeName && agent.execRuntimeName !== agent.runtimeName
                      ? t('debug.tabs.projectExec', { name: agent.runtimeName, exec: agent.execRuntimeName })
                      : t('debug.tabs.projectTo', { name: agent.runtimeName }))
                    : agent.description
                }
                className={`
                  w-full flex items-center gap-1.5 px-2.5 py-1.5 text-[13px] rounded-lg ${pressCls}
                  ${missing || cursorNeedLogin ? 'grayscale' : ''}
                  ${active
                    ? 'tb-soft-bubble text-zinc-900 dark:text-zinc-100 font-medium'
                    : 'text-zinc-600 dark:text-zinc-400 font-medium hover:bg-black/[0.05] dark:hover:bg-white/[0.06] hover:text-zinc-900 dark:hover:text-zinc-200'
                  }
                `}
              >
                <span className={`relative shrink-0 flex items-center justify-center w-4 h-4 ${missing || cursorNeedLogin ? 'grayscale' : ''}`}>
                  <AgentBrandIcon agent={agent} isCustom={isCustom || isCommunity} />
                </span>
                <span className="min-w-0 flex-1 text-left">
                  <span className="flex items-center gap-1 min-w-0 leading-tight">
                    <span className="truncate">{agent.guardian ? t('debug.tabs.guardian') : agent.name}</span>
                    {isCommunity && (
                      <span className="shrink-0 text-[11px] px-1 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300">
                        {t('debug.tabs.communityBadge')}
                      </span>
                    )}
                    {isMain && !missing && !cursorNeedLogin && (
                      <span className="shrink-0 text-[10px] text-amber-500" title={t('debug.tabs.mainAgent')}>★</span>
                    )}
                  </span>
                  {subLine ? (
                    <span className={`block text-[11px] font-normal truncate mt-0.5 leading-tight ${
                      missing || cursorNeedLogin
                        ? 'text-zinc-400 dark:text-zinc-500'
                        : active ? 'text-zinc-500 dark:text-zinc-400' : 'text-zinc-400 dark:text-zinc-500'
                    }`}>
                      {subLine}
                    </span>
                  ) : null}
                  {versionLabel || deviceTag || onDevices ? (
                    <span className={`flex items-center gap-1.5 min-w-0 text-[10px] font-normal mt-0.5 leading-tight ${
                      active ? 'text-zinc-500 dark:text-zinc-400' : 'text-zinc-400 dark:text-zinc-500'
                    }`}>
                      {versionLabel ? <span className="truncate">{versionLabel}</span> : null}
                      {onDevices
                        ? <span className="shrink-0">{t('debug.tabs.onDevices', { n: agent.variants.length })}</span>
                        : (deviceTag ? <DeviceChip device={deviceTag} small /> : null)}
                    </span>
                  ) : null}
                </span>
                {isRunning && <RunningDot label={t('debug.tabs.runningNamed', { name: agent.name })} />}
              </button>
              {cursorNeedCli && onInstallCursorCli && (
                <button
                  type="button"
                  disabled={installing}
                  title={t('debug.tabs.installCliTitle')}
                  onClick={(e) => {
                    e.stopPropagation();
                    onInstallCursorCli();
                  }}
                  className={`ml-7 -mt-0.5 mb-1 text-[11px] text-blue-600 dark:text-blue-400 hover:underline disabled:opacity-60 ${pressCls}`}
                >
                  {installing ? t('debug.tabs.installingCli') : t('debug.tabs.installCli')}
                </button>
              )}
              {cursorNeedLogin && onLoginCursorCli && (
                <button
                  type="button"
                  disabled={loggingIn}
                  title={t('debug.tabs.cursorNeedLoginHint')}
                  onClick={(e) => {
                    e.stopPropagation();
                    onLoginCursorCli();
                  }}
                  className={`ml-7 -mt-0.5 mb-1 text-[11px] text-amber-600 dark:text-amber-400 hover:underline disabled:opacity-60 ${pressCls}`}
                >
                  {loggingIn ? t('debug.tabs.loggingInCli') : t('debug.tabs.loginCli')}
                </button>
              )}
              {isCommunity && onForgetCommunity && (
                <button
                  type="button"
                  title={t('debug.tabs.forgetCommunity', { name: agent.name })}
                  aria-label={t('debug.tabs.forgetCommunity', { name: agent.name })}
                  onClick={(e) => {
                    e.stopPropagation();
                    onForgetCommunity(agent);
                  }}
                  className={`absolute top-1.5 right-1.5 w-5 h-5 text-[12px] leading-none rounded-md
                    bg-zinc-50 dark:bg-zinc-900 border border-zinc-200/80 dark:border-zinc-700
                    text-zinc-400 hover:text-red-500 hover:border-red-300
                    opacity-0 group-hover:opacity-100 focus:opacity-100 ${pressCls}`}
                >
                  ×
                </button>
              )}
              {!isMain && !isCustom && !isCommunity && !missing && !cursorNeedLogin && onSetMainAgent && (
                <button
                  type="button"
                  title={t('debug.tabs.setMain', { name: agent.name })}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSetMainAgent(agent);
                  }}
                  className={`absolute top-1.5 right-1.5 w-5 h-5 text-[10px] leading-none rounded-md
                    bg-zinc-50 dark:bg-zinc-900 border border-zinc-200/80 dark:border-zinc-700
                    text-zinc-400 hover:text-amber-500 hover:border-amber-400
                    opacity-0 group-hover:opacity-100 ${pressCls}`}
                >
                  ☆
                </button>
              )}
            </div>
            </React.Fragment>
          );
        })}
        {hiddenApps.length > 0 && (
          <details className="group/ni pt-1">
            <summary className="list-none cursor-pointer select-none px-2.5 py-1.5 text-[11px] text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-300">
              <span className="inline-block transition-transform group-open/ni:rotate-90 mr-1" aria-hidden>›</span>
              {t('debug.tabs.notInstalledFold', { n: hiddenApps.length })}
            </summary>
            {hiddenApps.map(agent => (
              <button key={agent.id} type="button" onClick={pick(() => onSelect(agent))}
                title={t('debug.tabs.notInstalledHint', { name: agent.name })}
                className={`w-full flex items-center gap-1.5 px-2.5 py-1 text-[12px] rounded-lg opacity-60 grayscale text-zinc-500 hover:bg-black/[0.05] dark:hover:bg-white/[0.06] ${pressCls}`}>
                <span className="shrink-0 flex items-center justify-center w-3.5 h-3.5"><AgentBrandIcon agent={agent} isCustom={false} /></span>
                <span className="truncate">{agent.name}</span>
              </button>
            ))}
          </details>
        )}
        {onHireMore && (
          <button type="button" onClick={onHireMore}
            className="w-full text-left px-2.5 pt-3 pb-1 text-[12px] text-blue-600 dark:text-blue-400 hover:underline">
            {t('debug.tabs.hireMore')}
          </button>
        )}
        {narrow && mainAgent && selectedAgent && (
          <p className="px-2.5 pt-2 pb-1 text-[11px] text-zinc-500 dark:text-zinc-400 leading-snug">
            {t('debug.tabs.mainFooter', { name: mainAgent.name })}
          </p>
        )}
      </div>
      )}

      {/* 底栏：结构区轻提示，无抢戏。窄屏已放进浮层 */}
      {!narrow && !hideList && mainAgent && selectedAgent && (
        <div className="shrink-0 px-3 py-2.5 border-t border-zinc-200/90 dark:border-zinc-800 text-[11px] text-zinc-500 dark:text-zinc-400 leading-snug">
          {t('debug.tabs.mainFooter', { name: mainAgent.name })}
        </div>
      )}
    </aside>
    {resizeHandle}
    </div>
  );
}
