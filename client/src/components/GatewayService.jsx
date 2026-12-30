import React, { useEffect, useState } from 'react';
import { useDisplayPolling, usePageActive } from '../hooks/usePageActivity';
import { useLang } from '../store/lang';
import { getGateway, getLocalConfig } from '../api/adapter';
import { resolveLocalGatewayBase } from '../api/gatewayModels';

function GatewayPill({ label, url, running, t }) {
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
  return (
    <button type="button" title={`${label} · ${url} · ${t('gateway.common.copy')}`}
      onClick={copy}
      className={`inline-flex max-w-full break-all items-center gap-1.5 text-xs px-2.5 py-0.5 rounded-full border font-mono transition-colors ${running
        ? 'bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-400 border-green-300 dark:border-green-800/50 hover:bg-green-200/70 dark:hover:bg-green-900/50'
        : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-500 border-zinc-300 dark:border-zinc-700'}`}>
      <span aria-live="polite">{copyState ? t(copyState) : url}</span>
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
  return { status, error };
}

function ServiceState({ status, error, t }) {
  if (status?.running) {
    const label = t('mobile.work.gatewayOn');
    return <span role="img" aria-label={label} title={label} className="h-2 w-2 shrink-0 rounded-full bg-emerald-500" />;
  }
  return (
    <span title={error} className="inline-flex items-center gap-1.5 text-xs text-zinc-500 dark:text-zinc-400">
      <span className={`h-2 w-2 rounded-full ${error ? 'bg-amber-500' : 'bg-zinc-400'}`} />
      {status ? t('mobile.work.gatewayOff') : error ? t('reliability.statusUnknown') : '…'}
    </span>
  );
}

const button = 'tb-press text-xs px-2.5 py-1.5 rounded-lg border border-zinc-300/70 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-500/10 disabled:opacity-50';

export function GatewayHeader({ agent = false, compact = false }) {
  const { t } = useLang();
  const { status, error } = useGatewayStatus();
  const base = resolveLocalGatewayBase(status?.port);
  const active = usePageActive();
  const [gatewayKey, setGatewayKey] = useState('');
  const [visible, setVisible] = useState(false);
  const [feedback, setFeedback] = useState('');

  useEffect(() => {
    if (!active) {
      setGatewayKey('');
      setVisible(false);
      return;
    }
    let live = true;
    Promise.resolve(getLocalConfig().get()).then(cfg => {
      if (live) setGatewayKey(String(cfg?.agent_api_key || ''));
    }).catch(() => {});
    return () => { live = false; };
  }, [active]);
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(''), 2000);
    return () => clearTimeout(timer);
  }, [feedback]);
  async function copyKey() {
    try {
      await navigator.clipboard.writeText(gatewayKey);
      setFeedback('gateway.common.copied');
    } catch {
      setFeedback('service.copyFailed');
    }
  }
  return (
    <div className="flex items-center flex-wrap gap-x-3 gap-y-2">
      {!compact && <h1 className="tb-page-title text-xl font-semibold text-zinc-900 dark:text-zinc-100">{t(agent ? 'gateway.title' : 'providers.title')}</h1>}
      <ServiceState status={status} error={error} t={t} />
      {status && <GatewayPill label={t(agent ? 'service.agentApi' : 'service.modelApi')}
        url={agent ? base + '/agent' : base} running={status.running} t={t} />}
      <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1.5 text-xs">
        <span>API Key</span>
        <code className="break-all select-all text-zinc-500 dark:text-zinc-400">{visible && gatewayKey ? gatewayKey : '••••••••'}</code>
        <button type="button" disabled={!gatewayKey} className={button} aria-pressed={visible}
          onClick={() => setVisible(v => !v)}>{t(visible ? 'gw2.hide' : 'gw2.show')}</button>
        <button type="button" disabled={!gatewayKey} className={button} aria-live="polite"
          onClick={copyKey}>{t(feedback || 'gateway.common.copy')}</button>
      </div>
    </div>
  );
}
