// iOS App：配置自己的 Docker 后端。登录了账号就先列出账号下报过地址的后端，点一下即连；
// 下面仍可手填地址：测试通过才能保存，保存或断开后整页重载。
import React, { useEffect, useState } from 'react';
import { useLang } from '../store/lang';
import { getServerUrl, DEFAULT_TOKEN_SERVER_URL } from '../config';
import {
  getBackendUrl, setBackendUrl, probeBackend, reloadApp, markOnboarded, normalizeBackendUrl,
} from '../platform/native';

function accountToken() {
  try { return localStorage.getItem('token') || ''; } catch { return ''; }
}

function hostOf(u) {
  try { return new URL(u).host; } catch { return u; }
}

/** 连上后保存并整页重载；从工作台连的，重载后停在工作台 */
function switchTo(url, embedded, name = '') {
  setBackendUrl(url);
  // 记下是哪台设备，工作台的「后端」卡片显示设备名
  try {
    if (name) localStorage.setItem('tb.backendDevice', JSON.stringify({ url, name }));
    else localStorage.removeItem('tb.backendDevice');
  } catch { /* 只是显示用 */ }
  markOnboarded();
  if (embedded) {
    try { sessionStorage.setItem('tb.startTab', 'work'); } catch { /* 停在默认栏 */ }
  }
  reloadApp();
}

/** 账号下的设备：报过管理口地址的能点一下直接连，其余标出为什么连不了 */
function MyDevices({ embedded, current }) {
  const { t } = useLang();
  const token = accountToken();
  const [devices, setDevices] = useState(null);
  const [busy, setBusy] = useState('');
  const [errId, setErrId] = useState('');
  const [errCode, setErrCode] = useState('unreachable_all');

  useEffect(() => {
    if (!token) return undefined;
    let alive = true;
    fetch(`${getServerUrl() || DEFAULT_TOKEN_SERVER_URL}/user/devices`, { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!alive) return;
        // 能连的排前面，其次在线的；离线又没有地址的（旧记录）不列
        const list = (data?.devices || []).map((d) => ({ ...d, admin_urls: d.admin_urls || [] }))
          .filter((d) => d.online || d.admin_urls.length);
        const rank = (d) => (d.admin_urls.length ? 2 : 0) + (d.online ? 1 : 0);
        list.sort((a, b) => rank(b) - rank(a) || String(a.name).localeCompare(String(b.name)));
        setDevices(list);
      })
      .catch(() => { if (alive) setDevices([]); });
    return () => { alive = false; };
  }, [token]);

  async function connect(d) {
    if (busy) return;
    setBusy(d.id);
    setErrId('');
    try {
      // 每个地址同时试，按报上来的顺序取第一个连得上的
      const results = await Promise.all(d.admin_urls.map((u) => probeBackend(u, { timeoutMs: 5000 })));
      const hit = results.find((r) => r.ok);
      if (hit) { switchTo(hit.url, embedded, d.name || ''); return; }
      // 连上了但不让进（没登录 / 别的账号）比「连不上」更有用
      const authErr = results.map((r) => r.error).find((e) => ['backend_not_signed_in', 'wrong_account', 'auth_required'].includes(e));
      setErrCode(authErr || 'unreachable_all');
      setErrId(d.id);
    } catch {
      setErrId(d.id);
    } finally {
      setBusy('');
    }
  }

  if (!token || !devices?.length) return null;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="text-[12px] text-zinc-500 dark:text-zinc-400">{t('mobile.backend.myDevices')}</div>
      <div className="rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 overflow-hidden divide-y divide-black/5 dark:divide-white/10">
        {devices.map((d) => {
          const canConnect = d.admin_urls.length > 0;
          const inUse = !!current && d.admin_urls.some((u) => normalizeBackendUrl(u) === current);
          const detail = canConnect ? hostOf(d.admin_urls[0])
            : d.type === 'desktop' ? t('mobile.backend.desktopOnly') : t('mobile.backend.needUpdate');
          return (
            <button key={d.id} type="button" disabled={!!busy || !canConnect} onClick={() => connect(d)}
              className="tb-press w-full text-left px-3 py-3 flex items-center gap-3 disabled:opacity-60">
              <span className={`shrink-0 w-2 h-2 rounded-full ${d.online ? 'bg-green-500' : 'bg-zinc-300 dark:bg-zinc-600'}`} aria-hidden />
              <div className="flex-1 min-w-0">
                <div className="text-[15px] font-medium text-zinc-900 dark:text-zinc-100 truncate">{d.name || d.id}</div>
                <div className="text-[12px] text-zinc-500 dark:text-zinc-400 truncate">
                  {d.online ? t('mobile.backend.online') : t('mobile.backend.offline')} · {detail}
                </div>
                {errId === d.id && <div className="mt-0.5 text-[12px] text-red-600">{t(`mobile.backend.err.${errCode}`)}</div>}
              </div>
              <span className="shrink-0 text-[13px] text-zinc-400">
                {busy === d.id ? t('mobile.backend.connecting') : inUse ? t('mobile.backend.inUse') : canConnect ? t('mobile.backend.connect') : ''}
              </span>
            </button>
          );
        })}
      </div>
      <div className="mt-2 text-[12px] text-zinc-500 dark:text-zinc-400">{t('mobile.backend.orManual')}</div>
    </div>
  );
}

