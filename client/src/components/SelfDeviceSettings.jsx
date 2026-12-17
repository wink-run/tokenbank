// 设置页「我的设备」里的本机设置：中转、工作区（名字 → 本机目录）。
// 其他设备派来的活默认就接，同时最多 5 个。跑在这台电脑上的模型默认共享。都没有单独开关。
// 只在本机改；其他设备只看到工作区的名字，看不到路径。
import React, { useCallback, useEffect, useState } from 'react';
import { useLang } from '../store/lang';
import { useAuth } from '../store';
import { getSelfSettings, updateSelfSettings, removeWorkspace, reloadAddressBook, useMeshDevices } from '../api/meshDevices';
import { deleteDevice } from '../api/client';
import { setDeviceReporting } from '../hooks/useDeviceReporter';

function Toggle({ on, disabled, onChange, label, hint }) {
  return (
    <label className={`inline-flex items-center gap-1.5 text-xs ${disabled ? 'opacity-60' : 'cursor-pointer'}`} title={hint}>
      <button type="button" role="switch" aria-checked={on} disabled={disabled} onClick={() => onChange(!on)}
        className={`relative w-7 h-4 rounded-full transition-colors shrink-0 ${on ? 'bg-blue-500' : 'bg-zinc-300 dark:bg-zinc-600'}`}>
        <span className={`absolute top-0.5 w-3 h-3 rounded-full bg-white shadow transition-all ${on ? 'left-3.5' : 'left-0.5'}`} />
      </button>
      <span className="text-zinc-600 dark:text-zinc-300">{label}</span>
    </label>
  );
}

/** 这条选择有没有已经落到现在的通路上。自动和「不转发」改完设置就算完成 */
function relaySettled(value, using, selfId) {
  if (!value || value === 'auto' || value === 'off') return true;
  if (value === 'official') return using === 'official';
  if (selfId && value === selfId) return using === 'self';
  return using === value;
}

/**
 * 中转：自动、某一台、官方中转。能当中转的才有「这台不转发」。桌面版自己不能当中转。
 * 官方和自己的设备同一类选项，自动时自己的设备优先。
 * 切换先改下拉并写出「正在改为 / 已改为」，避免请求没回来时看起来没选中。
 */
