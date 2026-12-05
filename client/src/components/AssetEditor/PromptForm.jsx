import React from 'react';

/**
 * 提示词专有的部分：新建时只露一个大文本框（名称等收进「更多设置」），以及文本 / 图片用途切换。
 */
export default function PromptForm({ form, setForm, t }) {
  return (
    <>
      {form.type === 'prompt' && !form.id && !form.moreOpen && (
        <div className="space-y-2">
          <textarea
            autoFocus
            value={form.content}
            onChange={e => setForm(prev => ({ ...prev, content: e.target.value }))}
            rows={10}
            placeholder={form.promptKind === 'image' ? t('resources.promptQuickPhImage') : t('resources.promptQuickPh')}
            className="w-full text-[13px] px-3 py-2.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 leading-relaxed"
          />
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex p-0.5 rounded-lg bg-zinc-100 dark:bg-zinc-800/70" role="radiogroup" aria-label={t('resources.editorPromptKind')}>
              {['text', 'image'].map(k => (
                <button
                  key={k}
                  type="button"
                  role="radio"
                  aria-checked={(form.promptKind === 'image' ? 'image' : 'text') === k}
                  onClick={() => setForm(prev => ({ ...prev, promptKind: k }))}
                  className={`text-[11px] px-2.5 py-1 rounded-md ${(form.promptKind === 'image' ? 'image' : 'text') === k ? 'bg-white dark:bg-zinc-900 shadow-sm text-zinc-900 dark:text-zinc-100 font-medium' : 'text-zinc-500'}`}
                >
                  {t(`resources.promptKind.${k}`)}
                </button>
              ))}
            </div>
            <input
              value={form.display_name}
              onChange={e => setForm(prev => ({ ...prev, display_name: e.target.value }))}
              placeholder={t('resources.promptQuickNamePh')}
              className="flex-1 min-w-[10rem] text-xs px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950"
            />
          </div>
          <button
            type="button"
            onClick={() => setForm(prev => ({ ...prev, moreOpen: true }))}
            className="text-[11px] text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
          >
            {t('resources.promptQuickMore')}
          </button>
        </div>
      )}
      {form.type === 'prompt' && (form.id || form.moreOpen) && (
        <label className="block text-xs text-zinc-500">
          {t('resources.editorPromptKind')}
          <select
            value={form.promptKind === 'image' ? 'image' : 'text'}
            onChange={e => setForm(prev => ({ ...prev, promptKind: e.target.value }))}
            className="mt-1 w-full text-xs px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950"
          >
            <option value="text">{t('resources.promptKind.text')}</option>
            <option value="image">{t('resources.promptKind.image')}</option>
          </select>
          <span className="block mt-1 text-[10px] text-zinc-400">{t('resources.editorPromptKindHint')}</span>
        </label>
      )}
    </>
  );
}
