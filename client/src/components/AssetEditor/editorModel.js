/**
 * 资产编辑器的表单模型：初始值、reducer、取名规则。和界面无关，方便单独看和测。
 */
import { parseAssistantEditorContent } from '../../lib/assistant-nl-create.js';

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
