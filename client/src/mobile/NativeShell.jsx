import { usePurchaseSync } from '../api/pro';
// iOS App 外壳：底部固定「智能体 / 工作台 / 我的」三栏，配没配后端都一样。
// 智能体和我的是市场模式的页面；工作台连了后端是完整版，没连就在这一栏引导绑定后端。
// 各栏只挂载一次，切换时隐藏不卸载，正在跑的对话和填了一半的内容不丢。
import React, { Suspense, lazy, useEffect, useState } from 'react';
import { LangProvider, useLang } from '../store/lang';
import TabBarView, { TAB_ICONS } from './TabBarView';
import BackendSettings, { recoverBackend, useAccountToken } from './BackendSettings';
import { getBackendUrl, probeBackend, reloadApp } from '../platform/native';
import { PageActivity } from '../hooks/usePageActivity';
import { initAppLinks } from './appLinks';

const MarketApp = lazy(() => import('./MarketApp'));

function Bar({ tab, onSelect }) {
  const { t } = useLang();
  return (
    <TabBarView
      tabs={[
        { key: 'agents', label: t('mobile.tab.agents'), icon: TAB_ICONS.agents },
        { key: 'work', label: t('mobile.tab.work'), icon: TAB_ICONS.work },
        { key: 'me', label: t('mobile.tab.me'), icon: TAB_ICONS.me },
      ]}
      active={tab}
      onSelect={onSelect}
    />
  );
}

/** 没登录时的工作台：说清工作台是什么，一个按钮去登录 */
function SignedOutWork() {
  const { t } = useLang();
  return (
    <div className="tb-ios-root h-full overflow-y-auto bg-zinc-100 dark:bg-zinc-950">
      <div className="tb-ios-screen px-6 min-h-full flex flex-col items-center justify-center text-center pb-16">
        <div className="w-16 h-16 rounded-[20px] bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 shadow-sm flex items-center justify-center">
          <svg viewBox="0 0 24 24" className="w-8 h-8 text-zinc-800 dark:text-zinc-100" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d={TAB_ICONS.work} />
          </svg>
        </div>
        <h2 className="mt-5 text-[22px] font-bold tracking-tight text-zinc-900 dark:text-zinc-100">{t('mobile.work.signedOutTitle')}</h2>
        <p className="mt-2 max-w-[300px] text-[15px] leading-[22px] text-zinc-500 dark:text-zinc-400">{t('mobile.work.signedOutDesc')}</p>
        <button type="button" onClick={() => window.dispatchEvent(new Event('tb:open-login'))}
          className="tb-press mt-7 w-full max-w-[300px] h-12 rounded-2xl bg-zinc-900 dark:bg-white text-[16px] font-semibold text-white dark:text-zinc-900">
          {t('mobile.work.signIn')}
        </button>
      </div>
    </div>
  );
}

/** 没连后端时的工作台：登录了就列账号下的设备，点一下即连 */
function WorkGuide() {
  const { t } = useLang();
  const token = useAccountToken();
  if (!token) return <SignedOutWork />;
  return (
    <div className="tb-ios-root h-full overflow-y-auto bg-zinc-100 dark:bg-zinc-950">
      <div className="tb-ios-screen px-4 pt-2 flex flex-col gap-2">
        <h1 className="text-[28px] font-bold tracking-tight text-zinc-900 dark:text-zinc-100">{t('mobile.tab.work')}</h1>
        <div className="rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 p-3">
          <div className="text-[15px] font-semibold text-zinc-900 dark:text-zinc-100">{t('mobile.work.guideTitle')}</div>
          <div className="mt-1 text-[13px] text-zinc-500 dark:text-zinc-400">{t('mobile.work.guideDesc')}</div>
        </div>
      </div>
      <BackendSettings embedded />
    </div>
  );
}

/** 刚在工作台绑定完后端的那次重载停在工作台，其余从「智能体」开始 */
function startTab() {
  try {
    const v = sessionStorage.getItem('tb.startTab');
    sessionStorage.removeItem('tb.startTab');
    if (v === 'work') return 'work';
  } catch { /* 用默认 */ }
  return 'agents';
}

/** 键盘弹出时：WebView 自己缩小（resize: native），底部栏先藏起来，免得顶在键盘上面被误点 */
function useKeyboardOpen() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let subs = [];
    let alive = true;
    import('@capacitor/keyboard').then(({ Keyboard }) => {
      if (!alive) return;
      Promise.all([
        Keyboard.addListener('keyboardWillShow', () => { setOpen(true); document.documentElement.classList.add('tb-kb-open'); }),
        Keyboard.addListener('keyboardWillHide', () => { setOpen(false); document.documentElement.classList.remove('tb-kb-open'); }),
      ]).then((h) => { if (alive) subs = h; else h.forEach((x) => x.remove()); });
    }).catch(() => { /* 网页里没有这个插件 */ });
    return () => { alive = false; subs.forEach((x) => x.remove()); };
  }, []);
  return open;
}

