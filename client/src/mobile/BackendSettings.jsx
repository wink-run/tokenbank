import { proBase, mobileRelay, proRequest, usePro } from '../api/pro';
import { ProMembership } from '../components/ProMembership';
// iOS App：连自己的后端。只从账号下报过地址的设备里选，点一下即连，不再手填地址；
// 连上或断开后整页重载。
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
function switchTo(url, embedded, name = '', id = '') {
  setBackendUrl(url);
  // 记下是哪台设备，工作台的「后端」卡片显示设备名
  try {
    if (name) localStorage.setItem('tb.backendDevice', JSON.stringify({ url, name, id }));
    else localStorage.removeItem('tb.backendDevice');
  } catch { /* 只是显示用 */ }
  markOnboarded();
  if (embedded) {
    try { sessionStorage.setItem('tb.startTab', 'work'); } catch { /* 停在默认栏 */ }
  }
  reloadApp();
}

/** 当前账号令牌。工作台引导页不在登录状态的 Provider 里，靠 store 发的 tb:auth 事件跟着登录/退出走 */
export function useAccountToken() {
  const [token, setToken] = useState(accountToken);
  useEffect(() => {
    const sync = () => setToken(accountToken());
    window.addEventListener('tb:auth', sync);
    window.addEventListener('storage', sync);
    return () => { window.removeEventListener('tb:auth', sync); window.removeEventListener('storage', sync); };
  }, []);
  return token;
}

