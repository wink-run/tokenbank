// iOS App：连自己的 Docker / CLI 后端。
// 登录了 Token Bank 账号就直接列出账号下报过地址的后端，点一下即连：云端发一张只对那台设备有效的连接票，
// 后端找云端验过票再放行，不用另输地址和密码。手动填地址 + 后端用户名密码留作备用，收在下面。
import React, { useEffect, useState } from 'react';
import { useLang } from '../store/lang';
import { getServerUrl, DEFAULT_TOKEN_SERVER_URL } from '../config';
import {
  getBackendUrl, setBackendUrl, probeBackend, reloadApp, markOnboarded, normalizeBackendUrl,
} from '../platform/native';

const FIELD = 'w-full rounded-xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-zinc-900 px-3 py-3 text-[15px] text-zinc-900 dark:text-zinc-100 outline-none focus:ring-2 focus:ring-zinc-900/20 dark:focus:ring-white/20';
const CARD = 'rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10';

function accountToken() {
  try { return localStorage.getItem('token') || ''; } catch { return ''; }
}

async function cloud(path, method = 'GET') {
  const res = await fetch(`${getServerUrl() || DEFAULT_TOKEN_SERVER_URL}${path}`, {
    method,
    headers: { Authorization: `Bearer ${accountToken()}` },
  });
  const data = await res.json().catch(() => null);
  return { ok: res.ok, data };
}

/** 连上后保存并整页重载；从工作台连的，重载后停在工作台 */
function switchTo(url, token, embedded) {
  setBackendUrl(url, token || '');
  markOnboarded();
  if (embedded) {
    try { sessionStorage.setItem('tb.startTab', 'work'); } catch { /* 停在默认栏 */ }
  }
  reloadApp();
}

const DEPLOY_GUIDE = 'https://github.com/wink-run/tokenbank';

/** 账号下还没有能连的后端：一句话 + 部署说明链接 */
function DeployGuide({ onRefresh, title }) {
  const { t } = useLang();
  return (
    <div className={`${CARD} p-3 flex flex-col gap-2`}>
      <div className="text-[15px] font-semibold text-zinc-900 dark:text-zinc-100">{title || t('mobile.backend.noneTitle')}</div>
      <div className="text-[13px] leading-relaxed text-zinc-500 dark:text-zinc-400">{t('mobile.backend.noneDesc')}</div>
      <div className="mt-1 flex items-center gap-4 text-[13px]">
        <a href={DEPLOY_GUIDE} target="_blank" rel="noreferrer" className="font-medium text-blue-600 dark:text-blue-400">{t('mobile.backend.guide')}</a>
        <button type="button" onClick={onRefresh} className="text-blue-600 dark:text-blue-400">{t('mobile.backend.refresh')}</button>
      </div>
    </div>
  );
}

function hostOf(u) {
  try { return new URL(u).host; } catch { return u; }
}

