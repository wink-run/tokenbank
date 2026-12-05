import React, { useEffect, useState } from 'react';
import AiNeedNotice from '../AiNeedNotice';
import { loadGatewayAvailableModels, peekGatewayAvailableModels } from '../../api/gatewayModels';
import AssetPicker from './AssetPicker';
import { promptKindOf } from './editorModel';

/** 新建智能体、已生成名称时：名称和简介收成一张卡片，点「编辑」再展开输入框 */
export function AssistantMetaCard({ form, setForm, t }) {
  return (
    <div className="flex items-start gap-3 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50/70 dark:bg-zinc-800/40 px-3 py-2.5">
      <span className="shrink-0 w-9 h-9 rounded-lg bg-violet-600 text-white flex items-center justify-center text-sm font-bold">
        {String(form.display_name).trim().slice(0, 1).toUpperCase()}
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 truncate">{form.display_name}</div>
        <div className="text-[11px] text-zinc-500 dark:text-zinc-400 line-clamp-2">{form.description || t('resources.emptyDetail')}</div>
      </div>
      <button
        type="button"
        onClick={() => setForm(prev => ({ ...prev, metaEdit: true }))}
        className="shrink-0 text-[11px] text-violet-600 dark:text-violet-400 hover:underline"
      >
        {t('resources.editorEdit')}
      </button>
    </div>
  );
}

/** 打开智能体编辑器时拉一次本机工具（MCP / API / 命令行），供「绑定工具」勾选 */
function useLocalTools() {
  const [tools, setTools] = useState([]);
  useEffect(() => {
    const api = window.electronAPI?.mcp;
    if (!api?.listServers) return undefined;
    let alive = true;
    api.listServers().then((r) => {
      if (!alive || !Array.isArray(r?.servers)) return;
      setTools(r.servers.filter((s) => !s.builtin && String(s.name || '') !== 'tokenbank-relay'));
    }).catch(() => {});
    return () => { alive = false; };
  }, []);
  return tools;
}

