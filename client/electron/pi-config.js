'use strict';

// Pi 编程代理纳管：合并写入 ~/.pi/agent/models.json 的 tokenbank 提供商，
// 并在 settings.json 里把默认模型指过去。其它提供商和用户字段原样保留。
// 还原只删 tokenbank，默认模型回到纳管前记下的值。

const fs = require('fs');
const path = require('path');
const os = require('os');

const PROVIDER_ID = 'tokenbank';
const STATE_NAME = '.tokenbank-pi.json';

// Pi 与仍使用它那套 models.json + settings.json 的派生。
// omp 是同一家族，但配置改成了 models.yml + config.yml 的 modelRoles.default。
// 目录只认绝对路径的环境变量；omp 与 Pi 共用 PI_CODING_AGENT_DIR，
// 只有该目录里已经有 omp 自己的 config.yml / agent.db 时才跟过去。
const FAMILY = [
  {
    id: 'pi',
    handlerId: 'pi-cli',
    command: 'pi',
    kind: 'json',
    envs: ['PI_CODING_AGENT_DIR'],
    sessionEnv: 'PI_CODING_AGENT_SESSION_DIR',
    homeRel: ['.pi', 'agent'],
  },
  {
    id: 'omo',
    handlerId: 'omo-cli',
    command: 'omo',
    kind: 'json',
    // 不读 PI_CODING_AGENT_DIR：那是 Pi 自己的目录
    envs: ['OMO_CODING_AGENT_DIR', 'SENPI_CODING_AGENT_DIR'],
    homeRel: ['.omo', 'agent'],
    // 旧版独立安装落在 ~/.senpi/agent，没有 ~/.omo 时引擎会读它
    fallbackHomeRel: ['.senpi', 'agent'],
  },
  {
    id: 'prime',
    handlerId: 'prime-cli',
    command: 'prime-agent',
    kind: 'json',
    envs: ['PRIME_AGENT_CODING_AGENT_DIR'],
    homeRel: ['.prime', 'agent'],
    // 非空 allowedModels 是硬白名单，漏了网关模型会直接失败
    touchAllowedModels: true,
  },
  {
    id: 'omp',
    handlerId: 'omp-cli',
    command: 'omp',
    kind: 'yaml',
    envs: ['PI_CODING_AGENT_DIR'],
    envMustLookLike: true,
    homeRel: ['.omp', 'agent'],
  },
];

function profileForHandler(handlerId) {
  return FAMILY.find((p) => p.handlerId === handlerId) || null;
}

function profileForEntity(id) {
  const s = String(id || '');
  return FAMILY.find((p) => p.id === s || p.handlerId === s) || null;
}

function expandUser(p) {
  if (!p) return '';
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function homeDir(rel) {
  return path.join(os.homedir(), ...rel);
}

function looksLikeOmp(dir) {
  if (!dir) return false;
  return ['config.yml', 'config.yaml', 'agent.db'].some((name) => fs.existsSync(path.join(dir, name)));
}

function agentDir(profile) {
  for (const key of profile.envs || []) {
    const raw = expandUser(String(process.env[key] || '').trim());
    if (!raw || !path.isAbsolute(raw)) continue;
    const dir = path.normalize(raw);
    if (profile.envMustLookLike && !looksLikeOmp(dir)) continue;
    return dir;
  }
  const primary = homeDir(profile.homeRel);
  if (profile.fallbackHomeRel) {
    const fallback = homeDir(profile.fallbackHomeRel);
    if (!piAgentReady(primary) && piAgentReady(fallback)) return fallback;
  }
  return primary;
}

function defaultAgentDir() {
  return agentDir(profileForEntity('pi'));
}

/** 会话 JSONL 根目录。环境变量或 senpi 回退才偏离默认路径；否则返回 null，扫描用 YAML 里的 root。 */
function sessionRootOverride(profile) {
  if (!profile || profile.kind !== 'json') return null;
  if (profile.sessionEnv) {
    const raw = expandUser(String(process.env[profile.sessionEnv] || '').trim());
    if (raw) return raw;
  }
  for (const key of profile.envs || []) {
    const raw = expandUser(String(process.env[key] || '').trim());
    if (!raw || !path.isAbsolute(raw)) continue;
    return path.join(path.normalize(raw), 'sessions');
  }
  if (profile.fallbackHomeRel) {
    const primary = homeDir(profile.homeRel);
    const fallback = homeDir(profile.fallbackHomeRel);
    if (!piAgentReady(primary) && piAgentReady(fallback)) return path.join(fallback, 'sessions');
  }
  return null;
}

function modelsFile(profile) {
  const dir = agentDir(profile);
  if (profile.kind === 'yaml') return ompModelsPath(dir);
  return path.join(dir, 'models.json');
}

function familyReady(profile) {
  const dir = agentDir(profile);
  if (profile.kind === 'yaml') return looksLikeOmp(dir);
  return piAgentReady(dir);
}

function agentDirFrom(modelsFile) {
  return path.dirname(modelsFile);
}

function readJson(file) {
  try {
    if (!fs.existsSync(file)) return null;
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return {};
    return doc;
  } catch {
    return {};
  }
}

function writeJson(file, doc) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
}

