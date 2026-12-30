import { workspaceEnabled } from './lib/loop-board.mjs';
import LoopWorkspace from './pages/LoopWorkspace';
import Loops from './pages/Loops';
import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { MemoryRouter, Navigate, useNavigate, useLocation } from 'react-router-dom';
import { AuthProvider, useAuth } from './store/index';
import KeepAliveRoutes, { findRouteConfig } from './components/KeepAliveRoutes';
import { ThemeProvider } from './store/theme';
import { LangProvider, useLang } from './store/lang';
import { CurrencyProvider } from './store/currency';
import { isElectron } from './api/adapter';
import Sidebar from './components/Sidebar';
import TokenDashboard from './pages/TokenDashboard';
import Gateway    from './pages/Gateway';
import Providers  from './pages/Providers';
import Resources  from './pages/Resources';
import Contribute from './pages/Contribute';
import Dashboard  from './pages/Dashboard';
import Network    from './pages/Network';
import Config     from './pages/Config';
import Guardian   from './pages/Guardian';
import Login      from './pages/Login';
import Debug      from './pages/Debug';
import CircleDetail from './pages/CircleDetail';
import UpdateNotification from './components/UpdateNotification';
import ResourceHitToast from './components/ResourceHitToast';
import { UpdaterProvider } from './store/updater';
import { useDeviceReporter } from './hooks/useDeviceReporter';
import { isNativeApp } from './platform/native';
import BackendSettings from './mobile/BackendSettings';
import WorkHome, { WorkPageBar, workPageTitle } from './mobile/WorkHome';
import useEdgeSwipeBack, { usePushAnimation } from './mobile/useEdgeSwipeBack';

const SIDEBAR_COLLAPSED_KEY = 'tokenbank.sidebarCollapsed';

