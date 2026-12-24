import React, { useEffect, useState } from 'react';
import { useLang } from '../store/lang';
import { isNativeApp } from '../platform/native';
import { proBase, usePro, proRequest, store, deliver } from '../api/pro';
import { getReportedDeviceId } from '../hooks/useDeviceReporter';

const button = 'rounded-lg px-3 py-2 bg-blue-600 text-white text-sm disabled:opacity-50';
const textBtn = 'text-blue-600 dark:text-blue-400 py-2 disabled:opacity-50';
// LAN-hosted Web clients may lack the secure-context randomUUID API.
function orderId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}
const date = seconds => new Date(seconds * 1000).toLocaleDateString();

export function ProMembership({ state, onRefresh }) {
  const { lang } = useLang();
  const tr = (zh, en) => lang === 'zh' ? zh : en;
  const [open, expand] = useState(false);
  const [months, select] = useState(1);
  const [items, products] = useState(null);
  const [busy, working] = useState(false);
  const [message, show] = useState('');
  const ios = window.Capacitor?.getPlatform?.() === 'ios';
  useEffect(() => {
    if (ios && open && state?.store_ready) store.products().then(r => products(r.items)).catch(() => products([]));
  }, [open, ios, state?.store_ready]);
  if (!state) return null;
  const apple = state.apple_until * 1000 > Date.now();
  async function run(action) {
    if (busy) return;
    working(true);
    show('');
    try {
      if (action === 'exchange') {
        const cost = (state.price * months).toLocaleString();
        if (!window.confirm(tr(`确认使用 ${cost} 积分兑换 ${months} 个月 Pro？`, `Redeem ${cost} credits for ${months} month(s) of Pro?`))) return;
        const key = 'pro.order.' + state.account_token + '.' + months + '.' + state.price;
        const request_id = localStorage.getItem(key) || orderId();
        localStorage.setItem(key, request_id);
        await proRequest('/exchange', { months, price: state.price, request_id });
        localStorage.removeItem(key);
        onRefresh?.();
      } else if (action === 'manage') {
        await store.manage();
        return;
      } else {
        const result = action === 'restore' ? await store.sync({ restore: true })
          : await store.buy({ id: action, token: state.account_token });
        if (result.cancelled) return;
        if (result.pending) return show(tr('等待 Apple 批准', 'Awaiting approval'));
        if (!result.items?.length) return show(tr('没有可恢复的订阅', 'No purchases to restore'));
        await deliver(result);
      }
      show(tr('会员权益已更新', 'Membership updated'));
    } catch (e) {
      window.dispatchEvent(new Event('tb:pro'));
      show(({
        insufficient_credits: tr('积分不足', 'Insufficient credits'),
        price_changed: tr('价格已更新，请重新确认', 'Price changed. Please confirm again.'),
        account_mismatch: tr('请登录购买时的 TokenBank 账号恢复订阅', 'Restore with the original TokenBank account.'),
      })[e.message] || tr('暂时无法同步，请稍后重试。已付款可恢复购买。', 'Unable to sync. Retry or restore your purchase.'));
    } finally { working(false); }
  }
  return <section className="rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 text-sm px-3">
    <button type="button" className="w-full flex items-center justify-between gap-2 py-3" aria-expanded={open} onClick={() => expand(!open)}>
      <strong>TokenBank Pro</strong>
      <span className={state.active ? 'text-green-600' : 'text-blue-500'}>
        {state.active ? tr('有效至 ', 'Until ') + date(state.until) : tr('开通 Pro', 'Get Pro')} {open ? '⌃' : '›'}
      </span>
    </button>
    {open && <div className="space-y-3 pb-3">
      <p>{tr('通过官方中继远程连接在线设备、调用智能体 API，无需公网 IP。同一账号下所有设备共享。', 'Connect to online devices and call agent APIs without a public IP. Shared across your account.')}</p>
      {apple && <p>Apple · {state.renew === false ? tr('已取消续订', 'Renewal off') : tr('订阅中', 'Subscribed')} · {date(state.apple_until)}</p>}
      {ios ? <>
        {!apple && (!state.store_ready || items?.length === 0 ? <p>{tr('订阅暂不可用', 'Subscriptions unavailable')}</p> :
          <div className="flex gap-2">{items?.map(p => <button key={p.id} disabled={busy} className={button} onClick={() => run(p.id)}>
            {p.price} / {p.id.endsWith('monthly') ? tr('月', 'month') : tr('年', 'year')}
          </button>)}</div>)}
        <p className="text-xs text-zinc-500">{tr('订阅自动续费，可在 Apple 账户中取消。积分兑换的剩余时长在订阅结束后继续使用。', 'Renews automatically until canceled in your Apple account. Remaining redeemed time resumes after your subscription.')}</p>
        <div className="flex flex-wrap items-center gap-x-4 text-xs">
          <button className={textBtn} disabled={busy} onClick={() => run('restore')}>{tr('恢复购买','Restore')}</button>
          <button className={textBtn} disabled={busy} onClick={() => run('manage')}>{tr('管理订阅','Manage subscription')}</button>
          <a href={proBase() + '/privacy'} target="_blank" rel="noreferrer">{tr('隐私政策','Privacy')}</a>
          <a href="https://www.apple.com/legal/internet-services/itunes/dev/stdeula/" target="_blank" rel="noreferrer">{tr('使用条款','Terms')}</a>
        </div>
      </> : !isNativeApp() && !apple && (state.exchange ? <div className="flex items-center gap-3 flex-wrap">
        <select className="bg-transparent" value={months} onChange={e => select(Number(e.target.value))}>
          {[1,3,12].map(n => <option key={n} value={n}>{n} {tr('个月', n === 1 ? 'month' : 'months')}</option>)}
        </select>
        <button className={button} disabled={busy} onClick={() => run('exchange')}>
          {(state.price * months).toLocaleString()} {tr('积分兑换', 'credits · Redeem')}
        </button>
      </div> : <p>{tr('暂未开放兑换','Redemption unavailable')}</p>)}
      {message && <p role="status">{message}</p>}
    </div>}
  </section>;
}

