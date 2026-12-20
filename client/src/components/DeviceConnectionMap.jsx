// client/src/components/DeviceConnectionMap.jsx
// 设置页「我的设备」：一张图里看全我的设备和它们现在怎么连的（不再另外列一份设备列表）。
//   桌面内容区够宽时画拓扑：左边这台电脑，右边每台一个小卡片，中间是连线。
//   点一张卡片，下面才展开地址、系统、设备号、改名。窄屏仍是整张卡片上下排。
//   直连画绿色实线（局域网 / Tailscale / IPv6 / 公网 + 延迟），经中转画紫色虚线（官方中继 / 经我另一台设备），
//   在线但没连上设备网络、本机没开设备网络画橙色点线，离线画灰色点线。
// 设备以云端地址簿为准。地址簿还没拉到时先显示加载，不按账号列表或 mesh 目录画。
// 连接状态来自设备网络的 /v1/devices（connection、addr_kind、via、rtt_ms），每 10 秒刷新。
import React, { useEffect, useRef, useState } from 'react';
import { useLang } from '../store/lang';
import { useMeshDevices } from '../api/meshDevices';
import DeviceWork from './DeviceWork';
import { relayParent } from '../lib/service-runtime.mjs';
import { deviceIdentityKey } from '../lib/device-display';

const ROW = 52;          // 拓扑里每台设备一行的高度（小卡片，线从卡片中心连出）
const LINK_W = 56;       // 这台电脑到连接标签之间画曲线的宽度
const WIDE_AT = 600;     // 容器比这宽就画拓扑。按内容区宽度，不按整窗，侧栏占掉后仍能画出来
const ADDR = { lan: 'lan', tailscale: 'tailscale', ipv6: 'ipv6', public: 'public' };
const norm = (x) => String(x || '').trim().toLowerCase();
/** 离线超过这么多天的收起来（重装、重建留下的旧记录），可以一键清理 */
const STALE_DAYS = 7;
const DAY = 24 * 60 * 60 * 1000;
function lastSeenMs(d) {
  const v = d?.last_seen || d?.last_heartbeat || d?.last_seen_at || null;
  if (!v) return 0;
  const n = typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : Date.parse(v);
  return Number.isFinite(n) ? n : 0;
}

/** 连接图还没拿到设备或通路时占位：左边这台电脑、中间虚线、右边一台设备，中间转圈 */
export function DeviceConnectionMapLoading() {
  const { t } = useLang();
  return (
    <div className="relative flex items-center min-w-0 min-h-[76px]" role="status" aria-live="polite">
      <div className="shrink-0 w-56 sm:w-64 h-[76px] rounded-xl bg-zinc-100 dark:bg-zinc-800/80 animate-pulse" />
      <svg className="hidden sm:block shrink-0 text-zinc-300 dark:text-zinc-600" width="72" height="76" aria-hidden>
        <path d="M 0 38 C 40 38, 32 22, 72 22" fill="none" stroke="currentColor" strokeWidth="1.6" strokeDasharray="4 4" strokeLinecap="round">
          <animate attributeName="stroke-dashoffset" from="0" to="-16" dur="0.8s" repeatCount="indefinite" />
        </path>
        <path d="M 0 38 C 40 38, 32 54, 72 54" fill="none" stroke="currentColor" strokeWidth="1.6" strokeDasharray="4 4" strokeLinecap="round">
          <animate attributeName="stroke-dashoffset" from="0" to="-16" dur="0.8s" repeatCount="indefinite" />
        </path>
      </svg>
      <div className="hidden sm:block flex-1 h-[76px] ml-2 rounded-xl bg-zinc-100 dark:bg-zinc-800/80 animate-pulse" />
      <div className="absolute inset-0 flex items-center justify-center">
        <span className="inline-flex items-center gap-2 rounded-full bg-white/90 dark:bg-zinc-900/90 px-3 py-1 text-xs text-zinc-500 dark:text-zinc-400">
          <span className="w-4 h-4 border-2 border-zinc-300 dark:border-zinc-600 border-t-blue-500 rounded-full animate-spin" aria-hidden />
          {t('profile.conn.loading')}
        </span>
      </div>
    </div>
  );
}

