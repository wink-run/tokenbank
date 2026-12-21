import React, { useCallback, useEffect, useState } from 'react';

const api = () => window.electronAPI?.resource || {};
const SHOW_FIRST = 5;

/**
 * 资产详情里的「历史版本」：每次修改前自动存的旧内容，点开看正文，确认后恢复。
 * 恢复前的内容也会存成一个版本，所以恢复可以反悔。
 * version：资产当前的 updated_at，变了就重新拉列表（保存、恢复之后）。
 */
export default function ResourceVersions({ resourceId, version, t, onRestored, onError, readOnly = false }) {
  const [list, setList] = useState(null);
  const [open, setOpen] = useState(null); // 展开看正文的版本 id
  const [body, setBody] = useState({}); // id → 正文
  const [confirm, setConfirm] = useState(null); // 等确认恢复的版本 id
  const [busy, setBusy] = useState(false);
  const [showAll, setShowAll] = useState(false);

  const load = useCallback(async () => {
    if (!resourceId || !api().listVersions) return;
    const r = await api().listVersions({ resourceId }).catch(() => null);
    setList(r?.success ? r.versions : []);
  }, [resourceId]);

  useEffect(() => { setOpen(null); setConfirm(null); setShowAll(false); load(); }, [load, version]);

  if (!api().listVersions || list === null) return null;
  if (!list.length) return <p className="m-0 text-[11px] text-zinc-400">{t('resources.versions.none')}</p>;

  async function toggle(id) {
    setConfirm(null);
    if (open === id) { setOpen(null); return; }
    setOpen(id);
    if (body[id] != null) return;
    const r = await api().getVersion({ versionId: id }).catch(() => null);
    setBody((prev) => ({ ...prev, [id]: r?.success ? String(r.version.content || '') : '' }));
  }

  async function restore(id) {
    setBusy(true);
    try {
      const r = await api().restoreVersion({ resourceId, versionId: id });
      if (!r?.success) { onError?.(r?.error || t('resources.versions.restoreFailed')); return; }
      setConfirm(null);
      setOpen(null);
      onRestored?.(r);
      await load();
    } catch (e) {
      onError?.(e.message);
    } finally {
      setBusy(false);
    }
  }

  const shown = showAll ? list : list.slice(0, SHOW_FIRST);
  return (
    <div className="space-y-1">
      <ul className="m-0 p-0 list-none divide-y divide-zinc-100 dark:divide-white/[0.06] rounded-lg border border-zinc-200 dark:border-white/[0.08]">
        {shown.map((v) => (
          <li key={v.id} className="px-2.5 py-1.5">
            <button type="button" onClick={() => toggle(v.id)} className="w-full flex items-center gap-2 text-left">
              <span className={`text-[10px] text-zinc-400 transition-transform ${open === v.id ? 'rotate-90' : ''}`}>›</span>
              <span className="flex-1 min-w-0 text-[11px] text-zinc-700 dark:text-zinc-200 truncate">
                {new Date(v.created_at).toLocaleString()}
              </span>
              <span className="shrink-0 text-[10px] text-zinc-400 tabular-nums">{t('resources.versions.size', { n: v.size || 0 })}</span>
            </button>
            {open === v.id && (
              <div className="mt-1.5 space-y-1.5">
                {v.display_name ? (
                  <div className="text-[11px] text-zinc-500 truncate">{v.display_name}{v.description ? ` · ${v.description}` : ''}</div>
                ) : null}
                <pre className="m-0 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-md bg-zinc-50 dark:bg-zinc-800/60 px-2 py-1.5 text-[10px] leading-relaxed text-zinc-600 dark:text-zinc-300 font-mono">
                  {body[v.id] == null ? t('resources.versions.loading') : (body[v.id] || t('resources.versions.empty'))}
                </pre>
                {readOnly ? null : confirm === v.id ? (
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-amber-800 dark:text-amber-200">
                    <span className="flex-1 min-w-0">{t('resources.versions.confirm')}</span>
                    <button type="button" onClick={() => setConfirm(null)} className="hover:underline">{t('resources.cancel')}</button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => restore(v.id)}
                      className="font-medium px-2 py-0.5 rounded-md bg-amber-600 text-white hover:bg-amber-500 disabled:opacity-50"
                    >
                      {busy ? t('resources.busy') : t('resources.versions.restore')}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirm(v.id)}
                    className="text-[11px] text-blue-600 dark:text-blue-400 hover:underline"
                  >
                    {t('resources.versions.restoreThis')}
                  </button>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
      {list.length > SHOW_FIRST && (
        <button type="button" onClick={() => setShowAll((s) => !s)} className="text-[11px] text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200">
          {showAll ? t('resources.versions.showLess') : t('resources.versions.showAll', { n: list.length })}
        </button>
      )}
    </div>
  );
}