/** 网关可选模型 id：先用缓存，再拉最新 */
function useGatewayModelIds() {
  const ids = (list) => [...new Set((list || []).map((m) => String(m?.id || m?.name || m || '').trim()).filter(Boolean))];
  const [models, setModels] = useState(() => ids(peekGatewayAvailableModels()));
  useEffect(() => {
    let alive = true;
    loadGatewayAvailableModels()
      .then((list) => { if (alive) setModels(ids(list)); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  return models;
}

const matches = (q, ...fields) => !q || fields.join(' ').toLowerCase().includes(q);

/**
 * 智能体表单。新建分两步：brief（一句话描述，交给模型生成）→ form（确认人设和绑定）；编辑直接是 form。
 */
export default function AssistantForm({
  form, setForm, toggle, t, ai, busy, resources,
  isNewAsst, briefStep, paidCount, cost,
  generate, onMissingInstall, onMissingDiscover,
}) {
  const tools = useLocalTools();
  const modelIds = useGatewayModelIds();
  if (briefStep) {
    return (
        <div className="space-y-2">
          <AiNeedNotice model={ai.model} agent={null} feature={t('resources.aiNeed.feat.assistant')} compact onRetry={() => ai.refresh()} />
          <textarea
            autoFocus
            value={form.nlBrief || ''}
            onChange={e => setForm(prev => ({ ...prev, nlBrief: e.target.value }))}
            onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && ai.model !== false) generate(); }}
            rows={4}
            placeholder={t('resources.assistantNlPh')}
            className="w-full text-sm px-3 py-2.5 rounded-xl border border-violet-200 dark:border-violet-800/60 bg-white dark:bg-zinc-950 leading-relaxed focus:outline-none focus:ring-2 focus:ring-violet-400/40"
          />
          <div className="flex flex-wrap gap-1.5">
            {(t('resources.assistantExamples') || '').split('|').filter(Boolean).map((ex) => {
              const [label, text] = ex.split('::');
              return (
                <button
                  key={label}
                  type="button"
                  onClick={() => setForm(prev => ({ ...prev, nlBrief: text || label }))}
                  className="text-[11px] px-2 py-1 rounded-full border border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:border-violet-300 hover:text-violet-700 dark:hover:text-violet-300"
                >
                  {label}
                </button>
              );
            })}
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={!!busy || ai.model === false}
              title={ai.model === false ? t('resources.aiNeed.title.model', { feature: t('resources.aiNeed.feat.assistant') }) : undefined}
              onClick={generate}
              className="tb-press text-xs px-3.5 py-1.5 rounded-lg bg-violet-600 text-white hover:bg-violet-500 disabled:opacity-50"
            >
              {busy === 'assistant-nl' ? t('resources.busy') : t('resources.assistantNlGenerate')}
            </button>
            <button
              type="button"
              disabled={!!busy}
              onClick={() => setForm(prev => ({ ...prev, asStep: 'form', soul: prev.soul || String(prev.nlBrief || '').trim() }))}
              className="text-xs text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 hover:underline disabled:opacity-50"
            >
              {t('resources.assistantManual')}
            </button>
          </div>
          <p className="text-[10px] text-zinc-400">{t('resources.assistantNlHint')}</p>
        </div>
    );
  }

  const byType = (type) => (resources || []).filter((r) => r.type === type);
  const labelOf = (type, n) => {
    const r = byType(type).find((x) => x.name === n);
    return (r && (r.display_name || r.name)) || n;
  };

  const skillQ = String(form.skillQuery || '').trim().toLowerCase();
  const skillItems = byType('skill')
    .filter((r) => matches(skillQ, r.name, r.display_name || '', r.description || ''))
    .map((r) => ({ name: r.name, label: r.display_name || r.name, description: r.description || '' }));

  const promptQ = String(form.promptQuery || '').trim().toLowerCase();
  const promptItems = byType('prompt')
    .filter((r) => matches(promptQ, r.name, r.display_name || '', r.description || ''))
    .map((r) => ({
      name: r.name,
      label: r.display_name || r.name,
      badge: t(promptKindOf(r) === 'image' ? 'resources.promptKind.image' : 'resources.promptKind.text'),
      description: r.description || '',
    }));

  const toolQ = String(form.toolQuery || '').trim().toLowerCase();
  const toolItems = [];
  const known = new Set();
  for (const s of tools) {
    const name = String(s.name || s.id || '').trim();
    if (!name || known.has(name)) continue;
    known.add(name);
    if (!matches(toolQ, name, s.display_name || '', s.description || '')) continue;
    const label = s.display_name || name;
    toolItems.push({
      name,
      label,
      badge: t(`providers.mcp.kind.${s.metadata?.tool_kind || 'mcp'}`),
      showName: name !== label,
      description: s.description || '',
    });
  }
  // 配置里有、本机列表里没有的名字也留着，方便取消勾选
  for (const n of form.mcp || []) {
    if (known.has(n) || !matches(toolQ, n)) continue;
    toolItems.push({ name: n, label: n, showName: false });
  }
  const toolLabel = (n) => {
    const s = tools.find((x) => (x.name || x.id) === n);
    return (s && (s.display_name || s.name)) || n;
  };

  return (
    <>
        {isNewAsst && (
          <button
            type="button"
            onClick={() => setForm(prev => ({ ...prev, asStep: 'brief' }))}
            className="text-[11px] text-violet-600 dark:text-violet-400 hover:underline"
          >
            ← {t('resources.assistantRebrief')}
          </button>
        )}
        {isNewAsst && String(form.soul || '').trim() && !form.soulEdit ? (
          <div className="space-y-1">
            <div className="flex items-center justify-between text-xs text-zinc-500">
              <span>{t('resources.assistantSoul')}</span>
              <button
                type="button"
                onClick={() => setForm(prev => ({ ...prev, soulEdit: true }))}
                className="text-[11px] text-violet-600 dark:text-violet-400 hover:underline"
              >
                {t('resources.editorExpandEdit')}
              </button>
            </div>
            <button
              type="button"
              onClick={() => setForm(prev => ({ ...prev, soulEdit: true }))}
              className="w-full text-left text-xs leading-relaxed whitespace-pre-wrap line-clamp-4 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50/70 dark:bg-zinc-800/40 px-2.5 py-2 text-zinc-700 dark:text-zinc-300 hover:border-violet-300"
            >
              {form.soul}
            </button>
          </div>
        ) : (
        <label className="block text-xs text-zinc-500">
          {t('resources.assistantSoul')}
          <textarea
            value={form.soul || ''}
            onChange={e => setForm(prev => ({ ...prev, soul: e.target.value }))}
            rows={6}
            spellCheck={false}
            placeholder={t('resources.assistantSoulPh')}
            className="mt-1 w-full text-xs px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 leading-relaxed"
          />
        </label>
        )}
      <AssetPicker
        title={t('resources.assistantSkills')}
        pickedLabels={(form.skills || []).map((n) => labelOf('skill', n))}
        emptyPickedText={t('resources.assistantSkillsPicked', { n: 0 })}
        query={form.skillQuery}
        onQuery={(v) => setForm({ skillQuery: v })}
        searchPlaceholder={t('resources.assistantSkillsSearch')}
        items={skillItems}
        emptyText={t('resources.assistantSkillsEmpty')}
        picked={form.skills}
        onToggle={(n) => toggle('skills', n)}
        hint={t('resources.assistantSkillsHint')}
      />
      <AssetPicker
        title={t('resources.assistantPrompts')}
        pickedLabels={(form.prompts || []).map((n) => labelOf('prompt', n))}
        emptyPickedText={t('resources.assistantPromptsPicked', { n: 0 })}
        query={form.promptQuery}
        onQuery={(v) => setForm({ promptQuery: v })}
        searchPlaceholder={t('resources.assistantPromptsSearch')}
        items={promptItems}
        emptyText={t('resources.assistantPromptsEmpty')}
        picked={form.prompts}
        onToggle={(n) => toggle('prompts', n)}
        hint={t('resources.assistantPromptsHint')}
      />
      <AssetPicker
        title={t('resources.assistantTools')}
        pickedLabels={(form.mcp || []).map(toolLabel)}
        emptyPickedText={t('resources.assistantToolsPicked', { n: 0 })}
        query={form.toolQuery}
        onQuery={(v) => setForm({ toolQuery: v })}
        searchPlaceholder={t('resources.assistantToolsSearch')}
        items={toolItems}
        emptyText={t('resources.assistantToolsEmpty')}
        picked={form.mcp}
        onToggle={(n) => toggle('mcp', n)}
        hint={t('resources.assistantToolsHint')}
      />
        {isNewAsst && (form.suggestSkills || []).length > 0 && (
          <div className="rounded-lg border border-violet-200/80 dark:border-violet-800/50 bg-violet-50/50 dark:bg-violet-950/20 px-2.5 py-2 space-y-1.5">
            <div className="text-xs font-medium text-violet-700 dark:text-violet-300">{t('resources.assistantSuggestTitle')}</div>
            {form.suggestSkills.map((c, i) => (
              <label key={c.catalogId} className="flex items-start gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={!!c.checked}
                  onChange={() => setForm(prev => ({
                    ...prev,
                    suggestSkills: prev.suggestSkills.map((x, k) => (k === i ? { ...x, checked: !x.checked } : x)),
                  }))}
                  className="mt-0.5 shrink-0"
                />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="text-xs text-zinc-800 dark:text-zinc-200 truncate">{c.display_name || c.name}</span>
                    <span className={`shrink-0 text-[10px] px-1.5 py-px rounded ${c.paid ? 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300' : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'}`}>
                      {c.paid
                        ? (form.installCost != null ? t('resources.assistantSuggestCost', { cost: form.installCost }) : t('resources.assistantSuggestPaid'))
                        : t('resources.assistantSuggestFree')}
                    </span>
                  </span>
                  {c.description ? <span className="block text-[10px] text-zinc-400 line-clamp-1">{c.description}</span> : null}
                </span>
              </label>
            ))}
            <p className="text-[10px] text-violet-500/90 dark:text-violet-400/80">{t('resources.assistantSuggestHint')}</p>
            <div className={`flex items-center justify-between gap-2 pt-1.5 mt-0.5 border-t text-[11px] ${paidCount ? 'border-amber-200 dark:border-amber-800/50 text-amber-800 dark:text-amber-300' : 'border-violet-200/70 dark:border-violet-800/40 text-violet-700 dark:text-violet-300'}`}>
              <span>{t('resources.assistantCostLabel')}</span>
              <b className="font-semibold tabular-nums">
                {!paidCount
                  ? t('resources.assistantCostFree')
                  : cost != null
                    ? t('resources.assistantCostPaid', { cost: cost, n: paidCount })
                    : (localStorage.getItem('token') ? t('resources.assistantCostUnknown', { n: paidCount }) : t('resources.assistantCostLogin', { n: paidCount }))}
              </b>
            </div>
          </div>
        )}
        {isNewAsst && (form.missingCaps || []).length > 0 && (
          <div className="rounded-lg border border-amber-200/80 dark:border-amber-800/50 bg-amber-50/60 dark:bg-amber-950/20 px-2.5 py-2 space-y-1.5">
            <div className="text-xs text-amber-800 dark:text-amber-300">
              {t('resources.assistantMissing', { list: form.missingCaps.join('、') })}
            </div>
            <div className="flex flex-wrap gap-3">
              <button
                type="button"
                onClick={() => onMissingInstall()}
                className="text-[11px] text-amber-800 dark:text-amber-300 underline underline-offset-2"
              >
                {t('resources.assistantMissingInstall')}
              </button>
              <button
                type="button"
                onClick={onMissingDiscover}
                className="text-[11px] text-amber-800 dark:text-amber-300 underline underline-offset-2"
              >
                {t('resources.assistantMissingDiscover')}
              </button>
            </div>
          </div>
        )}
        <details className="group">
          <summary className="cursor-pointer list-none text-[11px] text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-200">
            <span className="inline-block mr-1 transition-transform group-open:rotate-90">›</span>{t('resources.editorAdvanced')}
          </summary>
          <div className="mt-2 space-y-3">
            <label className="block text-xs text-zinc-500">
              {t('resources.assistantModel')}
              <select
                value={form.model || ''}
                onChange={e => setForm({ model: e.target.value })}
                className="mt-1 w-full text-xs px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 font-mono"
              >
                <option value="">{t('resources.assistantModelDefault')}</option>
                {/* 保存过的模型现在不在列表里（供给源停了），也留着，免得一打开就被换掉 */}
                {[...(form.model && !modelIds.includes(form.model) ? [form.model] : []), ...modelIds].map((id) => (
                  <option key={id} value={id}>{id}</option>
                ))}
              </select>
              <span className="block mt-1 text-[10px] text-zinc-400">{t('resources.assistantModelHint')}</span>
            </label>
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
            <label className="block text-xs text-zinc-500">
              {t('resources.editorName')}
              <input
                value={form.name}
                disabled={!!form.id}
                onChange={e => setForm(prev => ({ ...prev, name: e.target.value, nameTouched: true }))}
                placeholder={t('resources.editorNameAuto')}
                className="mt-1 w-full text-xs px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 font-mono"
              />
            </label>
            <label className="block text-xs text-zinc-500">
              {t('resources.editorTags')}
              <input
                value={form.tagsText || ''}
                onChange={e => setForm(prev => ({ ...prev, tagsText: e.target.value }))}
                placeholder={t('resources.editorTagsPh')}
                className="mt-1 w-full text-xs px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950"
              />
            </label>
          </div>
        </details>
    </>
  );
}
