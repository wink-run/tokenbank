// iOS App 的工作台：不用 Docker 网页版的左侧抽屉。
// 首页是分组列表（智能体 / 模型 / 资产 / 交易 / 盘点 / 智能管家），点进去全屏，顶上一条返回栏。
// 游乐场不在这里：对话统一走「智能体」栏。
import React, { useEffect, useRef, useState } from 'react';
import { useDisplayPolling, usePageActive } from '../hooks/usePageActivity';
import { loopApi } from '../api/loops';
import { fetchLocalGatewayModelsJsonOnly } from '../api/gatewayModels';
import { agentStatus, loopStatus, modelCount } from './workStatus.mjs';
import FailedTasks from './FailedTasks';
import { useNavigate } from 'react-router-dom';
import { useLang } from '../store/lang';
import { getBackendUrl } from '../platform/native';
import { useMeshDevices, deviceLabel } from '../api/meshDevices';

export const WORK_PAGES = [
  { to: '/gateway', labelKey: 'nav.gateway', descKey: 'mobile.work.desc.gateway', color: 'bg-blue-500', glyph: 'M4 6h16M4 12h16M4 18h10' },
  { to: '/resources', labelKey: 'nav.resources', descKey: 'mobile.work.desc.resources', color: 'bg-amber-500', glyph: 'M6 3h9l3 3v15H6zM9 11h6M9 15h6' },
  { to: '/providers', labelKey: 'nav.providers', descKey: 'mobile.work.desc.providers', color: 'bg-violet-500', glyph: 'M12 3 3 8l9 5 9-5-9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5' },
  { to: '/dashboard', labelKey: 'nav.dashboard', descKey: 'mobile.work.desc.dashboard', color: 'bg-rose-500', glyph: 'M5 20V12M12 20V5M19 20v-9' },
  { to: '/contribute', labelKey: 'nav.contribute', descKey: 'mobile.work.desc.contribute', color: 'bg-green-500', glyph: 'M12 3v18M16.5 6H10a3.5 3.5 0 0 0 0 7h4a3.5 3.5 0 0 1 0 7H7' },
  { to: '/guardian', labelKey: 'guardian.title', descKey: 'mobile.work.desc.guardian', color: 'bg-indigo-500', glyph: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z' },
];

// 新版工作台优先展示管家，旧版列表顺序不变。
const shortcuts = [...WORK_PAGES].sort((a, b) => Number(b.to === '/guardian') - Number(a.to === '/guardian'));

/** 当前页在工作台里叫什么：返回栏的标题 */
export function workPageTitle(t, pathname) {
  if (pathname === '/account') return t('settings.title');
  if (pathname.startsWith('/circles/')) return t('nav.contribute');
  if (pathname === '/groups' || pathname.startsWith('/groups/') || pathname.startsWith('/loops/')) return t('board.home');
  const hit = WORK_PAGES.find((p) => pathname === p.to || pathname.startsWith(`${p.to}/`));
  if (hit) return t(hit.labelKey);
  if (pathname === '/config') return t('settings.title');
  if (pathname === '/backend') return t('mobile.me.backend');
  return '';
}

function BackendCard({compact = false}) {
  const { t } = useLang();
  const navigate = useNavigate();
  const mesh = useMeshDevices({ intervalMs: 30000 });
  const url = getBackendUrl();
  let host = url;
  try { host = new URL(url).host; } catch { /* 原样显示 */ }
  // 设备名：后端自己在设备网络里的名字；没开设备网络时用从「我的设备」连过来时记下的
  let name = mesh.self ? deviceLabel(mesh.self) : '';
  if (!name) {
    try {
      const saved = JSON.parse(localStorage.getItem('tb.backendDevice') || 'null');
      if (saved?.url && saved.url === url) name = String(saved.name || '');
    } catch { /* 没记 */ }
  }
  if (compact) return (
    <button type="button" className="min-w-0 truncate text-left min-h-10 text-zinc-500"
      onClick={()=>navigate('/backend')}>{name || host || t('board.device')} · {t('mobile.work.switch')} ›</button>
  );
  return (
    <div className="rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 p-4 flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <div className="text-[13px] text-zinc-500 dark:text-zinc-400">{t('mobile.work.backend')}</div>
        {name && host ? (
          <>
            <div className="text-[15px] font-medium text-zinc-900 dark:text-zinc-100 truncate">{name}</div>
            <div className="text-[13px] text-zinc-500 dark:text-zinc-400 truncate">{host}</div>
          </>
        ) : (
          <div className="text-[15px] text-zinc-900 dark:text-zinc-100 truncate">{host || t('mobile.me.backendNone')}</div>
        )}
      </div>
      <button type="button" onClick={() => navigate('/backend')}
        className="tb-press shrink-0 rounded-full bg-zinc-100 dark:bg-zinc-800 px-4 py-1.5 text-[15px] font-semibold text-blue-600 dark:text-blue-400">
        {t('mobile.work.switch')}
      </button>
    </div>
  );
}

function useWorkStatus(compact) {
  const [status, setStatus] = useState({});
  const version = useRef(0);
  useEffect(() => () => { version.current++; }, []);
  useDisplayPolling(async () => {
    const current = ++version.current;
    async function refresh(key, fetchData, summarize) {
      let value = null;
      let timer;
      try {
        const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), 12000); });
        value = summarize(await Promise.race([fetchData(), timeout]));
      } catch { /* offline or older gateway */ }
      finally { clearTimeout(timer); }
      if (version.current === current) setStatus(prev => ({ ...prev, [key]: value }));
    }
    await Promise.all([
      refresh('agents', () => window.electronAPI?.agent?.taskStats(), agentStatus),
      !compact && refresh('loops', () => loopApi('list'), loopStatus),
      !compact && refresh('models', fetchLocalGatewayModelsJsonOnly, modelCount),
    ]);
  }, 30000);
  return status;
}

