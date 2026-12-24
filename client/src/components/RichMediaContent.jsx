import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { haptic } from '../platform/haptics';
import { resolveMediaUrl, isLocalFilePath } from '../lib/mediaUrl';
import { fileUrl, useFileUrl, isRemoteFrontend } from '../api/files';
import { isMarkdownStable, softenStreamingMarkdown } from '../lib/stream-markdown';
import {
  artifactFromToken,
  artifactKind,
  artifactOpenKind,
  indexArtifacts,
  isPagePreviewFile,
  splitArtifactMentions,
  takeMediaPreviews,
} from '../lib/inline-artifacts';
import {
  canOpenLocalPath,
  looksLikeRelativeLocalPath,
  openLocalPath,
  resolveOpenablePath,
  splitGluedLocalPath,
  subscribeLocalPathContext,
  unwrapLocalPathToken,
} from '../lib/local-path';
import { tokenizeInline, trimUrl } from '../lib/inline-tokens';

const IMG_RE = /!\[([^\]]*)\]\(([^)]+)\)/g;
// 裸网址：结尾的标点（句号、逗号、右括号等）不算进链接
const URL_RE = /https?:\/\/[^\s<>"'`，。；：！？、）】》]+/g;
// 行内代码里的网址或域名（`www.baidu.com`、`map.baidu.com/x`）也能点；只认常见后缀，避免把 config.json 这类文件名当成网址
const DOMAIN_RE = /^(?:www\.)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|cn|net|org|io|ai|dev|app|co|me|gov|edu|info|xyz|run|tech|cloud|site|top|im|tv|cc|us|uk|jp|hk|tw)(?::\d+)?(?:\/[^\s`]*)?$/i;

function codeAsUrl(text) {
  const v = String(text || '').trim();
  if (/^https?:\/\/[^\s`]+$/i.test(v)) return v;
  if (DOMAIN_RE.test(v)) return `https://${v}`;
  return '';
}


/**
 * 图片地址：后端机器上的本地路径换成能显示的地址。
 * 网页版 / App 用 /api/fs（前端可能在另一台机器上）；桌面窗口读成 data URL。
 */
