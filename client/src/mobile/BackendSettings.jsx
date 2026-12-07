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
function switchTo(url, token, embedded, desktop = false) {
  setBackendUrl(url, token || '', { desktop });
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

/** 桌面版没有对外的管理口，经官方中继连：云端转发到它连着的那条连接 */
function relayUrl(d) {
  return `${getServerUrl() || DEFAULT_TOKEN_SERVER_URL}/device/${encodeURIComponent(d.id)}/tunnel`;
}

/** 怎么连这台：direct（报过管理口地址）、relay（在线的桌面版）、空 = 连不上 */
function wayOf(d) {
  // 桌面版经官方中继（同一网络时先直连，见 connect）；Docker / 命令行版按上报的地址直连
  if (d.type === 'desktop') return d.online ? 'relay' : '';
  return d.admin_urls.length ? 'direct' : '';
}

/** 账号下的后端：能连的、在线的排前面，点一行就连 */
function MyDevices({ embedded, current, onLogin }) {
  const { t } = useLang();
  const signedIn = !!accountToken();
  const [devices, setDevices] = useState(null);
  const [pass, setPass] = useState(null);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState({ id: '', code: '' });
  // 点了没开包月的桌面版：在它下面问一句要不要用积分开通
  const [askPass, setAskPass] = useState('');
  const [round, setRound] = useState(0);

  useEffect(() => {
    if (!signedIn) return undefined;
    setDevices(null);
    let alive = true;
    cloud('/user/devices').then(({ ok, data }) => {
      if (!alive) return;
      // 离线又连不上的（旧记录）不列
      const list = ok ? (data?.devices || []).map((d) => ({ ...d, admin_urls: d.admin_urls || [] }))
        .filter((d) => d.online || d.admin_urls.length) : [];
      const rank = (d) => (wayOf(d) ? 2 : 0) + (d.online ? 1 : 0);
      list.sort((a, b) => rank(b) - rank(a) || String(a.name).localeCompare(String(b.name)));
      setDevices(list);
    }).catch(() => { if (alive) setDevices([]); });
    cloud('/relay/pass').then(({ ok, data }) => { if (alive && ok) setPass(data); }).catch(() => {});
    return () => { alive = false; };
  }, [signedIn, round]);

  async function connectDirect(d, timeoutMs = 5000) {
    const tk = await cloud(`/device/${encodeURIComponent(d.id)}/connect-ticket`, 'POST');
    if (!tk.ok || !tk.data?.ticket) return 'bad_ticket';
    // 每个地址同时试，按报上来的顺序取第一个连得上的
    const results = await Promise.all(d.admin_urls.map((u) => probeBackend(u, { ticket: tk.data.ticket, timeoutMs })));
    const hit = results.find((r) => r.ok);
    if (hit) { switchTo(hit.url, hit.token, embedded, d.type === 'desktop'); return ''; }
    const why = results.find((r) => ['no_account', 'bad_ticket', 'too_many_attempts'].includes(r.error));
    return why?.error || 'unreachable_all';
  }

  async function connectRelay(d) {
    const url = relayUrl(d);
    const r = await probeBackend(url, { token: accountToken(), timeoutMs: 10000 });
    // 经中继时令牌就是账号令牌，不另存
    if (r.ok) { switchTo(url, '', embedded, true); return ''; }
    if (r.error === 'relay_pass_required') { setAskPass(d.id); return ''; }
    // 走的是云端中转，和手机在哪个网络无关：连不上就说中继这边的原因
    return ['device_offline', 'device_timeout'].includes(r.error) ? r.error : 'relay_failed';
  }

  async function connect(d) {
    if (busy) return;
    const way = wayOf(d);
    setBusy(d.id);
    setErr({ id: '', code: '' });
    try {
      // 和这台电脑在同一网络：直连，不绕中继、不要包月
      if (way === 'relay' && d.admin_urls.length && !(await connectDirect(d, 3000).catch(() => 'unreachable_all'))) return;
      if (way === 'relay' && pass && !pass.active) { setAskPass(askPass === d.id ? '' : d.id); return; }
      const code = way === 'relay' ? await connectRelay(d) : await connectDirect(d);
      if (code) setErr({ id: d.id, code });
    } catch {
      setErr({ id: d.id, code: way === 'relay' ? 'relay_failed' : 'unreachable_all' });
    } finally {
      setBusy('');
    }
  }

  async function buyPass(d) {
    if (busy) return;
    setBusy(d.id);
    setErr({ id: '', code: '' });
    try {
      const r = await cloud('/relay/pass', 'POST');
      if (!r.ok) { setErr({ id: d.id, code: r.data?.detail === 'insufficient_credits' ? 'insufficient_credits' : 'pass_failed' }); return; }
      setPass(r.data);
      setAskPass('');
      const code = await connectRelay(d);
      if (code) setErr({ id: d.id, code });
    } catch {
      setErr({ id: d.id, code: 'pass_failed' });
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
  const anyConnectable = devices.some((d) => wayOf(d));
  const passDate = pass?.expires_at ? new Date(pass.expires_at * 1000).toLocaleDateString() : '';
  return (
    <div className="flex flex-col gap-3">
      <div className={`${CARD} overflow-hidden divide-y divide-black/5 dark:divide-white/10`}>
        {devices.map((d) => {
          const way = wayOf(d);
          // 桌面版可能是同一网络直连，也可能经中继
          const inUse = !!current && ((way === 'relay' && normalizeBackendUrl(relayUrl(d)) === current)
            || d.admin_urls.some((u) => normalizeBackendUrl(u) === current));
          const status = d.online ? t('mobile.backend.online') : t('mobile.backend.offline');
          let detail = way === 'direct' ? hostOf(d.admin_urls[0]) : t('mobile.backend.needUpdate');
          if (way === 'relay') {
            detail = pass?.active ? t('mobile.backend.viaRelay', { date: passDate }) : t('mobile.backend.viaRelayPaid');
          }
          return (
            <div key={d.id}>
              <button
                type="button"
                disabled={!!busy || !way}
                onClick={() => connect(d)}
                className="tb-press w-full text-left px-3 py-3 flex items-center gap-3 disabled:opacity-60"
              >
                <span className={`shrink-0 w-2 h-2 rounded-full ${d.online ? 'bg-green-500' : 'bg-zinc-300 dark:bg-zinc-600'}`} aria-hidden />
                <div className="flex-1 min-w-0">
                  <div className="text-[15px] font-medium text-zinc-900 dark:text-zinc-100 truncate">{d.name || d.id}</div>
                  <div className="text-[12px] text-zinc-500 dark:text-zinc-400 truncate">{status} · {detail}</div>
                  {err.id === d.id && <div className="mt-0.5 text-[12px] text-red-600">{t(`mobile.backend.err.${err.code}`)}</div>}
                </div>
                <span className="shrink-0 text-[13px] text-zinc-400">
                  {busy === d.id ? t('mobile.backend.connecting') : inUse ? t('mobile.backend.inUse') : way ? '›' : ''}
                </span>
              </button>
              {askPass === d.id && pass && (
                <div className="px-3 pb-3 flex flex-col gap-2">
                  <div className="text-[13px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                    {t('mobile.backend.passDesc', { credits: Math.round(pass.price_credits), days: pass.days })}
                  </div>
                  <button
                    type="button"
                    disabled={!!busy}
                    onClick={() => buyPass(d)}
                    className="tb-press rounded-xl bg-zinc-900 dark:bg-white py-2.5 text-[15px] font-semibold text-white dark:text-zinc-900 disabled:opacity-40"
                  >
                    {busy === d.id ? t('mobile.backend.connecting') : t('mobile.backend.passBuy', { credits: Math.round(pass.price_credits) })}
                  </button>
                </div>
              )}
            </div>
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
