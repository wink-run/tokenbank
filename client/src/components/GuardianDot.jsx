import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useLang } from '../store/lang';

const POLL_MS = 60 * 1000;
const BUSY_POLL_MS = 4 * 1000;   // 正在执行时勤快一点，结束后动效及时停
// 两颗饱满四角星，小尺寸也能看清。颜色仍区分状态。
const SPARK = 'M12 .8C13.1 6.2 15.2 8.6 21.2 9.6 15.2 10.6 13.1 13 12 18.4 10.9 13 8.8 10.6 2.8 9.6 8.8 8.6 10.9 6.2 12 .8ZM18.4 13.2C18.9 15.4 19.8 16.4 22 17 19.8 17.6 18.9 18.6 18.4 20.8 17.9 18.6 17 17.6 14.8 17 17 16.4 17.9 15.4 18.4 13.2Z';
export const GUARDIAN_TONE = {
  ok: 'text-amber-500 drop-shadow-[0_0_4px_rgba(245,158,11,0.85)]',
  warn: 'text-amber-600 drop-shadow-[0_0_4px_rgba(217,119,6,0.8)]',
  off: 'text-zinc-400 dark:text-zinc-500',
};

export function GuardianSpark({ className }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden>
      <path d={SPARK} />
    </svg>
  );
}

/** 侧栏智能管家入口共用：轮询健康状态，未读和异常用来打标记 */
export function useGuardianHealth() {
  const { t } = useLang();
  const api = typeof window !== 'undefined' ? window.electronAPI?.guardian : null;
  const [health, setHealth] = useState(null);

  const load = useCallback(async () => {
    if (!api?.health) return;
    try {
      const h = await api.health();
      if (h && h.success !== false) setHealth(h);
    } catch { /* 拿不到就保持上一次 */ }
  }, [api]);

  const busy = (health?.busy || []).length > 0;
  useEffect(() => {
    load();
    const timer = setInterval(load, busy ? BUSY_POLL_MS : POLL_MS);
    const onFocus = () => load();
    window.addEventListener('focus', onFocus);
    // 设置页改了开关 / 执行应用后立即刷新
    window.addEventListener('tb-guardian-changed', onFocus);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('tb-guardian-changed', onFocus);
    };
  }, [load, busy]);

  const lv = health?.level || 'off';
  const unread = Number(health?.unread) || 0;
  const warn = lv === 'warn' || (health?.issues || []).length > 0;
  const label = !health ? ''
    : unread > 0
    ? t('guardian.dot.unread', { n: unread })
    : busy
    ? t('guardian.dot.busy', { what: health.busy.join('、') })
    : warn
    ? t('guardian.dot.warn', { n: (health.issues || []).length, first: health.issues?.[0]?.text || '' })
    : t(`guardian.dot.${lv}`);
  return { health, lv, unread, warn, busy, label };
}

/**
 * 旧入口：Logo 旁火花。侧栏已改成底部菜单，这里留给其它页面复用。
 */
export default function GuardianDot() {
  const navigate = useNavigate();
  const { health, lv, unread, busy, label } = useGuardianHealth();
  if (!health) return null;

  return (
    <button
      type="button"
      onClick={() => navigate('/guardian')}
      title={label}
      aria-label={label}
      className="electron-no-drag relative inline-flex items-center justify-center w-4 h-4 shrink-0 rounded-full hover:bg-black/5 dark:hover:bg-white/10"
    >
      {/* 智能管家开着时只做轻微缩放，不把颜色呼吸淡掉。正在执行时更快 */}
      <style>{'@keyframes tb-spark-breathe{0%,100%{transform:scale(.94)}50%{transform:scale(1.06)}}.tb-spark-breathe{animation:tb-spark-breathe 2.8s ease-in-out infinite;transform-origin:center}.tb-spark-breathe-busy{animation-duration:1.5s}@media (prefers-reduced-motion:reduce){.tb-spark-breathe{animation:none}}'}</style>
      <GuardianSpark className={`relative w-4 h-4 origin-center ${GUARDIAN_TONE[lv]} ${lv === 'off' ? '' : `tb-spark-breathe${busy ? ' tb-spark-breathe-busy' : ''}`}`} />
      {/* 智能管家有话要说：未读标记，打开对话页后清除 */}
      {unread > 0 && (
        <span className="absolute -top-1.5 -right-2 min-w-[14px] h-[14px] px-[3px] rounded-full bg-red-600 text-white text-[9px] font-semibold leading-[14px] text-center" aria-hidden>
          {unread > 9 ? '9+' : unread}
        </span>
      )}
    </button>
  );
}