function useDisplaySrc(raw) {
  const local = isLocalFilePath(raw);
  const [src, setSrc] = useState(local ? null : raw);
  useEffect(() => {
    if (!local) { setSrc(raw); return undefined; }
    let alive = true;
    (async () => {
      let u = await fileUrl(raw);
      if (!u) {
        try {
          const r = await window.electronAPI?.resource?.previewFile?.({ targetPath: String(raw).replace(/^file:\/\//i, '') });
          if (r?.success && r.dataUrl) u = r.dataUrl;
        } catch { /* 读不到就不显示 */ }
      }
      if (alive) setSrc(u);
    })();
    return () => { alive = false; };
  }, [raw, local]);
  return src;
}

/** 点开看大图：全屏黑底，点任意处关闭；网络图片可以再用浏览器打开 */
export function ZoomImage({ src: rawSrc, alt = '', className = '', ...rest }) {
  const src = useDisplaySrc(rawSrc);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  const web = /^https?:\/\//i.test(src || '');
  if (!src) return null;
  return (
    <>
      <img src={src} alt={alt} loading="lazy" {...rest}
        className={`cursor-zoom-in ${className}`}
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); setOpen(true); }} />
      {open && createPortal(
        <div role="dialog" aria-modal="true" onClick={() => setOpen(false)}
          className="fixed inset-0 z-[1000] bg-black/90 flex items-center justify-center p-3 pt-[calc(env(safe-area-inset-top)+12px)] pb-[calc(env(safe-area-inset-bottom)+12px)] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))]">
          <img src={src} alt={alt} className="max-w-full max-h-full object-contain select-none" />
          <div className="absolute top-[calc(env(safe-area-inset-top)+8px)] right-[max(0.75rem,env(safe-area-inset-right))] flex gap-2">
            {web && (
              <a href={src} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}
                className="rounded-full bg-white/15 px-3 py-1.5 text-[13px] text-white">↗</a>
            )}
            <button type="button" aria-label="close" onClick={() => setOpen(false)}
              className="rounded-full bg-white/15 w-8 h-8 text-[18px] leading-none text-white">×</button>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

/** 正文里的视频 / 音频：本地路径和图片一样换成能播的地址 */
function InlineMedia({ kind, src: rawSrc, poster: rawPoster }) {
  const src = useDisplaySrc(rawSrc);
  const poster = useDisplaySrc(rawPoster || '');
  if (!src) return null;
  if (kind === 'audio') return <audio src={src} controls preload="metadata" className="block w-full my-1" />;
  return (
    <video src={src} poster={poster || undefined} controls playsInline preload="metadata"
      className="block w-full max-h-80 my-1 rounded-lg bg-black" />
  );
}

/**
 * 流式文本展示:延迟渲染 + 定期用最新内容重绘,修正先前不完整片段造成的错版。
 * live=false 时立即用完整 Markdown。
 */
function useStableStreamText(raw, {
  live = false,
  debounceMs = 220,
  refreshMs = 700,
} = {}) {
  const [shown, setShown] = useState(() => String(raw || ''));
  const rawRef = useRef(raw);
  rawRef.current = raw;

  useEffect(() => {
    if (!live) {
      setShown(String(raw || ''));
      return undefined;
    }
    const t = setTimeout(() => {
      setShown(String(rawRef.current || ''));
    }, debounceMs);
    return () => clearTimeout(t);
  }, [raw, live, debounceMs]);

  useEffect(() => {
    if (!live) return undefined;
    const id = setInterval(() => {
      const next = String(rawRef.current || '');
      setShown((prev) => (prev === next ? prev : next));
    }, refreshMs);
    return () => clearInterval(id);
  }, [live, refreshMs]);

  return shown;
}

/**
 * 流式安全 Markdown:延迟 + 定期重绘;未闭合标记时先纯文本,稳定后再 MD。
 */
export function StreamMarkdownContent({
  content,
  live = false,
  className = '',
  theme = 'default',
  preferPlainWhileLive = false,
  density = 'default',
  artifacts,
}) {
  const stable = useStableStreamText(content, { live });
  const display = live ? softenStreamingMarkdown(stable) : String(stable || '');
  const usePlain = live && (preferPlainWhileLive || !isMarkdownStable(stable));

  if (!display) return null;

  if (usePlain) {
    const plainCls = density === 'compact'
      ? 'whitespace-pre-wrap break-words text-[10px] leading-relaxed font-sans m-0'
      : density === 'reading'
      ? 'whitespace-pre-wrap break-words text-[14px] leading-normal font-sans m-0'
      : 'whitespace-pre-wrap break-words text-xs leading-relaxed font-sans m-0';
    return (
      <pre className={`${plainCls} ${className}`}>
        {display}
      </pre>
    );
  }

  return <MarkdownContent content={display} className={className} theme={theme} density={density} artifacts={artifacts} />;
}

/** 可点击本地路径（用 code/span，避免嵌套 button；中性字色，少网页蓝链感） */
export function PathLink({ path, className, title }) {
  // 相对路径解析成功后改显示完整路径，点开预览也能看到目录位置
  const [full, setFull] = useState('');
  useEffect(() => {
    let alive = true;
    const load = () => {
      resolveOpenablePath(path).then((resolved) => {
        if (alive) setFull(resolved && resolved !== path ? resolved : '');
      });
    };
    load();
    const off = subscribeLocalPathContext(load);
    return () => { alive = false; off(); };
  }, [path]);
  const shown = full || path;
  const open = () => openLocalPath(full || path);
  return (
    <code
      role="link"
      tabIndex={0}
      title={title || full || '点击打开本地路径'}
      className={`px-1 py-0.5 rounded text-[0.9em] font-mono cursor-pointer break-all text-zinc-700 dark:text-zinc-300 hover:bg-black/[0.04] dark:hover:bg-white/[0.06] ${className || ''}`}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        open();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          open();
        }
      }}
    >
      {shown}
    </code>
  );
}

