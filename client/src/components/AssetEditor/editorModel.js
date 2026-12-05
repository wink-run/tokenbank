/**
 * 资产编辑器的表单模型：初始值、reducer、取名规则。和界面无关，方便单独看和测。
 */
import { buildAssistantContent, parseAssistantEditorContent } from '../../lib/assistant-nl-create.js';

/** 提示词模版用途：文本对话 / 图像生成（存 metadata.promptKind） */
export function promptKindOf(resource) {
  return resource?.metadata?.promptKind === 'image' ? 'image' : 'text';
}

/** 统一读取资源标签（metadata.tags） */
export function resourceTags(item) {
  const raw = item?.metadata?.tags ?? item?.tags;
  if (!Array.isArray(raw)) return [];
  return raw.map(t => String(t || '').trim()).filter(Boolean);
}

/** 标签输入：逗号/空格分隔 → 数组 */
export function parseTagsInput(text) {
  return String(text || '')
    .split(/[,，\s]+/)
    .map(t => t.trim())
    .filter(Boolean);
}

export const EDITABLE_TYPES = ['prompt', 'skill', 'assistant'];

export const EMPTY_EDITOR = {
  id: '',
  type: 'prompt',
  name: '',
  display_name: '',
  description: '',
  detail: '',
  content: '',
  promptKind: 'text',
  tagsText: '',
  metadata: {},
  // 智能体：自然语言草稿 + 结构化人设/技能（保存时拼成 content JSON）
  nlBrief: '',
  soul: '',
  skills: [],
  prompts: [],
  // 绑定的工具名（content.mcp）
  mcp: [],
  runtime_agent: '',
  /** 智能体绑定的模型（content.model）；空 = 跟随运行它的应用 */
  model: '',
  parameters: null,
  assistantExtra: {},
  skillQuery: '',
  promptQuery: '',
  toolQuery: '',
  /** 新建智能体两步：brief（先用一句话描述）→ form（确认人设与绑定） */
  asStep: 'brief',
  /** 生成时建议一起纳管的社区技能 [{ catalogId, name, display_name, paid, checked }] */
  suggestSkills: [],
  /** 本机和社区都没有的能力 */
  missingCaps: [],
  installCost: null,
};

/**
 * 表单 reducer。
 * set：传对象合并，或传 prev => next 函数（和 useState 的 setter 用法一样）
 * toggle：数组字段里有就去掉、没有就加上（技能 / 提示词 / 工具勾选）
 */
export function editorReducer(state, action) {
  switch (action.type) {
    case 'set': {
      const next = typeof action.update === 'function' ? action.update(state) : action.update;
      return next === state ? state : { ...state, ...next };
    }
    case 'toggle': {
      const value = String(action.value || '').trim();
      if (!value) return state;
      const cur = Array.isArray(state[action.field]) ? state[action.field] : [];
      const next = cur.includes(value) ? cur.filter((s) => s !== value) : [...cur, value];
      return { ...state, [action.field]: next };
    }
    default:
      return state;
  }
}

/** 新建表单：按当前筛选预选类型、提示词子类和标签 */
export function createForm({ presetType, pickType = false, typeFilter, promptKindFilter, tagFilter }) {
  const type = EDITABLE_TYPES.includes(presetType)
    ? presetType
    : (EDITABLE_TYPES.includes(typeFilter) ? typeFilter : 'prompt');
  return {
    ...EMPTY_EDITOR,
    type,
    pickType,
    // 新建时若正筛「图片」提示词，默认归为图片类
    promptKind: typeFilter === 'prompt' && promptKindFilter === 'image' ? 'image' : 'text',
    // 当前标签筛选项预填，便于归类
    tagsText: tagFilter || '',
    metadata: {},
  };
}

/** 编辑表单：从已有资产读出；智能体把 JSON 正文拆成人设和各项绑定 */
export function editForm(resource) {
  const base = {
    ...EMPTY_EDITOR,
    id: resource.id,
    type: resource.type || 'prompt',
    name: resource.name || '',
    display_name: resource.display_name || resource.name || '',
    description: resource.description || '',
    detail: String(resource.metadata?.detail || resource.detail || ''),
    content: resource.content || '',
    promptKind: promptKindOf(resource),
    tagsText: resourceTags(resource).join(', '),
    // 保留原 metadata，避免编辑时冲掉其它字段
    metadata: { ...(resource.metadata || {}) },
    asStep: undefined,
  };
  if ((resource.type || '') === 'assistant') {
    const parsed = parseAssistantEditorContent(resource.content || '');
    Object.assign(base, {
      soul: parsed.soul,
      skills: parsed.skills,
      prompts: parsed.prompts,
      mcp: parsed.mcp || [],
      runtime_agent: parsed.runtime_agent,
      // 运行时先认 content.model，再认 parameters.model
      model: String(parsed.extra?.model || parsed.parameters?.model || '').trim(),
      parameters: parsed.parameters,
      assistantExtra: parsed.extra || {},
    });
  }
  return base;
}

/** 同类型里已被占用的英文标识 */
export function takenNames(resources, type, exceptId) {
  return new Set((resources || [])
    .filter((r) => r.type === type && (!exceptId || r.id !== exceptId))
    .map((r) => String(r.name || '').trim())
    .filter(Boolean));
}

/** 自动起的名字撞了就加 -2、-3… */
export function uniqueName(base, taken) {
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const cand = `${base}-${i}`;
    if (!taken.has(cand)) return cand;
  }
  return `${base}-${Date.now().toString(36)}`;
}

