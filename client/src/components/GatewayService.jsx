import React, { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useDisplayPolling } from '../hooks/usePageActivity';
import { useLang } from '../store/lang';
import { getGateway, getLocalConfig } from '../api/adapter';
import { resolveLocalGatewayBase } from '../api/gatewayModels';

import { useAuth } from '../store/index';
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
          <GatewayControls gateway={gateway} />
          {user && <DevicesSection key={user.id} focus={focus} />}
          {extra}
        </div>
      )}
    </>
  );
}

function GatewayControls({ gateway }) {
  const { t } = useLang();
  const { status, refresh, error } = gateway;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [gatewayKey, setGatewayKey] = useState('');
  const [copied, setCopied] = useState(false);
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
  // 所有智能体共用这一把网关 Key，打开面板时读出来
  useEffect(() => {
    let live = true;
    Promise.resolve(getLocalConfig().get()).then(cfg => {
      if (live) setGatewayKey(String(cfg?.agent_api_key || ''));
    }).catch(() => {});
    return () => { live = false; };
  }, []);
  async function copyGatewayKey() {
    try {
      await navigator.clipboard.writeText(gatewayKey);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setFailure(t('service.copyFailed'));
    }
  }
  // 重置后旧 Key 立刻失效，界面换成新 Key
  async function resetGatewayKey() {
    if (busy || !window.confirm(t('gw2.api.regenConfirm'))) return;
    setBusy(true);
    setFailure('');
    try {
      const r = await getLocalConfig().regenAgentKey();
      if (r?.ok && r.api_key) setGatewayKey(String(r.api_key));
      else setFailure(r?.error || t('service.gatewayKeyResetFailed'));
    } catch (e) {
      setFailure(e.message || t('service.gatewayKeyResetFailed'));
    } finally {
      setBusy(false);
    }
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
      <div className="space-y-2">
        <p className="m-0 text-xs font-medium text-zinc-700 dark:text-zinc-200">{t('gw2.agentKey')}</p>
        <p className="m-0 text-xs text-zinc-500">{t('service.gatewayKeyHint')}</p>
        <div className="flex items-center gap-2 min-w-0 text-xs">
          <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-600 dark:text-zinc-300" title={gatewayKey}>{gatewayKey || '…'}</code>
          {gatewayKey && <button type="button" className={button} onClick={copyGatewayKey}>
            {copied ? t('gateway.common.copied') : t('gateway.common.copy')}
          </button>}
          {gatewayKey && <button type="button" className={button} disabled={busy} onClick={resetGatewayKey}>
            {t('gateway.common.reset')}
          </button>}
        </div>
      </div>
    </div>
  );
}