export default function WorkHome({compact = false}) {
  const { agents, loops, models } = useWorkStatus(compact);
  const active = usePageActive();
  const [failures, setFailures] = useState(false);
  useEffect(() => { if (!active) setFailures(false); }, [active]);
  const { t } = useLang();
  const navigate = useNavigate();
  if (compact) return <section className="mb-4">
    <nav aria-label={t('nav.main')} className="grid grid-cols-3 min-[520px]:grid-cols-6 gap-1">
      {shortcuts.map(p=>
        <button type="button" key={p.to} className="tb-press min-w-0 min-h-[44px] flex items-center justify-center gap-1.5 py-1.5 min-[520px]:flex-col rounded-xl bg-zinc-100 dark:bg-zinc-900" onClick={()=>navigate(p.to)}>
          <span className={`shrink-0 flex w-8 h-8 items-center justify-center rounded-xl text-white ${p.color}`} aria-hidden>
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={p.glyph}/></svg>
          </span>
          <span className="text-[12px] break-words">{t(p.labelKey)}</span>
        </button>)}
    </nav>
    <div className="flex items-center gap-3 text-xs">
      <BackendCard compact />
      <button type="button" className="tb-press ml-auto shrink-0 min-h-[44px] text-blue-600 dark:text-blue-400"
        onClick={() => navigate('/account', { state: { focus: 'devices' } })}>{t('dashboard.manageDevices')} ›</button>
      {agents?.failed>0 && <button className="min-h-10 text-red-600" onClick={()=>setFailures(true)}>{t('mobile.work.failed',{n:agents.failed})}</button>}
    </div>
    {active && failures && <FailedTasks onClose={()=>setFailures(false)} />}
  </section>;
  const badges = {
    '/gateway': agents && t('mobile.work.running', { n: agents.running }),
    '/providers': models != null && t('mobile.work.available', { n: models }),
  };
  return (
    <div className="tb-ios-screen h-full overflow-y-auto px-4 pb-6 flex flex-col gap-3 [&>*]:shrink-0">
      <h1 className="text-[32px] leading-tight font-bold tracking-tight text-zinc-900 dark:text-zinc-100">{t('mobile.tab.work')}</h1>
      <div className="rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 overflow-hidden">
        {WORK_PAGES.map((p, i) => (
          <div key={p.labelKey} className={`flex items-center pr-3 ${i ? 'border-t border-zinc-900/5 dark:border-white/10' : ''}`}>
            <button type="button" onClick={() => navigate(p.to, { state: p.to === '/loops' ? loops?.state : p.state })}
              className="tb-press flex-1 min-w-0 text-left flex items-center gap-2 pl-3">
              <span className={`w-8 h-8 rounded-lg ${p.color} text-white flex items-center justify-center shrink-0`} aria-hidden>
                <svg viewBox="0 0 24 24" className="w-[18px] h-[18px]" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={p.glyph} /></svg>
              </span>
              <div className="min-w-0 flex-1 grid grid-cols-[minmax(0,1fr)_auto_auto] gap-x-1 items-center py-3">
                <div className="min-w-0">
                  <div className="text-[16px] leading-tight break-words text-zinc-900 dark:text-zinc-100">{t(p.labelKey)}</div>
                  <div className="text-[12px] text-zinc-500 dark:text-zinc-400 truncate">{t(p.descKey)}</div>
                </div>
                {badges[p.to] && <span className={`row-start-1 col-start-2 text-xs tabular-nums ${p.to === '/loops' && loops?.attention ? 'text-amber-700 dark:text-amber-400 font-medium' : 'text-zinc-500 dark:text-zinc-400'}`}>{badges[p.to]}</span>}
                {!(p.to === '/gateway' && agents?.failed > 0) && <span className="col-start-3 row-start-1 text-zinc-300 dark:text-zinc-600 text-[20px]" aria-hidden>›</span>}
              </div>
            </button>
            {p.to === '/gateway' && agents?.failed > 0 && (
              <button type="button" onClick={() => setFailures(true)}
                className="ml-1 min-h-11 max-w-[34%] px-1 text-xs font-medium text-red-600 dark:text-red-400">
                {t('mobile.work.failed', { n: agents.failed })}
              </button>
            )}
          </div>
        ))}
      </div>
      {active && failures && <FailedTasks onClose={() => setFailures(false)} />}
      <BackendCard />
    </div>
  );
}

/** 工作台内页顶上的返回栏：‹ 工作台 / 页面名 */
export function WorkPageBar({ title, onBack }) {
  const { t } = useLang();
  return (
    <div className="shrink-0 border-b border-zinc-900/5 dark:border-white/10 bg-zinc-100/85 dark:bg-zinc-950/85 backdrop-blur">
      <div className="relative flex items-center h-11 px-2">
        <button type="button" onClick={onBack} className="relative z-10 text-[17px] text-blue-600 dark:text-blue-400 px-2 py-1">‹ {t('mobile.tab.work')}</button>
        <div className="absolute inset-x-24 text-center text-[16px] font-semibold text-zinc-900 dark:text-zinc-100 truncate">{title}</div>
      </div>
    </div>
  );
}
