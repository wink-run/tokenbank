import React, { useState, useEffect, useRef } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../store/index';
import { useTheme } from '../store/theme';
import { getConfig, getLocalConfig } from '../api/adapter';
import { alignSyncAccountSecretsFromCloud } from '../lib/sync-account-secrets';
import { requestAccountsHeartbeat } from '../hooks/useDeviceReporter';
import { useLang } from '../store/lang';
import { useCurrency } from '../store/currency';
import { useUpdater } from '../store/updater';
import { defaultCurrencyForLang, DEFAULT_USD_CNY_RATE } from '../utils/currency';
import { SERVER_URL_PLACEHOLDER, normalizeServerBase, bootstrapServerUrl } from '../config';
import DeleteAccount from '../components/DeleteAccount';

/** 切换服务器时清除旧 token，避免跨服鉴权失败 */
function persistServerUrl(url) {
  const next = normalizeServerBase(url);
  if (!next) return '';
  const prev = normalizeServerBase(localStorage.getItem('serverUrl') || '');
  if (prev && prev !== next) localStorage.removeItem('token');
  localStorage.setItem('serverUrl', next);
  return next;
}

export default function Config({ embedded = false }) {
  const { user, logout } = useAuth();

  const [serverUrl, setServerUrl] = useState(
    () => normalizeServerBase(localStorage.getItem('serverUrl') || '')
  );

  useEffect(() => {
    bootstrapServerUrl().then((url) => { if (url) setServerUrl(url); });
  }, []);

  function handleLogout() {
    logout();
    // 留在当前页，侧栏自动切换为「未登录」
  }

  // 设置页：登录与否均可访问
  return <Settings user={user} onLogout={handleLogout} serverUrl={serverUrl} setServerUrl={setServerUrl} embedded={embedded} />;
}

// ── 允许手机连接（桌面版）─────────────────────────────────────────────────────
function RemoteAccessRow() {
  const { t } = useLang();
  const [st, setSt] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    window.electronAPI?.remoteAccess?.get?.().then(setSt).catch(() => {});
  }, []);
  if (!st) return null;
  async function toggle() {
    setBusy(true);
    try { setSt(await window.electronAPI.remoteAccess.set(!st.enabled)); }
    catch (e) { alert(e.message); }
    finally { setBusy(false); }
  }
  let note = '';
  if (st.enabled && st.error === 'port_in_use') note = t('settings.remoteAccessPortInUse', { port: st.port });
  else if (st.enabled && st.error === 'firewall') note = t('settings.remoteAccessFirewall', { port: st.port });
  else if (st.enabled && st.error) note = st.error;
  else if (st.enabled && !st.signed_in) note = t('settings.remoteAccessNeedLogin');
  return (
    <Row label={t('settings.remoteAccess')} hint={t('settings.remoteAccessHint', { port: st.port || 11431 })}>
      <div className="flex flex-col items-end gap-1">
        <Toggle enabled={!!st.enabled} disabled={busy} onChange={toggle} />
        {note && <span className="text-[11px] text-amber-600 dark:text-amber-400 max-w-[260px] text-right">{note}</span>}
        {st.running && !note && st.urls?.length > 0 && (
          <span className="text-[11px] text-zinc-500 font-mono max-w-[260px] text-right break-all">{st.urls.slice(0, 2).join('  ')}</span>
        )}
      </div>
    </Row>
  );
}

// ── Toggle helper ─────────────────────────────────────────────────────────────
function Toggle({ enabled, onChange, disabled = false }) {
  return (
    <button type="button" role="switch" aria-checked={enabled} aria-labelledby={React.useContext(RowLabel)}
      disabled={disabled} onClick={onChange}
      className={`relative block disabled:opacity-50 w-9 h-5 rounded-full cursor-pointer transition-colors shrink-0 ${enabled ? 'bg-blue-600' : 'bg-gray-600'}`}>
      <span className={`absolute left-0 top-0.5 w-4 h-4 bg-white rounded-full shadow transition-transform ${enabled ? 'translate-x-[18px]' : 'translate-x-0.5'}`} />
    </button>
  );
}

