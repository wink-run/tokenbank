/**
 * 回复正文里点名的成品：按文件名对上 artifacts，界面把那一处做成可打开的产出。
 * 同名出现两次的文件对不上，仍留在文末清单里。
 */

const PATH_EDGE = '[\\p{L}\\p{N}._/\\\\-]';
const IMAGE_NAME_RE = /\.(png|jpe?g|gif|webp|svg|bmp|heic|avif)$/i;
const VIDEO_NAME_RE = /\.(mp4|m4v|webm|mov|mkv)$/i;
const AUDIO_NAME_RE = /\.(mp3|wav|m4a|aac|ogg|flac)$/i;

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function artifactName(file) {
  const named = String(file?.name || '').trim();
  if (named) return named;
  const from = String(file?.path || file?.url || '').replace(/\\/g, '/');
  const base = from.split('/').pop() || '';
  return base.split('?')[0];
}

function artifactHrefOk(url) {
  const s = String(url || '');
  return /^https?:\/\//i.test(s) || s.startsWith('/media/agent/');
}

function artifactLocalPath(file) {
  const path = String(file?.path || '').trim();
  return /^(~\/|\/|[A-Za-z]:[\\/])/.test(path) ? path : '';
}

/**
 * 点开成品走哪条路。桌面窗口优先本机路径（应用内预览）；
 * 手机 / 网页有中转地址就走地址，否则走后端路径。
 * @returns {'local'|'remote'|'url'|'data'|''}
 */
export function artifactOpenKind(file, remoteFrontend = false) {
  const path = artifactLocalPath(file) || String(file?.path || '').trim();
  const url = artifactHrefOk(file?.url);
  if (!remoteFrontend && artifactLocalPath(file)) return 'local';
  if (url) return 'url';
  if (path) return remoteFrontend ? 'remote' : 'local';
  if (file?.dataUrl) return 'data';
  return '';
}

/** HTML / Markdown 可以按页面预览，不当成普通下载文件 */
export function isPagePreviewFile(file) {
  const name = String(file?.name || file?.path || file?.url || '');
  const mime = String(file?.mime || '');
  if (mime === 'text/html' || mime === 'text/markdown') return true;
  return /\.(html?|md|markdown|mdx)(?:[?#]|$)/i.test(name);
}

/** 成品是图、视频、音频还是普通文件 */
export function artifactKind(file) {
  const name = String(file?.name || file?.path || '');
  const mime = String(file?.mime || '');
  if (file?.kind === 'image' || mime.startsWith('image/') || IMAGE_NAME_RE.test(name)) return 'image';
  if (file?.kind === 'video' || mime.startsWith('video/') || VIDEO_NAME_RE.test(name)) return 'video';
  if (file?.kind === 'audio' || mime.startsWith('audio/') || AUDIO_NAME_RE.test(name)) return 'audio';
  return 'file';
}

/**
 * 文件名 → 成品。同名两份记成 null，避免链到另一份。
 * @returns {Map<string, object|null>}
 */
export function indexArtifacts(artifacts) {
  const byName = new Map();
  for (const file of artifacts || []) {
    const name = artifactName(file);
    if (!name || !(file.path || file.url || file.dataUrl)) continue;
    if (byName.has(name) && byName.get(name) !== file) byName.set(name, null);
    else if (!byName.has(name)) byName.set(name, file);
  }
  return byName;
}

function uniqueArtifacts(index) {
  return [...(index || new Map()).values()].filter(Boolean);
}

/** 整段代码是不是某个成品的文件名，或以其为结尾的路径 */
export function artifactFromToken(token, index) {
  const raw = String(token || '').trim().replace(/\\/g, '/');
  if (!raw || raw.includes('://') || !index) return null;
  const base = raw.split('/').pop();
  const file = index.get(base);
  if (!file) return null;
  if (raw === base || raw.endsWith(`/${base}`)) return file;
  return null;
}

function mentionRe(index) {
  const names = uniqueArtifacts(index)
    .map(artifactName)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (!names.length) return null;
  const nameAlt = names.map(escapeRegExp).join('|');
  const seg = '[\\p{L}\\p{N}._-]+';
  // 文件名，或前面带着目录的相对/绝对路径；不吃进更长的名字
  return new RegExp(
    `(?<!${PATH_EDGE})(?:(?:${seg}[/\\\\])+)?(?:${nameAlt})(?!${PATH_EDGE})`,
    'gu',
  );
}

/** 正文里有没有点到这份成品（文件名、路径或地址） */
export function artifactMentioned(content, file, index) {
  const text = String(content || '');
  if (!text || !file) return false;
  if (file.url && text.includes(file.url)) return true;
  if (file.path && text.includes(file.path)) return true;
  const name = artifactName(file);
  if (!name) return false;
  if (index && index.get(name) !== file) return false;
  // 只认这一份自己的名字，别的成品被点到不算
  const re = mentionRe(indexArtifacts([file]));
  return !!(re && re.test(text));
}

/**
 * 正文没点到的成品。点到的已经画在内容里，文末不再重复列。
 */
export function leftoverArtifacts(content, artifacts) {
  const list = Array.isArray(artifacts) ? artifacts.filter(Boolean) : [];
  if (!list.length) return [];
  const index = indexArtifacts(list);
  return list.filter((file) => !artifactMentioned(content, file, index));
}

/**
 * 把一段文字拆成普通文字和成品点名。
 * @returns {{ type: 'text'|'artifact', value?: string, file?: object, label?: string }[]}
 */
export function splitArtifactMentions(text, index) {
  const s = String(text || '');
  if (!s || !index) return s ? [{ type: 'text', value: s }] : [];
  const re = mentionRe(index);
  if (!re) return [{ type: 'text', value: s }];
  const parts = [];
  let last = 0;
  let m;
  while ((m = re.exec(s)) !== null) {
    const hit = m[0];
    const norm = hit.replace(/\\/g, '/');
    if (norm.includes('://') || norm.includes('/media/agent/')) continue;
    const file = index.get(norm.split('/').pop());
    if (!file) continue;
    if (m.index > last) parts.push({ type: 'text', value: s.slice(last, m.index) });
    parts.push({ type: 'artifact', file, label: hit });
    last = m.index + hit.length;
  }
  if (last < s.length) parts.push({ type: 'text', value: s.slice(last) });
  return parts.length ? parts : [{ type: 'text', value: s }];
}

/** 这一段文字里第一次点到、且还没预览过的图/音视频 */
export function takeMediaPreviews(text, ctx) {
  if (!ctx?.index || !ctx.previewed) return [];
  const found = [];
  for (const part of splitArtifactMentions(text, ctx.index)) {
    if (part.type !== 'artifact') continue;
    const kind = artifactKind(part.file);
    if (kind === 'file') continue;
    const key = artifactName(part.file);
    if (!key || ctx.previewed.has(key)) continue;
    ctx.previewed.add(key);
    found.push(part.file);
  }
  return found;
}
