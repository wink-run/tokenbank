// 游乐场本地路径应用内预览：占对话区右侧约一半，不盖住会话
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MarkdownContent } from './RichMediaContent';
import { registerLocalFilePreview } from '../lib/local-path';
import { useLang } from '../store/lang';
import { fileUrl, isHtmlPath, isRemoteFrontend } from '../api/files';

/** 后端不在本机：系统打开没意义，改成在浏览器里打开 / 下载 */
async function openRemote(filePath, download) {
  const url = await fileUrl(filePath, { download });
  if (url) window.open(url, '_blank', 'noopener');
}

/** 图片、PDF、HTML 可在浏览器里直接看；其余类型才走下载 */
function remoteOpenAsDownload(filePath, kind) {
  if (kind === 'image' || kind === 'pdf' || kind === 'html') return false;
  if (isHtmlPath(filePath)) return false;
  return true;
}

/**
 * srcdoc 的基准地址是父页面，href="#menu" 会解析成应用地址，iframe 就跳走了。
 * 补上 about:srcdoc，页内锚点才会在预览文档里跳转。
 */
function htmlSrcDoc(html) {
  const src = String(html || '');
  if (!src || /<base\b/i.test(src)) return src;
  const tag = '<base href="about:srcdoc">';
  if (/<head[^>]*>/i.test(src)) return src.replace(/<head([^>]*)>/i, `<head$1>${tag}`);
  if (/<html[^>]*>/i.test(src)) return src.replace(/<html([^>]*)>/i, `<html$1><head>${tag}</head>`);
  return `<!DOCTYPE html><html><head>${tag}<meta charset="utf-8"></head><body>${src}</body></html>`;
}

/** 任务成品目录：.../outputs/task_xxx 。预览只能停在这一层，不能再往上走 */
function taskOutputRoot(filePath) {
  const s = String(filePath || '').replace(/\\/g, '/');
  const m = /^(.*?\/outputs\/task_[^/]+)/i.exec(s);
  return m ? m[1] : '';
}

function outsideTaskRoot(root, filePath) {
  if (!root) return false;
  const s = String(filePath || '').replace(/\\/g, '/');
  return s !== root && !s.startsWith(`${root}/`);
}

