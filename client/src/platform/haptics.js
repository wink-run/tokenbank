// iOS App 里的触感反馈：发送、回复完成、复制时轻轻震一下。网页版和没有插件时什么都不做。
let mod = null;
function load() {
  if (!window.Capacitor?.isNativePlatform?.()) return null;
  if (!mod) mod = import('@capacitor/haptics').catch(() => null);
  return mod;
}

/** kind：'tap'（发送、复制）| 'success'（回复完成）| 'error'（出错） */
export function haptic(kind = 'tap') {
  const p = load();
  if (!p) return;
  p.then((m) => {
    if (!m) return;
    const { Haptics, ImpactStyle, NotificationType } = m;
    if (kind === 'success') return Haptics.notification({ type: NotificationType.Success });
    if (kind === 'error') return Haptics.notification({ type: NotificationType.Error });
    return Haptics.impact({ style: ImpactStyle.Light });
  }).catch(() => {});
}
