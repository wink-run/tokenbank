// 删除账号：先展开说明，再输入当前密码。手机「我的」和桌面设置共用这一套。
import React, { useState } from 'react';
import { deleteAccount, formatApiError } from '../api/client';
import { clearLocalChats } from '../mobile/chatStore';
import { useAuth } from '../store/index';
import { useLang } from '../store/lang';

export default function DeleteAccount({ variant = 'desktop', beside = false }) {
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
    // 平时只留一行灰色小字，说明和确认放到点开之后
    if (!open) {
      return (
        <button type="button" onClick={() => setOpen(true)}
          className="w-full py-1 text-[13px] text-zinc-400 dark:text-zinc-500">
          {t('mobile.me.deleteAccount')}
        </button>
      );
    }
    return (
      <form onSubmit={submit} className="rounded-2xl bg-white dark:bg-zinc-900 border border-black/5 dark:border-white/10 px-3 py-3 space-y-2">
        <p className="text-[13px] leading-5 text-zinc-500 dark:text-zinc-400">{t('mobile.me.deleteHint')}</p>
        {passwordField}
        {err && <p className="text-[13px] text-red-600">{err}</p>}
        <div className="flex gap-2">
          <button type="button" onClick={close} className="flex-1 rounded-xl py-2 text-[15px] text-zinc-500">
            {t('mobile.me.deleteCancel')}
          </button>
          <button type="submit" disabled={busy} className="flex-1 rounded-xl border border-red-200 dark:border-red-900/60 py-2 text-[15px] text-red-600 disabled:opacity-50">
            {busy ? t('mobile.me.deleteBusy') : t('mobile.me.deleteConfirm')}
          </button>
        </div>
      </form>
    );
  }

  const trigger = (
    <button type="button" onClick={() => setOpen(true)}
      className="shrink-0 text-xs text-zinc-400 hover:text-zinc-500 dark:text-zinc-500 dark:hover:text-zinc-400">
      {t('mobile.me.deleteAccount')}
    </button>
  );
  const form = open ? (
    <form onSubmit={submit} className={beside ? 'basis-full space-y-2 pt-1' : 'space-y-2'}>
      <p className="text-xs text-gray-500 leading-5">{t('mobile.me.deleteHint')}</p>
      {passwordField}
      {err && <p className="text-xs text-red-600">{err}</p>}
      <div className="flex items-center gap-2">
        <button type="submit" disabled={busy}
          className="text-xs text-red-600 border border-red-200 dark:border-red-900/60 disabled:opacity-50 px-3 py-1.5 rounded-lg">
          {busy ? t('mobile.me.deleteBusy') : t('mobile.me.deleteConfirm')}
        </button>
        <button type="button" onClick={close} className="text-xs text-zinc-500 px-3 py-1.5">
          {t('mobile.me.deleteCancel')}
        </button>
      </div>
    </form>
  ) : null;
  // beside：触发字和退出按钮同一行，确认表单换到下一行
  if (beside) return <>{trigger}{form}</>;
  return (
    <div className="pt-1 pb-2">
      {!open ? trigger : form}
    </div>
  );
}
