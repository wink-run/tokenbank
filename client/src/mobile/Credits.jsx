// 手机「我的」里的积分：签到、转盘、邀请好友，和点进去的积分明细。接口和网页版同一套（/user/checkin、/user/spin、/user/transactions）。
import React, { useEffect, useState } from 'react';
import { useLang } from '../store/lang';
import { useAuth } from '../store/index';
import { checkin, getCheckinStatus, spin, getSpinStatus, getTransactions } from '../api/client';
import { formatServerTime } from '../lib/datetime';
import { isNativeApp } from '../platform/native';

const errText = (e, fallback) => e?.response?.data?.detail || fallback;

/** 签到、转盘：两个格子并排，点一下就领 */
export function DailyRewards({ onEarned }) {
  const { t } = useLang();
  const [ck, setCk] = useState(null);
  const [sp, setSp] = useState(null);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState({ checkin: '', spin: '' });

  useEffect(() => {
    getCheckinStatus().then((r) => setCk(r.data)).catch(() => {});
    getSpinStatus().then((r) => setSp(r.data)).catch(() => {});
  }, []);

  const doCheckin = async () => {
    if (busy || ck?.checked_in_today) return;
    setBusy('checkin');
    try {
      const r = await checkin();
      setCk((s) => ({ ...s, checked_in_today: true, credits_today: r.data.credits }));
      setMsg((m) => ({ ...m, checkin: `+${r.data.credits}` }));
      onEarned?.();
    } catch (e) {
      setMsg((m) => ({ ...m, checkin: errText(e, t('mobile.credits.failed')) }));
    } finally { setBusy(''); }
  };

  const doSpin = async () => {
    if (busy || sp?.spins_left === 0) return;
    setBusy('spin');
    try {
      const r = await spin();
      setSp((s) => ({ ...s, spins_left: r.data.spins_left, spins_used: r.data.spins_used }));
      setMsg((m) => ({ ...m, spin: `+${r.data.credits}` }));
      onEarned?.();
    } catch (e) {
      setMsg((m) => ({ ...m, spin: errText(e, t('mobile.credits.failed')) }));
    } finally { setBusy(''); }
  };

  const ckDone = !!ck?.checked_in_today;
  const spOut = sp?.spins_left === 0;
  const tiles = [
    {
      key: 'checkin', icon: '📅', title: t('mobile.credits.checkin'),
      sub: ck == null ? '…' : ckDone ? t('mobile.credits.checkedIn', { n: ck.credits_today ?? '' }) : t('mobile.credits.checkinReward', { n: ck.reward ?? '' }),
      btn: busy === 'checkin' ? '…' : ckDone ? t('mobile.credits.checkedInBtn') : t('mobile.credits.checkinBtn'),
      off: ck == null || ckDone, onClick: doCheckin,
    },
    {
      key: 'spin', icon: '🎡', title: t('mobile.credits.spin'),
      sub: sp == null ? '…' : spOut ? t('mobile.credits.spinOut') : t('mobile.credits.spinLeft', { n: sp.spins_left }),
      btn: busy === 'spin' ? '…' : spOut ? t('mobile.credits.spinTomorrow') : t('mobile.credits.spinBtn'),
      off: sp == null || spOut, onClick: doSpin,
    },
  ];
  return (
    <div className="grid grid-cols-2 gap-3">
      {tiles.map((x) => {
        const m = msg[x.key];
        return (
          <div key={x.key} className="rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 p-3 flex flex-col gap-1">
            <div className="text-[15px] font-medium text-zinc-900 dark:text-zinc-100">{x.icon} {x.title}</div>
            <div className="text-[12px] text-zinc-500 dark:text-zinc-400 min-h-[18px] truncate">
              {m ? <span className={m.startsWith('+') ? 'text-green-600 dark:text-green-400 font-medium' : 'text-red-500'}>{m}</span> : x.sub}
            </div>
            <button type="button" onClick={x.onClick} disabled={x.off || !!busy}
              className={`mt-1 h-9 rounded-xl text-[14px] font-semibold ${x.off
                ? 'bg-zinc-100 dark:bg-zinc-800 text-zinc-400'
                : 'bg-zinc-900 dark:bg-white text-white dark:text-zinc-900 active:opacity-80'}`}>
              {x.btn}
            </button>
          </div>
        );
      })}
    </div>
  );
}