/** 云端地址簿。ready 之前先不列别人，避免换了账号的设备闪一下。404 或拉失败则不拦。 */
export function useCloudAddressBook(enabled) {
  const [book, setBook] = useState({ ready: false, ids: null });
  const load = React.useCallback(async () => {
    if (!enabled) { setBook({ ready: true, ids: null }); return; }
    const token = accountToken();
    if (!token) { setBook({ ready: true, ids: null }); return; }
    // 还没有名单时先别把别人画出来。已经有名单，或确认老服务端没有这个接口，就原地更新。
    setBook((cur) => (cur.ids || (cur.ready && !cur.ids) ? cur : { ready: false, ids: null }));
    try {
      const r = await fetch(`${getServerUrl() || DEFAULT_TOKEN_SERVER_URL}/mesh/address-book`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (r.status === 404) { setBook({ ready: true, ids: null }); return; }
      if (!r.ok) { setBook((cur) => ({ ready: true, ids: cur.ids })); return; }
      const data = await r.json();
      const ids = new Set((data?.devices || []).map((d) => String(d.device_id || '')).filter(Boolean));
      setBook({ ready: true, ids });
    } catch {
      setBook((cur) => ({ ready: true, ids: cur.ids }));
    }
  }, [enabled]);
  useEffect(() => {
    load();
    if (!enabled) return undefined;
    const timer = setInterval(load, 30000);
    return () => clearInterval(timer);
  }, [load, enabled]);
  return { ...book, refresh: load };
}

/** 这台在不在云端地址簿里。名单没到先不放行；老服务端没有这个接口（ids 为空）时不拦。当前设备也要在名单里，云端会把它算进去。 */
export function listedInAddressBook(device, book) {
  if (!book?.ready) return false;
  if (!book.ids) return true;
  const id = String(device?.device_id || device?.id || '');
  return !!id && book.ids.has(id);
}

/** 账号下的设备：报过管理口地址的能点一下直接连，其余标出为什么连不了。登录后自动拉，退出后清掉 */
function MyDevices({ embedded, current }) {
  const { t } = useLang();
  const token = useAccountToken();
  const book = useCloudAddressBook(!!token);
  const pro = usePro(token);
  const relayReady = d => pro?.relay && pro.devices.some(x => x.id === d.id && x.mobile);
  const [devices, setDevices] = useState(null);
  const [busy, setBusy] = useState('');
  const [errId, setErrId] = useState('');
  const [errCode, setErrCode] = useState('unreachable_all');

  useEffect(() => {
    if (!token) { setDevices(null); return undefined; }
    let alive = true;
    fetch(`${getServerUrl() || DEFAULT_TOKEN_SERVER_URL}/user/devices`, { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!alive) return;
        // 能连的排前面，其次在线的；离线又没有地址的（旧记录）不列
        const list = (data?.devices || []).map((d) => ({ ...d, admin_urls: d.admin_urls || [] }));
        const rank = (d) => (d.admin_urls.length ? 2 : 0) + (d.online ? 1 : 0);
        list.sort((a, b) => rank(b) - rank(a) || String(a.name).localeCompare(String(b.name)));
        setDevices(list);
        // 离线但有地址的，多半是这台电脑换登了别的账号，云端还留着旧记录。
        // 后台问一下，回答「登的是别的账号」就不列
        const stale = list.filter((d) => !d.online && d.admin_urls.length);
        Promise.all(stale.map(async (d) => {
          const rs = await Promise.all(d.admin_urls.map((u) => probeBackend(u, { timeoutMs: 4000 }).catch(() => null)));
          return rs.some((r) => r?.error === 'wrong_account') ? d.id : null;
        })).then((ids) => {
          const other = new Set(ids.filter(Boolean));
          if (alive && other.size) setDevices((cur) => (cur || []).filter((d) => !other.has(d.id)));
        });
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
      const results = await Promise.all(d.admin_urls.map((u) => probeBackend(u, { timeoutMs: relayReady(d) && pro.active ? 3000 : 8000 })));
      const hit = results.find((r) => r.ok);
      if (hit) { switchTo(hit.url, embedded, d.name || d.id, d.id); return; }
      // 连上了但不让进（没登录 / 别的账号）比「连不上」更有用
      const errors = results.map((r) => r.error);
      const authErr = errors.find((e) => ['backend_not_signed_in', 'wrong_account', 'auth_required'].includes(e));
      if (!authErr && relayReady(d) && pro.active) {
        const result = await probeBackend(mobileRelay(d.id));
        if (result.ok && result.bridge) { switchTo(result.url, embedded, d.name || d.id, d.id); return; }
        setErrCode('relayDown');
      } else if (!authErr && relayReady(d)) setErrCode('proRequired');
      else if (authErr) setErrCode(authErr);
      else if (errors.length && errors.every((e) => e === 'timeout')) setErrCode('timeout');
      else if (/win/i.test(String(d.platform || ''))) setErrCode('unreachable_windows');
      else setErrCode('unreachable_all');
      setErrId(d.id);
    } catch {
      setErrId(d.id);
    } finally {
      setBusy('');
    }
  }

  // 没登录：工作台引导页自己画登录引导，这里不占位
  if (!token) return null;
  const shown = (devices || []).filter((d) => (d.online || d.admin_urls.length || relayReady(d)) && listedInAddressBook(d, book));
  // 登录后先拉账号下的设备和地址簿。地址簿没回来之前不列，免得换绑的设备闪一下。
  if (devices === null || !book.ready) {
    return <div className="text-[13px] text-zinc-500 dark:text-zinc-400">{t('mobile.backend.loadingDevices')}</div>;
  }
  // 账号下还没有能连的设备：告诉用户去自己的电脑/服务器装后端
  if (!shown.length) {
    const site = String(getServerUrl() || DEFAULT_TOKEN_SERVER_URL).replace(/\/+$/, '');
    return (
      <div className="flex flex-col gap-1.5">
        <div className="rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 px-3 py-3">
          <div className="text-[15px] font-semibold text-zinc-900 dark:text-zinc-100">{t('mobile.backend.noDevices')}</div>
          <div className="mt-1 text-[13px] leading-[19px] text-zinc-500 dark:text-zinc-400">{t('mobile.backend.noDevicesHint')}</div>
          <a href={`${site}/#download`} target="_blank" rel="noopener noreferrer"
            className="mt-2 inline-block text-[14px] font-medium text-blue-600 dark:text-blue-400 py-1">{t('mobile.backend.install')} ›</a>
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1.5">
      <div className="text-[12px] text-zinc-500 dark:text-zinc-400">{t('mobile.backend.myDevices')}</div>
      <div className="rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 overflow-hidden divide-y divide-black/5 dark:divide-white/10">
        {shown.map((d) => {
          const online = d.online || relayReady(d);
          const canConnect = d.admin_urls.length > 0 || relayReady(d);
          const relayed = current === mobileRelay(d.id);
          const inUse = relayed || !!current && d.admin_urls.some((u) => normalizeBackendUrl(u) === current);
          const detail = relayed || (!d.admin_urls.length && relayReady(d)) ? t('mobile.backend.relay')
            : d.admin_urls.length ? hostOf(d.admin_urls[0])
            : d.type === 'desktop' ? t('mobile.backend.desktopOnly') : t('mobile.backend.needUpdate');
          return (
            <button key={d.id} type="button" disabled={!!busy || !canConnect} onClick={() => connect(d)}
              className="tb-press w-full text-left px-3 py-3 flex items-center gap-3 disabled:opacity-60">
              <span className={`shrink-0 w-2 h-2 rounded-full ${online ? 'bg-green-500' : 'bg-zinc-300 dark:bg-zinc-600'}`} aria-hidden />
              <div className="flex-1 min-w-0">
                <div className="text-[15px] font-medium text-zinc-900 dark:text-zinc-100 truncate">{d.name || d.id}</div>
                <div className="text-[12px] text-zinc-500 dark:text-zinc-400 truncate">
                  {online ? t('mobile.backend.online') : t('mobile.backend.offline')} · {detail}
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
      <ProMembership state={pro}/>
    </div>
  );
}

// Re-evaluate the saved device after a network change. Never fall back on auth errors.
export async function recoverBackend(result) {
  const current = getBackendUrl();
  const saved = JSON.parse(localStorage.getItem('tb.backendDevice') || 'null');
  if (!saved?.id || saved.url !== current || !accountToken()) return false;
  const relay = mobileRelay(saved.id);
  if (current === relay) {
    const response = await fetch(proBase() + '/user/devices', { headers: { Authorization: 'Bearer ' + accountToken() } });
    const device = (await response.json()).devices?.find(d => d.id === saved.id);
    const direct = await Promise.all((device?.admin_urls || []).map(url => probeBackend(url, { timeoutMs: 2500 })));
    const hit = direct.find(r => r.ok && r.bridge);
    if (!hit || getBackendUrl() !== current) return false;
    switchTo(hit.url, true, saved.name, saved.id);
    return true;
  }
  if (result.ok || ['backend_not_signed_in', 'wrong_account', 'auth_required'].includes(result.error)) return false;
  const state = await proRequest();
  if (!state.active || !state.relay || !state.devices.some(d => d.id === saved.id && d.mobile)) return false;
  const hit = await probeBackend(relay);
  if (!hit.ok || !hit.bridge || getBackendUrl() !== current) return false;
  switchTo(relay, true, saved.name, saved.id);
  return true;
}

/** embedded：放在工作台引导页里，不画返回和大标题。underBar：上面已有工作台返回栏，只省掉自己的返回和大标题 */
export default function BackendSettings({ onBack, embedded = false, underBar = false }) {
  const { t } = useLang();
  const current = getBackendUrl();
  function disconnect() {
    setBackendUrl('');
    markOnboarded();
    reloadApp();
  }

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
          <div className="text-[12px] text-zinc-500 dark:text-zinc-400 break-all">{t('mobile.backend.current', { url: current.includes("/relay/mobile/") ? t("mobile.backend.relay") : current })}</div>
        )}
        <MyDevices embedded={embedded} current={current} />
        {current && (
          <button
            type="button"
            onClick={disconnect}
            className="tb-press rounded-xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-zinc-900 py-3 text-[15px] font-semibold text-red-600"
          >
            {t('mobile.backend.disconnect')}
          </button>
        )}
      </div>
    </div>
  );
}