/** embedded：放在工作台引导页里，不画返回和大标题。underBar：上面已有工作台返回栏，只省掉自己的返回和大标题 */
export default function BackendSettings({ onBack, embedded = false, underBar = false }) {
  const { t } = useLang();
  const current = getBackendUrl();
  const [url, setUrl] = useState(current);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState(null);

  const normalized = normalizeBackendUrl(url);
  // 改了地址就要重新测，避免保存一个没测过的地址
  const testedOk = !!(result?.ok && result.url === normalized);

  async function test() {
    setTesting(true);
    setResult(null);
    try {
      setResult(await probeBackend(url));
    } finally {
      setTesting(false);
    }
  }

  function save() {
    if (!testedOk) return;
    setBackendUrl(normalized);
    markOnboarded();
    // 从工作台绑定的：重载后直接停在工作台
    if (embedded) {
      try { sessionStorage.setItem('tb.startTab', 'work'); } catch { /* 停在默认栏 */ }
    }
    reloadApp();
  }

  function disconnect() {
    setBackendUrl('');
    markOnboarded();
    reloadApp();
  }

  const gw = result?.gateway;
  return (
    <div className={embedded ? 'flex flex-col pt-3 pb-4' : 'tb-ios-screen flex flex-col min-h-full'}>
      {!embedded && !underBar && <div className="tb-ios-nav flex items-center gap-2 px-4 pb-2">
        {onBack && (
          <button type="button" onClick={onBack} className="text-[15px] text-blue-600 dark:text-blue-400 -ml-1 py-1">
            ‹ {t('mobile.backend.back')}
          </button>
        )}
      </div>}
      <div className={`px-4 flex flex-col gap-3 ${underBar ? 'pt-3' : ''}`}>
        {!embedded && !underBar && <h1 className="text-[26px] font-bold tracking-tight text-zinc-900 dark:text-zinc-100">{t('mobile.backend.title')}</h1>}
        {current && (
          <div className="text-[12px] text-zinc-500 dark:text-zinc-400 break-all">{t('mobile.backend.current', { url: current })}</div>
        )}
        <MyDevices embedded={embedded} current={current} />
        <label className="text-[12px] text-zinc-500 dark:text-zinc-400" htmlFor="tb-backend-url">{t('mobile.backend.label')}</label>
        <input
          id="tb-backend-url"
          type="url"
          inputMode="url"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          value={url}
          placeholder={t('mobile.backend.placeholder')}
          onChange={(e) => { setUrl(e.target.value); setResult(null); }}
          onKeyDown={(e) => { if (e.key === 'Enter') test(); }}
          className="w-full rounded-xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-zinc-900 px-3 py-3 text-[15px] text-zinc-900 dark:text-zinc-100 outline-none focus:ring-2 focus:ring-zinc-900/20 dark:focus:ring-white/20"
        />
        <button
          type="button"
          onClick={test}
          disabled={testing || !url.trim()}
          className="tb-press rounded-xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-zinc-900 py-3 text-[15px] font-semibold text-zinc-800 dark:text-zinc-100 disabled:opacity-50"
        >
          {testing ? t('mobile.backend.testing') : t('mobile.backend.test')}
        </button>

        {result && (
          <div className="rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 p-3 text-[13px]">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-zinc-900 dark:text-zinc-100 break-all">{result.url || url}</span>
              <span className={`shrink-0 ml-2 rounded-full px-2 py-0.5 text-[11px] ${result.ok ? 'bg-green-100 text-green-700 dark:bg-green-500/15 dark:text-green-400' : 'bg-red-100 text-red-700 dark:bg-red-500/15 dark:text-red-400'}`}>
                {result.ok ? t('mobile.backend.ok') : t('mobile.backend.fail')}
              </span>
            </div>
            {result.ok ? (
              <div className="mt-1 text-zinc-500 dark:text-zinc-400">
                <div>{t('mobile.backend.gateway', { state: gw?.running ? t('mobile.backend.running') : t('mobile.backend.stopped'), port: gw?.port ?? '—' })}</div>
                <div className={result.bridge ? '' : 'text-amber-600 dark:text-amber-400'}>
                  {result.bridge ? t('mobile.backend.bridgeOk') : t('mobile.backend.bridgeOld')}
                </div>
              </div>
            ) : (
              <div className="mt-1 text-zinc-500 dark:text-zinc-400">
                {result.error && result.error.startsWith('HTTP') ? result.error : t(`mobile.backend.err.${result.error || 'unreachable'}`)}
              </div>
            )}
          </div>
        )}

        <button
          type="button"
          onClick={save}
          disabled={!testedOk}
          className="tb-press rounded-xl bg-zinc-900 dark:bg-white py-3 text-[15px] font-semibold text-white dark:text-zinc-900 disabled:opacity-40"
        >
          {t('mobile.backend.save')}
        </button>
        {current && (
          <button
            type="button"
            onClick={disconnect}
            className="tb-press rounded-xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-zinc-900 py-3 text-[15px] font-semibold text-red-600"
          >
            {t('mobile.backend.disconnect')}
          </button>
        )}
        <p className="text-[12px] leading-relaxed text-zinc-500 dark:text-zinc-400">{t('mobile.backend.note')}</p>
      </div>
    </div>
  );
}
