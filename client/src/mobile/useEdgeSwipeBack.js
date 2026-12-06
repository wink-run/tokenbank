// iOS 下一级页面：从左边缘右滑返回。页面跟手移动，过三分之一（或快速一划）就返回，否则弹回。
import { useLayoutEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';

// 刚用手势返回过：页面已经跟手滑走，返回动画就不再播一遍
let swipedAt = 0;

/** parent：返回到哪；为空表示当前是栏目首页，不响应 */
export default function useEdgeSwipeBack(parent) {
  const navigate = useNavigate();
  const [dx, setDx] = useState(0);
  const drag = useRef(null);
  const handlers = parent ? {
    onTouchStart: (e) => {
      const p = e.touches[0];
      drag.current = p.clientX < 24 ? { x: p.clientX, y: p.clientY, t: Date.now(), on: false } : null;
    },
    onTouchMove: (e) => {
      const d = drag.current;
      if (!d) return;
      const p = e.touches[0];
      const mx = p.clientX - d.x;
      const my = p.clientY - d.y;
      if (!d.on) {
        if (Math.abs(my) > 12 && Math.abs(my) > Math.abs(mx)) { drag.current = null; return; }
        if (mx > 8) d.on = true;
      }
      if (d.on) setDx(Math.max(0, mx));
    },
    onTouchEnd: (e) => {
      const d = drag.current;
      drag.current = null;
      if (!d?.on) { setDx(0); return; }
      const mx = (e.changedTouches[0]?.clientX ?? d.x) - d.x;
      const fast = mx > 60 && Date.now() - d.t < 250;
      setDx(0);
      if (mx > window.innerWidth / 3 || fast) { swipedAt = Date.now(); navigate(parent, { replace: true }); }
    },
  } : {};
  handlers.onTouchCancel = () => { drag.current = null; setDx(0); };
  const style = dx ? { transform: `translateX(${dx}px)`, boxShadow: '-8px 0 24px rgba(0,0,0,.12)' } : { transition: 'transform .2s ease-out' };
  return { handlers, style };
}

/**
 * 进下一级从右边推入，返回时上一级从左边带回。只给容器播一段动画，不重新挂载页面。
 * depth：当前页的层级（栏目首页 1，下一级 2）
 */
export function usePushAnimation(ref, depth) {
  const last = useRef(depth);
  useLayoutEffect(() => {
    const prev = last.current;
    last.current = depth;
    const el = ref.current;
    if (!el || prev === depth || !el.animate) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    if (depth < prev && Date.now() - swipedAt < 400) return;
    const from = depth > prev ? 'translateX(36%)' : 'translateX(-18%)';
    el.animate(
      [{ transform: from, opacity: depth > prev ? 0.9 : 0.85 }, { transform: 'translateX(0)', opacity: 1 }],
      { duration: 280, easing: 'cubic-bezier(.2,.8,.2,1)' },
    );
  }, [depth, ref]);
}