/** 「我的」页积分行的小提示：今天还没签到 / 还能抽奖就提醒去领，都领过了就说明积分从哪来 */
export function useRewardHint(enabled) {
  const { t } = useLang();
  const [ck, setCk] = useState(null);
  const [sp, setSp] = useState(null);
  useEffect(() => {
    if (!enabled) return;
    getCheckinStatus().then((r) => setCk(r.data)).catch(() => {});
    getSpinStatus().then((r) => setSp(r.data)).catch(() => {});
  }, [enabled]);
  if (!ck && !sp) return { ready: false, text: '' }; // 还没拉到就先不显示，免得闪一下
  if (ck && !ck.checked_in_today) return { ready: true, text: t('mobile.credits.hintCheckin', { n: ck.reward ?? '' }) };
  if (sp && sp.spins_left > 0) return { ready: true, text: t('mobile.credits.hintSpin', { n: sp.spins_left }) };
  return { ready: false, text: t('mobile.credits.hintEarn') };
}

/** 邀请好友：App 里直接复制链接（WebView 的系统分享不弹），网页版先试系统分享，不行再复制 */
export function inviteLink(server, code) {
  return code ? `${String(server || '').replace(/\/$/, '')}/app?ref=${encodeURIComponent(code)}` : '';
}

export async function shareInvite({ link, code, t }) {
  const text = t('mobile.credits.inviteText', { code });
  try {
    if (!isNativeApp() && navigator.share) {
      await navigator.share({ title: 'Token Bank', text, url: link });
      return '';
    }
  } catch (e) {
    if (e?.name === 'AbortError') return '';
  }
  try {
    await navigator.clipboard.writeText(link);
    return t('mobile.credits.inviteCopied');
  } catch {
    return link;
  }
}

const TX_TYPES = ['contribute', 'consume', 'referral', 'purchase', 'adjust', 'checkin', 'spin'];

/** 积分页：上面签到、转盘，下面最近 50 条明细 */
export function CreditsLedger({ onBack }) {
  const { t } = useLang();
  const [txs, setTxs] = useState(null);
  const [err, setErr] = useState(false);
  const { refreshUser } = useAuth();
  const load = () => getTransactions()
    .then((r) => { setErr(false); setTxs(r.data?.transactions || []); })
    .catch(() => { setErr(true); setTxs((v) => v || []); });
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // 领到积分：余额和明细一起刷新
  const onEarned = () => { refreshUser?.().catch(() => {}); load(); };
  const label = (type) => (TX_TYPES.includes(type) ? t(`mobile.credits.tx.${type}`) : type);
  const fmt = (n) => {
    const v = Number(n) || 0;
    return (Math.round(v * 100) / 100).toString();
  };
  return (
    <div className="h-full overflow-y-auto tb-ios-screen">
      <div className="sticky top-0 z-10 bg-zinc-100/90 dark:bg-zinc-950/90 backdrop-blur flex items-center px-2">
        <button type="button" onClick={onBack} aria-label="back"
          className="w-11 h-11 flex items-center justify-center text-blue-600 dark:text-blue-400">
          <svg viewBox="0 0 24 24" className="w-6 h-6" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="m15 18-6-6 6-6" /></svg>
        </button>
        <div className="flex-1 text-center text-[17px] font-semibold text-zinc-900 dark:text-zinc-100 pr-11">{t('mobile.credits.ledger')}</div>
      </div>
      <div className="px-4 pb-8 pt-2 flex flex-col gap-4">
        <DailyRewards onEarned={onEarned} />
        {txs == null ? (
          <div className="py-10 text-center text-zinc-400">…</div>
        ) : err ? (
          <div className="py-10 text-center text-[14px] text-red-500">{t('mobile.credits.ledgerFailed')}</div>
        ) : txs.length === 0 ? (
          <div className="py-10 text-center text-[14px] text-zinc-400">{t('mobile.credits.ledgerEmpty')}</div>
        ) : (
          <div className="rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 px-3 divide-y divide-zinc-900/5 dark:divide-white/10">
            {txs.map((tx) => {
              const d = Number(tx.delta) || 0;
              return (
                <div key={tx.id} className="flex items-center justify-between gap-3 py-3">
                  <div className="min-w-0">
                    <div className="text-[15px] text-zinc-900 dark:text-zinc-100 truncate">
                      {label(tx.type)}{tx.model_name ? ` · ${tx.model_name}` : ''}
                    </div>
                    <div className="text-[12px] text-zinc-400 truncate">
                      {formatServerTime(tx.created_at)}{tx.note ? ` · ${tx.note}` : ''}
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className={`text-[15px] font-medium tabular-nums ${d > 0 ? 'text-green-600 dark:text-green-400' : d < 0 ? 'text-red-500' : 'text-zinc-400'}`}>
                      {d > 0 ? '+' : ''}{fmt(d)}
                    </div>
                    <div className="text-[12px] text-zinc-400 tabular-nums">{t('mobile.credits.balanceAfter', { n: fmt(tx.balance) })}</div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