export default function AccountPro(props) {
  const state = usePro();
  return <ProMembership state={state} {...props}/>;
}

export function AgentRelay({ onOrigin }) {
  const state = usePro();
  const { lang } = useLang();
  const zh = lang === 'zh';
  const device = state?.devices.find(d => d.id === getReportedDeviceId());
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const endpoint = device?.endpoint;
  const origin = endpoint && state.active && state.relay ? proBase() + '/relay/' + endpoint : '';
  useEffect(() => { onOrigin(origin); }, [origin, onOrigin]);
  if (!state || isNativeApp()) return null;
  async function change(enable) {
    if (!window.confirm(enable ? (zh ? '为本设备的智能体 API 开启公网访问？调用仍需 API Key。已有中继地址将失效。' : 'Publish device agent APIs with key authentication? Previous URL will expire.') : (zh ? '关闭后，现有中继地址将失效。' : 'Disable this relay URL?'))) return;
    setBusy(true);
    setMsg('');
    try { await proRequest('/endpoint', { device: device.id, enable }); }
    catch { setMsg(zh ? '操作失败，请刷新重试' : 'Update failed'); }
    finally { setBusy(false); }
  }
  return <div className="flex flex-wrap gap-x-3 items-center">
    <strong>{zh ? '官方中继 · Pro' : 'Official relay · Pro'}</strong>
    {!state.active ? (zh ? '可在积分账户开通' : 'Activate in Credits') :
      !state.relay ? (zh ? '服务已暂停' : 'Unavailable') :
      !device?.agent ? (zh ? '请开启设备网络及网关，等待连接' : 'Enable device network and gateway') :
      <button disabled={busy} className={textBtn} onClick={() => change(true)}>{endpoint ? (zh ? '更换地址' : 'Rotate') : (zh ? '开启' : 'Enable')}</button>}
    {endpoint && <button disabled={busy} className={textBtn} onClick={() => change(false)}>{zh ? '关闭' : 'Disable'}</button>}
    {origin && <code className="break-all select-all">{origin}/v1/agent</code>}
    {msg}
  </div>;
}