function artifactHref(file) {
  const url = String(file?.url || '');
  if (/^https?:\/\//i.test(url) || url.startsWith('/media/agent/')) return resolveMediaUrl(url);
  return '';
}

/** 按成品来源打开：本机路径预览，远程地址在浏览器里打开 */
async function openArtifact(file) {
  const kind = artifactOpenKind(file, isRemoteFrontend());
  const href = artifactHref(file);
  // HTML / Markdown 有路径时按页面预览，避免远程地址只给出源码或下载
  if (isPagePreviewFile(file) && file?.path && (kind === 'local' || kind === 'remote' || kind === 'url')) {
    await openLocalPath(file.path);
    return;
  }
  if (kind === 'local' && file?.path) {
    await openLocalPath(file.path);
    return;
  }
  if (kind === 'url' && href) {
    // 只有中转地址时，HTML / Markdown 仍在应用里按页面预览
    if (isPagePreviewFile(file)) {
      const { openLocalFilePreview } = await import('../lib/local-path');
      if (await openLocalFilePreview({ url: href, name: file.name, mime: file.mime })) return;
    }
    window.open(href, '_blank', 'noopener');
    return;
  }
  if (kind === 'remote' && file?.path) {
    await openLocalPath(file.path);
    return;
  }
  if (kind === 'data' && file?.dataUrl) {
    window.open(file.dataUrl, '_blank', 'noopener');
  }
}

/** 正文里点到的成品：显示原文，点开对应文件 */
function ArtifactMention({ file, label, className }) {
  const remote = isRemoteFrontend();
  const kind = artifactOpenKind(file, remote);
  const href = artifactHref(file);
  // 网页 / 手机没有本机预览，先换成能打开的地址
  const view = useFileUrl(kind === 'remote' ? file.path : '');
  const name = label || file?.name || 'file';
  const cls = `${className || ''} underline underline-offset-2 cursor-pointer`;
  const target = kind === 'url' ? href : (kind === 'remote' ? view : '');
  // HTML / Markdown 点开看页面，不走下载链接
  if (target && !isPagePreviewFile(file)) {
    return (
      <a href={target} target="_blank" rel="noopener noreferrer" className={cls}
        onClick={(e) => e.stopPropagation()}>{name}</a>
    );
  }
  if (kind === 'local' || kind === 'remote' || kind === 'data' || (kind === 'url' && isPagePreviewFile(file))) {
    const open = () => { openArtifact(file); };
    return (
      <code role="link" tabIndex={0} title={file.path || file.url || name} className={cls}
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); open(); }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            open();
          }
        }}
      >{name}</code>
    );
  }
  return <code className={className}>{name}</code>;
}

/** 点名的图 / 音视频跟在那一段后面，不另起文末清单 */
function ArtifactPreview({ file }) {
  const kind = artifactKind(file);
  const src = file?.path || artifactHref(file) || file?.dataUrl || '';
  if (!src) return null;
  if (kind === 'image') {
    return (
      <ZoomImage src={src} alt={file.name || ''}
        className="block max-w-full max-h-80 my-1 rounded-lg border border-black/5 dark:border-white/10 object-contain bg-zinc-50 dark:bg-zinc-900/40" />
    );
  }
  if (kind === 'video' || kind === 'audio') return <InlineMedia kind={kind} src={src} />;
  return null;
}

function renderArtifactPreviews(text, art, keyPrefix) {
  return takeMediaPreviews(text, art).map((file, j) => (
    <ArtifactPreview key={`${keyPrefix}-pv-${j}`} file={file} />
  ));
}

/** 本机执行、还没有成品清单时：相对文件名按当前工作目录打开 */
function renderLocalFileNames(text, keyPrefix, pathClassName) {
  const s = String(text || '');
  if (!s) return s;
  const re = /(?<![\w./\\-])([\w.@+-]+(?:\/[\w.@+-]+)*\.[A-Za-z0-9]{1,12})(?![\w.-])/g;
  const nodes = [];
  let last = 0;
  let m;
  let i = 0;
  while ((m = re.exec(s)) !== null) {
    const name = m[1];
    if (!canOpenLocalPath(name) || !looksLikeRelativeLocalPath(name)) continue;
    if (m.index > last) nodes.push(<React.Fragment key={`${keyPrefix}-t${i++}`}>{s.slice(last, m.index)}</React.Fragment>);
    nodes.push(<PathLink key={`${keyPrefix}-l${i++}`} path={name} className={pathClassName} />);
    last = m.index + name.length;
  }
  if (!nodes.length) return s;
  if (last < s.length) nodes.push(<React.Fragment key={`${keyPrefix}-t${i++}`}>{s.slice(last)}</React.Fragment>);
  return nodes;
}