/** 已装过 Pi：有 settings / auth / sessions。models.json 可能是我们新建的，单独不算。 */
function piAgentReady(agentDir) {
  if (!agentDir) return false;
  if (fs.existsSync(path.join(agentDir, 'settings.json'))) return true;
  if (fs.existsSync(path.join(agentDir, 'auth.json'))) return true;
  try {
    const sessions = path.join(agentDir, 'sessions');
    return fs.existsSync(sessions) && fs.statSync(sessions).isDirectory();
  } catch {
    return false;
  }
}

function modelIdsFromPatch(patch) {
  const raw = patch?.['providers.tokenbank.models'];
  if (!Array.isArray(raw)) return [];
  const ids = [];
  for (const item of raw) {
    const id = typeof item === 'string' ? item : item?.id;
    if (id && !ids.includes(String(id))) ids.push(String(id));
  }
  return ids;
}

/** 去掉厂商前缀，便于和目录、供给源里的模型名对齐 */
function bareModelId(id) {
  return String(id || '').trim().toLowerCase().split('/').pop();
}

/** DeepSeek Flash（v4 / v4.1）官方接受图片。目录里常标成 chat，不能只看 type。 */
function deepseekFlashSupportsVision(model) {
  const id = bareModelId(model);
  if (!id) return false;
  if (id === 'deepseek-flash' || id.includes('flash-vision')) return true;
  return /^deepseek-v4(?:[.-]1)?-flash(?:-|$)/.test(id);
}

/**
 * Pi 自定义模型默认 reasoning=false，/thinking 就不会出现。
 * 这里按常见推理模型名打开；明确的非推理模型和生图/向量模型保持关闭。
 */
function modelSupportsReasoning(model) {
  const id = bareModelId(model);
  if (!id) return false;
  if (/embed|embedding|cogview|gpt-image|(^|-)image($|-)|(^|-)ocr($|-)/.test(id)) return false;
  if (/^(gpt-4o|gpt-4(\.|-|$)|gpt-3|deepseek-chat|deepseek-coder)/.test(id)) return false;
  if (/qwen[\d.]*-coder|qwen-coder/.test(id)) return false;
  if (/deepseek-(v[34]|r1|reasoner|flash)/.test(id)) return true;
  if (/^glm-(4\.[5-9]|5|z1)/.test(id) || /glm-.*thinking/.test(id)) return true;
  if (/^gpt-5|^o[1-9]/.test(id)) return true;
  if (/kimi-k[23]|kimi-for-coding|kimi-k2/.test(id)) return true;
  if (/^qwen3/.test(id)) return true;
  if (/^claude-(opus|sonnet|haiku|fable)/.test(id)) return true;
  if (/^gemini-(2\.5|3)/.test(id)) return true;
  if (/^grok-|^minimax-m[23]|^doubao-seed|^mimo/.test(id)) return true;
  return false;
}

function modelNameOf(entry) {
  if (!entry) return '';
  if (typeof entry === 'string') return entry;
  return String(entry.name || entry.id || '');
}

function namesMatch(a, b) {
  const left = String(a || '').trim();
  const right = String(b || '').trim();
  if (!left || !right) return false;
  return left === right || bareModelId(left) === bareModelId(right);
}

