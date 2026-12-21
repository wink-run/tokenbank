// 「所在设备」：一台设备一个小标签，绿点在线、灰点离线
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../store/index';
import { useLang } from '../store/lang';

/** 连接方式的说明：直连（局域网 / Tailscale / 公网）或经哪个中继 */
export function connectionText(device, t) {
  if (!device || device.self || !device.online) return '';
  if (device.connection === 'relay') return device.via?.kind === 'official' ? t('mesh.viaOfficial') : t('mesh.viaDevice', { name: device.via?.label || '' });
  if (device.connection === 'direct') return t(`mesh.direct.${device.addr_kind || 'lan'}`);
  return '';
}

export function DeviceChip({ device, small = false }) {
  const { t } = useLang();
  // 本机也显示设备名，和其他设备对齐；没有名字时才退回「本机」
  const label = device.label || (device.self ? t('mesh.self') : '');
  const conn = connectionText(device, t);
  const relayed = !device.self && device.online && device.connection === 'relay';
  const title = device.self
    ? (device.label ? `${device.label} · ${t('mesh.selfTitle')}` : t('mesh.selfTitle'))
    : (device.online ? t('mesh.onlineTitle', { name: device.label }) + (conn ? ` · ${conn}` : '') : t('mesh.offlineTitle', { name: device.label }));
  return (
    <span
      title={title}
      className={`inline-flex items-center gap-1 rounded-[5px] border border-zinc-900/10 dark:border-white/10 bg-white/70 dark:bg-white/[0.04] whitespace-nowrap max-w-full ${small ? 'px-[5px] text-[10px] leading-[14px]' : 'px-1.5 py-px text-[11px] leading-4'} ${device.online ? 'text-zinc-600 dark:text-zinc-300' : 'text-zinc-400 dark:text-zinc-500'}`}
    >
      <span className={`w-[5px] h-[5px] rounded-full shrink-0 ${device.online ? 'bg-emerald-500' : 'bg-zinc-400'}`} />
      {/* 本机用小电脑图标标明，名字仍显示 */}
      {device.self && (
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={`shrink-0 opacity-70 ${small ? 'w-2.5 h-2.5' : 'w-3 h-3'}`} aria-hidden>
          <rect x="3" y="4" width="18" height="12" rx="1.5" />
          <path d="M8 20h8M12 16v4" />
        </svg>
      )}
      <span className="truncate">{label}</span>
      {relayed && <span className="shrink-0 opacity-60">{device.via?.kind === 'official' ? t('mesh.viaOfficialShort') : t('mesh.viaDeviceShort', { name: device.via?.label || '' })}</span>}
    </span>
  );
}