/** 路径已经拆完后，剩下的文字里再认成品文件名 */
function renderArtifactNames(text, keyPrefix, pathClassName, art) {
  if (!art) return renderLocalFileNames(text, keyPrefix, pathClassName);
  const parts = splitArtifactMentions(text, art.index);
  if (parts.length === 1 && parts[0].type === 'text') return renderLocalFileNames(parts[0].value, keyPrefix, pathClassName);
  return parts.map((p, i) => (
    p.type === 'artifact'
      ? <ArtifactMention key={`${keyPrefix}-a${i}`} file={p.file} label={p.label} className={pathClassName} />
      : <React.Fragment key={`${keyPrefix}-t${i}`}>{renderLocalFileNames(p.value, `${keyPrefix}-l${i}`, pathClassName)}</React.Fragment>
  ));
}

/** 纯文本中的本地路径拆成可点击片段 */
function renderTextWithPaths(text, keyPrefix, pathClassName, art) {
  const s = String(text || '');
  if (!s) return null;
  // 勿把 `.` 列入终止符，否则 `/path/file.pptx` 会在扩展名前断开
  const re = /(?:^|[\s「『"'(=:：])((?:\/(?:Users|home|tmp|var|opt|private|Volumes)|~\/|[A-Za-z]:[\\/])[^\s`'"<>|]+)/g;
  const nodes = [];
  let last = 0;
  let m;
  let i = 0;
  while ((m = re.exec(s)) !== null) {
    const raw = m[1];
    // 剥开 `.mp4Duration` 这类扩展名后粘连的单词
    const { path: full } = splitGluedLocalPath(raw);
    const start = m.index + (m[0].length - raw.length);
    if (!full) {
      last = Math.max(last, start + raw.length);
      continue;
    }
    if (start > last) {
      const chunk = s.slice(last, start);
      nodes.push(<React.Fragment key={`${keyPrefix}-t${i++}`}>{renderArtifactNames(chunk, `${keyPrefix}-m${i}`, pathClassName, art)}</React.Fragment>);
    }
    const hit = art ? artifactFromToken(full, art.index) : null;
    if (hit) {
      nodes.push(<ArtifactMention key={`${keyPrefix}-a${i++}`} file={hit} label={full} className={pathClassName} />);
      last = start + full.length;
    } else if (canOpenLocalPath(full)) {
      nodes.push(<PathLink key={`${keyPrefix}-p${i++}`} path={full} className={pathClassName} />);
      last = start + full.length;
      // 粘连后缀前补空格，避免视觉上仍像一个词
      if (/^[A-Za-z\u4e00-\u9fff]/.test(s.slice(last))) {
        nodes.push(<React.Fragment key={`${keyPrefix}-sp${i++}`}>{' '}</React.Fragment>);
      }
    } else {
      nodes.push(<React.Fragment key={`${keyPrefix}-t${i++}`}>{full}</React.Fragment>);
      last = start + full.length;
    }
  }
  if (last < s.length) {
    const tail = s.slice(last);
    nodes.push(<React.Fragment key={`${keyPrefix}-t${i++}`}>{renderArtifactNames(tail, `${keyPrefix}-m${i}`, pathClassName, art)}</React.Fragment>);
  }
  if (!nodes.length) return renderArtifactNames(s, keyPrefix, pathClassName, art);
  return nodes;
}