/** 供给源或目录把模型标成图文 */
function catalogMarksVision(model, providers, registryTypes) {
  for (const p of Array.isArray(providers) ? providers : []) {
    for (const m of (p && Array.isArray(p.models) ? p.models : [])) {
      if (!namesMatch(modelNameOf(m), model)) continue;
      if (typeof m === 'object' && (m.type === 'vision' || m.vision || m.modality === 'vision')) return true;
    }
  }
  const types = registryTypes && typeof registryTypes === 'object' ? registryTypes : {};
  for (const [name, type] of Object.entries(types)) {
    if (namesMatch(name, model) && type === 'vision') return true;
  }
  return false;
}

function catalogMarksNonChat(model, providers, registryTypes) {
  const nonChat = (type) => type === 'image' || type === 'embedding';
  for (const p of Array.isArray(providers) ? providers : []) {
    for (const m of (p && Array.isArray(p.models) ? p.models : [])) {
      if (!namesMatch(modelNameOf(m), model) || typeof m !== 'object') continue;
      if (nonChat(m.type) || nonChat(m.modality)) return true;
    }
  }
  const types = registryTypes && typeof registryTypes === 'object' ? registryTypes : {};
  for (const [name, type] of Object.entries(types)) {
    if (namesMatch(name, model) && nonChat(type)) return true;
  }
  return false;
}

/** Pi 的 input 默认只有 text。图文模型要写成 ["text","image"] 才能附图。 */
function modelCanSeeImages(model, ctx = {}) {
  if (!model || catalogMarksNonChat(model, ctx.providers, ctx.registryTypes)) return false;
  if (deepseekFlashSupportsVision(model)) return true;
  return catalogMarksVision(model, ctx.providers, ctx.registryTypes);
}

function findScene(id, routes) {
  const key = String(id || '');
  return (Array.isArray(routes) ? routes : []).find((r) => r && (r.model_key === key || r.id === key)) || null;
}

function sceneHasVisionAssist(scene) {
  const has = (steps) => Array.isArray(steps) && steps.some((s) => {
    const va = s && s.vision_assist;
    if (!va) return false;
    if (typeof va === 'string') return !!va.trim();
    return !!String(va.model || '').trim();
  });
  if (!scene) return false;
  if (has(scene.steps)) return true;
  return Array.isArray(scene.rules) && scene.rules.some((rule) => has(rule && rule.steps));
}

/**
 * 写入 Pi 的一条模型。reasoning 决定思维强度能不能选，input 决定能不能附图。
 * 场景路由：任一步能看图或配了识图增强，就声明 image；思维强度要求钉死的候选都支持。
 */
function tokenbankModelEntry(id, ctx = {}) {
  const scene = findScene(id, ctx.routes);
  let reasoning;
  let vision;
  if (scene) {
    const { concreteModelsFromScene } = require('./model-context-window');
    const models = concreteModelsFromScene(scene);
    // 纯策略路由没有钉死模型，网关可能落到推理模型，先打开思维强度
    reasoning = models.length ? models.every((m) => modelSupportsReasoning(m)) : true;
    vision = sceneHasVisionAssist(scene) || models.some((m) => modelCanSeeImages(m, ctx));
  } else {
    reasoning = modelSupportsReasoning(id) && !catalogMarksNonChat(id, ctx.providers, ctx.registryTypes);
    vision = modelCanSeeImages(id, ctx);
  }
  return {
    id,
    reasoning: !!reasoning,
    input: vision ? ['text', 'image'] : ['text'],
  };
}

function tokenbankModelEntries(ids, ctx = {}) {
  return (ids || []).map((id) => tokenbankModelEntry(id, ctx));
}

/** 已写入的模型是否带上了思维强度和模态。缺字段时 Pi 会按默认值关掉这两项。 */
function tokenbankModelsConfigured(models) {
  if (!Array.isArray(models) || !models.length) return true;
  return models.every((m) => m && typeof m === 'object'
    && typeof m.reasoning === 'boolean'
    && Array.isArray(m.input) && m.input.includes('text'));
}

function scopeTakes(patterns, ref) {
  return (patterns || []).some((p) => {
    const s = String(p);
    return s === ref || s === `${PROVIDER_ID}/*` || s === '*';
  });
}

