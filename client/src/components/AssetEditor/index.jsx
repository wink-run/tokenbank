import React, { useEffect, useReducer, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { getCommunityCatalogPricing } from '../../api/client';
import {
  generateAssistantFromNl,
  parseAssistantEditorContent,
  slugifyAssistantId,
} from '../../lib/assistant-nl-create';
import { resourceDescription, resourceDisplayName } from '../ResourceAssetCard';
import AssistantForm from './AssistantForm';
import { assistantRuntime } from './assistantRuntime';
import CommonFields, { ContentField } from './CommonFields';
import PromptForm from './PromptForm';
import {
  alignSkillName,
  assistantContentFromForm,
  checkSkillContent,
  clearDraft,
  derivePromptFields,
  editorReducer,
  ensureSkillHeader,
  isDirty,
  parseTagsInput,
  readDraft,
  takenNames,
  uniqueName,
  writeDraft,
} from './editorModel';

const TYPE_IDS = ['prompt', 'skill', 'assistant', 'mcp'];

/**
 * 资产编辑器（新建 / 编辑 提示词、技能、智能体）。表单状态都在这里，父组件只管开关和保存后的去向。
 *
 * initialForm：editorModel 的 createForm / editForm 生成；换一次就是新的一轮编辑（父组件用 key 重挂载）
 * busy / setBusy / setError / setMsg：沿用资产页的全局状态，工具栏按钮靠 busy 置灰
 * isBuiltinResource(item)：内置资产不推荐给新智能体
 * installCatalogQuiet(c)：纳管一个社区技能，返回 { ok, name }
 * onSaved({ resource, isNew, writtenBack, skillInstallNote })：保存成功，由父组件收尾（关窗、提示、启用、选中）
 */
export default function AssetEditor({
  initialForm,
  t,
  ai,
  resources,
  catalog,
  isBuiltinResource,
  busy,
  setBusy,
  setError,
  setMsg,
  installCatalogQuiet,
  onClose,
  onOpenMcp,
  onSaved,
  onMissingInstall,
  onMissingDiscover,
}) {
  const [form, dispatch] = useReducer(editorReducer, initialForm);
  const setForm = (update) => dispatch({ type: 'set', update });
  const toggle = (field, value) => dispatch({ type: 'toggle', field, value });
  const isNewAsset = !initialForm.id;
  const dirty = isDirty(form, initialForm);
  /** 底部确认条：'discard' 关闭前确认放弃改动；'paid' 付费技能扣分确认 */
  const [ask, setAsk] = useState(null);
  /** SKILL.md 头部的问题（保存时检查） */
  const [skillIssues, setSkillIssues] = useState([]);
  /** 上次没保存的新建草稿：打开新建时提示恢复 */
  const [draft, setDraft] = useState(() => (isNewAsset ? readDraft() : null));

  // 新建时边写边存草稿；动笔了就不再提示恢复旧草稿（旧的已被这份替换）
  useEffect(() => {
    if (!isNewAsset || !dirty) return;
    writeDraft(form);
    if (draft) setDraft(null);
  }, [form]); // eslint-disable-line react-hooks/exhaustive-deps

  // 改了正文就重新检查，不留过期的提示
  useEffect(() => { if (skillIssues.length) setSkillIssues([]); }, [form.content, form.name]); // eslint-disable-line react-hooks/exhaustive-deps

  const locked = busy === 'editor' || busy === 'assistant-nl';
  /** 关闭：有没保存的改动先确认 */
  function requestClose() {
    if (locked) return;
    if (dirty) { setAsk('discard'); return; }
    onClose();
  }
  function discardAndClose() {
    if (isNewAsset) clearDraft();
    onClose();
  }
  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;
  const askRef = useRef(ask);
  askRef.current = ask;
  useEffect(() => {
    function onKey(e) {
      if (e.key !== 'Escape') return;
      if (askRef.current) { setAsk(null); return; }
      requestCloseRef.current();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  /** 新建智能体的第一步：只填一句话描述 */
  const isNewAsst = form.type === 'assistant' && !form.id;
  const isAssistant = form.type === 'assistant';
  const [runtime, setRuntime] = useState(null);
  useEffect(() => {
    if (!isAssistant) return;
    let active = true;
    assistantRuntime(window.electronAPI?.agent, form.id).then(result => {
      if (active) setRuntime(result);
    });
    return () => { active = false; };
  }, [isAssistant, form.id]);
  const action = isAssistant && (isNewAsst ? 'create' : runtime?.action);
  const canContinue = action === 'create' || action === 'try';
  const briefStep = isNewAsst && form.asStep === 'brief';
  /** 新建提示词默认只露出内容；其余字段收进「更多设置」 */
  const quick = form.type === 'prompt' && !form.id && !form.moreOpen;
  /** 新建智能体本次要付费纳管的技能数 / 总积分（价格未知时为 null） */
  const paidCount = (form.suggestSkills || []).filter((c) => c.checked && c.paid).length;
  const cost = !paidCount ? 0
    : (form.installCost != null ? Math.round(form.installCost * paidCount * 100) / 100 : null);

  /** 自然语言 → 填充智能体表单（名称/人设/建议绑定的 skill 与提示词） */
  async function generate() {
    const brief = String(form.nlBrief || '').trim();
    if (brief.length < 4) {
      setError(t('resources.assistantNlTooShort'));
      return;
    }
    setBusy('assistant-nl');
    setError('');
    try {
      const candidatesOf = (type) => (resources || [])
        .filter((r) => r.type === type)
        .map((r) => ({
          name: r.name,
          display_name: r.display_name || r.name,
          description: r.description || '',
        }));
      const communityCandidates = (catalog || [])
        .filter((c) => c.type === 'skill' && !c.installed && !isBuiltinResource(c))
        .map((c) => ({
          catalogId: c.catalogId,
          name: c.name,
          display_name: c.display_name || resourceDisplayName('skill', c) || c.name,
          description: resourceDescription(c) || '',
          paid: !!(c.metadata?.user_recommended && c.metadata?.recommender_user_id),
        }));
      const gen = await generateAssistantFromNl(brief, candidatesOf('skill'), candidatesOf('prompt'), communityCandidates);
      let installCost = null;
      if ((gen.communitySkills || []).some((c) => c.paid) && localStorage.getItem('token')) {
        try { installCost = Number((await getCommunityCatalogPricing()).data?.install_cost); } catch { /* 价格未知时按「付费」显示 */ }
      }
      setForm((prev) => ({
        ...prev,
        // 已有 id 时不改英文标识，避免冲突
        name: prev.id ? prev.name : (prev.name || gen.name || slugifyAssistantId(gen.display_name)),
        display_name: gen.display_name || prev.display_name,
        description: gen.description || prev.description,
        soul: gen.soul,
        skills: gen.skills || [],
        prompts: gen.prompts || [],
        tagsText: (gen.tags || []).join(', ') || prev.tagsText,
        asStep: 'form',
        // 创建时默认一起纳管
        suggestSkills: (gen.communitySkills || []).map((c) => ({ ...c, checked: true })),
        missingCaps: gen.missing || [],
        installCost: Number.isFinite(installCost) ? installCost : null,
      }));
      setMsg(t('resources.assistantNlOk'));
    } catch (e) {
      const code = e?.message || '';
      // 生成失败不卡在第一步：转手动，把描述带进人设
      if (code !== 'brief_too_short') {
        setForm((prev) => ({
          ...prev,
          asStep: 'form',
          soul: prev.soul || brief,
          description: prev.description || brief.slice(0, 60),
        }));
      }
      if (code === 'brief_too_short') setError(t('resources.assistantNlTooShort'));
      else if (code === 'llm_unavailable') setError(t('resources.assistantNlNoLlmManual'));
      else if (code === 'soul_too_short' || code === 'bad_llm_json') setError(t('resources.assistantNlBad'));
      else setError(t('resources.assistantNlFailed', { detail: String(code).slice(0, 120) }));
    } finally {
      setBusy('');
    }
  }

  async function save({ paidConfirmed = false, next = null } = {}) {
    const isNew = !form.id;
    let name = String(form.name || '').trim();
    // 名字是自动起的（没手动改过）：撞名就换一个，不覆盖已有资产
    let autoName = isNew && !form.nameTouched;
    if (!name && form.type === 'assistant' && isNew) {
      name = slugifyAssistantId(form.display_name || form.description || '');
      autoName = true;
    }
    // 新建提示词：只写内容也能保存，名称 / 标识 / 简介从内容推出
    let derived = {};
    if (form.type === 'prompt' && isNew) {
      const body = String(form.content || '').trim();
      if (!body) {
        setError(t('resources.promptContentRequired'));
        return;
      }
      const d = derivePromptFields(body, form.display_name, form.description);
      if (!name) {
        name = d.name;
        autoName = true;
      }
      derived = { display_name: d.display_name, description: d.description };
    }
    if (!name) {
      setError(t('resources.editorNameRequired'));
      return;
    }
    if (isNew) {
      const taken = takenNames(resources, form.type);
      // 技能名就是目录名，不能悄悄改；其它类型自动起的名字撞了换一个
      if (autoName && form.type !== 'skill') name = uniqueName(name, taken);
      else if (taken.has(name)) {
        setError(t('resources.editorNameTaken', { name }));
        return;
      }
    }
    // 智能体：先查人设，免得装完付费技能才发现存不了
    const soul = String(form.soul || '').trim();
    if (form.type === 'assistant' && !soul) {
      setError(t('resources.assistantSoulRequired'));
      return;
    }
    let content = form.content || '';
    if (form.type === 'skill') {
      content = ensureSkillHeader(content, { name, description: form.description, displayName: form.display_name });
      const issues = checkSkillContent(content, name, { isNew, original: initialForm.content });
      if (issues.length) {
        setSkillIssues(issues);
        return;
      }
    }
    const picked = form.type === 'assistant' && isNew
      ? (form.suggestSkills || []).filter((c) => c.checked)
      : [];
    const paid = picked.filter((c) => c.paid);
    if (paid.length && !localStorage.getItem('token')) {
      setError(t('resources.recommendNeedLogin'));
      return;
    }
    // 付费技能：先在底部确认条上确认扣分，确认后再进来
    if (paid.length && !paidConfirmed) {
      setAsk({ kind: 'paid', next });
      return;
    }
    setAsk(null);
    setBusy('editor');
    try {
      const metadata = { ...(form.metadata || {}) };
      if (form.type === 'prompt') {
        metadata.promptKind = form.promptKind === 'image' ? 'image' : 'text';
      }
      metadata.tags = parseTagsInput(form.tagsText);
      const detail = String(form.detail || '').trim();
      if (detail) metadata.detail = detail;
      else delete metadata.detail;
      // 智能体：用人设 + 勾选 skill / prompt / 工具 + 模型拼 JSON
      const assistantContent = (extraSkills = []) => assistantContentFromForm(form, extraSkills);
      if (form.type === 'assistant') {
        content = assistantContent();
        metadata.source = metadata.source || (form.id ? metadata.source : 'composed');
        if (isNew) metadata.composed = true;
      }
      const payload = {
        id: form.id || undefined,
        type: form.type,
        name,
        display_name: derived.display_name || form.display_name || name,
        description: derived.description ?? (form.description || ''),
        content,
        metadata,
        // 新建遇到同名报错，不覆盖；编辑技能把正文写回本机 SKILL.md
        create: isNew,
        writeBack: !isNew && form.type === 'skill',
      };
      let res = await window.electronAPI.resource.saveResource(payload);
      if (!res.success) {
        if (res.code === 'name_taken') setError(t('resources.editorNameTaken', { name }));
        else if (res.code === 'skill_invalid') setError(t('resources.skillCheck.server', { detail: res.error || '' }));
        else setError(res.error || t('resources.saveFailed'));
        return;
      }
      // 模板已存下来，再纳管建议的社区技能（付费的此时才扣分），装好的补进技能清单
      let skillInstallNote = '';
      if (picked.length && res.resource?.id) {
        const extraSkills = [];
        const failed = [];
        for (const c of picked) {
          const r = await installCatalogQuiet(c);
          if (r.ok) extraSkills.push(r.name || c.name);
          else failed.push(c.display_name || c.name);
        }
        if (extraSkills.length) {
          const again = await window.electronAPI.resource.saveResource({
            ...payload,
            id: res.resource.id,
            content: assistantContent(extraSkills),
            metadata: res.resource.metadata || metadata,
            create: false,
          });
          // 技能已装好，只是没写进清单：如实报错，用户可以在编辑里再勾上
          if (again.success) res = again;
          else {
            next = null;
            setError(again.error || t('resources.saveFailed'));
          }
        }
        if (failed.length) next = null;
        skillInstallNote = failed.length
          ? t('resources.assistantSkillsPartial', { ok: extraSkills.length, failed: failed.join('、') })
          : t('resources.assistantSkillsInstalled', { n: extraSkills.length });
      }
      if (isNew) clearDraft();
      await onSaved({ next, resource: res.resource, type: form.type, isNew, writtenBack: res.writtenBack, skillInstallNote });
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy('');
    }
  }

  const common = { form, setForm, t };
  return createPortal(
    <div
      className="electron-no-drag fixed inset-0 z-[9998] flex items-center justify-center p-4 bg-black/40"
    >
      <div
        className="w-full max-w-lg max-h-[90vh] flex flex-col overflow-hidden rounded-2xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-xl"
        onClick={e => e.stopPropagation()}
      >
        <div className="px-4 py-3 border-b border-zinc-100 dark:border-zinc-800">
          <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            {form.id ? t('resources.editTitle') : t('resources.createOf', { type: t(`resources.tabType.${form.type}`) })}
          </h3>
          <p className="text-[11px] text-zinc-400 mt-1">{briefStep ? t('resources.assistantBriefHint') : (isAssistant ? t(action === 'create' ? 'resources.assistantReviewHint' : 'resources.assistantEditHint') : t('resources.editorHint'))}</p>
          {action === 'try' && (
            <p className="mt-1 text-xs text-violet-600 dark:text-violet-400">
              {t('resources.assistantBound', { app: runtime.agent.runtimeName || runtime.agent.runtimeAgentId })}
            </p>
          )}
          {action === 'blocked' && (
            <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">
              {t('resources.assistantBlocked', { items: runtime.issue.missing?.join(', ') || runtime.issue.runtimeAgentId })}
            </p>
          )}
        </div>
        <div className="min-h-0 overflow-y-auto p-4 space-y-3">
          {draft && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-blue-200 dark:border-blue-900/60 bg-blue-50/70 dark:bg-blue-950/20 px-3 py-2 text-[11px] text-blue-800 dark:text-blue-200">
              <span className="flex-1 min-w-0">
                {t('resources.draft.found', {
                  type: t(`resources.tabType.${draft.form.type}`),
                  time: new Date(draft.at).toLocaleString(),
                })}
              </span>
              <button
                type="button"
                onClick={() => { setForm({ ...draft.form, pickType: initialForm.pickType }); setDraft(null); }}
                className="font-medium underline underline-offset-2"
              >
                {t('resources.draft.restore')}
              </button>
              <button
                type="button"
                onClick={() => { clearDraft(); setDraft(null); }}
                className="text-blue-600/80 dark:text-blue-300/80 hover:underline"
              >
                {t('resources.draft.drop')}
              </button>
            </div>
          )}
          {!form.id && form.pickType && (
            <div className="grid grid-cols-4 gap-1 p-1 rounded-xl bg-zinc-100 dark:bg-zinc-800/70" role="radiogroup" aria-label={t('resources.editorType')}>
              {['prompt', 'skill', 'assistant', 'mcp'].map(ty => (
                <button
                  key={ty}
                  type="button"
                  role="radio"
                  aria-checked={form.type === ty}
                  onClick={() => {
                    // 工具不走这篇表单，转到 MCP / API / 命令行的接入
                    if (ty === 'mcp') { onOpenMcp(); return; }
                    setForm(prev => ({ ...prev, type: ty, asStep: ty === 'assistant' ? (prev.asStep || 'brief') : prev.asStep }));
                  }}
                  className={`text-xs py-1.5 rounded-lg transition ${form.type === ty ? 'bg-white dark:bg-zinc-900 shadow-sm font-medium text-zinc-900 dark:text-zinc-100' : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'}`}
                >
                  {t(`resources.tabType.${ty}`)}
                </button>
              ))}
            </div>
          )}
          {!!form.id && (
          <label className="block text-xs text-zinc-500">
            {t('resources.editorType')}
            <select
              value={form.type}
              disabled={!!form.id}
              onChange={e => {
                const type = e.target.value;
                // 选 MCP 时不要停在简介/标签这套字段上
                if (type === 'mcp') {
                  onOpenMcp();
                  return;
                }
                setForm((prev) => {
                  if (type === 'assistant' && prev.type !== 'assistant') {
                    const parsed = parseAssistantEditorContent(prev.content);
                    return {
                      ...prev,
                      type,
                      soul: parsed.soul || prev.soul || '',
                      skills: parsed.skills?.length ? parsed.skills : (prev.skills || []),
                      prompts: parsed.prompts || prev.prompts || [],
                      mcp: parsed.mcp?.length ? parsed.mcp : (prev.mcp || []),
                      runtime_agent: parsed.runtime_agent || prev.runtime_agent || '',
                      model: String(parsed.extra?.model || parsed.parameters?.model || prev.model || ''),
                      parameters: parsed.parameters || prev.parameters,
                      assistantExtra: parsed.extra || prev.assistantExtra || {},
                    };
                  }
                  return { ...prev, type };
                });
              }}
              className="mt-1 w-full text-xs px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950"
            >
              {TYPE_IDS.map(id => (
                <option key={id} value={id}>{t(`resources.type.${id}`)}</option>
              ))}
            </select>
          </label>
          )}
          {form.type === 'prompt' && <PromptForm {...common} />}
          <CommonFields {...common} quick={quick} briefStep={briefStep} />
          {form.type === 'assistant' ? (
            <AssistantForm
              {...common}
              toggle={toggle}
              ai={ai}
              busy={busy}
              resources={resources}
              isNewAsst={isNewAsst}
              briefStep={briefStep}
              paidCount={paidCount}
              cost={cost}
              generate={generate}
              onMissingInstall={onMissingInstall}
              onMissingDiscover={onMissingDiscover}
            />
          ) : quick ? null : <ContentField {...common} />}
          {skillIssues.length > 0 && (
            <div className="rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/20 px-3 py-2 space-y-1.5 text-[11px] text-amber-800 dark:text-amber-200">
              {skillIssues.map((it) => (
                <div key={it.code} className="flex flex-wrap items-center gap-2">
                  <span className="flex-1 min-w-0">
                    {t(`resources.skillCheck.${it.code}`, { found: it.found, name: String(form.name || '').trim(), length: it.length })}
                  </span>
                  {it.code === 'name_mismatch' && (
                    <button
                      type="button"
                      onClick={() => setForm((prev) => ({ ...prev, content: alignSkillName(prev.content, String(prev.name || '').trim()) }))}
                      className="font-medium underline underline-offset-2"
                    >
                      {t('resources.skillCheck.align', { name: String(form.name || '').trim() })}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
        {ask === 'discard' && (
          <div className="mx-4 mb-0 mt-1 flex flex-wrap items-center gap-2 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800/60 px-3 py-2 text-[11px] text-zinc-700 dark:text-zinc-200">
            <span className="flex-1 min-w-0">{t(isNewAsset ? 'resources.discard.askNew' : 'resources.discard.ask')}</span>
            <button type="button" onClick={() => setAsk(null)} className="hover:underline">{t('resources.discard.keepEditing')}</button>
            {isNewAsset && (
              <button type="button" onClick={() => { writeDraft(form); onClose(); }} className="hover:underline">{t('resources.discard.keepDraft')}</button>
            )}
            <button type="button" onClick={discardAndClose} className="font-medium text-rose-600 dark:text-rose-400 hover:underline">{t('resources.discard.confirm')}</button>
          </div>
        )}
        {ask?.kind === 'paid' && (
          <div className="mx-4 mb-0 mt-1 flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50/80 dark:bg-amber-950/20 px-3 py-2 text-[11px] text-amber-800 dark:text-amber-200">
            <span className="flex-1 min-w-0">
              {cost != null
                ? t('resources.assistantPaidConfirm', { n: paidCount, cost })
                : t('resources.assistantPaidConfirmUnknown', { n: paidCount })}
            </span>
            <button type="button" onClick={() => setAsk(null)} className="hover:underline">{t('resources.cancel')}</button>
            <button
              type="button"
              disabled={!!busy}
              onClick={() => save({ paidConfirmed: true, next: ask.next })}
              className="font-medium px-2 py-0.5 rounded-md bg-amber-600 text-white hover:bg-amber-500 disabled:opacity-50"
            >
              {t('resources.paidConfirmGo')}
            </button>
          </div>
        )}
        <div className="px-4 py-3 border-t border-zinc-100 dark:border-zinc-800 flex flex-wrap shrink-0 gap-2 justify-end items-center">
          {isNewAsst && !briefStep && paidCount > 0 && (
            <span className="mr-auto text-[11px] text-amber-700 dark:text-amber-300">
              {cost != null ? t('resources.assistantCostPaid', { cost, n: paidCount }) : t('resources.assistantCostUnknown', { n: paidCount })}
            </span>
          )}
          <button
            type="button"
            onClick={requestClose}
            disabled={locked}
            className="text-xs px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-600 disabled:opacity-50"
          >
            {t('resources.cancel')}
          </button>
          {!briefStep && canContinue && (
            <button type="button" disabled={!!busy || !!ask} onClick={() => save()}
              className="text-xs px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-600 disabled:opacity-50">
              {t(action === 'create' ? 'resources.saveTemplateOnly' : 'resources.save')}
            </button>
          )}
          {!briefStep && (
            <button type="button" disabled={!!busy || !!ask}
              onClick={() => save({ next: canContinue ? action : null })}
              className="tb-press text-xs px-3 py-1.5 rounded-lg bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-50">
              {busy === 'editor' ? t('resources.busy')
                : action === 'create' ? t('resources.saveContinue')
                : action === 'try' ? t('resources.saveTry')
                : t(form.id ? 'resources.save' : 'resources.saveAndEnable')}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
