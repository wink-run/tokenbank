// iOS App：配置自己的 Docker 后端。一个输入框 + 测试 + 保存；测试通过才能保存，保存或断开后整页重载。
import React, { useState } from 'react';
import { useLang } from '../store/lang';
import {
  getBackendUrl, setBackendUrl, probeBackend, reloadApp, markOnboarded, normalizeBackendUrl,
} from '../platform/native';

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