function RelayControls({ s, mesh, busy, t, run }) {
  const relay = s.relay || {};
  const pref = s.relay_pref || 'auto';
  const mode = s.relay_mode || 'auto';
  const selfId = mesh.self?.device_id || '';
  const choice = mode === 'off' ? 'off' : pref;
  const [draft, setDraft] = useState(null);
  const [ack, setAck] = useState(null);
  const shown = draft || choice;
  const options = [];
  // 桌面版不当中继。网关（容器里）仍可以选「本机」
  const canRelaySelf = s.can_relay !== false;
  if (selfId && canRelaySelf) options.push({ id: selfId, label: t('mesh.self') });
  for (const d of mesh.others) {
    if (d.device_id === selfId) continue;
    if (d.relay?.enabled || d.device_id === pref || d.device_id === shown) options.push({ id: d.device_id, label: d.label + (d.online ? '' : ` · ${t('mesh.statusOffline')}`) });
  }
  const selectValue = (!canRelaySelf && (shown === 'off' || (selfId && shown === selfId))) ? 'auto' : shown;
  if (selectValue !== 'auto' && selectValue !== 'official' && selectValue !== 'off' && !options.some((o) => o.id === selectValue)) {
    options.push({ id: selectValue, label: selectValue });
  }
  const labelOf = (value) => {
    if (value === 'auto') return t('mesh.settings.relayAuto');
    if (value === 'official') return t('mesh.settings.relayOfficial');
    if (value === 'off') return t('mesh.settings.relayOff');
    return options.find((o) => o.id === value)?.label || value;
  };
  const live = mesh.relay || relay;
  const using = live.using === 'self' ? t('mesh.self') : live.using === 'official' ? t('mesh.settings.relayOfficial') : live.using_label;
  const settled = relaySettled(ack || shown, live.using, selfId);
  const serving = (live.serving || relay.serving || []).length;
  // 已经连上后，「已改为」再留几秒，然后回到「现在用」
  useEffect(() => {
    if (!ack || !relaySettled(ack, live.using, selfId)) return undefined;
    const timer = setTimeout(() => setAck(null), 4000);
    return () => clearTimeout(timer);
  }, [ack, live.using, selfId]);
  const apply = (value) => {
    if (value === 'off') return updateSelfSettings({ relay_mode: 'off', relay_pref: 'auto' });
    if (value === 'auto') return updateSelfSettings({ relay_mode: 'auto', relay_pref: 'auto' });
    if (value === 'official') return updateSelfSettings({ relay_mode: 'auto', relay_pref: 'official' });
    // 点名本机：本机要真的接中转，否则账号选了它却没人转发
    if (canRelaySelf && selfId && value === selfId) return updateSelfSettings({ relay_mode: 'on', relay_pref: selfId });
    return updateSelfSettings({ relay_mode: 'auto', relay_pref: value });
  };
  const onPick = (value) => {
    if (!value || value === shown) return;
    setAck(null);
    setDraft(value);
    run(() => apply(value)).then((ok) => {
      if (ok) setAck(value);
      setDraft(null);
    });
  };
  const name = labelOf(draft || ack || selectValue);
  const status = draft
    ? t('mesh.settings.relaySwitching', { name })
    : ack
      ? (settled ? t('mesh.settings.relaySwitched', { name }) : t('mesh.settings.relaySwitchWait', { name }))
      : '';
  return (
    <label className="inline-flex items-center gap-1 text-xs text-zinc-600 dark:text-zinc-300" title={t('mesh.settings.relayHint')}>
      {t('mesh.settings.relay')}
      <select value={selectValue} disabled={busy} onChange={(e) => onPick(e.target.value)}
        className="tb-soft-field text-xs px-1.5 py-0.5 rounded-md max-w-[11rem]">
        <option value="auto">{t('mesh.settings.relayAuto')}</option>
        {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
        <option value="official">{t('mesh.settings.relayOfficial')}</option>
        {canRelaySelf && <option value="off">{t('mesh.settings.relayOff')}</option>}
      </select>
      {status && (
        <span className={draft || !settled ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400'}>{status}</span>
      )}
      {!status && shown !== 'off' && using && <span className="text-zinc-400 dark:text-zinc-500">{t('mesh.settings.relayUsing', { name: using })}</span>}
      {!draft && live.unavailable && <span className="text-amber-600 dark:text-amber-400">{t('mesh.settings.relayUnavailable')}</span>}
      {serving > 0 && <span className="text-violet-600 dark:text-violet-300">{t('mesh.settings.relayServing', { n: serving })}</span>}
    </label>
  );
}

export default function SelfDeviceSettings({ reloadToken = 0 }) {
  const { t } = useLang();
  const { user } = useAuth();
  const [s, setS] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [wsOpen, setWsOpen] = useState(false);
  const [bookOpen, setBookOpen] = useState(false);
  const [removingId, setRemovingId] = useState('');
  const [pathDraft, setPathDraft] = useState('');
  const mesh = useMeshDevices();

  const load = useCallback(async () => { setS(await getSelfSettings()); }, []);
  useEffect(() => { load(); }, [load, reloadToken]);
  // 开着就定期看一眼本地状态。云端地址簿大约每分钟才拉一次，这里不用更勤。
  useEffect(() => {
    if (!s?.enabled) return undefined;
    const timer = setInterval(async () => {
      try {
        const next = await getSelfSettings();
        setS((cur) => {
          if (!cur?.enabled || !next?.enabled) return next || cur;
          return {
            ...cur,
            cloud: next.cloud,
            running: next.running,
            relay: next.relay,
            relay_pref: next.relay_pref,
            can_relay: next.can_relay,
          };
        });
      } catch { /* 下一轮再读 */ }
    }, 60000);
    return () => clearInterval(timer);
  }, [s?.enabled]);
  const defaultPath = !s?.enabled ? '' : ((s.workspaces || []).find((w) => w.default)?.path || s.builtin_workspace?.path || '~/.tokenbank/mesh-workspaces/default');
  // 打开或保存之后，输入框跟当前默认目录，改的是这一条而不是再加一条。同步刷新不改目录，不要把正在输入的路径冲掉
  useEffect(() => {
    if (!s?.enabled) return;
    setPathDraft(defaultPath);
  }, [s?.enabled, defaultPath]);

  const run = async (fn) => {
    setBusy(true); setErr('');
    try { setS(await fn()); return true; } catch (e) { setErr(e.message || String(e)); return false; }
    finally { setBusy(false); mesh.refresh(); }
  };

  if (!s) return null;
  if (typeof s.enabled !== 'boolean' || (!s.enabled && typeof s.can_enable !== 'boolean')) {
    return <div role="alert" className="flex items-center gap-2 text-xs text-amber-700 dark:text-amber-300">
      <span>{t('mesh.settings.unavailable')}</span>
      <button type="button" onClick={load} className="shrink-0 min-h-11 px-2 text-blue-500">{t('reliability.retry')}</button>
    </div>;
  }
  if (!s.enabled) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Toggle on={false} disabled={busy || !s.can_enable} label={t('mesh.settings.network')} hint={t('mesh.settings.networkHint')}
          onChange={() => run(async () => {
            // 先入网并登记到账号，再开始心跳，避免心跳赶在登记前把这台写回去或写丢。
            const next = await updateSelfSettings({ enabled: true });
            await setDeviceReporting(true);
            return next;
          })} />
        <span className="text-[11px] text-zinc-400 dark:text-zinc-500">{s.can_enable ? t('mesh.settings.offCan') : t('mesh.settings.offLogin')}</span>
        {err && <span className="text-[11px] text-red-500">{err}</span>}
      </div>
    );
  }
  const cloud = s.cloud || {};
  // 台数和名单以连接图正在用的那份地址簿为准。设置接口还没跟上时，先用它自己的。
  const liveBook = Array.isArray(mesh.addressBookDevices) ? mesh.addressBookDevices : (cloud.address_book || []);
  const bookCount = Array.isArray(mesh.addressBook) ? mesh.addressBook.length : (liveBook.length || cloud.peers || 0);
  // 别的设备已经在线上，就不要再说「正在接入」
  const peersOnline = (mesh.others || []).some((d) => d.online);
  const syncText = cloud.connected
    ? (cloud.error ? t('mesh.settings.cloudError', { msg: cloud.error })
      : cloud.last_sync ? t('mesh.settings.cloudOk', { n: bookCount })
      : t('mesh.settings.cloudSyncing'))
    : peersOnline ? ''
      : (user ? t('mesh.settings.cloudSignedIn') : t('mesh.settings.cloudLocal'));
  const workspaces = s.workspaces || [];
  const current = workspaces.find((w) => w.default);
  const builtinPath = s.builtin_workspace?.path || '~/.tokenbank/mesh-workspaces/default';
  const effectivePath = current?.path || builtinPath;
  const known = new Set(workspaces.map((w) => w.path));
  const recent = (s.recent || []).filter((p) => !known.has(p) && !workspaces.some((w) => p.endsWith(w.path.replace(/^~/, ''))));

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Toggle on disabled={busy} label={t('mesh.settings.network')} hint={t('mesh.settings.networkHint')}
          onChange={() => run(async () => {
            // 先停心跳，再从云端删掉这台，免得心跳马上又登记回来。
            await setDeviceReporting(false);
            return updateSelfSettings({ enabled: false });
          })} />
        <RelayControls s={s} mesh={mesh} busy={busy} t={t} run={run} />
        <button type="button" onClick={() => setWsOpen((v) => !v)} aria-expanded={wsOpen}
          className="text-xs text-blue-600 dark:text-blue-400 hover:underline">
          {t('mesh.settings.workspaces', { n: workspaces.filter((w) => !w.default).length ? workspaces.length : t('mesh.settings.wsBuiltin') })}
        </button>
        {syncText && cloud.last_sync && !cloud.error ? (
          <button type="button" onClick={() => setBookOpen((v) => !v)} aria-expanded={bookOpen}
            className="text-[11px] text-zinc-400 dark:text-zinc-500 hover:text-zinc-600 dark:hover:text-zinc-300 hover:underline">
            {syncText}
          </button>
        ) : syncText ? (
          <span className={`text-[11px] ${cloud.connected && cloud.error ? 'text-amber-600 dark:text-amber-400' : 'text-zinc-400 dark:text-zinc-500'}`}>{syncText}</span>
        ) : null}
        {err && <span className="text-[11px] text-red-500">{err}</span>}
      </div>
      {bookOpen && cloud.last_sync && !cloud.error && (
        <ul className="m-0 pl-0 list-none flex flex-col gap-1 max-w-2xl">
          {liveBook.length === 0 ? (
            <li className="text-[11px] text-zinc-400 dark:text-zinc-500">{bookCount > 0 ? t('mesh.settings.cloudBookWait') : t('mesh.settings.cloudBookEmpty')}</li>
          ) : liveBook.map((d) => (
            <li key={d.device_id || d.name} className="flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-300 min-w-0" title={d.device_id || ''}>
              <span className="truncate min-w-0">
                {d.name || d.device_id}
                {d.name && d.device_id ? <span className="ml-2 font-mono text-[10px] text-zinc-400">{d.device_id}</span> : null}
              </span>
              {d.device_id && d.device_id !== (mesh.self?.device_id || '') ? (
                <button type="button" disabled={busy || removingId === d.device_id}
                  onClick={async () => {
                    setRemovingId(d.device_id);
                    setErr('');
                    try {
                      await deleteDevice(d.device_id);
                      setS(await reloadAddressBook(d.device_id));
                      mesh.refresh();
                    } catch (e) {
                      setErr(e.message || String(e));
                    } finally {
                      setRemovingId('');
                    }
                  }}
                  className="shrink-0 text-[11px] text-red-500 hover:underline disabled:opacity-60">
                  {removingId === d.device_id ? t('mesh.settings.bookRemoving') : t('mesh.settings.bookRemove')}
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {wsOpen && (
        <div className="tb-soft-tile rounded-xl px-3 py-2.5 flex flex-col gap-2 max-w-2xl">
          <p className="m-0 text-[11px] text-zinc-400 dark:text-zinc-500">{t('mesh.settings.wsHint')}</p>
          <form className="flex flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const next = pathDraft.trim();
              if (!next || next === effectivePath) return;
              run(() => updateSelfSettings({ default_path: next }));
            }}>
            <span className="shrink-0 text-xs font-medium text-zinc-800 dark:text-zinc-100">{t('mesh.settings.wsBuiltin')}</span>
            {recent.length > 0 && (
              <select value="" disabled={busy} onChange={(e) => e.target.value && setPathDraft(e.target.value)}
                className="tb-soft-field text-xs px-2 py-1.5 rounded-lg max-w-[14rem]" aria-label={t('mesh.settings.wsRecent')}>
                <option value="">{t('mesh.settings.wsRecent')}</option>
                {recent.map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
            )}
            <input value={pathDraft} onChange={(e) => setPathDraft(e.target.value)} placeholder={t('mesh.settings.wsPathPh')}
              className="tb-soft-field flex-1 min-w-[12rem] text-xs px-3 py-1.5 rounded-lg font-mono" />
            <button type="submit" disabled={busy || !pathDraft.trim() || pathDraft.trim() === effectivePath}
              className="min-h-[28px] px-3 rounded-lg text-xs font-medium bg-blue-500 text-white hover:bg-blue-600 disabled:opacity-60">
              {t('mesh.settings.wsAdd')}
            </button>
          </form>
          {workspaces.filter((w) => !w.default).map((w) => (
            <div key={w.name} className="flex items-center gap-2 text-xs min-w-0">
              <button type="button" disabled={busy} onClick={() => run(() => updateSelfSettings({ default_workspace: w.name }))}
                className="shrink-0 text-xs text-blue-600 dark:text-blue-400 hover:underline">{w.name}</button>
              <span className={`font-mono truncate min-w-0 ${w.exists ? 'text-zinc-500 dark:text-zinc-400' : 'text-red-500'}`} title={w.path}>
                {w.path}{w.exists ? '' : ` · ${t('mesh.settings.wsMissing')}`}
              </span>
              <button type="button" disabled={busy} onClick={() => run(() => removeWorkspace(w.name))}
                className="ml-auto shrink-0 text-[11px] text-zinc-400 hover:text-red-500">{t('mesh.settings.wsRemove')}</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