function renderInline(text, codeClassName = 'bg-gray-100 dark:bg-gray-800', codeSize = 'text-[0.9em]', art = null) {
  if (!text) return null;
  const parts = tokenizeInline(text);

  // 路径链接用中性色，避免网页蓝链；外链仍略区分
  const pathCodeCls = codeClassName.includes('white')
    ? `${codeClassName} text-white/90`
    : `${codeClassName} text-zinc-700 dark:text-zinc-300`;
  const externalLinkCls = codeClassName.includes('white')
    ? 'text-white/90 hover:opacity-80 break-all'
    : 'text-zinc-700 dark:text-zinc-300 underline decoration-zinc-300/80 dark:decoration-zinc-600 underline-offset-2 hover:decoration-zinc-500 break-all';

  return parts.map((p, i) => {
    // 粗体 / 斜体内部继续解析（如 **文件：`/path/a.png`** 里的路径仍可点）
    if (p.type === 'bold') return <strong key={i} className="font-semibold">{renderInline(p.value, codeClassName, codeSize, art)}</strong>;
    if (p.type === 'italic') return <em key={i}>{renderInline(p.value, codeClassName, codeSize, art)}</em>;
    if (p.type === 'code') {
      const trimmed = p.value.trim();
      // 整段已是合法路径时直接可点；折行后的路径先拼回再识别
      let { path: codePath, rest } = unwrapLocalPathToken(trimmed);
      if (!canOpenLocalPath(codePath)) {
        ({ path: codePath, rest } = splitGluedLocalPath(trimmed));
      }
      const codeArt = art ? (artifactFromToken(trimmed, art.index) || artifactFromToken(codePath, art.index)) : null;
      if (codeArt) {
        return <ArtifactMention key={i} file={codeArt} label={p.value} className={`px-1 py-0.5 rounded ${codeSize} font-mono ${pathCodeCls}`} />;
      }
      if (canOpenLocalPath(codePath)) {
        const gap = rest && /^[A-Za-z\u4e00-\u9fff]/.test(rest) ? ' ' : '';
        return (
          <React.Fragment key={i}>
            <PathLink path={codePath} className={pathCodeCls} />
            {gap}{rest || null}
          </React.Fragment>
        );
      }
      const codeUrl = codeAsUrl(trimmed);
      if (codeUrl) {
        return (
          <a key={i} href={codeUrl} target="_blank" rel="noopener noreferrer"
            className={`px-1 py-0.5 rounded ${codeSize} font-mono ${codeClassName} underline decoration-current/30 underline-offset-2 break-all`}>
            {p.value}
          </a>
        );
      }
      return (
        <code key={i} className={`px-1 py-0.5 rounded ${codeSize} font-mono ${codeClassName}`}>
          {p.value}
        </code>
      );
    }
    if (p.type === 'image') {
      const src = resolveMediaUrl(p.src);
      return (
        <ZoomImage key={i} src={src} alt={p.alt || ''}
          className="block max-w-full max-h-80 my-1 rounded-lg border border-black/5 dark:border-white/10 object-contain bg-zinc-50 dark:bg-zinc-900/40" />
      );
    }
    if (p.type === 'media') {
      return <InlineMedia key={i} kind={p.kind} src={resolveMediaUrl(p.src)} poster={p.poster ? resolveMediaUrl(p.poster) : undefined} />;
    }
    if (p.type === 'link') {
      const href = String(p.href || '').trim();
      // file:/// 或裸本地路径的 markdown 链接 → 应用内预览 / 系统打开
      if (canOpenLocalPath(href.replace(/^file:\/\//i, '')) || /^file:\/\//i.test(href)) {
        const local = href.replace(/^file:\/\//i, '');
        const openTarget = canOpenLocalPath(local)
          ? local
          : (splitGluedLocalPath(local).path || local);
        return (
          <span
            key={i}
            role="link"
            tabIndex={0}
            title="点击打开本地路径"
            className={`${pathCodeCls} cursor-pointer hover:bg-black/[0.04] dark:hover:bg-white/[0.06] rounded px-0.5`}
            onClick={(e) => { e.preventDefault(); e.stopPropagation(); openLocalPath(openTarget); }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openLocalPath(openTarget);
              }
            }}
          >
            {p.label}
          </span>
        );
      }
      return (
        <a key={i} href={resolveMediaUrl(p.href)} target="_blank" rel="noopener noreferrer"
          className={externalLinkCls}>
          {p.label}
        </a>
      );
    }
    return <React.Fragment key={i}>{renderTextWithPaths(p.value, `tx${i}`, pathCodeCls, art)}</React.Fragment>;
  });
}

function isBlockStart(line) {
  const t = line.trim();
  return !t
    || /^#{1,4}\s/.test(t)
    || /^[-*+•·▪▫]\s+/.test(t)
    || /^\d+\.\s+/.test(t)
    || /^\|.+\|/.test(t)
    || t.startsWith('>')
    || /^-{3,}$/.test(t)
    || /^\*{3,}$/.test(t);
}

/** 将文本块解析为 Markdown 块级元素 */
function parseMarkdownBlocks(text) {
  const lines = text.split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) { i++; continue; }

    // 围栏代码块 ```lang
    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim();
      const codeLines = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: 'code', lang, text: codeLines.join('\n') });
      continue;
    }

    const hm = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (hm) {
      blocks.push({ type: 'heading', level: hm[1].length, text: hm[2] });
      i++;
      continue;
    }

    if (/^-{3,}$/.test(trimmed) || /^\*{3,}$/.test(trimmed)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    if (trimmed.startsWith('>')) {
      const quoteLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      blocks.push({ type: 'quote', text: quoteLines.join('\n') });
      continue;
    }

    // GFM 表格：| a | b | / |---|---|
    if (/^\|.+\|/.test(trimmed)) {
      const rows = [];
      while (i < lines.length && /^\|.+\|/.test(lines[i].trim())) {
        const row = lines[i].trim();
        i++;
        // 跳过对齐分隔行
        if (/^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?$/.test(row)) continue;
        const cells = row.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
        if (cells.length) rows.push(cells);
      }
      if (rows.length) blocks.push({ type: 'table', rows });
      continue;
    }

    // 无序列表（含模型常输出的 • · 等）
    if (/^[-*+•·▪▫]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*+•·▪▫]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*+•·▪▫]\s+/, ''));
        i++;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+\.\s+/, ''));
        i++;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    const paraLines = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
      paraLines.push(lines[i]);
      i++;
    }
    if (paraLines.length) blocks.push({ type: 'p', text: paraLines.join('\n') });
  }

  return blocks;
}

