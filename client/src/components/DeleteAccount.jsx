// 删除账号：先展开说明，再输入当前密码。手机「我的」和桌面设置共用这一套。
import React, { useState } from 'react';
import { deleteAccount, formatApiError } from '../api/client';
import { clearLocalChats } from '../mobile/chatStore';
import { useAuth } from '../store/index';
import { useLang } from '../store/lang';

export default function DeleteAccount({ variant = 'desktop' }) {
  const { t } = useLang();
  const { user, logout } = useAuth();
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  if (!user) return null;

  function close() {
    if (busy) return;
    setOpen(false);
    setPassword('');
    setErr('');
  }

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    if (!password) {
      setErr(t('mobile.me.deleteNeedPassword'));
      return;
    }
    setBusy(true);
    setErr('');
    try {
      await deleteAccount(password);
      // 云端账号已经没了，本机对话和登录态一起清掉
      clearLocalChats();
      logout();
    } catch (e2) {
      setErr(formatApiError(e2, t('mobile.me.deleteFailed')));
      setBusy(false);
    }
  }

  const passwordField = (
    <input
      type="password"
      value={password}
      onChange={(e) => setPassword(e.target.value)}
      placeholder={t('mobile.me.deletePassword')}
      autoComplete="current-password"
      autoCapitalize="none"
      autoCorrect="off"
      className={variant === 'mobile'
        ? 'w-full rounded-xl border border-black/10 dark:border-white/15 bg-transparent px-3 py-2 text-[16px] text-zinc-900 dark:text-zinc-100 outline-none'
        : 'w-full rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-1.5 text-sm text-zinc-900 dark:text-zinc-100 outline-none'}
    />
  );

  if (variant === 'mobile') {
    return (
      <div className="rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 px-3 py-3">
        {!open ? (
          <button type="button" onClick={() => setOpen(true)} className="w-full text-[15px] text-red-600">
            {t('mobile.me.deleteAccount')}
          </button>
        ) : (
          <form onSubmit={submit} className="space-y-2">
            <p className="text-[13px] leading-5 text-zinc-500 dark:text-zinc-400">{t('mobile.me.deleteHint')}</p>
            {passwordField}
            {err && <p className="text-[13px] text-red-600">{err}</p>}
            <div className="flex gap-2">
              <button type="button" onClick={close} className="flex-1 rounded-xl py-2 text-[15px] text-zinc-500">
                {t('mobile.me.deleteCancel')}
              </button>
              <button type="submit" disabled={busy} className="flex-1 rounded-xl bg-red-600 py-2 text-[15px] font-medium text-white disabled:opacity-50">
                {busy ? t('mobile.me.deleteBusy') : t('mobile.me.deleteConfirm')}
              </button>
            </div>
          </form>
        )}
      </div>
    );
  }

  return (
    <div className="px-5 py-4">
      {!open ? (
        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="text-sm text-red-600 dark:text-red-400">{t('mobile.me.deleteAccount')}</div>
            <div className="text-xs text-gray-500 mt-0.5">{t('mobile.me.deleteHint')}</div>
          </div>
          <button type="button" onClick={() => setOpen(true)}
            className="shrink-0 text-xs text-red-600 dark:text-red-400 bg-red-100 dark:bg-red-900/20 border border-red-300 dark:border-red-800/50 px-3 py-1.5 rounded-lg">
            {t('mobile.me.deleteAccount')}
          </button>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-2">
          <p className="text-xs text-gray-500 leading-5">{t('mobile.me.deleteHint')}</p>
          {passwordField}
          {err && <p className="text-xs text-red-600">{err}</p>}
          <div className="flex items-center gap-2">
            <button type="submit" disabled={busy}
              className="text-xs text-white bg-red-600 hover:bg-red-500 disabled:opacity-50 px-3 py-1.5 rounded-lg">
              {busy ? t('mobile.me.deleteBusy') : t('mobile.me.deleteConfirm')}
            </button>
            <button type="button" onClick={close} className="text-xs text-zinc-500 px-3 py-1.5">
              {t('mobile.me.deleteCancel')}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
