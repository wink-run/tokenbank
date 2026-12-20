import React, { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useDisplayPolling } from '../hooks/usePageActivity';
import { useLang } from '../store/lang';
import { getApps, getGateway } from '../api/adapter';
import { resolveLocalGatewayBase } from '../api/gatewayModels';

import { useAuth } from '../store/index';
import ApiSkill from './ApiSkill';
import { DevicesSection } from '../pages/TokenDashboard';

function GatewayPill({ label, url, running, t, full = false }) {
  const [copyState, setCopyState] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopyState('gw2.copied');
    } catch {
      setCopyState('service.copyFailed');
    }
    setTimeout(() => setCopyState(''), 2000);
  }
  if (full) return (
    <div className="flex items-center gap-3 py-2 text-xs">
      <span className="w-20 shrink-0 text-zinc-500 dark:text-zinc-400">{label}</span>
      <code className="min-w-0 flex-1 break-all select-all text-zinc-800 dark:text-zinc-200">{url}</code>
      <button type="button" className="shrink-0 text-blue-500" onClick={copy} aria-live="polite">
        {t(copyState || 'gateway.common.copy')}
      </button>
    </div>
  );
  const short = (() => { try { const u = new URL(url); return `:${u.port || (u.protocol === 'https:' ? 443 : 80)}${u.pathname.replace(/\/$/, '')}`; } catch { return url; } })();
  return (
    <button type="button" title={`${label} · ${url} · ${t('gateway.common.copy')}`}
      onClick={copy}
      className={`inline-flex max-w-full break-all items-center gap-1.5 text-xs px-2.5 py-0.5 rounded-full border font-mono transition-colors ${running
        ? 'bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-400 border-green-300 dark:border-green-800/50 hover:bg-green-200/70 dark:hover:bg-green-900/50'
        : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-500 border-zinc-300 dark:border-zinc-700'}`}>
      <span className="font-sans">{label}</span>
      <span>{copyState ? t(copyState) : short}</span>
    </button>
  );
}

function useGatewayStatus() {
  const [status, setStatus] = useState(null);
  const [error, setError] = useState('');
  async function refresh() {
    try {
      const next = await getGateway().status();
      if (typeof next?.running !== 'boolean') throw new Error('Gateway unavailable');
      setStatus(next);
      setError('');
    } catch (e) { setStatus(null); setError(e.message); }
  }
  useDisplayPolling(refresh, 15000);
  return { status, refresh, error };
}

function ServiceState({ status, error, t }) {
  return (
    <span title={error} className="inline-flex items-center gap-1.5 text-xs text-zinc-500 dark:text-zinc-400">
      <span className={`h-2 w-2 rounded-full ${status?.running ? 'bg-emerald-500' : error ? 'bg-amber-500' : 'bg-zinc-400'}`} />
      {status ? t(status.running ? 'mobile.work.gatewayOn' : 'mobile.work.gatewayOff') : error ? t('reliability.statusUnknown') : '…'}
    </span>
  );
}

const button = 'tb-press text-xs px-2.5 py-1.5 rounded-lg border border-zinc-300/70 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-500/10 disabled:opacity-50';