function fmtSize(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / (1024 * 1024)).toFixed(1)} MB`;
}

function entryIcon(ent) {
  if (ent.kind === 'dir') return 'DIR';
  const ext = (ent.ext || '').toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.ico'].includes(ext)) return 'IMG';
  if (['.md', '.markdown', '.mdx'].includes(ext)) return 'MD';
  if (['.html', '.htm'].includes(ext)) return 'HTM';
  return 'FILE';
}

/** 挂到游乐场对话区右侧：约占一半，可向右拖窄，但不能盖住整段对话 */
const PREVIEW_RATIO_KEY = 'debug.preview.sidebarRatio';
const PREVIEW_RATIO_DEFAULT = 0.5;
const PREVIEW_RATIO_MIN = 0.34;
const PREVIEW_RATIO_MAX = 0.5;

function readStoredRatio() {
  try {
    const v = Number(localStorage.getItem(PREVIEW_RATIO_KEY));
    if (Number.isFinite(v) && v >= PREVIEW_RATIO_MIN && v <= PREVIEW_RATIO_MAX) return v;
  } catch { /* ignore */ }
  return PREVIEW_RATIO_DEFAULT;
}

function clampPreviewRatio(ratio) {
  return Math.max(PREVIEW_RATIO_MIN, Math.min(PREVIEW_RATIO_MAX, ratio));
}

export default function LocalFilePreviewHost() {
  const { t } = useLang();
  // null | { loading, path, error, data, history[] }
  const [state, setState] = useState(null);
  // HTML / Markdown：渲染 / 源码 切换（默认渲染）
  const [htmlView, setHtmlView] = useState('render');
  // 默认只显示文件名；点名字再展开完整路径
  const [pathOpen, setPathOpen] = useState(false);
  // 相对「对话 + 预览」这一列的宽度比例，上限一半
  const [ratio, setRatio] = useState(readStoredRatio);
  const [dragging, setDragging] = useState(false);
  const ratioRef = useRef(ratio);
  const hostRef = useRef(null);
  const confineRootRef = useRef(''); // 当前预览所属的 task 目录，空表示不限制
  ratioRef.current = ratio;

  // 拖拽左边缘：向左拉变宽（最多一半），向右拉变窄
  const onResizeStart = useCallback((e) => {
    e.preventDefault();
    e.stopPropagation();
    const parentW = hostRef.current?.parentElement?.clientWidth || window.innerWidth;
    const startX = e.clientX;
    const startRatio = ratioRef.current;
    setDragging(true);
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev) => {
      const next = clampPreviewRatio(startRatio + (startX - ev.clientX) / parentW);
      ratioRef.current = next;
      setRatio(next);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
      setDragging(false);
      try { localStorage.setItem(PREVIEW_RATIO_KEY, String(ratioRef.current)); } catch { /* ignore */ }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }, []);

  const close = useCallback(() => {
    confineRootRef.current = '';
    setState(null);
  }, []);

  const loadPath = useCallback(async (filePath, { pushHistory = true, resetHistory = false, historyOverride } = {}) => {
    const api = window.electronAPI?.resource?.previewFile;
    if (!api) return false;
    // 打开新预览时按路径记下 task 目录；之后不允许跳出这一层
    if (resetHistory) confineRootRef.current = taskOutputRoot(filePath);
    else if (!confineRootRef.current) confineRootRef.current = taskOutputRoot(filePath);
    if (outsideTaskRoot(confineRootRef.current, filePath)) return false;

    setState((prev) => {
      let nextHistory = [];
      if (Array.isArray(historyOverride)) nextHistory = historyOverride;
      else if (resetHistory) nextHistory = [];
      else if (pushHistory && prev?.path && prev.path !== filePath) nextHistory = [...(prev.history || []), prev.path];
      else nextHistory = prev?.history || [];
      // 加载中仍保留上一份内容，避免点开不支持文件时丢失目录列表
      return {
        loading: true,
        path: filePath,
        error: null,
        data: resetHistory ? null : (prev?.data || null),
        history: nextHistory,
        confineRoot: confineRootRef.current,
      };
    });

    try {
      const remote = isRemoteFrontend();
      const res = await api(remote ? { targetPath: filePath, inline: false } : { targetPath: filePath });
      // 图片、视频、PDF 按地址显示
      if (res?.success && res.byUrl) res.url = await fileUrl(res.path || filePath);
      if (!res?.success) {
        // 不支持 / 过大 → 系统打开；若从目录内点开则保持侧栏
        if (res?.error === 'unsupported' || res?.error === 'too_large') {
          try {
            if (remote) await openRemote(filePath, remoteOpenAsDownload(filePath));
            else await window.electronAPI?.resource?.openPath?.({ targetPath: filePath, action: 'open' });
          } catch { /* ignore */ }
          setState((prev) => {
            if (prev?.data) {
              const hist = prev.history || [];
              return {
                loading: false,
                path: prev.data.path || prev.path,
                error: null,
                data: prev.data,
                history: hist.length ? hist.slice(0, -1) : hist,
                confineRoot: prev.confineRoot || '',
              };
            }
            return null;
          });
          return true;
        }
        setState((prev) => ({
          loading: false,
          path: filePath,
          error: res?.error === 'not_found'
            ? t('debug.preview.notFound')
            : (res?.error === 'forbidden' ? t('debug.preview.forbidden') : (res?.error || t('debug.preview.failed'))),
          data: null,
          history: prev?.history || [],
          confineRoot: prev?.confineRoot || '',
        }));
        return true;
      }
      setState((prev) => ({
        loading: false,
        path: res.path || filePath,
        error: null,
        data: res,
        history: prev?.history || [],
        confineRoot: prev?.confineRoot || '',
      }));
      return true;
    } catch (err) {
      setState((prev) => ({
        loading: false,
        path: filePath,
        error: err?.message || t('debug.preview.failed'),
        data: null,
        history: prev?.history || [],
        confineRoot: prev?.confineRoot || '',
      }));
      return true;
    }
  }, [t]);

  const open = useCallback(async (filePath) => {
    setHtmlView('render');
    // 只有中转地址、没有本机路径时：HTML 用地址预览，Markdown 拉正文再渲染
    if (filePath && typeof filePath === 'object') {
      const url = String(filePath.url || '');
      const name = String(filePath.name || url.split('/').pop() || 'file');
      const html = /\.html?(?:[?#]|$)/i.test(name) || filePath.mime === 'text/html';
      const md = /\.(md|markdown|mdx)(?:[?#]|$)/i.test(name) || filePath.mime === 'text/markdown';
      if (!url || (!html && !md)) return false;
      if (html) {
        // 拉正文再 srcdoc 渲染：/api/fs 的 CSP 不适合直接当页面打开
        setState({ loading: true, path: url, error: null, data: null, history: [] });
        try {
          const res = await fetch(url);
          const content = await res.text();
          setState({
            loading: false, path: url, error: null, history: [],
            data: { kind: 'html', name, path: url, url, srcdoc: content, content },
          });
        } catch {
          setState({
            loading: false, path: url, error: null, history: [],
            data: { kind: 'html', name, path: url, url, srcdoc: '', content: '' },
          });
        }
        return true;
      }
      setState({ loading: true, path: url, error: null, data: null, history: [] });
      try {
        const res = await fetch(url);
        const content = await res.text();
        setState({
          loading: false, path: url, error: null, history: [],
          data: { kind: 'markdown', name, path: url, content },
        });
      } catch (err) {
        setState({
          loading: false, path: url, error: err?.message || t('debug.preview.failed'),
          data: null, history: [],
        });
      }
      return true;
    }
    return loadPath(filePath, { resetHistory: true });
  }, [loadPath, t]);

  useEffect(() => {
    registerLocalFilePreview(open);
    return () => registerLocalFilePreview(null);
  }, [open]);

  // 切换到新 HTML / Markdown 时默认回到渲染视图
  useEffect(() => {
    if (state?.data?.kind === 'html' || state?.data?.kind === 'markdown') setHtmlView('render');
  }, [state?.data?.path, state?.data?.kind]);
  // 换文件后收起路径，避免上一次展开带到下一份预览
  useEffect(() => { setPathOpen(false); }, [state?.path]);

  useEffect(() => {
    if (!state) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [state, close]);

  if (!state) return null;

  const data = state.data;
  const remote = isRemoteFrontend();
  const title = data?.name || state.path?.split(/[/\\]/).filter(Boolean).pop() || t('debug.preview.title');

  const openExternal = async () => {
    const p = data?.path || state.path;
    if (!p) return;
    try {
      if (remote) {
        if (/^https?:\/\//i.test(p) || p.startsWith('/media/')) {
          window.open(p, '_blank', 'noopener');
          return;
        }
        if (data?.kind !== 'directory') await openRemote(p, remoteOpenAsDownload(p, data?.kind));
        return;
      }
      await window.electronAPI?.resource?.openPath?.({ targetPath: p, action: 'open' });
    } catch { /* ignore */ }
  };

  const reveal = async () => {
    const p = data?.path || state.path;
    if (!p) return;
    try {
      await window.electronAPI?.resource?.openPath?.({ targetPath: p });
    } catch { /* ignore */ }
  };

  const goParent = () => {
    const parent = data?.parent;
    if (!parent || parent === data?.path) return;
    // 任务目录到顶后不再进入上级
    if (outsideTaskRoot(state.confineRoot || confineRootRef.current, parent)) return;
    loadPath(parent);
  };

  const goBack = () => {
    const hist = state.history || [];
    if (!hist.length) return;
    const prevPath = hist[hist.length - 1];
    loadPath(prevPath, { historyOverride: hist.slice(0, -1) });
  };

  const ratioPct = Math.round(ratio * 100);

  // 手机 / 网页没有右侧分栏，预览铺满屏幕
  const overlay = remote;

  const panel = (
    <div
      ref={hostRef}
      className={overlay
        ? 'fixed inset-0 z-[80] flex flex-col bg-white dark:bg-zinc-900 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]'
        : `relative shrink-0 flex min-h-0 min-w-0 max-w-[50%] ${dragging ? 'select-none' : ''}`}
      style={overlay ? undefined : { width: `${ratioPct}%` }}
    >
      {/* 左边缘拖拽条：左右移动调整分栏宽度，不超过对话区一半 */}
      {!overlay && <div
        role="separator"
        aria-orientation="vertical"
        aria-valuenow={ratioPct}
        aria-valuemin={Math.round(PREVIEW_RATIO_MIN * 100)}
        aria-valuemax={Math.round(PREVIEW_RATIO_MAX * 100)}
        title={t('debug.preview.resize')}
        onMouseDown={onResizeStart}
        className={`absolute left-0 top-0 bottom-0 z-10 w-1.5 -ml-0.5 cursor-col-resize group
          hover:bg-blue-400/40 ${dragging ? 'bg-blue-500/50' : ''}`}
      >
        <span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-zinc-200 dark:bg-zinc-700 group-hover:bg-blue-400" />
      </div>}

      <aside
        className="w-full flex flex-col min-h-0 min-w-0 border-l border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900"
        role="complementary"
        aria-label={t('debug.preview.title')}
      >
      {/* 顶栏：文件名与关闭同一行；完整路径点名字再展开 */}
      <div className="flex items-center gap-1.5 px-3 py-2 border-b border-zinc-200 dark:border-zinc-800 shrink-0">
        <div className="flex items-center gap-0.5 shrink-0">
          {(state.history || []).length > 0 && (
            <button
              type="button"
              onClick={goBack}
              className="w-7 h-7 rounded-md text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              title={t('debug.preview.back')}
            >
              ←
            </button>
          )}
          {data?.parent && data.parent !== data.path
            && !outsideTaskRoot(state.confineRoot || '', data.parent) && (
            <button
              type="button"
              onClick={goParent}
              className="w-7 h-7 rounded-md text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              title={t('debug.preview.parent')}
            >
              ↑
            </button>
          )}
        </div>
        <div className="min-w-0 flex-1">
          <button
            type="button"
            onClick={() => setPathOpen((v) => !v)}
            aria-expanded={pathOpen}
            title={pathOpen ? t('debug.preview.hidePath') : t('debug.preview.showPath')}
            className="max-w-full text-left text-sm font-medium text-zinc-800 dark:text-zinc-100 truncate"
          >
            {data?.kind === 'directory' ? `📁 ${title}` : title}
          </button>
          {pathOpen && (
            <div className="text-[11px] text-zinc-400 dark:text-zinc-500 break-all font-mono" title={state.path}>
              {state.path}
              {data?.size != null ? ` · ${fmtSize(data.size)}` : ''}
              {data?.kind === 'directory' && data.entries
                ? ` · ${t('debug.preview.entryCount', { n: data.entries.length })}`
                : ''}
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={close}
          className="w-7 h-7 shrink-0 rounded-md text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-lg leading-none"
          aria-label={t('debug.preview.close')}
        >
          ✕
        </button>
      </div>

      {/* 次级操作 */}
      <div className="flex items-center gap-1 px-3 py-1.5 border-b border-zinc-100 dark:border-zinc-800/80 shrink-0 flex-wrap">
        {(data?.kind === 'html' || data?.kind === 'markdown') && (
          <>
            <button
              type="button"
              onClick={() => setHtmlView('render')}
              className={`text-[11px] px-2 py-0.5 rounded-md ${
                htmlView === 'render'
                  ? 'bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300'
                  : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
              }`}
            >
              {t('debug.preview.htmlRender')}
            </button>
            <button
              type="button"
              onClick={() => setHtmlView('source')}
              className={`text-[11px] px-2 py-0.5 rounded-md ${
                htmlView === 'source'
                  ? 'bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300'
                  : 'text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800'
              }`}
            >
              {t('debug.preview.htmlSource')}
            </button>
            <span className="w-px h-3 bg-zinc-200 dark:bg-zinc-700 mx-0.5" />
          </>
        )}
        <button
          type="button"
          onClick={openExternal}
          className="text-[11px] px-2 py-0.5 rounded-md text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/30"
        >
          {t('debug.preview.openExternal')}
        </button>
        {!remote && <button
          type="button"
          onClick={reveal}
          className="text-[11px] px-2 py-0.5 rounded-md text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800"
        >
          {t('debug.preview.reveal')}
        </button>}
      </div>

      {/* 内容区 */}
      <div className="flex-1 min-h-0 overflow-auto px-3 py-3">
        {state.loading && !data && (
          <p className="text-sm text-zinc-500 dark:text-zinc-400">{t('debug.preview.loading')}</p>
        )}
        {!state.loading && state.error && (
          <p className="text-sm text-red-600 dark:text-red-400">{state.error}</p>
        )}

        {/* 文件夹列表 */}
        {data?.kind === 'directory' && (
          <div className="space-y-0.5">
            {(data.entries || []).length === 0 && !state.loading && (
              <p className="text-sm text-zinc-500 dark:text-zinc-400">{t('debug.preview.emptyDir')}</p>
            )}
            {(data.entries || []).map((ent) => (
              <button
                key={ent.path}
                type="button"
                onClick={() => loadPath(ent.path)}
                className="w-full flex items-center gap-2 px-2 py-1.5 rounded-lg text-left text-sm hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
              >
                <span className="shrink-0 text-[9px] font-mono tracking-wide text-zinc-400 dark:text-zinc-500 w-7 text-center">{entryIcon(ent)}</span>
                <span className="flex-1 min-w-0 truncate font-mono text-xs text-zinc-800 dark:text-zinc-200">
                  {ent.name}{ent.kind === 'dir' ? '/' : ''}
                </span>
                {ent.kind === 'file' && ent.size != null && (
                  <span className="shrink-0 text-[11px] text-zinc-400">{fmtSize(ent.size)}</span>
                )}
              </button>
            ))}
            {data.truncated && (
              <p className="text-[11px] text-zinc-400 pt-2">{t('debug.preview.truncated')}</p>
            )}
          </div>
        )}

        {data?.kind === 'video' && data.url && (
          <video src={data.url} controls playsInline className="w-full max-h-[calc(100vh-12rem)] rounded-lg bg-black" />
        )}
        {data?.kind === 'audio' && data.url && (
          <audio src={data.url} controls className="w-full" />
        )}
        {data?.kind === 'pdf' && data.url && (
          <iframe title={title} src={data.url} className="w-full min-h-[calc(100vh-12rem)] border border-zinc-200 dark:border-zinc-700 rounded-lg bg-white" />
        )}
        {data?.kind === 'image' && (data.url || data.dataUrl) && (
          <div className="flex items-center justify-center">
            <img
              src={data.url || data.dataUrl}
              alt={title}
              className="max-w-full max-h-[calc(100vh-12rem)] object-contain rounded-lg"
            />
          </div>
        )}
        {data?.kind === 'markdown' && htmlView !== 'source' && (
          <div className="prose-sm max-w-none">
            <MarkdownContent content={data.content || ''} />
          </div>
        )}
        {(data?.kind === 'html' || data?.kind === 'markdown') && htmlView === 'source' && (
          <pre className="text-xs font-mono whitespace-pre-wrap break-words text-zinc-800 dark:text-zinc-200 m-0">
            {data.content || ''}
          </pre>
        )}
        {data?.kind === 'html' && htmlView === 'render' && (
          <iframe
            title={title}
            {...(data.srcdoc || data.content
              ? { srcDoc: htmlSrcDoc(data.srcdoc || data.content || '') }
              : { src: data.url || '' })}
            // 允许脚本（本地幻灯片/卡片常见）；禁止顶层导航跳出
            sandbox="allow-scripts allow-same-origin allow-forms allow-modals"
            // 拖拽分栏时禁用 iframe 指针，避免抢走 mousemove
            className={`w-full min-h-[calc(100vh-12rem)] h-full border border-zinc-200 dark:border-zinc-700 rounded-lg bg-white ${
              dragging ? 'pointer-events-none' : ''
            }`}
          />
        )}
        {data?.kind === 'text' && (
          <pre className="text-xs font-mono whitespace-pre-wrap break-words text-zinc-800 dark:text-zinc-200 m-0">
            {data.content || ''}
          </pre>
        )}
      </div>
      </aside>
    </div>
  );

  // 铺满屏幕时挂到 body，避免被对话页的 transform / overflow 裁切
  return overlay ? createPortal(panel, document.body) : panel;
}