function readSidebarCollapsed() {
  try { return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1'; } catch { return false; }
}

const WEB_NARROW_MQ = '(max-width: 767px)';

function isWebNarrow() {
  try { return !isElectron() && window.matchMedia(WEB_NARROW_MQ).matches; } catch { return false; }
}

/** 手机上默认收起，避免 160px 侧栏把内容挤出屏幕；宽屏沿用上次偏好 */
function initialSidebarCollapsed() {
  if (isElectron()) return false;
  if (isWebNarrow()) return true;
  return readSidebarCollapsed();
}

/** 侧边栏主页面：切换时保持挂载以保留 state（如 Debug Agent 会话） */
function LegacyDevices() {
  const { pathname, state } = useLocation();
  return pathname === '/devices'
    ? <Navigate to="/account" replace state={{ ...state, focus: 'devices' }} />
    : null;
}

const KEEP_ALIVE_ROUTE_CONFIGS = [
  { path: '/devices', Component: LegacyDevices, requireLogin: true },
  { path: '/circles/:circleId', Component: CircleDetail, requireLogin: true, guestPreview: 'circles' },
  ...(workspaceEnabled ? [
    { path:'/home', Component:LoopWorkspace, requireAuthed:true },
    { path:'/groups', Component:LoopWorkspace, requireAuthed:true },
    { path:'/groups/:groupId', Component:LoopWorkspace, requireAuthed:true },
    { path:'/loops/:loopId', Component:LoopWorkspace, requireAuthed:true },
  ] : []),
  { path: '/gateway', Component: Gateway, requireAuthed: true },
  ...(isNativeApp() ? [{ path: '/loops', Component: Loops, requireAuthed: true }] : []),
  { path: '/providers', Component: Providers, requireAuthed: true },
  { path: '/resources', Component: Resources, requireAuthed: true },
  { path: '/contribute', Component: Contribute, requireLogin: true, guestPreview: 'trade' },
  { path: '/dashboard', Component: Dashboard, requireAuthed: true },
  { path: '/network', Component: Network },
  { path: '/config', Component: Config },
  { path: '/guardian', Component: Guardian },
  { path: '/debug', Component: Debug },
  { path: '/account', Component: TokenDashboard, requireUser: true },
];

function Layout() {
  const { user, guest, loading } = useAuth();
  const { t } = useLang();
  const navigate = useNavigate();
  const cliMode = !isElectron();
  // iOS App：不用左侧抽屉，工作台首页是分组列表，内页顶上一条返回栏
  const native = isNativeApp();
  const HOME = native || workspaceEnabled ? '/home' : '/gateway';
  // Docker / CLI Web：未登录不能进任何业务页。桌面仍允许游客。
  const authed = cliMode ? !!user : !!(user || guest);
  // 手机浏览器：侧栏改为抽屉，不占主区宽度
  const [isNarrow, setIsNarrow] = useState(isWebNarrow);
  // Windows titleBarOverlay 右侧约 138px 系统按钮，拖拽区须让开
  const isWin = isElectron() && window.electronAPI?.platform === 'win32';
  const dragRight = isWin ? 'right-36' : 'right-2.5';
  // CLI / Docker Web：侧边栏可收起，偏好写入 localStorage
  const [sidebarCollapsed, setSidebarCollapsed] = useState(initialSidebarCollapsed);
  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((v) => {
      const next = !v;
      // 手机上的开合不写入偏好，避免回到宽屏时侧栏被一起收起
      if (cliMode && !isWebNarrow()) {
        try { localStorage.setItem(SIDEBAR_COLLAPSED_KEY, next ? '1' : '0'); } catch {}
      }
      return next;
    });
  }, [cliMode]);
  useDeviceReporter(user);

  const location = useLocation();
  const isLegacyCircles = location.pathname === '/circles' || location.pathname === '/circles/browse';
  // 新建例程表单会清掉 location.state，离开 /loops 前继续挂着这一页
  const loopCreateHold = useRef(false);
  if (location.state?.createLoop) loopCreateHold.current = true;
  if (location.pathname !== '/loops') loopCreateHold.current = false;
  const keepAliveMatch = useMemo(
    () => findRouteConfig(KEEP_ALIVE_ROUTE_CONFIGS, location.pathname),
    [location.pathname],
  );
  const onNativeHome = native && location.pathname === '/home';
  const nativeInner = native && authed && !onNativeHome && location.pathname !== '/login';
  const swipe = useEdgeSwipeBack(nativeInner ? '/home' : null);
  const pageRef = useRef(null);
  usePushAnimation(pageRef, native ? (nativeInner ? 2 : 1) : 1);
  // 网页版：切页面时把路径写回地址栏（不新增历史记录），能刷新、能复制链接
  useEffect(() => {
    if (isElectron()) return;
    try {
      if (window.location.pathname !== location.pathname) {
        window.history.replaceState(window.history.state, '', location.pathname + window.location.search + window.location.hash);
      }
    } catch { /* 地址栏不同步不影响使用 */ }
  }, [location.pathname]);

  // iOS App 没有游乐场：页面里「试一下 / 游乐场」改成到「智能体」栏打开那个智能体的对话，工作台留在原页
  useEffect(() => {
    if (!native || location.pathname !== '/debug') return;
    const st = location.state || {};
    const id = st.agentId || (st.hubRoute ? `route:${st.hubRoute}` : '');
    window.dispatchEvent(new CustomEvent('tb:open-agent', { detail: { id } }));
    navigate(-1);
  }, [native, location.pathname]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!isElectron() || !window.electronAPI?.app?.onNavigate) return;
    return window.electronAPI.app.onNavigate((path) => navigate(path));
  }, [navigate]);

  // 旋转屏幕或拉窗口时同步；进入窄屏先收起抽屉
  useEffect(() => {
    if (!cliMode) return undefined;
    const mq = window.matchMedia(WEB_NARROW_MQ);
    const sync = () => {
      const narrow = mq.matches;
      setIsNarrow(narrow);
      // 进窄屏先收起抽屉；回到宽屏恢复上次偏好
      setSidebarCollapsed(narrow ? true : readSidebarCollapsed());
    };
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, [cliMode]);

  // 选完菜单就收回抽屉，把画面留给当前页
  useEffect(() => {
    if (cliMode && isNarrow) setSidebarCollapsed(true);
  }, [location.pathname, cliMode, isNarrow]);

  // 公开页 /network?circle=ID → 登录后进入圈子主页（MemoryRouter 需手动跳转）
  useEffect(() => {
    if (!user) return;
    try {
      const sp = new URLSearchParams(window.location.search);
      const cid = (sp.get('circle') || '').trim();
      if (!/^\d+$/.test(cid)) return;
      navigate(`/circles/${cid}`);
      sp.delete('circle');
      const q = sp.toString();
      const next = window.location.pathname + (q ? `?${q}` : '') + window.location.hash;
      window.history.replaceState({}, '', next);
    } catch { /* ignore */ }
  }, [user, navigate]);

  if (loading) {
    return (
      <div className={`tb-app-shell flex h-full items-center justify-center text-zinc-500 dark:text-zinc-400${cliMode ? ' tb-app-shell--web' : ''}`}>
        {t('common.loading')}
      </div>
    );
  }

  return (
    <div className={`tb-app-shell flex h-full text-zinc-700 dark:text-zinc-200${cliMode ? ' tb-app-shell--web' : ''}`}>
      {isElectron() && !authed && (
        <div className={`electron-drag fixed top-0 left-0 ${dragRight} h-11 z-50`} aria-hidden />
      )}
      {isElectron() && authed && !sidebarCollapsed && (
        <div className={`electron-drag fixed top-0 left-40 ${dragRight} h-9 z-40`} aria-hidden />
      )}
      {!native && cliMode && isNarrow && authed && !sidebarCollapsed && (
        <button
          type="button"
          aria-label={t('sidebar.collapse')}
          className="tb-sidebar-backdrop fixed inset-0 z-50 bg-zinc-950/40"
          onClick={toggleSidebar}
        />
      )}
      {!native && authed && !sidebarCollapsed && (
        <Sidebar onToggleCollapse={cliMode ? toggleSidebar : undefined} />
      )}
      <main className="tb-app-main relative flex flex-col flex-1 min-h-0 min-w-0 overflow-hidden">
        {!native && authed && cliMode && sidebarCollapsed && isNarrow && (
          <div className="tb-mobile-nav shrink-0 flex items-center gap-2 h-11 px-2 border-b border-zinc-900/5 dark:border-white/10">
            <button
              type="button"
              onClick={toggleSidebar}
              title={t('sidebar.expand')}
              aria-label={t('sidebar.expand')}
              className="tb-press flex items-center justify-center w-9 h-9 rounded-xl text-zinc-600 dark:text-zinc-300 hover:bg-white/70 dark:hover:bg-white/10"
            >
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className="w-5 h-5">
                <path d="M4 6h16M4 12h16M4 18h16" />
              </svg>
            </button>
            <span className="text-[13px] font-semibold tracking-tight text-zinc-900 dark:text-zinc-100 truncate">Token Bank</span>
          </div>
        )}
        {!native && authed && cliMode && sidebarCollapsed && !isNarrow && (
          <button
            type="button"
            onClick={toggleSidebar}
            title={t('sidebar.expand')}
            aria-label={t('sidebar.expand')}
            className="tb-press tb-material fixed top-4 left-4 z-50 flex items-center justify-center w-10 h-10 rounded-2xl border border-zinc-900/10 dark:border-white/10 text-zinc-600 dark:text-zinc-300 shadow-sm hover:bg-white dark:hover:bg-zinc-800"
          >
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className="w-5 h-5">
              <path d="M4 6h16M4 12h16M4 18h16" />
            </svg>
          </button>
        )}
        {nativeInner && (
          <WorkPageBar title={workPageTitle(t, location.pathname)} onBack={() => navigate('/home', { replace: true })} />
        )}
        <div ref={pageRef} className="relative flex-1 min-h-0 min-w-0 overflow-y-auto" {...swipe.handlers} style={nativeInner ? swipe.style : undefined}>
        {!workspaceEnabled && onNativeHome && authed && <WorkHome />}
        {/* 缓存层始终挂载，切换菜单 / 登录页时仅 hidden，保留 Debug 等页面 state */}
        {authed && (
          <KeepAliveRoutes configs={KEEP_ALIVE_ROUTE_CONFIGS} user={user} guest={cliMode ? false : guest} />
        )}

        {location.pathname === '/' && (
          <Navigate to={authed ? HOME : '/login'} replace />
        )}
        {cliMode && !user && location.pathname !== '/login' && location.pathname !== '/' && location.pathname !== '/backend' && (
          // 记住原来要去的页面：登录状态确认后回到那里，而不是首页
          <Navigate to="/login" replace state={{ from: location.pathname }} />
        )}
        {location.pathname === '/login' && (
          <div className="relative z-10 min-h-full">
            <Login />
            {/* iOS App：登录前也能改后端地址或断开 */}
            {isNativeApp() && (
              <div className="pb-8 text-center">
                <button type="button" onClick={() => navigate('/backend')} className="text-[13px] text-blue-600 dark:text-blue-400">
                  {t('mobile.me.backend')}
                </button>
              </div>
            )}
          </div>
        )}
        {isNativeApp() && location.pathname === '/backend' && (
          <div className="relative z-10 min-h-full">
            <BackendSettings underBar={nativeInner} onBack={() => navigate(authed ? HOME : '/login', { replace: true })} />
          </div>
        )}
        {/* 旧「接入」菜单已撤，书签转到工作台 */}
        {workspaceEnabled && location.pathname === '/access' && (
          <Navigate to="/home" replace />
        )}
        {/* 圈子已并入「交易」：旧入口统一转到交易 → 圈子 */}
        {isLegacyCircles && (
          <Navigate
            to="/contribute"
            replace
            state={{ ...(location.state || {}), tradeTab: 'circles', circlesView: location.pathname === '/circles/browse' ? 'discover' : 'mine' }}
          />
        )}
        {!native && authed && location.pathname === '/loops' && !(workspaceEnabled && (location.state?.createLoop || loopCreateHold.current)) && (
          <Navigate
            to={workspaceEnabled
              ? (location.state?.openLoop ? '/loops/' + encodeURIComponent(location.state.openLoop) : '/home')
              : '/gateway'}
            replace
            state={workspaceEnabled ? null : { ...location.state, gatewayTab: 'loops' }}
          />
        )}
        {/* 工作台开启后，从智能体页新建例程仍走旧表单，保存后再进详情页 */}
        {workspaceEnabled && !native && authed && location.pathname === '/loops' && (location.state?.createLoop || loopCreateHold.current) && (
          <div className="h-full min-h-0"><Loops /></div>
        )}
        {!keepAliveMatch && location.pathname !== '/loops' && !isLegacyCircles && location.pathname !== '/login' && location.pathname !== '/' && !(native && (location.pathname === '/backend' || location.pathname === '/home' || location.pathname === '/debug')) && (
          <Navigate to={authed ? HOME : '/login'} replace />
        )}
        </div>
      </main>
      <UpdateNotification />
      <ResourceHitToast />
    </div>
  );
}

/** 网页版（Docker）：按地址栏的路径进入，刷新或直接打开 /providers 不再跳回网关。桌面版没有地址栏，照旧从首页进 */
function initialEntry() {
  try {
    if (isElectron()) return '/';
    if (isNativeApp()) return '/home';
    const path = window.location.pathname || '/';
    return path === '/loops' || findRouteConfig(KEEP_ALIVE_ROUTE_CONFIGS, path) || path === '/login' || path === '/network' ? path : '/';
  } catch { return '/'; }
}

export default function App() {
  return (
    <MemoryRouter initialEntries={[initialEntry()]}>
      <ThemeProvider>
        <LangProvider>
          <CurrencyProvider>
            <AuthProvider>
              <UpdaterProvider>
                <Layout />
              </UpdaterProvider>
            </AuthProvider>
          </CurrencyProvider>
        </LangProvider>
      </ThemeProvider>
    </MemoryRouter>
  );
}
