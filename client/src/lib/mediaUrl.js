import { getApiBaseUrl, getServerUrl } from '../config';

/** 后端机器上的本地文件路径（智能体生成的图片等），不是云端的相对媒体路径 */
export function isLocalFilePath(path) {
  const s = String(path || '').trim();
  if (/^file:\/\//i.test(s)) return true;
  return /^(~\/|[A-Za-z]:[\\/]|\/(Users|home|root|tmp|var|private|data|workspace|mnt|opt|Volumes|srv)\/)/.test(s);
}

/** 将服务端相对媒体路径转为可访问的完整 URL；本地文件路径原样返回，由显示组件换成 /api/fs 地址 */
export function resolveMediaUrl(path) {
  if (!path) return path;
  if (/^(https?:|data:|blob:)/i.test(path)) return path;
  if (isLocalFilePath(path)) return path;
  const base = getApiBaseUrl() || getServerUrl();
  if (!base) return path;
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}