const RowLabel = React.createContext(undefined);
function Row({ label, hint, children, id }) {
  const labelId = React.useId();
  return (
    <div id={id} className="flex flex-wrap items-center justify-between gap-3 px-4 sm:px-5 py-3.5">
      <div className="flex-1 min-w-[140px]">
        <div id={labelId} className="text-sm text-zinc-800 dark:text-zinc-200">{label}</div>
        {hint && <div className="text-xs leading-relaxed text-zinc-500 dark:text-zinc-400 mt-0.5 break-words">{hint}</div>}
      </div>
      <div className="max-w-full"><RowLabel.Provider value={labelId}>{children}</RowLabel.Provider></div>
    </div>
  );
}

function Group({ title, hint, children }) {
  return (
    <section className="tb-soft-card rounded-2xl overflow-hidden">
      <div className="px-4 sm:px-5 py-3.5">
        <h3 className="text-sm font-semibold text-zinc-800 dark:text-zinc-200">{title}</h3>
        {hint && <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">{hint}</p>}
      </div>
      <div className="border-t divide-y border-zinc-200/60 divide-zinc-200/60 dark:border-white/10 dark:divide-white/10">{children}</div>
    </section>
  );
}

function SelectRow({ label, hint, value, onChange, options }) {
  return (
    <Row label={label} hint={hint}>
      <select aria-label={label} value={value} onChange={e => onChange(e.target.value)}
        className="bg-zinc-100 dark:bg-zinc-800 border border-zinc-300 dark:border-zinc-700 rounded-lg px-3 py-1.5 text-sm text-zinc-700 dark:text-zinc-300 focus:outline-none focus:border-blue-500">
        {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </Row>
  );
}

// ── Settings（登录与否均可访问）──────────────────────────────────────────────
function Settings({ user, onLogout, serverUrl, setServerUrl, embedded = false }) {
  const { theme, setTheme } = useTheme();
  const { lang, setLang, t } = useLang();
  const { currency, usdCnyRate, applySettings } = useCurrency();
  const updater = useUpdater();
  const navigate = useNavigate();
  const isDesktop = !!window.electronAPI?.updater;

  // 应用更新
  const [allowPrerelease, setAllowPrerelease] = useState(false);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateMsg, setUpdateMsg] = useState('');

  // 导出诊断日志（troubleshooting）
  const [diagBusy, setDiagBusy] = useState(false);
  const [diagMsg, setDiagMsg] = useState('');
  // 清理早于 N 天的用量和任务明细
  const [purgeDays, setPurgeDays] = useState('30');
  const [purgeBusy, setPurgeBusy] = useState(false);
  const [purgeMsg, setPurgeMsg] = useState('');
  async function handlePurge() {
    const days = Number(purgeDays);
    if (!Number.isInteger(days) || days < 1 || days > 3650 || !window.electronAPI?.localStats?.purgeOlder) return;
    if (!window.confirm(t('settings.purgeConfirm', { days }))) return;
    setPurgeBusy(true);
    setPurgeMsg('');
    try {
      const r = await window.electronAPI.localStats.purgeOlder(days);
      if (r?.ok) setPurgeMsg(t('settings.purgeDone', { usage: r.usage || 0, tasks: r.tasks || 0 }));
      else setPurgeMsg(t('settings.purgeFailed') + (r?.error ? '：' + r.error : ''));
    } catch (e) {
      setPurgeMsg(t('settings.purgeFailed') + '：' + (e?.message || e));
    } finally {
      setPurgeBusy(false);
    }
  }
  async function handleExportDiagnostics() {
    setDiagBusy(true); setDiagMsg('');
    try {
      const r = await window.electronAPI?.diagnostics?.export();
      if (r?.canceled) setDiagMsg('');
      else if (r?.ok) setDiagMsg(t('settings.diagExported', { kb: Math.max(1, Math.round((r.bytes || 0) / 1024)) }));
      else setDiagMsg(t('settings.diagFailed') + (r?.error ? '：' + r.error : ''));
    } catch (e) { setDiagMsg(t('settings.diagFailed') + '：' + (e?.message || e)); }
    finally { setDiagBusy(false); }
  }

  // 货币展示（内部仍以 USD 结算）
  const [usdCnyRateInput, setUsdCnyRateInput] = useState(String(usdCnyRate));

  // Gateway settings
  const [localOnly, setLocalOnly] = useState(null);
  const initialLocalOnly = useRef(null);
  const [reqTimeout, setReqTimeout] = useState('300');
  const [logLevel, setLogLevel] = useState('warn');

  // Compression settings（仅内置无损 JSON 压缩）
  const [compressEnabled, setCompressEnabled] = useState(false);
  // macOS：是否隐藏 Dock（默认否，设置中可开）
  const [hideDockIcon, setHideDockIcon] = useState(false);
  // 跨终端同步时是否带上 API Key / 登录凭证（默认关）
  const [syncAccountSecrets, setSyncAccountSecrets] = useState(false);
  // 保存开关期间，跳过跨端刷新。
  const syncSecretsTouched = useRef(false);
  const syncRevision = useRef(0);
  const isMac = window.electronAPI?.platform === 'darwin';

  const location = useLocation();
  const settingsRef = useRef(null);
  const [feedback, setFeedback] = useState(null);
  const [saving, setSaving] = useState(false);
  const [serverDraft, setServerDraft] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [reload, setReload] = useState(0);
  const active = location.pathname === (embedded ? '/account' : '/config');
  const canMaintain = isDesktop || window.electronAPI?.diagnostics?.export || window.electronAPI?.localStats?.purgeOlder;
  // 同步全局货币设置到表单
  useEffect(() => {
    setUsdCnyRateInput(String(usdCnyRate));
  }, [usdCnyRate]);

  // The standalone and embedded settings pages are kept alive separately.
  useEffect(() => {
    if (!active) return;
    const revision = syncRevision.current;
    let cancelled = false;
    getConfig().read().then(cfg => {
      if (cancelled) return;
      setLoadError('');
      if (!cfg) return;
      setReqTimeout(String(Number(cfg.req_timeout) > 0 ? Math.max(180, Number(cfg.req_timeout)) : 300));
      if (cfg.log_level) setLogLevel(cfg.log_level);
      if (cfg.compress) setCompressEnabled(!!cfg.compress.enabled);
      // 默认 false：未设置时不隐藏 Dock
      setHideDockIcon(!!cfg.hide_dock_icon);
      if (!syncSecretsTouched.current && revision === syncRevision.current) setSyncAccountSecrets(!!cfg.sync_account_secrets);
    }).catch(e => { if (!cancelled) setLoadError(e.message); });
    window.electronAPI?.gateway?.localOnly?.().then(value => {
      if (!cancelled) { initialLocalOnly.current ??= value; setLocalOnly(value); }
    }).catch(() => {});
    window.electronAPI?.updater?.getSettings?.().then(s => {
      if (s?.allowPrerelease != null) setAllowPrerelease(!!s.allowPrerelease);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [reload, active]);

  useEffect(() => {
    if (!active) return;
    const focus = location.state?.focus;
    if (focus === 'settings') {
      if (!embedded) settingsRef.current?.scrollIntoView({ block: 'start' });
    }
    if (focus === 'sync-secrets') {
      const frame = requestAnimationFrame(() => document.getElementById('sync-account-secrets')?.scrollIntoView({ block: 'center' }));
      return () => cancelAnimationFrame(frame);
    }
  }, [active, location.key]);

  // 设置页开着时，跟着其它终端把开关关掉或打开（KeepAlive 不会重新挂载）
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const pull = async () => {
      if (syncSecretsTouched.current) return;
      const version = syncRevision.current;
      const cfg = await getConfig().read().catch(() => null);
      if (!cfg || cancelled || syncSecretsTouched.current || version !== syncRevision.current) return;
      const shared = await alignSyncAccountSecretsFromCloud(cfg);
      if (cancelled || syncSecretsTouched.current || version !== syncRevision.current) return;
      setSyncAccountSecrets(!!shared.value);
    };
    const onChanged = () => { pull(); };
    window.addEventListener('tb-sync-secrets-changed', onChanged);
    window.addEventListener('focus', onChanged);
    const timer = setInterval(pull, 8000);
    pull();
    return () => {
      cancelled = true;
      window.removeEventListener('tb-sync-secrets-changed', onChanged);
      window.removeEventListener('focus', onChanged);
      if (timer) clearInterval(timer);
    };
  }, [active]);

  async function handleAllowPrereleaseChange(next) {
    setAllowPrerelease(next);
    setUpdateMsg('');
    try {
      await window.electronAPI?.updater?.setAllowPrerelease?.(next);
    } catch (e) { setAllowPrerelease(!next); setUpdateMsg(e.message); }
  }

  async function handleCheckUpdate() {
    if (!window.electronAPI?.updater?.checkNow) return;
    setUpdateChecking(true);
    setUpdateMsg('');
    try {
      const r = await window.electronAPI.updater.checkNow();
      if (r.status === 'dev') {
        setUpdateMsg(t('settings.updateDevSkip'));
      } else if (r.status === 'available') {
        setUpdateMsg(t('settings.updateAvailable', { version: r.version }));
      } else if (r.status === 'latest') {
        setUpdateMsg(t('settings.updateLatest', { version: r.version || window.electronAPI.version }));
      } else {
        setUpdateMsg(`${t('settings.updateError')}${r.message ? `: ${r.message}` : ''}`);
      }
    } catch (e) {
      setUpdateMsg(`${t('settings.updateError')}: ${e.message || ''}`);
    } finally {
      setUpdateChecking(false);
    }
  }

  // Write only the preferences changed here. Other pages can update providers concurrently.
  async function save(patch, apply) {
    if (saving) return;
    setSaving(true);
    setFeedback(null);
    try {
      const result = await getConfig().merge(patch);
      if (result?.ok === false) throw new Error(result.error || t('settings.writeFailed'));
      apply();
      setFeedback({ text: t('settings.saved') });
    } catch (e) {
      setFeedback({ error: true, text: t('gateway.common.saveFailed', { msg: e.message }) });
    } finally {
      setSaving(false);
    }
  }

  function changeSync() {
    const next = !syncAccountSecrets;
    if (next && !window.confirm(t('settings.enableSync'))) return;
    const at = Date.now();
    syncRevision.current++;
    syncSecretsTouched.current = true;
    save({ sync_account_secrets: next, sync_account_secrets_at: at }, () => {
      setSyncAccountSecrets(next);
      requestAccountsHeartbeat();
    }).finally(() => { syncSecretsTouched.current = false; });
  }

  function saveRate() {
    const rate = Number(usdCnyRateInput);
    if (!Number.isFinite(rate) || rate < 0.01) {
      setFeedback({ error: true, text: t('settings.invalidRate') });
      return;
    }
    save({ usd_cny_rate: rate }, () => applySettings({ usdCnyRate: rate }));
  }

  async function changeServer() {
    const next = normalizeServerBase(serverDraft);
    try {
      const url = new URL(next);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
    } catch {
      setFeedback({ error: true, text: t('settings.invalidServer') });
      return;
    }
    if (next === serverUrl) { setServerDraft(null); return; }
    if (!window.confirm(t('settings.switchConfirm', { url: next }))) return;
    setSaving(true);
    try {
      if (user) onLogout();
      const result = await getLocalConfig().setCloudConfig({ url: next, token: null });
      if (result?.ok === false) throw new Error(result.error || t('settings.writeFailed'));
      persistServerUrl(next);
      setServerUrl(next);
      setServerDraft(null);

      setFeedback({ text: t('settings.saved') });
    } catch (e) {
      setFeedback({ error: true, text: e.message });
    } finally { setSaving(false); }
  }

  useEffect(() => {
    if (!feedback || feedback.error) return;
    const timer = setTimeout(() => setFeedback(null), 2200);
    return () => clearTimeout(timer);
  }, [feedback]);

  const THEME_OPTIONS = [
    { value: 'light',  label: t('theme.light') },
    { value: 'system', label: t('theme.system') },
    { value: 'dark',   label: t('theme.dark') },
  ];

  const LANG_OPTIONS = [
    { value: 'zh', label: t('lang.zh') },
    { value: 'en', label: t('lang.en') },
  ];

  const CURRENCY_OPTIONS = [
    { value: 'CNY', label: t('settings.currencyCNY') },
    { value: 'USD', label: t('settings.currencyUSD') },
  ];

  return (
    <div ref={settingsRef} className={embedded ? 'space-y-4 w-full' : 'px-4 py-4 space-y-4 w-full max-w-4xl mx-auto'}>

      {/* 未登录：顶部一条登录入口，下面仍是设置。已登录才显示标题 */}
      {embedded ? (
        <h2 className="text-sm font-semibold text-zinc-800 dark:text-zinc-200">{t('settings.title')}</h2>
      ) : !user ? (
        <div className="tb-soft-card rounded-2xl flex items-center gap-3 px-4 py-3">
          <span aria-hidden="true" className="grid place-items-center w-8 h-8 shrink-0 rounded-full bg-zinc-200 dark:bg-zinc-700 text-sm font-bold text-zinc-600 dark:text-zinc-300">?</span>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">{t('sidebar.guest')}</p>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">{t('settings.loginHint')}</p>
          </div>
          <button type="button" onClick={() => navigate('/login')}
            className="shrink-0 min-h-9 text-xs font-medium bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-white dark:text-zinc-900 text-white px-3 py-1.5 rounded-full transition-colors">
            {t('config.login')}
          </button>
        </div>
      ) : (
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-zinc-900 dark:text-zinc-50">{t('settings.title')}</h1>
        <p className="text-sm text-gray-500 mt-0.5">{t('settings.subtitle')}</p>
      </div>
      )}

      {loadError && <p role="alert" className="text-xs text-amber-600">{loadError} <button onClick={() => setReload(n => n + 1)}>{t('reliability.retry')}</button></p>}
      <fieldset disabled={saving} className="space-y-3 sm:space-y-4 min-w-0">
        {(localOnly !== null || isDesktop) && <Group title={t('settings.access')}>
          {localOnly !== null && (
            <Row label={t('service.lan')} hint={t('service.lanHint')}>
              <Toggle enabled={!localOnly} onChange={async () => {
                if (localOnly && !window.confirm(t('service.confirmLan'))) return;
                try { setLocalOnly(await window.electronAPI.gateway.localOnly(!localOnly)); }
                catch (e) { alert(e.message); }
              }} />
            </Row>
          )}
          {isDesktop && <RemoteAccessRow />}
          {localOnly !== initialLocalOnly.current && <p role="status" className="px-5 py-3 text-xs text-amber-600">{t('settings.relaunch')}</p>}
        </Group>}
        <Group title={t('settings.requests')} hint={t('settings.autoSave')}>
          <Row label={t('settings.compression')} hint={t('settings.compressEnabledHint')}>
            <Toggle enabled={compressEnabled} onChange={() => save({ compress: { enabled: !compressEnabled } }, () => setCompressEnabled(!compressEnabled))} />
          </Row>
          <SelectRow label={t('settings.reqTimeout')} hint={t('settings.reqTimeoutHint')}
            value={reqTimeout} onChange={value => save({ req_timeout: Number(value) }, () => setReqTimeout(value))}
            options={[...new Set(['180', '300', '600', reqTimeout])].map(value => ({
              value, label: t('settings.seconds', { n: value }),
            }))} />
        </Group>
        <Group title={t('settings.deviceSync')}>
          <Row id="sync-account-secrets" label={t('settings.syncAccountSecrets')} hint={t('settings.syncAccountSecretsHint')}>
            <Toggle enabled={syncAccountSecrets} onChange={changeSync} />
          </Row>
        </Group>
      {/* Server URL */}
      <div className="tb-soft-card rounded-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-white/40 dark:border-white/[0.06]">
          <h2 className="text-sm font-semibold text-zinc-800 dark:text-zinc-200">{t('settings.server')}</h2>
        </div>
        <div className="px-5 py-4">
          <div className="text-xs text-gray-500 mb-2">{t('settings.serverUrlHint')}</div>
          <input
            type="text"
            aria-label={t('settings.server')}
            value={serverDraft ?? serverUrl}
            onChange={e => setServerDraft(e.target.value)}
            placeholder={SERVER_URL_PLACEHOLDER}
            className="w-full bg-zinc-100 dark:bg-zinc-800 border border-zinc-300 dark:border-zinc-700 rounded-lg px-3 py-2 text-sm text-zinc-800 dark:text-zinc-200 placeholder-gray-400 dark:placeholder-gray-600 focus:outline-none focus:border-blue-500 font-mono"
          />
          {serverDraft !== null && <div className="flex gap-4 mt-3 text-xs">
            <button type="button" className="text-blue-500" onClick={changeServer}>{t('settings.switchServer')}</button>
            <button type="button" onClick={() => setServerDraft(null)}>{t('gateway.common.cancel')}</button>
          </div>}
        </div>
      </div>

      {!embedded && user && (
      <div className="tb-soft-card rounded-2xl overflow-hidden">
        <div className="flex flex-wrap items-center gap-3 px-5 py-4 border-b border-white/40 dark:border-white/[0.06]">
          <h2 className="text-sm font-semibold text-zinc-800 dark:text-zinc-200 mr-auto">{t('settings.account')}</h2>
          <DeleteAccount beside />
        </div>
        <div className="divide-y divide-white/40 dark:divide-white/[0.06]">
          <Row label={t('config.email')} hint={user.email}>
            <span className="text-xs text-gray-500 bg-zinc-100 dark:bg-zinc-800 border border-zinc-300 dark:border-zinc-700 px-3 py-1.5 rounded-lg">
              {user.nickname || '—'}
            </span>
          </Row>
        </div>
      </div>

      )}

      {/* Appearance section */}
      <div className="tb-soft-card rounded-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-white/40 dark:border-white/[0.06]">
          <h2 className="text-sm font-semibold text-zinc-800 dark:text-zinc-200">{t('settings.appearance')}</h2>
        </div>
        <div className="divide-y divide-white/40 dark:divide-white/[0.06]">
          <Row label={t('config.theme')} hint={t('settings.themeHint')}>
            <div className="flex rounded-lg overflow-hidden border border-zinc-300 dark:border-zinc-700 text-xs">
              {THEME_OPTIONS.map(o => (
                <button key={o.value} onClick={() => setTheme(o.value)}
                  className={`px-3 py-1.5 font-medium transition-colors ${theme === o.value ? 'bg-blue-600 text-white' : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-gray-200 dark:hover:bg-gray-700'}`}>
                  {o.label}
                </button>
              ))}
            </div>
          </Row>
          <Row label={t('config.lang')} hint={t('config.langHint')}>
            <div className="flex rounded-lg overflow-hidden border border-zinc-300 dark:border-zinc-700 text-xs">
              {LANG_OPTIONS.map(o => (
                <button key={o.value} onClick={() => setLang(o.value)}
                  className={`px-3 py-1.5 font-medium transition-colors ${lang === o.value ? 'bg-blue-600 text-white' : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-gray-200 dark:hover:bg-gray-700'}`}>
                  {o.label}
                </button>
              ))}
            </div>
          </Row>
          {isMac && isDesktop && (
            <Row label={t('settings.hideDockIcon')} hint={t('settings.hideDockIconHint')}>
              <Toggle
                enabled={hideDockIcon}
                onChange={async () => {
                  const next = !hideDockIcon;

                  try {
                    await window.electronAPI?.app?.setHideDockIcon?.(next);
                    setHideDockIcon(next);
                  } catch (e) { setFeedback({ error: true, text: e.message }); }
                }}
              />
            </Row>
          )}

        </div>
      </div>
      <Group title={t('settings.costDisplay')}>
          <SelectRow label={t('settings.currency')} hint={t('settings.currencyHint')}
            value={currency} onChange={value => save({ currency: value }, () => applySettings({ currency: value }))}
            options={CURRENCY_OPTIONS}
          />
          <Row label={t('settings.usdCnyRate')} hint={t('settings.usdCnyRateHint')}>
            <div className="flex items-center gap-2">
              <span className="text-xs text-zinc-500">1 USD =</span>
              <input
                type="number"
                min="0.01"
                step="0.01"
                value={usdCnyRateInput}
                aria-label={t('settings.usdCnyRate')}
                onChange={e => setUsdCnyRateInput(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') saveRate(); }}
                className="w-20 bg-zinc-100 dark:bg-zinc-800 border border-zinc-300 dark:border-zinc-700 rounded-lg px-3 py-1.5 text-sm text-zinc-800 dark:text-zinc-200 text-right font-mono focus:outline-none focus:border-blue-500"
              />
              <span className="text-xs text-zinc-500">CNY</span>
              {String(usdCnyRate) !== usdCnyRateInput && <button className="text-xs text-blue-500" onClick={saveRate}>{t('settings.apply')}</button>}
            </div>
          </Row>
        <button type="button" className="px-5 py-3 text-xs text-blue-500" onClick={() => {
          const defaults = { currency: defaultCurrencyForLang(lang), usd_cny_rate: DEFAULT_USD_CNY_RATE };
          save(defaults, () => {
            setUsdCnyRateInput(String(DEFAULT_USD_CNY_RATE));
            applySettings({ currency: defaults.currency, usdCnyRate: DEFAULT_USD_CNY_RATE });
          });
        }}>{t('settings.resetCosts')}</button>
      </Group>
      {canMaintain && <>
      {/* 应用更新（仅桌面端） */}
      {isDesktop && (
        <div className="tb-soft-card rounded-2xl overflow-hidden">
          <div className="px-5 py-4 border-b border-white/40 dark:border-white/[0.06]">
            <h2 className="text-sm font-semibold text-zinc-800 dark:text-zinc-200">{t('settings.update')}</h2>
            <p className="text-xs text-gray-500 mt-0.5">{t('settings.updateHint')}</p>
          </div>
          <div className="divide-y divide-white/40 dark:divide-white/[0.06]">
            <Row label={t('settings.updateAllowBeta')} hint={t('settings.updateAllowBetaHint')}>
              <Toggle
                enabled={allowPrerelease}
                onChange={() => handleAllowPrereleaseChange(!allowPrerelease)}
              />
            </Row>
            <div className="px-5 py-4 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={handleCheckUpdate}
                disabled={updateChecking}
                className="text-sm px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white font-medium transition-colors"
              >
                {updateChecking ? t('settings.updateChecking') : t('settings.updateCheck')}
              </button>
              {updater?.pendingVersion && (
                <button
                  type="button"
                  onClick={() => updater.install()}
                  className="text-sm px-4 py-2 rounded-xl bg-green-600 hover:bg-green-500 text-white font-medium transition-colors"
                >
                  {t('settings.updateInstall')}
                </button>
              )}
              {updateMsg && (
                <span className="text-xs text-zinc-500 dark:text-zinc-400">{updateMsg}</span>
              )}
              {!updateMsg && updater?.pendingVersion && (
                <span className="text-xs text-green-600 dark:text-green-400">
                  {t('settings.updateReady', { version: updater.pendingVersion })}
                </span>
              )}
            </div>
          </div>
        </div>
      )}

      {isDesktop && <Group title={t('settings.logLevel')}>
        <Row label={t('settings.debugCursor')} hint={t('settings.logLevelHint')}>
          <Toggle enabled={logLevel === 'debug'} onChange={() => {
            const value = logLevel === 'debug' ? 'warn' : 'debug';
            save({ log_level: value }, () => setLogLevel(value));
          }} />
        </Row>
      </Group>}
      {window.electronAPI?.diagnostics?.export && (
      <div className="tb-soft-card rounded-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-white/40 dark:border-white/[0.06]">
          <h2 className="text-sm font-semibold text-zinc-800 dark:text-zinc-200">{t('settings.diagnostics')}</h2>
          <p className="text-xs text-gray-500 mt-0.5">{t('settings.diagnosticsHint')}</p>
        </div>
        <div className="px-5 py-4 flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={handleExportDiagnostics}
            disabled={diagBusy}
            className="text-sm px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white font-medium transition-colors"
          >
            {diagBusy ? t('settings.diagExporting') : t('settings.diagExport')}
          </button>
          {diagMsg && <span className="text-xs text-zinc-500 dark:text-zinc-400">{diagMsg}</span>}
          <span className="text-xs text-gray-400 dark:text-gray-500 w-full">{t('settings.diagRedactNote')}</span>
        </div>
      </div>

      )}
      {/* 历史 Trace：用量和任务明细 */}
      {window.electronAPI?.localStats?.purgeOlder && (
        <div className="tb-soft-card rounded-2xl overflow-hidden">
          <div className="px-5 py-4 border-b border-white/40 dark:border-white/[0.06]">
            <h2 className="text-sm font-semibold text-zinc-800 dark:text-zinc-200">{t('settings.purge')}</h2>
            <p className="text-xs text-gray-500 mt-0.5">{t('settings.purgeHint')}</p>
          </div>
          <div className="px-5 py-4 flex flex-wrap items-center gap-3">
            <input
              type="number"
              min="1"
              max="3650"
              value={purgeDays}
              onChange={(e) => setPurgeDays(e.target.value)}
              className="w-20 bg-zinc-100 dark:bg-zinc-800 border border-zinc-300 dark:border-zinc-700 rounded-lg px-3 py-1.5 text-sm text-zinc-800 dark:text-zinc-200 text-right font-mono focus:outline-none focus:border-blue-500"
            />
            <span className="text-sm text-zinc-500">{t('settings.purgeDays')}</span>
            <button
              type="button"
              onClick={handlePurge}
              disabled={purgeBusy || !Number.isInteger(Number(purgeDays)) || Number(purgeDays) < 1 || Number(purgeDays) > 3650}
              className="text-sm px-4 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 dark:bg-zinc-700 dark:hover:bg-zinc-600 disabled:opacity-50 text-white font-medium transition-colors"
            >
              {purgeBusy ? t('settings.purgeBusy') : t('settings.purgeBtn')}
            </button>
            {purgeMsg && <span className="text-xs text-zinc-500 dark:text-zinc-400">{purgeMsg}</span>}
          </div>
        </div>
      )}

      </>}
      </fieldset>
      {(saving || feedback) && <div role={feedback?.error ? 'alert' : 'status'}
        className={`sticky bottom-3 z-10 w-fit mx-auto rounded-lg px-4 py-2 text-xs shadow-md ${feedback?.error ? 'bg-red-700' : 'bg-zinc-800'} text-white`}>
        {saving ? t('settings.saving') : feedback?.text}
      </div>}

      {user && !embedded && (
        <div className="tb-soft-card rounded-2xl overflow-hidden">
          <AccountActions onLogout={onLogout} />
        </div>
      )}

      {/* 版本和联系方式放在整页最底部 */}
      <div className="text-xs text-gray-400 dark:text-gray-600 pb-2 flex flex-wrap items-center gap-x-2 gap-y-1">
        <span>Token Bank</span>
        {window.electronAPI?.version && (
          <span className="font-mono bg-zinc-100 dark:bg-zinc-800 px-1.5 py-0.5 rounded text-zinc-500 dark:text-zinc-400">
            v{window.electronAPI.version}
          </span>
        )}
        <span>·</span>
        <a href="https://github.com/wink-run/tokenbank" target="_blank" rel="noreferrer"
          className="hover:text-gray-500 dark:hover:text-gray-400 transition-colors underline">
          GitHub
        </a>
        <span>·</span>
        <span>{t('settings.contact')}</span>
      </div>
    </div>
  );
}


export function AccountActions({ onLogout }) {
  const { t } = useLang();
  return (
    <>
      <div className="flex items-center justify-between px-5 py-4">
        <div>
          <div className="text-sm text-red-600 dark:text-red-400">{t('settings.logout')}</div>
          <div className="text-xs text-gray-500 mt-0.5">{t('settings.logoutHint')}</div>
        </div>
        <button type="button" onClick={onLogout}
          className="shrink-0 min-h-11 sm:min-h-9 text-xs text-red-600 dark:text-red-400 hover:text-red-300 bg-red-100 dark:bg-red-900/20 border border-red-300 dark:border-red-800/50 px-3 py-1.5 rounded-lg transition-colors">
          {t('settings.signOut')}
        </button>
      </div>
    </>
  );
}
