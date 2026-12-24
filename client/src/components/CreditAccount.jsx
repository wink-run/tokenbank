import AccountPro from './ProMembership';
import React, { useEffect, useState } from 'react';
import { useAuth } from '../store/index';
import { useLang } from '../store/lang';
import { usePageActive } from '../hooks/usePageActivity';
import { formatServerTime } from '../lib/datetime';
import { getTransactions, checkin, getCheckinStatus, getPurchaseOrders, createPurchaseOrder, spin, getSpinStatus } from '../api/client';

function CheckinCard({ onSuccess }) {
  const { t } = useLang();
  const [status,   setStatus]   = useState(null);
  const [checking, setChecking] = useState(false);
  const [msg,      setMsg]      = useState('');

  useEffect(() => { getCheckinStatus().then(r => setStatus(r.data)).catch(() => {}); }, []);

  async function handleCheckin() {
    setChecking(true); setMsg('');
    try {
      const r = await checkin();
      setMsg(`+${r.data.credits} ${t('credits.unit')}`);
      setStatus(s => ({ ...s, checked_in_today: true }));
      onSuccess?.();
    } catch (e) { setMsg(e.response?.data?.detail || t('profile.checkin.failed')); }
    finally { setChecking(false); }
  }

  const done = status?.checked_in_today;
  return (
    <div className="tb-soft-card rounded-xl px-4 py-4 flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <span className="text-xl select-none">📅</span>
        <p className="text-sm font-medium text-zinc-700 dark:text-zinc-200">{t('profile.checkin.title')}</p>
      </div>
      <p className="text-xs text-zinc-400 dark:text-zinc-500">
        {status === null ? t('profile.checkin.loading') : done ? t('profile.checkin.done', { n: status.credits_today }) : t('profile.checkin.reward', { n: status.reward })}
      </p>
      {msg && <span className={`text-xs font-medium ${msg.startsWith('+') ? 'text-green-600 dark:text-green-400' : 'text-red-500'}`}>{msg}</span>}
      <button onClick={handleCheckin} disabled={checking || done}
        className={`min-h-11 sm:min-h-9 py-1.5 rounded-lg text-sm font-medium transition-colors ${done ? 'bg-zinc-100 dark:bg-zinc-700 text-zinc-400 cursor-default' : 'bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-white dark:text-zinc-900 text-white'} disabled:opacity-60`}>
        {checking ? t('profile.checkin.checking') : done ? t('profile.checkin.doneBtn') : t('profile.checkin.btn')}
      </button>
    </div>
  );
}

function SpinCard({ onSuccess }) {
  const { t } = useLang();
  const [status,  setStatus]  = useState(null);
  const [spinning,setSpinning]= useState(false);
  const [msg,     setMsg]     = useState('');

  useEffect(() => { getSpinStatus().then(r => setStatus(r.data)).catch(() => {}); }, []);

  async function handleSpin() {
    if (spinning || status?.spins_left === 0) return;
    setSpinning(true); setMsg('');
    try {
      const r = await spin();
      setMsg(`+${r.data.credits} ${t('credits.unit')}`);
      setStatus(s => ({ ...s, spins_left: r.data.spins_left }));
      onSuccess?.();
    } catch (e) { setMsg(e.response?.data?.detail || t('profile.spin.failed')); }
    finally { setSpinning(false); }
  }

  const exhausted = status?.spins_left === 0;
  return (
    <div className="tb-soft-card rounded-xl px-4 py-4 flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <span className="text-xl select-none">🎡</span>
        <p className="text-sm font-medium text-zinc-700 dark:text-zinc-200">{t('profile.spin.title')}</p>
      </div>
      <p className="text-xs text-zinc-400 dark:text-zinc-500">
        {status === null ? t('profile.checkin.loading') : exhausted ? t('profile.spin.exhausted') : t('profile.spin.left', { n: status.spins_left })}
      </p>
      {msg && <span className={`text-xs font-medium ${msg.startsWith('+') ? 'text-green-600 dark:text-green-400' : 'text-red-500'}`}>{msg}</span>}
      <button onClick={handleSpin} disabled={spinning || exhausted || !status}
        className={`min-h-11 sm:min-h-9 py-1.5 rounded-lg text-sm font-medium transition-colors ${exhausted ? 'bg-zinc-100 dark:bg-zinc-700 text-zinc-400 cursor-default' : 'bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-white dark:text-zinc-900 text-white'} disabled:opacity-60`}>
        {spinning ? t('profile.spin.spinning') : exhausted ? t('profile.spin.tomorrow') : t('profile.spin.btn')}
      </button>
    </div>
  );
}

