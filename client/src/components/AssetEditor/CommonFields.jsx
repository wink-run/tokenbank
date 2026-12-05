import React from 'react';

/**
 * 各类型共用的字段：英文标识、显示名、简介、详细说明、标签。
 * 哪些字段该露出由当前步骤决定（新建提示词的快速模式、新建智能体的描述步都收起）。
 */
export default function CommonFields({ form, setForm, t, quick, briefStep, isNewAsst }) {
  return (
    <>
      {form.type !== 'assistant' && !quick && (
      <label className="block text-xs text-zinc-500">
        {t('resources.editorName')}
        <input
          value={form.name}
          disabled={!!form.id}
          onChange={e => setForm(prev => ({ ...prev, name: e.target.value, nameTouched: true }))}
          placeholder="code-review"
          className="mt-1 w-full text-xs px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 font-mono"
        />
      </label>
      )}
      {/* 技能的显示名就是英文标识（后端固定），不给输入框，免得填了又被丢掉 */}
      {form.type !== 'skill' && !briefStep && !quick && !(isNewAsst && form.display_name && !form.metaEdit) && (
      <label className="block text-xs text-zinc-500">
        {t('resources.editorDisplayName')}
        <input
          value={form.display_name}
          onChange={e => setForm(prev => ({ ...prev, display_name: e.target.value }))}
          className="mt-1 w-full text-xs px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950"
        />
      </label>
      )}
      {!briefStep && !quick && !(isNewAsst && form.display_name && !form.metaEdit) && (
      <label className="block text-xs text-zinc-500">
        {t('resources.editorDescription')}
        <input
          value={form.description}
          onChange={e => setForm(prev => ({ ...prev, description: e.target.value }))}
          className="mt-1 w-full text-xs px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950"
        />
      </label>
      )}
      {form.type !== 'assistant' && !quick && (
      <label className="block text-xs text-zinc-500">
        {t('resources.editorDetail')}
        <textarea
          value={form.detail || ''}
          onChange={e => setForm(prev => ({ ...prev, detail: e.target.value }))}
          rows={5}
          placeholder={t('resources.editorDetailHint')}
          className="mt-1 w-full text-xs px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 leading-relaxed"
        />
        <span className="block mt-1 text-[10px] text-zinc-400">{t('resources.editorDetailHint')}</span>
      </label>
      )}
      {form.type !== 'assistant' && !quick && (
      <label className="block text-xs text-zinc-500">
        {t('resources.editorTags')}
        <input
          value={form.tagsText || ''}
          onChange={e => setForm(prev => ({ ...prev, tagsText: e.target.value }))}
          placeholder={t('resources.editorTagsPh')}
          className="mt-1 w-full text-xs px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950"
        />
        <span className="block mt-1 text-[10px] text-zinc-400">{t('resources.editorTagsHint')}</span>
      </label>
      )}
    </>
  );
}

/** 提示词 / 技能的正文 */
export function ContentField({ form, setForm, t }) {
  return (
    <label className="block text-xs text-zinc-500">
      {t('resources.editorContent')}
      <textarea
        value={form.content}
        onChange={e => setForm(prev => ({ ...prev, content: e.target.value }))}
        rows={12}
        spellCheck={false}
        placeholder={
          form.type === 'skill'
            ? t('resources.skillBodyPh')
            : ''
        }
        className="mt-1 w-full text-xs px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 font-mono leading-relaxed"
      />
    </label>
  );
}
