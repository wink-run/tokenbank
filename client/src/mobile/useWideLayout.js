// iPhone Duo 展开后窗口变宽，列表和对话可以并排。
// 合上的外屏、普通手机仍窄，继续整页切换。按窗口宽度判断，不看机型。
import { useEffect, useState } from 'react';

export const WIDE_MQ = '(min-width: 720px)';

export default function useWideLayout() {
  const [wide, setWide] = useState(() => {
    try { return window.matchMedia(WIDE_MQ).matches; } catch { return false; }
  });
  useEffect(() => {
    let mq;
    try { mq = window.matchMedia(WIDE_MQ); } catch { return undefined; }
    const sync = () => setWide(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);
  return wide;
}