export default function CreditAccount({ user }) {
  const { t } = useLang();
  const { refreshUser } = useAuth();
  const active = usePageActive();
  const [txs,      setTxs]      = useState([]);
  const [adminInfo,setAdminInfo]= useState('');
  const [contact,  setContact]  = useState('');
  const [note,     setNote]     = useState('');
  const [submitting,setSubmitting]=useState(false);
  const [orderMsg, setOrderMsg] = useState('');
  const [orderMsgOk,setOrderMsgOk]=useState(false);
  const [creditsOpen,setCreditsOpen]=useState(false);
  useEffect(() => {
    if (!active || !user) return;
    let alive = true;
    refreshUser();
    getTransactions().then(r => { if (alive) setTxs(r.data.transactions || []); }).catch(() => {});
    getPurchaseOrders().then(r => {
      if (!alive) return;
      setAdminInfo(String(r.data.contact_info || ''));
    }).catch(() => {});
    return () => { alive = false; };
  }, [active, user?.id]);


  async function handleOrder(e) {
    e.preventDefault();
    if (submitting || !contact.trim()) return;
    setSubmitting(true); setOrderMsg('');
    try {
      const r = await createPurchaseOrder(0, `联系方式：${contact.trim()}${note.trim() ? `；${note.trim()}` : ''}`);
      setOrderMsgOk(true); setOrderMsg(t('profile.purchase.success'));
      if (r.data.contact_info) setAdminInfo(String(r.data.contact_info));
      setContact(''); setNote('');
    } catch (err) {
      setOrderMsgOk(false); setOrderMsg(err.response?.data?.detail || t('profile.purchase.failed'));
    } finally { setSubmitting(false); }
  }

  return (
    <>
      <div className="flex items-center justify-between">
        <div>
          <p className="text-2xl font-bold text-zinc-900 dark:text-zinc-100 tabular-nums">
            💎 {Math.floor(user?.credits_balance ?? 0).toLocaleString()}
          </p>
          <p className="text-xs text-gray-400 mt-1">
            {t('accounts.totalEarned')}{' '}
            <span className="text-green-600">+{Math.floor(user?.credits_earned ?? 0).toLocaleString()}</span>
            {' / '}
            <span className="text-red-500">-{Math.floor(user?.credits_spent ?? 0).toLocaleString()}</span>
          </p>
        </div>
        <button type="button" onClick={() => setCreditsOpen(v => !v)} aria-expanded={creditsOpen}
          className="min-h-11 px-1 text-xs text-blue-600 dark:text-blue-400">
          {creditsOpen ? t('accounts.collapseDetail') : t('accounts.expandDetail')}
        </button>
      </div>

      <AccountPro onRefresh={refreshUser} />
      {creditsOpen && (
        <div className="space-y-3 pt-2 border-t border-zinc-100 dark:border-zinc-800">
          <h3 className="text-sm font-medium text-gray-600 dark:text-gray-300">{t('accounts.creditsLedger')}</h3>
          {txs.length === 0 ? (
            <p className="text-sm text-gray-400">{t('accounts.noRecords')}</p>
          ) : txs.slice(0, 10).map(tx => (
            <div key={tx.id} className="flex items-center justify-between text-sm">
              <div>
                <span className="text-gray-700 dark:text-gray-300">
                  {t(`accounts.tx.${tx.type}`) !== `accounts.tx.${tx.type}` ? t(`accounts.tx.${tx.type}`) : tx.type}{tx.model_name ? ` · ${tx.model_name}` : ''}
                </span>
                <span className="text-xs text-gray-400 ml-2">{formatServerTime(tx.created_at)}</span>
              </div>
              <span className={`font-medium ${(tx.delta ?? 0) >= 0 ? 'text-green-600' : 'text-red-500'}`}>
                {(tx.delta ?? 0) >= 0 ? '+' : ''}{(tx.delta ?? 0).toFixed(1)}
              </span>
            </div>
          ))}
          <div className="border-t border-zinc-100 dark:border-zinc-700 pt-4 space-y-3">
            <h3 className="text-sm font-medium text-zinc-600 dark:text-zinc-300">{t('profile.purchase.title')}</h3>
            <form onSubmit={handleOrder} className="space-y-2">
              <input value={contact} onChange={e => setContact(e.target.value)} placeholder={t('profile.purchase.contact')} required
                className="w-full bg-zinc-100 dark:bg-zinc-700 border border-zinc-200 dark:border-zinc-600 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-zinc-900 dark:focus:border-zinc-100 text-zinc-900 dark:text-zinc-100 placeholder-zinc-400" />
              <input value={note} onChange={e => setNote(e.target.value)} placeholder={t('profile.purchase.note')}
                className="w-full bg-zinc-100 dark:bg-zinc-700 border border-zinc-200 dark:border-zinc-600 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-zinc-900 dark:focus:border-zinc-100 text-zinc-900 dark:text-zinc-100 placeholder-zinc-400" />
              <button type="submit" disabled={submitting || !contact.trim()}
                className="w-full py-2 rounded-lg text-sm font-medium bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-white dark:text-zinc-900 disabled:opacity-50 text-white">
                {submitting ? t('profile.purchase.submitting') : t('profile.purchase.submit')}
              </button>
            </form>
            {orderMsg && <p className={`text-sm ${orderMsgOk ? 'text-green-600 dark:text-green-400' : 'text-red-500'}`}>{orderMsg}</p>}
            {adminInfo && <div className="text-xs text-zinc-600 dark:text-zinc-300 bg-zinc-50 dark:bg-zinc-900 rounded-lg px-3 py-2 whitespace-pre-wrap">{adminInfo}</div>}
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2">
        <CheckinCard onSuccess={refreshUser} />
        <SpinCard onSuccess={refreshUser} />
      </div>
      <p className="text-xs text-gray-400">{t('accounts.p2pHint')}</p>
    </>
  );
}