const TONE = {
  direct: { line: 'stroke-emerald-500', dash: undefined, pill: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800', bar: 'border-emerald-500 border-solid' },
  relay: { line: 'stroke-violet-400', dash: '6 5', pill: 'bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-950/40 dark:text-violet-300 dark:border-violet-800', bar: 'border-violet-400 border-dashed' },
  warn: { line: 'stroke-amber-300 dark:stroke-amber-700', dash: '2 5', pill: 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800', bar: 'border-amber-300 dark:border-amber-700 border-dotted' },
  off: { line: 'stroke-zinc-300 dark:stroke-zinc-600', dash: '2 5', pill: 'bg-zinc-50 text-zinc-400 border-zinc-200 dark:bg-zinc-900 dark:border-zinc-700', bar: 'border-zinc-300 dark:border-zinc-600 border-dotted' },
};

/**
 * @param {{ devices: object[], isSelf: (d) => boolean, titleOf: (d) => string,
 *   renderSelf: (selfDevice: object|null, info: { serving: number }) => React.ReactNode,
 *   renderCard: (row: { key, device, title, online, kind }) => React.ReactNode }} props
 */
export default function DeviceConnectionMap({ focus, devices = [], isSelf = () => false, titleOf = (d) => d.name || d.device_id, renderSelf, renderCard, onCleanStale }) {
  const { t } = useLang();
  // 2 秒问一次：地址簿一到就画，不用干等别的页面用的 10 秒
  const mesh = useMeshDevices({ intervalMs: 2000 });
  const [why, setWhy] = useState('');          // 点开了哪一行「为什么没连上」
  const [showStale, setShowStale] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [selection, select] = useState(null);  // 拓扑里点开的那台，下面展开详情
  const boxRef = useRef(null);
  // 先按窗口估一下，量到内容区后再改，避免先画出一列大卡片再跳成拓扑
  const [wide, setWide] = useState(() => typeof window !== 'undefined' && window.innerWidth >= 900);
  useEffect(() => {
    const el = boxRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const apply = () => setWide(el.clientWidth >= WIDE_AT);
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, [mesh.loading, mesh.addressBookReady]);
  // 通路或云端地址簿还没回来：先出加载图。地址簿确定之前不按账号设备画，避免换了账号的设备闪一下。
  if (mesh.loading || mesh.addressBookReady === false) return <DeviceConnectionMapLoading />;
  const meshOthers = mesh.others || [];
  const self = mesh.self;
  // 云端地址簿拉到之后，只画名单里的。换了账号的设备即使 mesh 还连着，也不出现在图上。
  const book = Array.isArray(mesh.addressBook) ? new Set(mesh.addressBook.map((id) => String(id))) : null;
  const inBook = (ids) => {
    if (!book) return true;
    return (Array.isArray(ids) ? ids : [ids]).filter(Boolean).some((id) => book.has(String(id)));
  };

  // 认这台电脑：先按设备号（isSelf），认不出时按设备网络里本机的名字
  const selfNames = new Set([self?.label, self?.name, ...(self?.aliases || [])].filter(Boolean).map(norm));
  const selfAcc = devices.find(isSelf) || (selfNames.size ? devices.find((d) => selfNames.has(norm(titleOf(d))) || selfNames.has(norm(d.name))) : null);
  const isMe = (d) => (selfAcc ? d === selfAcc : isSelf(d));
  // 同一台电脑换过设备号时，mesh 里还会留着另一个号。那不是旁边的另一台。
  const selfIds = new Set((selfAcc ? (selfAcc.device_ids?.length ? selfAcc.device_ids : [selfAcc.device_id]) : []).filter(Boolean).map(String));

  // 同一台电脑：设备号对上，或名字和系统是同一台。darwin / macOS、换了 IP 都不算另一台。
  const machineKey = (name, platform, deviceId) => deviceIdentityKey({ name, platform, device_id: deviceId });
  const sameMachine = (d, m) => {
    const ids = new Set((d.device_ids?.length ? d.device_ids : [d.device_id]).filter(Boolean).map(String));
    if (ids.has(String(m.device_id))) return true;
    const a = machineKey(titleOf(d) || d.name, d.platform, d.device_id);
    const b = machineKey(m.label || m.name, m.platform, m.device_id);
    if (a && b && !a.startsWith('id:') && a === b) return true;
    // 一边还没报系统：同名且不是占位名，仍是这一台换了地址
    const aName = norm(titleOf(d) || d.name);
    const bName = norm(m.label || m.name);
    if (!aName || aName !== bName || a.startsWith('id:')) return false;
    return !norm(d.platform) || !norm(m.platform);
  };
  // 已经连上的优先；都没连上时用最近出现的，这样新 IP 盖过旧地址
  const betterMesh = (a, b) => {
    if (!b) return a;
    const rank = (m) => (m?.online && (m.connection === 'direct' || m.connection === 'relay') ? 2 : m?.online ? 1 : 0);
    const diff = rank(a) - rank(b);
    if (diff) return diff > 0 ? a : b;
    return (a.last_seen_sec_ago ?? 1e12) <= (b.last_seen_sec_ago ?? 1e12) ? a : b;
  };
  const used = new Set();
  // 右边只画地址簿里的其他设备。本机在左边，没有电脑名的 CLI 云端不会放进地址簿。
  const rows = devices.filter((d) => !isMe(d) && inBook(d.device_ids?.length ? d.device_ids : [d.device_id])).map((d) => {
    let m = null;
    for (const peer of meshOthers) {
      if (!sameMachine(d, peer)) continue;
      used.add(peer.device_id);
      m = betterMesh(peer, m);
    }
    return { key: d.device_id, device: d, title: titleOf(d), online: !!d.online || !!m?.online, m };
  });
  // 设备网络里有、账号列表里还没有的，只有地址簿里有才画。不在地址簿里的是别的账号。
  for (const m of meshOthers) {
    if (used.has(m.device_id) || selfIds.has(String(m.device_id)) || !inBook(m.device_id)) continue;
    const title = m.label || m.name || m.device_id;
    const key = machineKey(title, m.platform, m.device_id);
    const prev = key ? rows.find((r) => machineKey(r.title, r.device?.platform || r.m?.platform, r.device?.device_id) === key) : null;
    if (prev) {
      prev.m = betterMesh(m, prev.m);
      prev.online = !!prev.online || !!m.online;
      continue;
    }
    rows.push({ key: `mesh-${m.device_id}`, device: null, title, online: !!m.online, m });
  }
  // 地址簿里有、上面还没画出来的，也占一行。拓扑和「地址簿里 N 台」用同一份名单。
  const bookEntries = Array.isArray(mesh.addressBookDevices) ? mesh.addressBookDevices : null;
  if (bookEntries) {
    const covered = new Set();
    const cover = (id) => { if (id) covered.add(String(id)); };
    // 只留当前这台在左边。地址簿里的其他设备号都画到右边，台数才对得上。
    cover(self?.device_id || selfAcc?.device_id);
    for (const r of rows) {
      cover(r.device?.device_id);
      cover(r.m?.device_id);
      for (const id of r.device?.device_ids || []) cover(id);
    }
    for (const entry of bookEntries) {
      const id = String(entry.device_id || '');
      if (!id || covered.has(id)) continue;
      covered.add(id);
      const peer = meshOthers.find((m) => String(m.device_id) === id);
      const missed = (mesh.unreached || []).find((u) => String(u.device_id) === id);
      rows.push({
        key: `book-${id}`,
        device: null,
        title: entry.name || missed?.name || id,
        online: !!peer?.online,
        m: peer || (missed ? { device_id: id, name: missed.name || entry.name || '', online: false, diag: missed } : null),
      });
    }
  }
  rows.sort((a, b) => (b.online - a.online) || a.title.localeCompare(b.title));
  // 很久没出现的收起来：离线、最后一次在线超过 STALE_DAYS 天
  const now = Date.now();
  const isStale = (r) => !r.online && r.device && lastSeenMs(r.device) && now - lastSeenMs(r.device) > STALE_DAYS * DAY;
  const stale = rows.filter(isStale);
  const match = focus?.id && rows.find(r => r.m?.device_id === focus.id ||
    r.device?.device_id === focus.id || r.device?.device_ids?.includes(focus.id));
  const focused = focus?.id && focus.id === self?.device_id ? 'self' : match?.key;
  const openKey = selection && selection.request === focus?.key ? selection.key : focused;
  const visible = showStale ? rows : rows.filter(r => !isStale(r) || r.key === openKey);
  // Only draw reported relay edges. An unreachable machine need not be powered off.
  const parent = new Map(visible.map(r => [r, relayParent(r, visible)]));
  const children = r => visible.filter(item => parent.get(item) === r);
  const shown = visible.filter(r => !parent.get(r)).flatMap(r => [r, ...children(r)]);

  const kindOf = (r) => {
    const m = r.m;
    if (m && m.online && m.connection === 'direct') return 'direct';
    if (m && m.online && m.connection === 'relay') return m.via?.kind === 'official' ? 'official' : 'device';
    if (!r.online) return 'offline';
    if (!mesh.enabled) return 'meshOff';
    // 开关是开的，节点还在连（Docker 走官方中继，不靠容器里的局域网地址）
    if (mesh.ready === false) return 'starting';
    return 'notConnected';
  };
  const rtt = (r) => (Number.isFinite(r.m?.rtt_ms) ? ` · ${Math.round(r.m.rtt_ms)}ms` : '');
  const label = (r, k) => (k === 'direct' ? `${t(`profile.conn.addr.${ADDR[r.m?.addr_kind] || 'lan'}`)}${rtt(r)}`
    : k === 'official' ? `${t('profile.conn.official')}${rtt(r)}`
      : k === 'device' ? `${t('profile.conn.viaDevice', { name: r.m?.via?.label || r.m?.via?.device_id || '?' })}${rtt(r)}`
        : k === 'offline' ? t('profile.conn.offline')
          : k === 'meshOff' ? t('profile.conn.meshOff')
            : k === 'starting' ? t('profile.conn.starting') : t('profile.conn.notConnected'));
  const toneOf = (k) => (k === 'direct' ? 'direct' : k === 'official' || k === 'device' ? 'relay' : k === 'offline' ? 'off' : 'warn');
  const serving = Number(self?.relay?.sessions) || 0;

  const H = Math.max(shown.length, 1) * ROW;
  const ySelf = H / 2;

  /** 为什么没连上：一条条写出来（试过哪些路、各卡在哪） */
  const reasonsOf = (r, k) => {
    const out = [];
    if (k === 'offline') {
      const ms = lastSeenMs(r.device);
      out.push(ms ? t('profile.conn.whyOfflineSince', { when: new Date(ms).toLocaleString() }) : t('profile.conn.whyOffline'));
      return out;
    }
    if (k === 'meshOff') { out.push(t('profile.conn.whyMeshOff')); return out; }
    if (k === 'starting') { out.push(mesh.error || t('profile.conn.whyStarting')); return out; }
    const d = r.m?.diag || (mesh.unreached || []).find((u) => (u.device_id && r.m && u.device_id === r.m.device_id) || norm(u.name) === norm(r.title)) || null;
    if (!r.m && !d) out.push(t('profile.conn.whyNotInMesh'));
    if (d?.relay_wait) out.push(t('profile.conn.whyRelayWait'));
    else if (d?.waiting) out.push(t('profile.conn.whyWaiting'));
    for (const a of d?.attempts || []) out.push(a.ok ? t('profile.conn.whyTriedOk', { addr: a.addr }) : t('profile.conn.whyTried', { addr: a.addr, error: a.error }));
    if (d && !(d.attempts || []).length && !d.waiting) out.push(t('profile.conn.whyNoAddr'));
    const off = mesh.official;
    // 已有自己的中继时，官方中继连不上不代表这条路走不通
    const ownRelay = (mesh.relay && mesh.relay.using && mesh.relay.using !== 'official')
      || (mesh.devices || []).some((x) => x.relay?.enabled);
    if (!ownRelay && off && off.configured && !off.connected) out.push(t('profile.conn.whyOfficialDown'));
    else if (!ownRelay && off && off.connected && d && !d.on_official) out.push(t('profile.conn.whyNotOnOfficial'));
    return out.length ? out : [t('profile.conn.whyUnknown')];
  };
  const whyRow = shown.find((r) => r.key === why);
  // 已经连上就收起「为什么连不上」，避免线路恢复后还写着「还在连」
  const whyLive = whyRow && !['direct', 'official', 'device'].includes(kindOf(whyRow)) ? whyRow : null;
  const toggleOpen = (key) => select({request:focus?.key, key:openKey === key ? '' : key});
  const selfInfo = {
    serving,
    ip: self?.ip || '',
    meshName: self?.label || self?.name || '',
    platform: self?.platform || '',
    version: self?.version || '',
  };
  const openRow = openKey && openKey !== 'self' ? shown.find((r) => r.key === openKey) : null;
  return (
    <div ref={boxRef} className="space-y-2 min-w-0">
    {/* 窄屏改成上下排：横排时本机卡片和连接标签会把右边挤成一字宽 */}
    <div className={`flex min-w-0 ${wide ? 'flex-row items-stretch gap-0' : 'flex-col gap-3'}`}>
      {/* 这台电脑 */}
      <div className={`min-w-0 ${wide ? 'w-40 shrink-0 flex items-center min-h-[52px]' : 'w-full'}`}>
        <div className="w-full">{renderSelf?.(selfAcc || null, {
          ...selfInfo,
          compact: true,
          selected: openKey === 'self',
          onSelect: () => toggleOpen('self'),
        })}</div>
      </div>
      {shown.length === 0 ? (
        <div className={`flex items-center text-xs text-zinc-400 dark:text-zinc-500 ${wide ? 'pl-4' : ''}`}>{t('profile.conn.empty')}</div>
      ) : (
        <>
          {/* 从这台电脑散开的线，窄屏不画 */}
          {wide && (
            <svg className="shrink-0" width={LINK_W} height={H} viewBox={`0 0 ${LINK_W} ${H}`} aria-hidden>
              {shown.map((r, i) => {
                const y = i * ROW + ROW / 2;
                const tone = TONE[toneOf(kindOf(r))];
                const hub = parent.get(r);
                if (hub) {
                  const from = shown.indexOf(hub) * ROW + ROW / 2;
                  return <path key={r.key} d={`M ${LINK_W} ${from} h -10 V ${y} h 10`}
                    fill="none" className={`${tone.line} stroke-[1.6]`} strokeDasharray={tone.dash} />;
                }
                return <path key={r.key} d={`M 0 ${ySelf} C ${LINK_W * 0.55} ${ySelf}, ${LINK_W * 0.45} ${y}, ${LINK_W} ${y}`} fill="none" className={`${tone.line} stroke-[1.6]`} strokeDasharray={tone.dash} strokeLinecap="round" />;
              })}
            </svg>
          )}
          {/* 每台设备：窄屏先写怎么连的，再放整宽卡片 */}
          <div className={`flex-1 min-w-0 ${wide ? '' : 'flex flex-col gap-3 border-l border-zinc-300 dark:border-zinc-700 ml-3 pl-3'}`}>
            {shown.map((r) => {
              const k = kindOf(r);
              const tone = TONE[toneOf(k)];
              const canWhy = k === 'notConnected' || k === 'offline' || k === 'meshOff' || k === 'starting';
              return (
                <div key={r.key} className={`min-w-0 ${!wide && parent.get(r) ? 'ml-4 border-l border-dashed border-violet-400 pl-3' : ''} ${wide ? 'flex flex-row items-center gap-0 h-[52px]' : 'flex flex-col gap-1'}`}>
                  {/* 宽屏标签列定宽，右边卡片才对齐 */}
                  <span className={`flex items-center max-w-full ${wide ? 'shrink-0 w-40' : ''}`}>
                    <span className={`${wide ? 'block' : 'hidden'} flex-1 border-t-[1.6px] ${tone.bar}`} aria-hidden />
                    {canWhy ? (
                      <button type="button" onClick={() => setWhy(why === r.key ? '' : r.key)} aria-expanded={why === r.key}
                        title={t('profile.conn.whyTitle')}
                        className={`min-w-0 max-w-full truncate text-[11px] whitespace-nowrap px-2 py-0.5 rounded-full border ${tone.pill} hover:brightness-95 ${wide ? 'shrink-0' : ''}`}>
                        {label(r, k)} <span className="opacity-60">?</span>
                      </button>
                    ) : parent.get(r) ? (
                      <button type="button" className={`truncate text-[11px] px-2 py-0.5 rounded-full border ${tone.pill}`}
                        title={label(r,k)} onClick={() => toggleOpen(parent.get(r).key)}>↳ {label(r,k)}</button>
                    ) : (
                      <span className={`min-w-0 max-w-full truncate text-[11px] whitespace-nowrap px-2 py-0.5 rounded-full border ${tone.pill} ${wide ? 'shrink-0' : ''}`}>{label(r, k)}</span>
                    )}
                    <span className={`${wide ? 'block' : 'hidden'} flex-1 border-t-[1.6px] ${tone.bar}`} aria-hidden />
                  </span>
                  <span className={`${wide ? 'block' : 'hidden'} w-3 shrink-0 border-t-[1.6px] ${tone.bar}`} aria-hidden />
                  <div className={`min-w-0 ${wide ? 'w-40 shrink-0' : 'w-full'}`}>{renderCard?.({
                    ...r,
                    kind: k,
                    compact: true,
                    selected: openKey === r.key,
                    onSelect: () => toggleOpen(r.key),
                  })}</div>
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
    {openKey === 'self' && (
      <div className="max-w-xl">{renderSelf?.(selfAcc || null, selfInfo)}</div>
    )}
    {openRow && (
      <div className="max-w-xl">{renderCard?.({ ...openRow, kind: kindOf(openRow) })}</div>
    )}
    {(openKey === 'self' || openRow) && <DeviceWork key={openKey}
      device={openRow ? openRow.m : self} peers={mesh.devices}
      reachable={!mesh.stale && !mesh.error && (!openRow || ['direct','device','official'].includes(kindOf(openRow)))}
      downstream={openRow ? children(openRow).map(r => r.title) : []} />}
    {whyLive && (
      <div className="rounded-lg border border-zinc-200 dark:border-zinc-700 px-3 py-2 space-y-1">
        <p className="m-0 text-xs font-medium text-zinc-700 dark:text-zinc-200">{t('profile.conn.whyOf', { name: whyLive.title })}</p>
        <ul className="m-0 pl-4 space-y-0.5 text-[11px] text-zinc-600 dark:text-zinc-300">
          {reasonsOf(whyLive, kindOf(whyLive)).map((line, i) => <li key={i}>{line}</li>)}
        </ul>
      </div>
    )}
    {stale.length > 0 && (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-500 dark:text-zinc-400">
        <span>{t('profile.conn.stale', { n: stale.length, names: stale.slice(0, 3).map((r) => r.title).join('、'), days: Math.max(...stale.map((r) => Math.floor((now - lastSeenMs(r.device)) / DAY))) })}</span>
        <button type="button" onClick={() => setShowStale((v) => !v)} className="text-blue-600 dark:text-blue-400 hover:underline">
          {showStale ? t('profile.conn.staleHide') : t('profile.conn.staleShow')}
        </button>
        {onCleanStale && (
          <button type="button" disabled={cleaning}
            onClick={async () => { setCleaning(true); try { await onCleanStale(stale.map((r) => r.device)); } finally { setCleaning(false); } }}
            className="text-red-500 hover:underline disabled:opacity-50">
            {cleaning ? t('profile.conn.staleCleaning') : t('profile.conn.staleClean')}
          </button>
        )}
      </div>
    )}
    </div>
  );
}
