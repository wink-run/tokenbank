import { createContext, useContext, useEffect, useRef, useState } from 'react';

export const PageActivity = createContext(true);
export function usePageActive() {
  const routeActive = useContext(PageActivity);
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');
  useEffect(() => {
    const update = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  return routeActive && visible;
}

// 展示刷新不与任务执行绑定；恢复页面时立即补一次，且同一轮不重叠。
export function useDisplayPolling(callback, intervalMs, enabled = true) {
  const active = usePageActive();
  const fn = useRef(callback);
  fn.current = callback;
  useEffect(() => {
    if (!active || !enabled) return undefined;
    let stopped = false;
    let timer;
    const tick = async () => {
      try { await fn.current(); } catch { /* 页面自己保留错误状态 */ }
      if (!stopped) timer = setTimeout(tick, intervalMs);
    };
    tick();
    return () => { stopped = true; clearTimeout(timer); };
  }, [active, enabled, intervalMs]);
}