/** 账号下的后端：按在线、名字排，点一行就连 */
function MyDevices({ embedded, current, onLogin }) {
  const { t } = useLang();
  const signedIn = !!accountToken();
  const [devices, setDevices] = useState(null);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState({ id: '', code: '' });
  const [round, setRound] = useState(0);

  useEffect(() => {
    if (!signedIn) return undefined;
    setDevices(null);
    let alive = true;
    cloud('/user/devices').then(({ ok, data }) => {
      if (!alive) return;
      // 账号下的电脑都列出来；能连的（报过管理口地址）排前面，其次在线的
      // 离线又连不上的（旧记录）不列
      const list = ok ? (data?.devices || []).map((d) => ({ ...d, admin_urls: d.admin_urls || [] }))
        .filter((d) => d.online || d.admin_urls.length) : [];
      const rank = (d) => (d.admin_urls.length ? 2 : 0) + (d.online ? 1 : 0);
      list.sort((a, b) => rank(b) - rank(a) || String(a.name).localeCompare(String(b.name)));
      setDevices(list);
    }).catch(() => { if (alive) setDevices([]); });
    return () => { alive = false; };
  }, [signedIn, round]);

  async function connect(d) {
    if (busy) return;
    setBusy(d.id);
    setErr({ id: '', code: '' });
    try {
      const tk = await cloud(`/device/${encodeURIComponent(d.id)}/connect-ticket`, 'POST');
      if (!tk.ok || !tk.data?.ticket) { setErr({ id: d.id, code: 'bad_ticket' }); return; }
      // 每个地址同时试，按报上来的顺序取第一个连得上的
      const results = await Promise.all(d.admin_urls.map((u) => probeBackend(u, { ticket: tk.data.ticket, timeoutMs: 5000 })));
      const hit = results.find((r) => r.ok);
      if (hit) { switchTo(hit.url, hit.token, embedded); return; }
      const why = results.find((r) => ['no_account', 'bad_ticket', 'too_many_attempts'].includes(r.error));
      setErr({ id: d.id, code: why?.error || 'unreachable_all' });
    } catch {
      setErr({ id: d.id, code: 'unreachable_all' });
    } finally {
      setBusy('');
    }
  }

  if (!signedIn) {
    return (
      <div className={`${CARD} p-3 flex flex-col gap-2`}>
        <div className="text-[15px] font-semibold text-zinc-900 dark:text-zinc-100">{t('mobile.backend.signInTitle')}</div>
        <div className="text-[13px] leading-relaxed text-zinc-500 dark:text-zinc-400">{t('mobile.backend.signInToList')}</div>
        {onLogin && (
          <button type="button" onClick={onLogin} className="tb-press mt-1 rounded-xl bg-zinc-900 dark:bg-white py-2.5 text-[15px] font-semibold text-white dark:text-zinc-900">
            {t('mobile.backend.signIn')}
          </button>
        )}
      </div>
    );
  }
  if (devices == null) {
    return <div className={`${CARD} p-3 text-[13px] text-zinc-400`}><span className="tb-typing" aria-hidden><i /><i /><i /></span></div>;
  }
  const refresh = () => setRound((n) => n + 1);
  if (!devices.length) return <DeployGuide onRefresh={refresh} />;
  const anyConnectable = devices.some((d) => d.admin_urls.length);
  return (
    <div className="flex flex-col gap-3">
    <div className={`${CARD} overflow-hidden divide-y divide-black/5 dark:divide-white/10`}>
      {devices.map((d) => {
        const inUse = !!current && d.admin_urls.some((u) => normalizeBackendUrl(u) === current);
        const canConnect = d.admin_urls.length > 0;
        const status = d.online ? t('mobile.backend.online') : t('mobile.backend.offline');
        const detail = canConnect ? hostOf(d.admin_urls[0])
          : d.type === 'desktop' ? t('mobile.backend.desktopOnly') : t('mobile.backend.needUpdate');
        return (
          <button
            key={d.id}
            type="button"
            disabled={!!busy || !canConnect}
            onClick={() => connect(d)}
            className="tb-press w-full text-left px-3 py-3 flex items-center gap-3 disabled:opacity-60"
          >
            <span className={`shrink-0 w-2 h-2 rounded-full ${d.online ? 'bg-green-500' : 'bg-zinc-300 dark:bg-zinc-600'}`} aria-hidden />
            <div className="flex-1 min-w-0">
              <div className="text-[15px] font-medium text-zinc-900 dark:text-zinc-100 truncate">{d.name || d.id}</div>
              <div className="text-[12px] text-zinc-500 dark:text-zinc-400 truncate">
                {status} · {detail}
              </div>
              {err.id === d.id && <div className="mt-0.5 text-[12px] text-red-600">{t(`mobile.backend.err.${err.code}`)}</div>}
            </div>
            <span className="shrink-0 text-[13px] text-zinc-400">
              {busy === d.id ? t('mobile.backend.connecting') : inUse ? t('mobile.backend.inUse') : canConnect ? '›' : ''}
            </span>
          </button>
        );
      })}
    </div>
    {!anyConnectable && <DeployGuide onRefresh={refresh} title={t('mobile.backend.noConnectTitle')} />}
    </div>
  );
}