/**
 * 合并纳管。modelIds 为空时仍写入提供商，但不改默认模型（Pi 没有可选模型）。
 */
function applyPiGateway(modelsFile, { patch = {}, modelIds, modelCtx, touchAllowedModels = false } = {}) {
  const agentDir = agentDirFrom(modelsFile);
  const settingsFile = path.join(agentDir, 'settings.json');
  const ids = modelIds?.length ? modelIds : modelIdsFromPatch(patch);
  const provider = {
    name: patch['providers.tokenbank.name'] || 'Token Bank',
    baseUrl: patch['providers.tokenbank.baseUrl'] || '',
    api: patch['providers.tokenbank.api'] || 'openai-completions',
    apiKey: patch['providers.tokenbank.apiKey'] || '',
    authHeader: true,
    models: tokenbankModelEntries(ids, modelCtx),
  };

  const createdModels = !fs.existsSync(modelsFile);
  const models = readJson(modelsFile) || {};
  if (!models.providers || typeof models.providers !== 'object' || Array.isArray(models.providers)) {
    models.providers = {};
  }
  const previousProvider = models.providers[PROVIDER_ID];
  models.providers[PROVIDER_ID] = provider;
  writeJson(modelsFile, models);

  const createdSettings = !fs.existsSync(settingsFile);
  const settings = readJson(settingsFile) || {};
  const stateFile = path.join(agentDir, STATE_NAME);
  // 只在第一次纳管时记下原默认值，重复写入不要覆盖还原点
  if (!fs.existsSync(stateFile)) {
    writeJson(stateFile, {
      createdModels,
      createdSettings,
      hadProvider: previousProvider != null,
      provider: previousProvider ?? null,
      hadDefaultProvider: Object.prototype.hasOwnProperty.call(settings, 'defaultProvider'),
      defaultProvider: settings.defaultProvider ?? null,
      hadDefaultModel: Object.prototype.hasOwnProperty.call(settings, 'defaultModel'),
      defaultModel: settings.defaultModel ?? null,
      hadAllowedModels: Object.prototype.hasOwnProperty.call(settings, 'allowedModels'),
      allowedModels: settings.allowedModels ?? null,
    });
  }

  if (ids[0]) {
    settings.defaultProvider = PROVIDER_ID;
    settings.defaultModel = ids[0];
    // Prime 的 allowedModels 是白名单；已有列表时把所选模型加进去
    if (touchAllowedModels && Array.isArray(settings.allowedModels) && settings.allowedModels.length) {
      if (!scopeTakes(settings.allowedModels, ids[0]) && !settings.allowedModels.includes(ids[0])) {
        settings.allowedModels = [...settings.allowedModels, ids[0]];
      }
    }
    // 已有 Ctrl+P 范围时把所选模型加进去，否则 Pi 新会话不会用到它。没有范围则不新建。
    if (Array.isArray(settings.enabledModels) && settings.enabledModels.length) {
      const ref = `${PROVIDER_ID}/${ids[0]}`;
      if (!scopeTakes(settings.enabledModels, ref)) {
        settings.enabledModels = [...settings.enabledModels, ref];
      }
    }
    writeJson(settingsFile, settings);
  }
  // 没有可选模型时不改 settings，也不为纳管新建空文件。

  return { ok: true, modelsFile, settingsFile, modelIds: ids };
}