/** 绑了后端却连不上：顶部一条提示，可以重试或去改地址。启动时和回到前台时各测一次 */
function BackendBanner({ onEdit }) {
  const { t } = useLang();
  const [down, setDown] = useState(false);
  const [checking, setChecking] = useState(false);
  const check = async (reloadIfBack) => {
    setChecking(true);
    const r = await probeBackend(getBackendUrl(), { timeoutMs: 6000 });
    if (await recoverBackend(r).catch(() => false)) return;
    setChecking(false);
    // 启动时没连上，bridge 没装好：连上了就整页重载，把资产和智能体接口接回来
    if (r.ok && reloadIfBack) { reloadApp(); return; }
    setDown(!r.ok);
  };
  useEffect(() => {
    check(false);
    const onVis = () => { if (document.visibilityState === 'visible') check(false); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('online', onVis);
    const timer = setInterval(onVis, 60000);
    return () => {
      clearInterval(timer);
      window.removeEventListener('online', onVis);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!down) return null;
  let host = getBackendUrl();
  try { host = new URL(host).host; } catch { /* 原样显示 */ }
  return (
    <div className="fixed z-50 top-[calc(env(safe-area-inset-top)+6px)] left-[max(0.75rem,env(safe-area-inset-left))] right-[max(0.75rem,env(safe-area-inset-right))] rounded-2xl bg-amber-50/95 dark:bg-amber-950/90 backdrop-blur border border-amber-200 dark:border-amber-800 shadow-lg px-3 py-2 flex items-center gap-2">
      <div className="flex-1 min-w-0 text-[13px] text-amber-900 dark:text-amber-100">
        <div className="font-medium">{t('mobile.backend.down')}</div>
        <div className="text-[12px] opacity-75 truncate">{host}</div>
      </div>
      <button type="button" disabled={checking} onClick={() => check(true)} className="px-2.5 py-1 rounded-full text-[13px] font-medium text-amber-900 dark:text-amber-100 bg-amber-200/70 dark:bg-amber-800/70 disabled:opacity-50">
        {checking ? '…' : t('mobile.chat.retry')}
      </button>
      <button type="button" onClick={() => { setDown(false); onEdit(); }} className="px-2.5 py-1 rounded-full text-[13px] font-medium text-amber-900 dark:text-amber-100">
        {t('mobile.backend.edit')}
      </button>
    </div>
  );
}

export default function NativeShell({ App = null }) {
  usePurchaseSync(useAccountToken());
  const [tab, setTab] = useState(startTab);
  // 智能体栏进了下一级（对话、登录、后端设置）：和系统 App 一样不显示底部栏
  const [pushed, setPushed] = useState(false);
  const keyboard = useKeyboardOpen();
  // 截图构建用：mock 服务发 tb:shot，切到底部栏。正式包没有人发这个事件。
  useEffect(() => {
    const onShot = (e) => {
      const shot = e.detail;
      if (shot === 'work') setTab('work');
      else if (shot === 'me' || shot === 'credits') setTab('me');
      else setTab('agents');
    };
    window.addEventListener('tb:shot', onShot);
    return () => window.removeEventListener('tb:shot', onShot);
  }, []);
  // 工作台里点了「试一下」：切到智能体栏，由那边打开对话
  useEffect(() => {
    const go = () => setTab('agents');
    window.addEventListener('tb:open-agent', go);
    return () => window.removeEventListener('tb:open-agent', go);
  }, []);
  // 点了分享链接唤起 App：切到智能体栏，由那边打开对话
  useEffect(() => {
    const go = () => setTab('agents');
    window.addEventListener('tb:app-link', go);
    initAppLinks();
    return () => window.removeEventListener('tb:app-link', go);
  }, []);
  // 工作台里点了「登录」：切到「我的」，由那边打开登录页
  useEffect(() => {
    const go = () => setTab('me');
    window.addEventListener('tb:open-login', go);
    return () => window.removeEventListener('tb:open-login', go);
  }, []);
  const hide = (on) => (on ? undefined : { display: 'none' });
  const hideBar = keyboard || (tab !== 'work' && pushed);
  return (
    <div className="h-full flex flex-col">
      <div className="tb-native-market flex-1 min-h-0" style={hide(tab !== 'work')}>
        <Suspense fallback={null}>
          <PageActivity.Provider value={tab !== 'work'}><MarketApp tab={tab === 'work' ? null : tab} onPushed={setPushed} /></PageActivity.Provider>
        </Suspense>
      </div>
      <div className="tb-native-work flex-1 min-h-0" style={hide(tab === 'work')}>
        <PageActivity.Provider value={tab === 'work'}>{App ? <App /> : <LangProvider><WorkGuide /></LangProvider>}</PageActivity.Provider>
      </div>
      {!hideBar && <LangProvider><Bar tab={tab} onSelect={setTab} /></LangProvider>}
      {App && (
        <LangProvider>
          <BackendBanner onEdit={() => { setTab('me'); window.dispatchEvent(new Event('tb:open-backend')); }} />
        </LangProvider>
      )}
    </div>
  );
}