/** 备用：手填地址，后端要求时再填它的用户名密码 */
function ManualForm({ embedded, current }) {
  const { t } = useLang();
  const [url, setUrl] = useState(current);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState(null);

  const normalized = normalizeBackendUrl(url);
  // 改了地址就要重新测，避免保存一个没测过的地址
  const testedOk = !!(result?.ok && result.url === normalized);

  async function test() {
    setTesting(true);
    setResult(null);
    try {
      // 填了用户名或密码就重新登录；都没填时用已存的令牌（改同一个后端时不用再输）
      setResult(await probeBackend(url, username.trim() || password ? { username, password } : {}));
    } finally {
      setTesting(false);
    }
  }

  const gw = result?.gateway;
  return (
    <div className="flex flex-col gap-3">
      <input
        type="url"
        inputMode="url"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        aria-label={t('mobile.backend.label')}
        value={url}
        placeholder={t('mobile.backend.placeholder')}
        onChange={(e) => { setUrl(e.target.value); setResult(null); }}
        onKeyDown={(e) => { if (e.key === 'Enter') test(); }}
        className={FIELD}
      />
      <input
        type="text"
        autoComplete="username"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        aria-label={t('mobile.backend.username')}
        placeholder={t('mobile.backend.username')}
        value={username}
        onChange={(e) => { setUsername(e.target.value); setResult(null); }}
        className={FIELD}
      />
      <input
        type="password"
        autoComplete="current-password"
        aria-label={t('mobile.backend.password')}
        placeholder={t('mobile.backend.password')}
        value={password}
        onChange={(e) => { setPassword(e.target.value); setResult(null); }}
        onKeyDown={(e) => { if (e.key === 'Enter') test(); }}
        className={FIELD}
      />
      <button
        type="button"
        onClick={testedOk ? () => switchTo(normalized, result.token, embedded) : test}
        disabled={testing || !url.trim()}
        className="tb-press rounded-xl bg-zinc-900 dark:bg-white py-3 text-[15px] font-semibold text-white dark:text-zinc-900 disabled:opacity-40"
      >
        {testing ? t('mobile.backend.testing') : testedOk ? t('mobile.backend.save') : t('mobile.backend.connect')}
      </button>
      {result && (
        <div className={`${CARD} p-3 text-[13px]`}>
          <div className="flex items-center justify-between">
            <span className="font-semibold text-zinc-900 dark:text-zinc-100 break-all">{result.url || url}</span>
            <span className={`shrink-0 ml-2 rounded-full px-2 py-0.5 text-[11px] ${result.ok ? 'bg-green-100 text-green-700 dark:bg-green-500/15 dark:text-green-400' : 'bg-red-100 text-red-700 dark:bg-red-500/15 dark:text-red-400'}`}>
              {result.ok ? t('mobile.backend.ok') : t(['auth', 'bad_credentials', 'too_many_attempts'].includes(result.error) ? 'mobile.backend.needLogin' : 'mobile.backend.fail')}
            </span>
          </div>
          {result.ok ? (
            <div className="mt-1 text-zinc-500 dark:text-zinc-400">
              <div>{t('mobile.backend.gateway', { state: gw?.running ? t('mobile.backend.running') : t('mobile.backend.stopped'), port: gw?.port ?? '—' })}</div>
              <div className={result.bridge ? '' : 'text-amber-600 dark:text-amber-400'}>
                {result.bridge ? t('mobile.backend.bridgeOk') : t('mobile.backend.bridgeOld')}
              </div>
              {result.noAuth && <div className="text-amber-600 dark:text-amber-400">{t('mobile.backend.noAuth')}</div>}
            </div>
          ) : (
            <div className="mt-1 text-zinc-500 dark:text-zinc-400">
              {result.error && result.error.startsWith('HTTP') ? result.error : t(`mobile.backend.err.${result.error || 'unreachable'}`)}
            </div>
          )}
        </div>
      )}
      <p className="text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">{t('mobile.backend.note')}</p>
    </div>
  );
}

/** embedded：放在工作台引导页里，不画返回和大标题。onLogin：去登录 Token Bank 账号 */
export default function BackendSettings({ onBack, onLogin, embedded = false }) {
  const { t } = useLang();
  const current = getBackendUrl();
  const [manual, setManual] = useState(false);

  function disconnect() {
    setBackendUrl('');
    markOnboarded();
    reloadApp();
  }

  return (
    <div className={embedded ? 'flex flex-col pt-3 pb-4' : 'tb-ios-screen flex flex-col min-h-full'}>
      {!embedded && <div className="tb-ios-nav flex items-center gap-2 px-4 pb-2">
        {onBack && (
          <button type="button" onClick={onBack} className="text-[15px] text-blue-600 dark:text-blue-400 -ml-1 py-1">
            ‹ {t('mobile.backend.back')}
          </button>
        )}
      </div>}
      <div className="px-4 flex flex-col gap-3">
        {!embedded && <h1 className="text-[26px] font-bold tracking-tight text-zinc-900 dark:text-zinc-100">{t('mobile.backend.title')}</h1>}
        {current && (
          <div className="text-[12px] text-zinc-500 dark:text-zinc-400 break-all">{t('mobile.backend.current', { url: current })}</div>
        )}
        <div className="text-[12px] text-zinc-500 dark:text-zinc-400">{t('mobile.backend.myDevices')}</div>
        <MyDevices embedded={embedded} current={current} onLogin={onLogin} />

        {manual ? (
          <>
            <div className="mt-2 text-[12px] text-zinc-500 dark:text-zinc-400">{t('mobile.backend.manual')}</div>
            <ManualForm embedded={embedded} current={current} />
          </>
        ) : (
          <button type="button" onClick={() => setManual(true)} className="self-start text-[13px] text-blue-600 dark:text-blue-400 py-1">
            {t('mobile.backend.manual')}
          </button>
        )}

        {current && (
          <button
            type="button"
            onClick={disconnect}
            className="tb-press mt-2 rounded-xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-zinc-900 py-3 text-[15px] font-semibold text-red-600"
          >
            {t('mobile.backend.disconnect')}
          </button>
        )}
      </div>
    </div>
  );
}