/** 去掉 tokenbank 提供商，默认模型回到纳管前。enabledModels 里 tokenbank/ 前缀一并拿掉。 */
function revertPiGateway(modelsFile) {
  if (!modelsFile) return { ok: false };
  const agentDir = agentDirFrom(modelsFile);
  const settingsFile = path.join(agentDir, 'settings.json');
  const stateFile = path.join(agentDir, STATE_NAME);
  const state = readJson(stateFile);

  if (fs.existsSync(modelsFile)) {
    const models = readJson(modelsFile) || {};
    if (models.providers && (models.providers[PROVIDER_ID] || state?.hadProvider)) {
      if (state?.hadProvider) models.providers[PROVIDER_ID] = state.provider;
      else delete models.providers[PROVIDER_ID];
      const providerCount = Object.keys(models.providers).length;
      const onlySchema = Object.keys(models).every((k) => k === 'providers' || k === '$schema');
      if (state?.createdModels && providerCount === 0 && onlySchema) {
        try { fs.unlinkSync(modelsFile); } catch { /* ignore */ }
      } else {
        writeJson(modelsFile, models);
      }
    }
  }

  if (fs.existsSync(settingsFile) && state) {
    const settings = readJson(settingsFile) || {};
    if (state.hadDefaultProvider) settings.defaultProvider = state.defaultProvider;
    else delete settings.defaultProvider;
    if (state.hadDefaultModel) settings.defaultModel = state.defaultModel;
    else delete settings.defaultModel;
    if (Object.prototype.hasOwnProperty.call(state, 'hadAllowedModels')) {
      if (state.hadAllowedModels) settings.allowedModels = state.allowedModels;
      else delete settings.allowedModels;
    }
    if (Array.isArray(settings.enabledModels)) {
      settings.enabledModels = settings.enabledModels.filter((p) => !String(p).startsWith(`${PROVIDER_ID}/`));
      if (!settings.enabledModels.length) delete settings.enabledModels;
    }
    if (state.createdSettings && Object.keys(settings).length === 0) {
      try { fs.unlinkSync(settingsFile); } catch { /* ignore */ }
    } else {
      writeJson(settingsFile, settings);
    }
  }

  try { fs.unlinkSync(stateFile); } catch { /* ignore */ }
  return { ok: true };
}

function readYaml(file) {
  const yaml = require('js-yaml');
  try {
    if (!fs.existsSync(file)) return null;
    const doc = yaml.load(fs.readFileSync(file, 'utf8'));
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return {};
    return doc;
  } catch {
    return {};
  }
}

function writeYaml(file, doc) {
  const yaml = require('js-yaml');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, yaml.dump(doc, { lineWidth: 120, noRefs: true }), 'utf8');
}

function ompModelsPath(dir) {
  const yml = path.join(dir, 'models.yml');
  const yamlFile = path.join(dir, 'models.yaml');
  if (!fs.existsSync(yml) && fs.existsSync(yamlFile)) return yamlFile;
  return yml;
}

function ompConfigPath(dir) {
  const yml = path.join(dir, 'config.yml');
  const yamlFile = path.join(dir, 'config.yaml');
  if (!fs.existsSync(yml) && fs.existsSync(yamlFile)) return yamlFile;
  return yml;
}

function providerFromPatch(patch, ids, modelCtx) {
  return {
    name: patch['providers.tokenbank.name'] || 'Token Bank',
    baseUrl: patch['providers.tokenbank.baseUrl'] || '',
    api: patch['providers.tokenbank.api'] || 'openai-completions',
    apiKey: patch['providers.tokenbank.apiKey'] || '',
    authHeader: true,
    models: tokenbankModelEntries(ids, modelCtx),
  };
}

/**
 * oh-my-pi：providers 写 models.yml，默认角色写 config.yml 的 modelRoles.default。
 * 只有 models.json 时把它读进来写到 yml（omp 在已有 yml 时不再迁移 json）。
 */
