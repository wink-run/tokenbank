import React from 'react';

/**
 * 智能体编辑器里的勾选列表（技能 / 提示词 / 工具共用）：折叠头显示已选，展开后可搜索勾选。
 * items: [{ name, label, badge?, showName?, description? }]，已按搜索词过滤好、去重好。
 */
export default function AssetPicker({
  title,
  pickedLabels,
  emptyPickedText,
  query,
  onQuery,
  searchPlaceholder,
  items,
  emptyText,
  picked,
  onToggle,
  hint,
}) {
  const pickedSet = new Set(picked || []);
  return (
    <details className="group rounded-lg border border-zinc-200 dark:border-zinc-700 px-2.5 py-2">
      <summary className="flex items-center justify-between gap-2 cursor-pointer list-none">
        <span className="shrink-0 text-xs text-zinc-600 dark:text-zinc-300">{title}</span>
        <span className="min-w-0 flex items-center gap-1 text-[10px] text-zinc-400">
          {pickedLabels.length ? (
            <span className="break-words text-right text-zinc-600 dark:text-zinc-300">
              {pickedLabels.join(' · ')}
            </span>
          ) : emptyPickedText}
          <span className="ml-1 shrink-0 inline-block transition-transform group-open:rotate-90">›</span>
        </span>
      </summary>
      <div className="space-y-1.5 mt-2">
        <input
          value={query || ''}
          onChange={e => onQuery(e.target.value)}
          placeholder={searchPlaceholder}
          className="w-full text-xs px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950"
        />
        <div className="max-h-40 overflow-y-auto rounded-lg border border-zinc-200 dark:border-zinc-700 divide-y divide-zinc-100 dark:divide-zinc-800">
          {!items.length ? (
            <p className="px-2.5 py-3 text-[11px] text-zinc-400">{emptyText}</p>
          ) : items.slice(0, 120).map((it) => (
            <label
              key={it.name}
              className="flex items-start gap-2 px-2.5 py-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-800/50 cursor-pointer"
            >
              <input
                type="checkbox"
                checked={pickedSet.has(it.name)}
                onChange={() => onToggle(it.name)}
                className="mt-0.5 shrink-0"
              />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5 min-w-0">
                  <span className="block text-xs text-zinc-800 dark:text-zinc-200 truncate">{it.label}</span>
                  {it.badge ? (
                    <span className="shrink-0 text-[10px] px-1 py-px rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-500">
                      {it.badge}
                    </span>
                  ) : null}
                </span>
                {it.showName !== false ? (
                  <span className="block text-[10px] font-mono text-zinc-400 truncate">{it.name}</span>
                ) : null}
                {it.description ? (
                  <span className="block text-[10px] text-zinc-400 line-clamp-1">{it.description}</span>
                ) : null}
              </span>
            </label>
          ))}
        </div>
        <p className="text-[10px] text-zinc-400">{hint}</p>
      </div>
    </details>
  );
}
