// iOS App 的工作台：不用 Docker 网页版的左侧抽屉。
// 首页是分组列表（网关状态 + 模型 / 资产 / 交易 / 盘点 / 智能管家），点进去全屏，顶上一条返回栏。
// 游乐场不在这里：对话统一走「智能体」栏。
import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useLang } from '../store/lang';
import { useDisplayPolling } from '../hooks/usePageActivity';
import { getGateway } from '../api/adapter';
import { getBackendUrl } from '../platform/native';
import { useMeshDevices, deviceLabel } from '../api/meshDevices';

export const WORK_PAGES = [
  { to: '/gateway', labelKey: 'nav.gateway', descKey: 'mobile.work.desc.gateway', color: 'bg-blue-500', glyph: 'M4 6h16M4 12h16M4 18h10' },
  { to: '/loops', labelKey: 'loops.title', descKey: 'loops.intro', color: 'bg-cyan-600', glyph: 'M20 7h-9a6 6 0 1 0 5.5 8.5M20 7l-4-4m4 4-4 4' },
  { to: '/providers', labelKey: 'nav.providers', descKey: 'mobile.work.desc.providers', color: 'bg-violet-500', glyph: 'M12 3 3 8l9 5 9-5-9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5' },
  { to: '/resources', labelKey: 'nav.resources', descKey: 'mobile.work.desc.resources', color: 'bg-amber-500', glyph: 'M6 3h9l3 3v15H6zM9 11h6M9 15h6' },
  { to: '/contribute', labelKey: 'nav.contribute', descKey: 'mobile.work.desc.contribute', color: 'bg-green-500', glyph: 'M12 3v18M16.5 6H10a3.5 3.5 0 0 0 0 7h4a3.5 3.5 0 0 1 0 7H7' },
  { to: '/dashboard', labelKey: 'nav.dashboard', descKey: 'mobile.work.desc.dashboard', color: 'bg-rose-500', glyph: 'M5 20V12M12 20V5M19 20v-9' },
  { to: '/guardian', labelKey: 'guardian.title', descKey: 'mobile.work.desc.guardian', color: 'bg-indigo-500', glyph: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z' },
];

/** 当前页在工作台里叫什么：返回栏的标题 */
export function workPageTitle(t, pathname) {
  if (pathname.startsWith('/circles/')) return t('nav.contribute');
  const hit = WORK_PAGES.find((p) => pathname === p.to || pathname.startsWith(`${p.to}/`));
  if (hit) return t(hit.labelKey);
  if (pathname === '/backend') return t('mobile.me.backend');
  return '';
}

function GatewayCard() {
  const { t } = useLang();
  const navigate = useNavigate();
  const [status, setStatus] = useState(null);
  const [error, setError] = useState('');
  const [updated, setUpdated] = useState(null);
  const load = async () => {
    try {
      const s = await getGateway().status();
      if (!s || typeof s.running !== 'boolean') throw new Error(t('reliability.statusUnknown'));
      setStatus(s); setError(''); setUpdated(Date.now());
    } catch (e) { setError(e.message || t('reliability.statusUnknown')); }
  };
  useDisplayPolling(load, 15000);
  const running = !!status?.running;
  return (
    <button type="button" onClick={() => navigate('/gateway')}
      className="tb-press w-full text-left rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 p-4 flex items-center gap-3">
      <span className={`w-3 h-3 rounded-full shrink-0 ${error ? 'bg-amber-500' : status == null ? 'bg-zinc-300 animate-pulse' : running ? 'bg-green-500' : 'bg-zinc-400'}`} aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="text-[16px] font-semibold text-zinc-900 dark:text-zinc-100">
          {error ? t('reliability.statusUnknown') : status == null ? t('common.loading') : running ? t('mobile.work.gatewayOn') : t('mobile.work.gatewayOff')}
        </div>
        {error ? <div className="text-[13px] text-amber-700 dark:text-amber-300">{error}{updated ? ` · ${t('reliability.lastUpdated')} ${new Date(updated).toLocaleTimeString()}` : ''}</div> : null}
        {status?.port ? <div className="text-[13px] text-zinc-500 dark:text-zinc-400">{t('mobile.work.port', { port: status.port })}</div> : null}
      </div>
      <span className="text-zinc-300 dark:text-zinc-600 text-[20px]" aria-hidden>›</span>
    </button>
  );
}

/** 现在连的是哪台后端，右边「切换」进地址页换一台 */
function BackendCard() {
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

export default function WorkHome() {
  const { t } = useLang();
  const navigate = useNavigate();
  return (
    <div className="tb-ios-screen h-full overflow-y-auto px-4 pb-6 flex flex-col gap-3">
      <h1 className="text-[32px] leading-tight font-bold tracking-tight text-zinc-900 dark:text-zinc-100">{t('mobile.tab.work')}</h1>
      <GatewayCard />
      <div className="rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 overflow-hidden">
        {WORK_PAGES.map((p, i) => (
          <button key={p.to} type="button" onClick={() => navigate(p.to)}
            className={`tb-press w-full text-left flex items-center gap-3 pl-3 ${i ? '' : ''}`}>
            <span className={`w-8 h-8 rounded-lg ${p.color} text-white flex items-center justify-center shrink-0`} aria-hidden>
              <svg viewBox="0 0 24 24" className="w-[18px] h-[18px]" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={p.glyph} /></svg>
            </span>
            <div className={`min-w-0 flex-1 flex items-center gap-2 py-3 pr-3 ${i ? 'border-t border-zinc-900/5 dark:border-white/10' : ''}`}>
              <div className="min-w-0 flex-1">
                <div className="text-[16px] text-zinc-900 dark:text-zinc-100">{t(p.labelKey)}</div>
                <div className="text-[12px] text-zinc-500 dark:text-zinc-400 truncate">{t(p.descKey)}</div>
              </div>
              <span className="text-zinc-300 dark:text-zinc-600 text-[20px]" aria-hidden>›</span>
            </div>
          </button>
        ))}
      </div>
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