export function GatewayHeader({ agent = false, extra = null }) {
  const { t } = useLang();
  const gateway = useGatewayStatus();
  const { status, error } = gateway;
  const { user } = useAuth();
  const location = useLocation();
  const [open, setOpen] = useState(false);
  const [focus, setFocus] = useState(null);
  const panel = React.useRef(null);
  React.useEffect(() => {
    if (location.pathname !== (agent ? '/gateway' : '/providers') || location.state?.focus !== 'devices') {
      setOpen(false);
      return;
    }
    setFocus({ id: location.state.deviceId, key: location.key });
    setOpen(true);
    const frame = requestAnimationFrame(() => panel.current?.scrollIntoView({ block: 'start' }));
    return () => cancelAnimationFrame(frame);
  }, [location.key, agent]);
  const base = resolveLocalGatewayBase(status?.port);
  return (
    <>
      <div className="flex items-center flex-wrap gap-x-3 gap-y-2">
        <h1 className="tb-page-title text-xl font-semibold text-zinc-900 dark:text-zinc-100">{t(agent ? 'gateway.title' : 'providers.title')}</h1>
        <ServiceState status={status} error={error} t={t} />
        {status && <GatewayPill label={t(agent ? 'service.agentApi' : 'service.modelApi')}
          url={agent ? base + '/agent' : base} running={status.running} t={t} />}
        <button type="button" className={button + ' ml-auto min-h-10 sm:min-h-8'} aria-expanded={open}
          onClick={() => { setFocus(null); setOpen(value => !value); }}>
          {t('runtime.chain')} <span aria-hidden="true">{open ? '▴' : '▾'}</span>
        </button>
      </div>
      {open && (
        <div ref={panel} className="tb-soft-card rounded-2xl scroll-mt-3">
          <GatewayControls gateway={gateway} onNavigate={() => setOpen(false)} />
          <div className="px-5 pb-3"><ApiSkill general t={t} /></div>
          {user && <DevicesSection key={user.id} focus={focus} />}
          {extra}
        </div>
      )}
    </>
  );
}

function GatewayControls({ gateway, onNavigate }) {
  const { t } = useLang();
  const navigate = useNavigate();
  const { status, refresh, error } = gateway;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [apps, setApps] = useState(null);
  const desktop = window.electronAPI?.gateway;
  async function change(action) {
    if (busy || (action === 'stop' && !window.confirm(t('service.confirmStop')))) return;
    setBusy(true);
    setFailure('');
    try {
      if (action === 'stop') await desktop.stop();
      else await getGateway().restart();
    } catch (e) { setFailure(e.message); }
    finally { await refresh(); setBusy(false); }
  }
  function openApps(apiAppId) {
    onNavigate();
    navigate('/gateway', { state: { gatewayTab: 'apps', apiAppId } });
  }
  async function toggleKeys() {
    if (apps) { setApps(null); return; }
    try {
      setFailure('');
      const result = await getApps().list();
      const rows = Array.isArray(result) ? result : result?.apps || [];
      setApps(rows.filter(a => !a.draft && a.api_key).map(({ id, name }) => ({ id, name })));
    } catch (e) { setFailure(e.message); }
  }
  const base = resolveLocalGatewayBase(status?.port);
  return (
    <div className="px-5 py-4 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-semibold">{t('settings.gateway')}</h2>
        <div className="ml-auto flex gap-2">
          {desktop?.stop && status?.running && <button type="button" className={button} disabled={busy} onClick={() => change('stop')}>{t('service.stop')}</button>}
          <button type="button" className={button} disabled={busy || (!status && !error)} onClick={() => status ? change('restart') : refresh()}>
            {busy || (!status && !error) ? '…' : t(!status ? 'reliability.retry' : status.running ? 'gateway.restart' : 'service.start')}
          </button>
        </div>
      </div>
        {status && <div className="divide-y divide-zinc-200/60 dark:divide-white/10">
          <GatewayPill full label={t('service.modelApi')} url={base} running={status.running} t={t} />
          <GatewayPill full label={t('service.agentApi')} url={base + '/agent'} running={status.running} t={t} />
        </div>}
      {(failure || error) && <p role="alert" className="text-xs text-amber-600">{failure || error}</p>}
      <button type="button" aria-expanded={!!apps} className="text-xs text-blue-500" onClick={toggleKeys}>{t('service.keys')} {apps ? '▴' : '▾'}</button>
      {apps && <div className="flex flex-wrap gap-2">
        <p className="w-full text-xs text-zinc-500">{t('service.keysHint')}</p>
        {apps.map(a => <button key={a.id} type="button" className={button}
          onClick={() => openApps(a.id)}>{a.name || a.id} ↗</button>)}
        <button type="button" className={button} onClick={() => openApps()}>{t('gw2.generic.title')} ↗</button>
      </div>}
    </div>
  );
}