function applyOmpGateway(agentDirPath, { patch = {}, modelIds, modelCtx } = {}) {
  const ids = modelIds?.length ? modelIds : modelIdsFromPatch(patch);
  const modelsFilePath = ompModelsPath(agentDirPath);
  const configFile = ompConfigPath(agentDirPath);
  const createdModels = !fs.existsSync(modelsFilePath);
  let models = readYaml(modelsFilePath);
  if (models == null) {
    const legacy = path.join(agentDirPath, 'models.json');
    models = fs.existsSync(legacy) ? (readJson(legacy) || {}) : {};
  }
  if (!models.providers || typeof models.providers !== 'object' || Array.isArray(models.providers)) {
    models.providers = {};
  }
  const previousProvider = models.providers[PROVIDER_ID];
  models.providers[PROVIDER_ID] = providerFromPatch(patch, ids, modelCtx);
  writeYaml(modelsFilePath, models);

  const createdConfig = !fs.existsSync(configFile);
  const config = readYaml(configFile) || {};
  const roles = config.modelRoles && typeof config.modelRoles === 'object' && !Array.isArray(config.modelRoles)
    ? config.modelRoles
    : null;
  const stateFile = path.join(agentDirPath, STATE_NAME);
  if (!fs.existsSync(stateFile)) {
    writeJson(stateFile, {
      createdModels,
      createdConfig,
      hadProvider: previousProvider != null,
      provider: previousProvider ?? null,
      hadDefaultRole: !!(roles && Object.prototype.hasOwnProperty.call(roles, 'default')),
      defaultRole: roles ? (roles.default ?? null) : null,
    });
  }

  if (ids[0]) {
    if (!config.modelRoles || typeof config.modelRoles !== 'object' || Array.isArray(config.modelRoles)) {
      config.modelRoles = {};
    }
    const ref = `${PROVIDER_ID}/${ids[0]}`;
    config.modelRoles.default = ref;
    if (Array.isArray(config.enabledModels) && config.enabledModels.length && !scopeTakes(config.enabledModels, ref)) {
      config.enabledModels = [...config.enabledModels, ref];
    }
    writeYaml(configFile, config);
  }

  return { ok: true, modelsFile: modelsFilePath, settingsFile: configFile, modelIds: ids };
}

function revertOmpGateway(agentDirPath) {
  if (!agentDirPath) return { ok: false };
  const stateFile = path.join(agentDirPath, STATE_NAME);
  const state = readJson(stateFile);
  const modelsFilePath = ompModelsPath(agentDirPath);
  if (fs.existsSync(modelsFilePath)) {
    const models = readYaml(modelsFilePath) || {};
    if (models.providers && (models.providers[PROVIDER_ID] || state?.hadProvider)) {
      if (state?.hadProvider) models.providers[PROVIDER_ID] = state.provider;
      else delete models.providers[PROVIDER_ID];
      const providerCount = Object.keys(models.providers).length;
      const onlyProviders = Object.keys(models).every((k) => k === 'providers');
      if (state?.createdModels && providerCount === 0 && onlyProviders) {
        try { fs.unlinkSync(modelsFilePath); } catch { /* ignore */ }
      } else {
        writeYaml(modelsFilePath, models);
      }
    }
  }

  const configFile = ompConfigPath(agentDirPath);
  if (fs.existsSync(configFile) && state) {
    const config = readYaml(configFile) || {};
    if (!config.modelRoles || typeof config.modelRoles !== 'object' || Array.isArray(config.modelRoles)) {
      config.modelRoles = {};
    }
    if (state.hadDefaultRole) config.modelRoles.default = state.defaultRole;
    else delete config.modelRoles.default;
    if (!Object.keys(config.modelRoles).length) delete config.modelRoles;
    if (Array.isArray(config.enabledModels)) {
      config.enabledModels = config.enabledModels.filter((p) => !String(p).startsWith(`${PROVIDER_ID}/`));
      if (!config.enabledModels.length) delete config.enabledModels;
    }
    if (state.createdConfig && Object.keys(config).length === 0) {
      try { fs.unlinkSync(configFile); } catch { /* ignore */ }
    } else {
      writeYaml(configFile, config);
    }
  }

  try { fs.unlinkSync(stateFile); } catch { /* ignore */ }
  return { ok: true };
}

function applyFamily(profile, opts) {
  if (!profile) return { ok: false };
  if (profile.kind === 'yaml') return applyOmpGateway(agentDir(profile), opts);
  return applyPiGateway(modelsFile(profile), { ...opts, touchAllowedModels: !!profile.touchAllowedModels });
}

function revertFamily(profile) {
  if (!profile) return { ok: false };
  if (profile.kind === 'yaml') return revertOmpGateway(agentDir(profile));
  return revertPiGateway(modelsFile(profile));
}

module.exports = {
  PROVIDER_ID,
  FAMILY,
  applyPiGateway,
  revertPiGateway,
  applyOmpGateway,
  revertOmpGateway,
  applyFamily,
  revertFamily,
  piAgentReady,
  familyReady,
  defaultAgentDir,
  agentDir,
  modelsFile,
  sessionRootOverride,
  modelIdsFromPatch,
  tokenbankModelEntry,
  tokenbankModelEntries,
  tokenbankModelsConfigured,
  profileForHandler,
  profileForEntity,
};