/** 新建提示词只写了内容：从首行推显示名，从显示名推英文标识，从正文推简介 */
export function derivePromptFields(body, displayName, description) {
  const firstLine = body.split(/\r?\n/).map(l => l.replace(/^[#>*\-\s]+/, '').trim()).find(Boolean) || '';
  const display = String(displayName || '').trim() || (firstLine.length > 24 ? firstLine.slice(0, 24) + '…' : firstLine);
  const ascii = display.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return {
    name: ascii.length >= 3 ? ascii : `prompt-${Date.now().toString(36)}`,
    display_name: display,
    description: String(description || '').trim() || (body.replace(/\s+/g, ' ').slice(0, 60)),
  };
}

/** 新建技能：正文没写 YAML 头时按名称和描述补上，生成标准 SKILL.md */
export function ensureSkillHeader(content, { name, description, displayName }) {
  if (/^\s*---/.test(content)) return content;
  const esc = (v) => String(v || '').replace(/\r?\n/g, ' ').replace(/"/g, '\\"');
  const header = `---\nname: ${name}\ndescription: "${esc(description || displayName || name)}"\n---\n\n`;
  return header + (String(content || '').trim() || `# ${displayName || name}\n`);
}

/**
 * 智能体表单 → 正文 JSON。模型统一写在顶层 model；parameters.model 去掉，
 * 否则清空模型后运行时还会读到 parameters 里的旧值。
 */
export function assistantContentFromForm(form, extraSkills = []) {
  const { model: _oldModel, ...extra } = form.assistantExtra || {};
  const model = String(form.model || '').trim();
  if (model) extra.model = model;
  let parameters = form.parameters && typeof form.parameters === 'object' ? { ...form.parameters } : null;
  if (parameters) {
    delete parameters.model;
    if (!Object.keys(parameters).length) parameters = null;
  }
  return buildAssistantContent({
    soul: String(form.soul || '').trim(),
    skills: [...new Set([...(form.skills || []), ...extraSkills])],
    prompts: form.prompts || [],
    mcp: form.mcp || [],
    runtime_agent: form.runtime_agent || '',
    parameters,
    extra,
  });
}

/** 技能英文标识：小写字母、数字、连字符，最长 64（Agent Skills 规范） */
export const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SKILL_DESC_MAX = 1024;

/** 读 SKILL.md 头部的 name / description（支持引号和 | > 多行块） */
export function readSkillFrontmatter(content) {
  const m = String(content || '').match(/^\s*---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return null;
  const lines = m[1].split(/\r?\n/);
  const out = {};
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();
    if (val === '|' || val === '>' || val === '|-' || val === '>-' || val === '') {
      const block = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === '')) {
        block.push(lines[++i].trim());
      }
      val = block.join(val.startsWith('|') ? '\n' : ' ').trim();
    } else if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1).replace(/\\"/g, '"');
    }
    out[key] = val;
  }
  return out;
}

/**
 * 保存前检查 SKILL.md。返回问题列表（空 = 没问题）：
 * name_format：新建时标识不合规范；name_mismatch：头部 name 和标识不一致；
 * desc_missing / desc_too_long：description 缺失或超长。
 */
export function checkSkillContent(content, name, { isNew = false, original = '' } = {}) {
  const issues = [];
  if (isNew && (!SKILL_NAME_RE.test(name) || name.length > 64)) issues.push({ code: 'name_format' });
  const fm = readSkillFrontmatter(content) || {};
  // 编辑已有技能：只拦这次改出来的问题。很多装来的技能本来就不合规，不能因此改不了
  const before = isNew ? null : (readSkillFrontmatter(original) || {});
  const nameWasOk = isNew || !before.name || before.name === name;
  if (fm.name && fm.name !== name && nameWasOk) issues.push({ code: 'name_mismatch', found: fm.name });
  const desc = String(fm.description || '').trim();
  const descWasOk = isNew || String(before.description || '').trim().length <= SKILL_DESC_MAX;
  if (!desc) {
    if (isNew) issues.push({ code: 'desc_missing' });
  } else if (desc.length > SKILL_DESC_MAX && descWasOk) {
    issues.push({ code: 'desc_too_long', length: desc.length });
  }
  return issues;
}

/** 把头部的 name 改成标识（一键对齐） */
export function alignSkillName(content, name) {
  return String(content || '').replace(
    /^(\s*---\r?\n[\s\S]*?^name:[ \t]*)(.*)$/m,
    (_all, head) => `${head}${name}`,
  );
}

/** 用户能看出来的字段；比较它们判断有没有没保存的改动 */
const DIRTY_FIELDS = [
  'type', 'name', 'display_name', 'description', 'detail', 'content', 'promptKind', 'tagsText',
  'nlBrief', 'soul', 'skills', 'prompts', 'mcp', 'model',
];

export function isDirty(form, initial) {
  return DIRTY_FIELDS.some((k) => JSON.stringify(form?.[k] ?? '') !== JSON.stringify(initial?.[k] ?? ''));
}

/** 新建时的草稿：意外关掉 / 刷新后还能接着写。只存一份，恢复时连类型一起恢复 */
export const DRAFT_KEY = 'tokenbank.assetEditor.draft';

export function readDraft() {
  try {
    const d = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null');
    if (d && d.form && !d.form.id) return d;
  } catch { /* 读不到就当没有 */ }
  return null;
}

export function writeDraft(form) {
  try { localStorage.setItem(DRAFT_KEY, JSON.stringify({ at: Date.now(), form })); } catch { /* 存不下就算了 */ }
}

export function clearDraft() {
  try { localStorage.removeItem(DRAFT_KEY); } catch { /* ignore */ }
}