function renderTextBlock(text, keyPrefix, theme = 'default', density = 'default', art = null) {
  const blocks = parseMarkdownBlocks(text);
  const isInv = theme === 'inverted';
  // reading：比智能管家正文小一号，14px / 行高 1.5；代码和表格再小一档
  // compact：和执行日志里的工具输出一样，10px
  const reading = density === 'reading';
  const compact = density === 'compact';
  const headingCls = compact
    ? {
      1: `text-[10px] font-semibold mt-1 ${isInv ? 'text-white' : 'text-zinc-900 dark:text-zinc-100'}`,
      2: `text-[10px] font-semibold mt-1 ${isInv ? 'text-white' : 'text-zinc-900 dark:text-zinc-100'}`,
      3: `text-[10px] font-semibold mt-1 ${isInv ? 'text-white' : 'text-zinc-900 dark:text-zinc-100'}`,
      4: `text-[10px] font-medium mt-0.5 ${isInv ? 'text-white/90' : 'text-zinc-800 dark:text-zinc-200'}`,
    }
    : reading
    ? {
      1: `text-[14px] font-semibold mt-1 ${isInv ? 'text-white' : 'text-zinc-900 dark:text-zinc-100'}`,
      2: `text-[14px] font-semibold mt-1 ${isInv ? 'text-white' : 'text-zinc-900 dark:text-zinc-100'}`,
      3: `text-[14px] font-semibold mt-1 ${isInv ? 'text-white' : 'text-zinc-900 dark:text-zinc-100'}`,
      4: `text-[14px] font-medium mt-0.5 ${isInv ? 'text-white/90' : 'text-zinc-800 dark:text-zinc-200'}`,
    }
    : {
      1: `text-lg font-bold mt-1 ${isInv ? 'text-white' : 'text-gray-900 dark:text-gray-100'}`,
      2: `text-base font-bold mt-1 ${isInv ? 'text-white' : 'text-gray-900 dark:text-gray-100'}`,
      3: `text-sm font-semibold mt-1 ${isInv ? 'text-white' : 'text-gray-800 dark:text-gray-200'}`,
      4: `text-sm font-medium mt-0.5 ${isInv ? 'text-white/90' : 'text-gray-700 dark:text-gray-300'}`,
    };
  const bodyCls = isInv ? 'text-white/95' : 'text-gray-800 dark:text-gray-200';
  const quoteCls = isInv
    ? 'border-white/40 text-white/80'
    : 'border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-400';
  const hrCls = isInv ? 'border-white/30' : 'border-gray-200 dark:border-gray-600';
  const codeInlineCls = isInv
    ? 'bg-white/15 text-white'
    : 'bg-gray-100 dark:bg-gray-800';
  const codeSize = compact ? 'text-[10px]' : reading ? 'text-[12px]' : 'text-[0.9em]';
  const bodySize = compact ? 'text-[10px] leading-relaxed' : reading ? 'text-[14px] leading-normal' : 'text-sm';
  const codeBlockSize = reading ? 'text-[11px] leading-relaxed' : 'text-xs';
  const tableSize = reading ? 'text-[12px] leading-relaxed' : 'text-xs';
  const inline = (value) => renderInline(value, codeInlineCls, codeSize, art);
  const previews = (value, key) => renderArtifactPreviews(value, art, key);

  return blocks.map((b, i) => {
    const key = `${keyPrefix}-${i}`;
    if (b.type === 'heading') {
      const cls = headingCls[b.level] || headingCls[3];
      return <div key={key} className={cls}>{inline(b.text)}{previews(b.text, key)}</div>;
    }
    if (b.type === 'code') {
      const trimmedCode = String(b.text || '').trim();
      // 整块已是路径优先原样使用；折行路径拼回后再判断
      const codePath = unwrapLocalPathToken(trimmedCode).path
        || splitGluedLocalPath(trimmedCode).path;
      const codeArt = art ? (artifactFromToken(trimmedCode, art.index) || artifactFromToken(codePath, art.index)) : null;
      if (codeArt) {
        return (
          <div key={key}>
            <ArtifactMention file={codeArt} label={trimmedCode} className={`${codeBlockSize} font-mono`} />
            {previews(trimmedCode, key)}
          </div>
        );
      }
      // 本地路径代码块（含气泡里被折行的单条路径）：点击即可打开
      if (canOpenLocalPath(codePath) && !/\n\s*\n/.test(trimmedCode)) {
        return (
          <pre
            key={key}
            role="link"
            tabIndex={0}
            title="点击打开本地路径"
            className={`${codeBlockSize} font-mono overflow-x-auto rounded-lg bg-zinc-900 dark:bg-zinc-950 text-zinc-200 px-3 py-2 my-1 max-h-80 overflow-y-auto whitespace-pre-wrap break-words cursor-pointer hover:bg-zinc-800`}
            onClick={(e) => { e.preventDefault(); e.stopPropagation(); openLocalPath(codePath); }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openLocalPath(codePath);
              }
            }}
          >
            {codePath}
          </pre>
        );
      }
      return (
        <CodeBlock key={key} text={b.text}
          className={`${codeBlockSize} font-mono overflow-x-auto rounded-lg bg-zinc-900 dark:bg-zinc-950 text-zinc-100 px-3 py-2 my-1 max-h-80 overflow-y-auto whitespace-pre-wrap break-words`} />
      );
    }
    if (b.type === 'hr') {
      return <hr key={key} className={`${hrCls} my-2`} />;
    }
    if (b.type === 'quote') {
      return (
        <blockquote key={key}
          className={`border-l-2 pl-3 ${bodySize} italic ${quoteCls}`}>
          {inline(b.text)}
          {previews(b.text, key)}
        </blockquote>
      );
    }
    if (b.type === 'ul') {
      return (
        <ul key={key} className={`list-disc list-outside pl-5 ${bodySize} space-y-0.5 ${bodyCls}`}>
          {b.items.map((item, j) => <li key={j} className="pl-0.5">{inline(item)}{previews(item, `${key}-${j}`)}</li>)}
        </ul>
      );
    }
    if (b.type === 'ol') {
      return (
        <ol key={key} className={`list-decimal list-outside pl-5 ${bodySize} space-y-0.5 ${bodyCls}`}>
          {b.items.map((item, j) => <li key={j} className="pl-0.5">{inline(item)}{previews(item, `${key}-${j}`)}</li>)}
        </ol>
      );
    }
    if (b.type === 'table') {
      const [header, ...body] = b.rows;
      const cellCls = isInv
        ? 'border-white/20 px-2 py-1'
        : 'border-zinc-200 dark:border-zinc-600 px-2 py-1';
      const thCls = isInv
        ? `${cellCls} text-left font-semibold bg-white/10`
        : `${cellCls} text-left font-semibold bg-zinc-50 dark:bg-zinc-800/60`;
      const tableText = b.rows.flat().join('\n');
      return (
        <div key={key} className="overflow-x-auto my-1">
          <table className={`${tableSize} border-collapse w-full min-w-[12rem] ${bodyCls}`}>
            {header && (
              <thead>
                <tr>
                  {header.map((c, j) => (
                    <th key={j} className={`border ${thCls}`}>
                      {inline(c)}
                    </th>
                  ))}
                </tr>
              </thead>
            )}
            {body.length > 0 && (
              <tbody>
                {body.map((row, ri) => (
                  <tr key={ri}>
                    {row.map((c, j) => (
                      <td key={j} className={`border ${cellCls} align-top`}>
                        {inline(c)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            )}
          </table>
          {previews(tableText, key)}
        </div>
      );
    }
    return (
      <p key={key} className={`whitespace-pre-wrap ${bodySize} ${bodyCls}`}>
        {inline(b.text)}
        {previews(b.text, key)}
      </p>
    );
  });
}

/** 代码块：右上角「复制」。触屏上一直显示，有鼠标时悬停才出现 */
function CodeBlock({ text, className }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  const onCopy = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(String(text || ''));
      haptic('tap');
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1500);
    } catch { /* 剪贴板不可用 */ }
  };
  return (
    <div className="relative group">
      <pre className={className}>{text}</pre>
      <button type="button" onClick={onCopy} aria-label="copy"
        className="absolute top-1.5 right-1.5 rounded-md bg-white/15 px-2 py-0.5 text-[11px] text-zinc-100 [@media(hover:hover)]:opacity-0 group-hover:opacity-100 transition-opacity">
        {copied ? '✓' : '⧉'}
      </button>
    </div>
  );
}

/** 会话从本机切到远程（或反过来）时，相对路径要重新决定能不能点 */
function useLocalPathContextTick() {
  const [, setTick] = useState(0);
  useEffect(() => subscribeLocalPathContext(() => setTick((n) => n + 1)), []);
}

/** 轻量 Markdown 渲染（标题/列表/表格/引用/代码块/行内样式） */
export function MarkdownContent({ content, className = '', theme = 'default', density = 'default', artifacts }) {
  useLocalPathContextTick();
  if (!content) return null;
  const reading = density === 'reading';
  // 每次渲染一份新的已预览集合，避免 StrictMode 重绘时漏图
  const art = artifacts?.length ? { index: indexArtifacts(artifacts), previewed: new Set() } : null;
  return (
    <div className={`${reading ? 'space-y-1.5 leading-normal' : 'space-y-1.5 leading-relaxed'} break-words ${className}`}>
      {renderTextBlock(content, 'md', theme, density, art)}
    </div>
  );
}

/** 圈子消息富媒体展示：Markdown + 图片 */
export default function RichMediaContent({
  content,
  className = '',
  removable = false,
  onRemoveImage,
}) {
  if (!content) return null;

  const segments = [];
  let last = 0;
  let m;
  const re = new RegExp(IMG_RE.source, 'g');
  while ((m = re.exec(content)) !== null) {
    if (m.index > last) segments.push({ type: 'text', value: content.slice(last, m.index) });
    segments.push({ type: 'image', alt: m[1], url: m[2] });
    last = m.index + m[0].length;
  }
  if (last < content.length) segments.push({ type: 'text', value: content.slice(last) });
  if (segments.length === 0) segments.push({ type: 'text', value: content });

  return (
    <div className={`space-y-2 leading-relaxed break-words ${className}`}>
      {segments.map((seg, i) => {
        if (seg.type === 'image') {
          return (
            <div key={i} className="relative inline-block max-w-full">
              <ZoomImage
                src={resolveMediaUrl(seg.url)}
                alt={seg.alt || 'image'}
                className="block max-w-full max-h-80 rounded-lg border border-gray-100 dark:border-gray-700 object-contain bg-gray-50 dark:bg-gray-900/40"
              />
              {removable && onRemoveImage && (
                <button
                  type="button"
                  onClick={() => onRemoveImage(seg.url)}
                  className="absolute top-1.5 right-1.5 w-6 h-6 rounded-full bg-black/60 text-white text-sm leading-none hover:bg-black/80"
                >
                  ×
                </button>
              )}
            </div>
          );
        }
        return <React.Fragment key={i}>{renderTextBlock(seg.value, `t${i}`, 'default')}</React.Fragment>;
      })}
    </div>
  );
}

/** 纯文本里的网址变成可点的链接（用户自己发的消息用；不解析 Markdown） */
export function LinkifiedText({ text, linkClassName = 'underline underline-offset-2 break-all' }) {
  const str = String(text || '');
  const out = [];
  let last = 0;
  let m;
  const re = new RegExp(URL_RE.source, 'g');
  while ((m = re.exec(str)) !== null) {
    const url = trimUrl(m[0]);
    if (m.index > last) out.push(str.slice(last, m.index));
    out.push(
      <a key={m.index} href={url} target="_blank" rel="noopener noreferrer" className={linkClassName}
        onClick={(e) => e.stopPropagation()}>{url}</a>,
    );
    last = m.index + url.length;
    re.lastIndex = last;
  }
  if (last < str.length) out.push(str.slice(last));
  return <>{out}</>;
}
