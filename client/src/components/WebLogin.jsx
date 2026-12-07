// Docker / CLI 网页版：从别的机器打开后端时先登录（后端要求，见 cli/remote-auth.js）。
// 登录成功后端写 HttpOnly Cookie，整页重载后所有 /api 请求和事件流都自动带上。
import React, { useState } from 'react';
import { LangProvider, useLang } from '../store/lang';

/** 后端是否要求这台设备登录：旧版后端没有这个接口时当作不要求 */
export async function webLoginRequired() {
  try {
    const r = await fetch('/api/auth/status', { cache: 'no-store' });
    if (!r.ok) return false;
    const st = await r.json();
    return st?.product === 'tokenbank' && !!st.required && !st.authed;
  } catch {
    return false;
  }
}

function LoginForm() {
  const { t } = useLang();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setErr('');
    try {
      const r = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: username.trim(), password }),
      });
      if (r.ok) { window.location.reload(); return; }
      setErr(r.status === 429 ? 'too_many_attempts' : 'bad_credentials');
    } catch {
      setErr('unreachable');
    }
    setBusy(false);
  }

  const field = 'w-full rounded-xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-zinc-900 px-3 py-3 text-[15px] text-zinc-900 dark:text-zinc-100 outline-none focus:ring-2 focus:ring-zinc-900/20 dark:focus:ring-white/20';
  return (
    <div className="min-h-full flex items-center justify-center bg-zinc-100 dark:bg-zinc-950 p-6">
      <form onSubmit={submit} className="w-full max-w-sm flex flex-col gap-3">
        <h1 className="text-[22px] font-bold text-zinc-900 dark:text-zinc-100">Token Bank</h1>
        <p className="text-[13px] text-zinc-500 dark:text-zinc-400">{t('mobile.backend.err.auth')}</p>
        <input
          className={field}
          autoComplete="username"
          autoCapitalize="off"
          spellCheck={false}
          aria-label={t('mobile.backend.username')}
          placeholder={t('mobile.backend.username')}
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          autoFocus
        />
        <input
          className={field}
          type="password"
          autoComplete="current-password"
          aria-label={t('mobile.backend.password')}
          placeholder={t('mobile.backend.password')}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        {err && <div className="text-[13px] text-red-600">{t(`mobile.backend.err.${err}`)}</div>}
        <button
          type="submit"
          disabled={busy || !username.trim() || !password}
          className="rounded-xl bg-zinc-900 dark:bg-white py-3 text-[15px] font-semibold text-white dark:text-zinc-900 disabled:opacity-40"
        >
          {busy ? '…' : t('config.login')}
        </button>
      </form>
    </div>
  );
}

export default function WebLogin() {
  return <LangProvider><LoginForm /></LangProvider>;
}
