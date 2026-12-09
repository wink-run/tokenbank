// 回复正文里的媒体：模型常直接写 HTML 标签（<video src=… poster=…>、<img src=…>）或贴一个视频直链。
// 这里只把它们认出来、取出地址，交给聊天气泡画成播放器 / 图片；不渲染任意 HTML。

/**
 * 一个 <video>/<audio>（连同闭合标签和里面的 <source>）或一个 <img>。
 * 不用分组和反向引用，方便拼进别的正则。
 */
export const HTML_MEDIA_SOURCE = '<(?:video|audio)\\b[^>]*>(?:[\\s\\S]*?<\\/(?:video|audio)\\s*>)?|<img\\b[^>]*>';

const VIDEO_EXT_RE = /\.(mp4|m4v|mov|webm|ogv)(\?[^\s]*)?$/i;
const AUDIO_EXT_RE = /\.(mp3|m4a|aac|wav|ogg|oga|flac|opus)(\?[^\s]*)?$/i;

function attrsOf(tag) {
  const out = {};
  const re = /([a-zA-Z][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  let m;
  while ((m = re.exec(tag)) !== null) {
    out[m[1].toLowerCase()] = (m[2] ?? m[3] ?? m[4] ?? '').trim();
  }
  return out;
}

/**
 * 解析一段媒体 HTML。认不出地址时返回 null（原样当文字显示）。
 * @returns {{ kind: 'video'|'audio'|'image', src: string, poster?: string, alt?: string } | null}
 */
export function parseHtmlMedia(html) {
  const s = String(html || '');
  const open = /^<([a-zA-Z]+)\b[^>]*>/.exec(s);
  if (!open) return null;
  const tag = open[1].toLowerCase();
  const attrs = attrsOf(open[0]);
  if (tag === 'img') {
    return attrs.src ? { kind: 'image', src: attrs.src, alt: attrs.alt || '' } : null;
  }
  if (tag !== 'video' && tag !== 'audio') return null;
  let src = attrs.src || '';
  if (!src) {
    const source = /<source\b[^>]*>/i.exec(s.slice(open[0].length));
    if (source) src = attrsOf(source[0]).src || '';
  }
  if (!src) return null;
  return tag === 'video'
    ? { kind: 'video', src, ...(attrs.poster ? { poster: attrs.poster } : {}) }
    : { kind: 'audio', src };
}

/** 裸网址是不是音视频直链（按扩展名，允许带 ?查询串） */
export function mediaKindOfUrl(url) {
  const u = String(url || '');
  if (VIDEO_EXT_RE.test(u)) return 'video';
  if (AUDIO_EXT_RE.test(u)) return 'audio';
  return '';
}

const IMG_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|heic)(\?[^\s]*)?$/i;

/** 裸网址去掉结尾的标点（句号、逗号、右括号等） */
export function trimUrl(u) {
  let url = u;
  while (/[.,;:!?)\]}'"]$/.test(url)) {
    // 网址自己带括号（如维基百科）时保留配对的右括号
    if (url.endsWith(')') && (url.match(/\(/g) || []).length >= (url.match(/\)/g) || []).length) break;
    url = url.slice(0, -1);
  }
  return url;
}

// 行内 Markdown：粗体、斜体、行内代码、图片、链接、裸网址。
// `_` 强调要求两侧不是词字符/路径符，避免 `a_b_c.png` 这类文件名被拆成斜体
const INLINE_MD_SOURCE = /\*\*[^*]+\*\*|(?<![\w/.\u4e00-\u9fff])__[^_]+__(?![\w\u4e00-\u9fff])|\*[^*\s][^*]*\*|(?<![\w/.\u4e00-\u9fff])_[^_\s][^_]*_(?![\w\u4e00-\u9fff])|`[^`]+`|!\[[^\]]*\]\([^)\s]+\)|\[[^\]]+\]\([^)]+\)|https?:\/\/[^\s<>"'`，。；：！？、）】》]+/.source;

/** 正文切成行内片段；模型直接写的 <video>/<audio>/<img> 标签和音视频直链也认出来 */
export function tokenizeInline(text) {
  const re = new RegExp(`(${HTML_MEDIA_SOURCE}|${INLINE_MD_SOURCE})`, 'gi');
  const parts = [];
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push({ type: 'text', value: text.slice(last, m.index) });
    const token = m[0];
    if (token.startsWith('<')) {
      const media = parseHtmlMedia(token);
      parts.push(media ? { type: media.kind === 'image' ? 'image' : 'media', ...media } : { type: 'text', value: token });
    } else if (token.startsWith('**') || token.startsWith('__')) {
      parts.push({ type: 'bold', value: token.slice(2, -2) });
    } else if (token.startsWith('*') || token.startsWith('_')) {
      parts.push({ type: 'italic', value: token.slice(1, -1) });
    } else if (token.startsWith('`')) {
      parts.push({ type: 'code', value: token.slice(1, -1) });
    } else if (token.startsWith('![')) {
      const im = /^!\[([^\]]*)\]\(([^)\s]+)\)$/.exec(token);
      parts.push(im ? { type: 'image', alt: im[1], src: im[2] } : { type: 'text', value: token });
    } else if (/^https?:\/\//i.test(token)) {
      const url = trimUrl(token);
      const kind = mediaKindOfUrl(url);
      if (kind) parts.push({ type: 'media', kind, src: url });
      else parts.push(IMG_EXT_RE.test(url) ? { type: 'image', alt: '', src: url } : { type: 'link', label: url, href: url });
      // 剥掉的结尾标点还给正文
      if (url.length < token.length) {
        last = m.index + url.length;
        re.lastIndex = last;
        continue;
      }
    } else {
      const lm = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (lm) parts.push({ type: 'link', label: lm[1], href: lm[2] });
      else parts.push({ type: 'text', value: token });
    }
    last = m.index + token.length;
  }
  if (last < text.length) parts.push({ type: 'text', value: text.slice(last) });
  return parts;
}