/** 一组设备标签；没有设备时显示 —。始终单行，放不下的收成 +N，避免把表格行撑高。 */
export default function DeviceChips({ devices = [], small = false, className = '', inspect = false }) {
  const navigate = useNavigate();
  const { user } = useAuth();
  const { t } = useLang();
  const boxRef = useRef(null);
  const measureRef = useRef(null);
  const moreRef = useRef(null);
  const [fit, setFit] = useState(devices.length);
  const [listBox, setListBox] = useState(null);

  useLayoutEffect(() => {
    const box = boxRef.current;
    const measure = measureRef.current;
    if (!box || !measure || devices.length === 0) return undefined;
    const run = () => {
      const maxW = box.clientWidth;
      const chips = [...measure.querySelectorAll('[data-device-chip]')];
      const moreW = 28;
      let used = 0;
      let n = 0;
      for (let i = 0; i < chips.length; i++) {
        const w = chips[i].offsetWidth + (i ? 4 : 0);
        const rest = chips.length - i - 1;
        // 后面还有设备时，给 +N 留出宽度
        if (n > 0 && used + w + (rest > 0 ? moreW : 0) > maxW) break;
        used += w;
        n += 1;
      }
      setFit(Math.max(1, n || 1));
    };
    run();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(run) : null;
    ro?.observe(box);
    return () => ro?.disconnect();
  }, [devices, small, inspect, user]);

  // 点开设备列表后，点外面或按 Esc 收起
  useEffect(() => {
    if (!listBox) return undefined;
    const close = (e) => {
      if (e.target?.closest?.('[data-device-list]')) return;
      setListBox(null);
    };
    const onKey = (e) => { if (e.key === 'Escape') setListBox(null); };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', onKey);
    };
  }, [listBox]);

  if (!devices.length) return <span className="text-zinc-400 text-xs">—</span>;

  const shown = devices.slice(0, Math.min(fit, devices.length));
  const hidden = devices.slice(shown.length);

  function openList(e) {
    e.stopPropagation();
    const r = (moreRef.current || e.currentTarget).getBoundingClientRect();
    const menuH = devices.length * 28 + 12;
    const openUp = window.innerHeight - r.bottom < menuH + 8;
    setListBox({
      top: openUp ? undefined : r.bottom + 4,
      bottom: openUp ? Math.max(8, window.innerHeight - r.top + 4) : undefined,
      left: Math.max(8, Math.min(r.left, window.innerWidth - 168)),
    });
  }

  function renderChip(d) {
    const chip = <DeviceChip device={d} small={small} />;
    if (inspect && user && d.device_id) {
      return (
        <button key={d.device_id} type="button" data-device-chip className="min-w-0 max-w-full hover:underline" onClick={e => {
          e.stopPropagation();
          navigate('/gateway', { state: { focus: 'devices', deviceId: d.device_id } });
        }}>{chip}</button>
      );
    }
    return <span key={d.device_id || d.label} data-device-chip className="min-w-0 max-w-full">{chip}</span>;
  }

  return (
    <span ref={boxRef} className={`relative flex flex-nowrap items-center gap-1 min-w-0 overflow-hidden ${className}`}>
      {/* 隐藏测量行：按真实标签宽度决定这一行能放下几个 */}
      <span ref={measureRef} aria-hidden className="absolute left-0 top-0 flex flex-nowrap items-center gap-1 invisible pointer-events-none">
        {devices.map(d => (
          <span key={d.device_id || d.label} data-device-chip className="shrink-0">
            <DeviceChip device={d} small={small} />
          </span>
        ))}
      </span>
      {shown.map(renderChip)}
      {hidden.length > 0 && (
        <button ref={moreRef} type="button" data-device-list aria-expanded={!!listBox} aria-label={t('mesh.colDevice')}
          onClick={openList}
          className={`shrink-0 inline-flex items-center rounded-[5px] border border-zinc-900/10 dark:border-white/10 bg-white/70 dark:bg-white/[0.04] text-zinc-500 dark:text-zinc-400 hover:border-blue-400 hover:text-blue-500 ${small ? 'px-[5px] text-[10px] leading-[14px]' : 'px-1.5 py-px text-[11px] leading-4'}`}>
          +{hidden.length}
        </button>
      )}
      {listBox && createPortal(
        <div data-device-list className="fixed z-[90] min-w-[9.5rem] rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 shadow-lg py-1"
          style={{ top: listBox.top, bottom: listBox.bottom, left: listBox.left }}>
          {/* 列出这一行的全部设备，点某一台仍可跳到设备详情 */}
          {devices.map(d => {
            const row = (
              <span className="flex items-center px-2.5 py-1">
                <DeviceChip device={d} small={small} />
              </span>
            );
            if (inspect && user && d.device_id) {
              return (
                <button key={d.device_id} type="button" className="block w-full text-left hover:bg-zinc-50 dark:hover:bg-zinc-700/60" onClick={e => {
                  e.stopPropagation();
                  setListBox(null);
                  navigate('/gateway', { state: { focus: 'devices', deviceId: d.device_id } });
                }}>{row}</button>
              );
            }
            return <div key={d.device_id || d.label}>{row}</div>;
          })}
        </div>,
        document.body,
      )}
    </span>
  );
}
