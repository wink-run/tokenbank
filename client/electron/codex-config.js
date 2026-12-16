// client/electron/codex-config.js
// Codex Desktop 纳管专用：对 ~/.codex/config.toml 做「外科手术式」合并编辑——
// 只增改我们的顶层标量(model_provider/model/model_catalog_json)与
// [model_providers.<id>] 段，其余原文(notify 数组 / [mcp_servers.*] 嵌套表 /
// [projects.'...'] 引号 key / plugins / marketplaces / desktop 等)一字不动。
// 不引第三方 TOML 库(遵循 injector.js 的项目约定)；用 state 精确还原。
//
// 为什么不用 injector.js：它的极简 TOML 逐行正则+整份重建，会把 Codex 复杂
// config.toml 的数组/嵌套表/引号 key 解析错并损坏。这里只碰自己那几处，绕开解析。
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const STATE_DIR = () => path.join(os.homedir(), '.tokenbank', 'applied');
const CATALOG_FILE = 'tokenbank-codex-catalog.json';

function ensureStateDir() {
  const d = STATE_DIR();
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
}
function statePath(configPath) {
  // 单机通常单个 codex 实例；用 config 路径做 key 以防多实例
  const tag = Buffer.from(String(configPath)).toString('hex').slice(0, 16);
  return path.join(STATE_DIR(), `codex-${tag}.json`);
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const q = (v) => '"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
const tomlScalar = (raw) => String(raw || '').trim().replace(/^["']|["']$/g, '');

function isOurCatalogValue(raw) {
  const v = tomlScalar(raw);
  return v === CATALOG_FILE || v.endsWith('/' + CATALOG_FILE) || v.endsWith('\\' + CATALOG_FILE);
}

/** 再次纳管时，文件里已是我们上次写的值。沿用第一次记下的用户原值。 */
function carryPriorOwnership(state, prev) {
  if (!prev) return;
  if (prev.top && state.top) {
    for (const key of Object.keys(state.top)) {
      const before = prev.top[key];
      if (!before) continue;
      if (prev.appliedTop && state.top[key].oldValue !== prev.appliedTop[key]) continue;
      state.top[key] = before.existed
        ? { existed: true, oldValue: before.oldValue }
        : { existed: false };
    }
  }
  if (prev.section && state.section && (!prev.appliedSection || state.section.oldText?.trim() === prev.appliedSection.trim())) {
    state.section = prev.section.existed
      ? { existed: true, oldText: prev.section.oldText }
      : { existed: false };
  }
}

// ── 外科手术编辑：删掉我们旧的痕迹(记录旧值供还原) → 顶层 key 插到最前、段追加到末尾 ──
function editCodexToml(original, topKeys, providerId, sectionLines) {
  let lines = original.length ? original.split(/\r?\n/) : [];
  const state = { top: {}, section: null };
  const DEL = '\0DEL\0';

  // 顶层区域 = 第一个 [table] 行之前(TOML 顶层 key 必须在任何表之前)
  const firstTable = lines.findIndex((l) => /^\s*\[/.test(l));
  const topEnd = firstTable < 0 ? lines.length : firstTable;

  // 顶层标量：记录旧值 + 标记删除(仅在顶层区域内，不碰表内同名 key)
  for (const key of Object.keys(topKeys)) {
    const re = new RegExp('^\\s*' + escapeRe(key) + '\\s*=\\s*(.*)$');
    let found = null;
    for (let i = 0; i < Math.min(topEnd, lines.length); i++) {
      const m = lines[i] != null && lines[i].match(re);
      if (m) { found = m[1].trim(); lines[i] = DEL; }
    }
    state.top[key] = found != null ? { existed: true, oldValue: found } : { existed: false };
  }
  lines = lines.filter((l) => l !== DEL);

  // [model_providers.<id>] 段：精确匹配到下一个 ^[ 或 EOF，记录旧内容后删除
  const secHeadRe = new RegExp('^\\s*\\[model_providers\\.' + escapeRe(providerId) + '\\]\\s*$');
  const secStart = lines.findIndex((l) => secHeadRe.test(l));
  if (secStart >= 0) {
    let secEnd = secStart + 1;
    while (secEnd < lines.length && !/^\s*\[/.test(lines[secEnd])) secEnd++;
    state.section = { existed: true, oldText: lines.slice(secStart, secEnd).join('\n') };
    lines.splice(secStart, secEnd - secStart);
  } else {
    state.section = { existed: false };
  }

  // 顶层 key 插到文件最前(合法：在所有表之前)；段追加到末尾
  const head = Object.entries(topKeys).map(([k, v]) => `${k} = ${v}`);
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  const out = [...head, ...lines, '', ...sectionLines, ''].join('\n');
  return { text: out, state };
}

/**
 * 纳管：把 Token Bank provider 写进 config.toml(合并、保留其他段)。
 * @param {string} configPath  ~/.codex/config.toml 绝对路径
 * @param {{providerId?, name?, baseUrl, model?, bearerToken?, catalogFile?}} opts
 */
function applyCodexProvider(configPath, opts = {}) {
  const {
    providerId = 'tokenbank', name = 'Tokenbank',
    baseUrl, model, bearerToken, catalogFile = CATALOG_FILE,
    allowCreate = false,
  } = opts;
  const dir = path.dirname(configPath);
  // 缺省不新建（避免自写 config.toml → 再判已安装）；调用方确认强信号后可 allowCreate
  const existed = fs.existsSync(configPath);
  if (!existed && !allowCreate) {
    return { ok: false, error: 'config-missing', path: configPath };
  }
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const original = existed ? fs.readFileSync(configPath, 'utf8') : '';
  const bak = configPath + '.tokenbank-bak';
  // 仅备份「原本就有」的配置；新建的 config.toml 还原时直接删除
  if (existed && !fs.existsSync(bak)) fs.copyFileSync(configPath, bak);

  const topKeys = {
    model_provider: q(providerId),
    ...(model ? { model: q(model) } : {}),
    ...(catalogFile ? { model_catalog_json: q(catalogFile) } : {}),
  };
  const sectionLines = [
    `[model_providers.${providerId}]`,
    `name = ${q(name)}`,
    `base_url = ${q(baseUrl)}`,
    `wire_api = "responses"`,
    `requires_openai_auth = true`,          // 解锁 Codex Desktop 的 Model 门控
    ...(bearerToken ? [`experimental_bearer_token = ${q(bearerToken)}`] : []),
  ];

  const { text, state } = editCodexToml(original, topKeys, providerId, sectionLines);
  // 不把上次写下的 model_catalog_json / provider 当成用户原配置。
  // 否则切回官方时会把目录引用写回去，紧接着删掉文件，Codex 以 os error 2 起不来。
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(statePath(configPath), 'utf8')); } catch {}
  carryPriorOwnership(state, prev);
  ensureStateDir();
  const sp = statePath(configPath);
  let priorState = null;
  try { priorState = fs.readFileSync(sp, 'utf8'); } catch {}
  const nextState = JSON.stringify({
    configPath, existed: prev ? prev.existed : existed, backup: existed ? bak : null, providerId,
    top: state.top, section: state.section, appliedTop: topKeys, appliedSection: sectionLines.join('\n'),
  }, null, 2);
  try {
    // 先写归属记录，再原子替换配置；失败时保留原配置并恢复旧归属记录。
    atomicWrite(sp, nextState);
    atomicWrite(configPath, text);
  } catch (e) {
    try { if (priorState != null) atomicWrite(sp, priorState); else fs.unlinkSync(sp); } catch {}
    return { ok: false, error: e.message };
  }
  return { ok: true };
}

/**
 * 无 state 无备份时的兜底清理：按特征串删除我们写的顶层 key + tokenbank 段。
 * 关键：removeCodexCatalog 会删掉目录文件，若此时 model_catalog_json 引用仍留在
 * config.toml，codex 启动会 `No such file or directory (os error 2)` 直接崩（连
 * `codex exec` 建任务都起不来）。故 revert 必须自愈——即便 state/备份都丢了。
 * 只删归属明确的痕迹：model_catalog_json（本 key 仅本模块写）、model_provider =
 * "<providerId>"、[model_providers.<providerId>] 段；不碰无法归属的 model 等。
 */
function stripCodexProviderArtifacts(configPath, providerId = 'tokenbank') {
  let text;
  try { text = fs.readFileSync(configPath, 'utf8'); } catch { return false; }
  let lines = text.split(/\r?\n/);
  const DEL = '\0DEL\0';
  const firstTable = lines.findIndex((l) => /^\s*\[/.test(l));
  const topEnd = firstTable < 0 ? lines.length : firstTable;
  // 顶层区域内删 model_catalog_json（任意值）与 model_provider = "<providerId>"
  const catRe = /^\s*model_catalog_json\s*=/;
  const provRe = new RegExp('^\\s*model_provider\\s*=\\s*["\']' + escapeRe(providerId) + '["\']\\s*$');
  let changed = false;
  for (let i = 0; i < Math.min(topEnd, lines.length); i++) {
    if ((catRe.test(lines[i]) && isOurCatalogValue(lines[i].split('=').slice(1).join('='))) || provRe.test(lines[i])) { lines[i] = DEL; changed = true; }
  }
  lines = lines.filter((l) => l !== DEL);
  // 删 [model_providers.<providerId>] 段（到下一个表头或 EOF）
  const secHeadRe = new RegExp('^\\s*\\[model_providers\\.' + escapeRe(providerId) + '\\]\\s*$');
  const s = lines.findIndex((l) => secHeadRe.test(l));
  if (s >= 0) {
    let e = s + 1;
    while (e < lines.length && !/^\s*\[/.test(lines[e])) e++;
    if (sectionIsOurProvider(lines.slice(s, e).join('\n'), providerId)) { lines.splice(s, e - s); changed = true; }
  }
  if (!changed) return false;
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  fs.writeFileSync(configPath, lines.join('\n') + '\n', 'utf8');
  return true;
}

/** 临时文件与目标同目录；写失败时原文件保持完整。 */
function atomicWrite(file, text) {
  const temp = `${file}.${process.pid}.tmp`;
  try { fs.writeFileSync(temp, text, { encoding: 'utf8', mode: 0o600 }); fs.renameSync(temp, file); }
  finally { try { fs.unlinkSync(temp); } catch {} }
}

/** 只撤回仍与本应用写入值一致的字段；保留用户后来新增或修改的内容。 */
function revertCodexProvider(configPath) {
  const sp = statePath(configPath);
  const bak = configPath + '.tokenbank-bak';
  let st;
  try { st = JSON.parse(fs.readFileSync(sp, 'utf8')); } catch {}
  if (!st) {
    // 无归属记录时绝不整文件覆盖，以免旧备份吞掉用户的新内容。
    const stripped = stripCodexProviderArtifacts(configPath);
    return { ok: true, note: stripped ? 'stripped' : 'no-state' };
  }
  try {
    let lines = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8').split(/\r?\n/) : [];
    const firstTable = lines.findIndex(l => /^\s*\[/.test(l));
    const topEnd = firstTable < 0 ? lines.length : firstTable;
    const restore = [];
    const providerId = st.providerId || 'tokenbank';
    for (const [key, rec] of Object.entries(st.top || {})) {
      const re = new RegExp('^\\s*' + escapeRe(key) + '\\s*=\\s*(.*)$');
      let owned = false;
      for (let i = 0; i < topEnd; i++) {
        const m = lines[i]?.match(re);
        if (!m) continue;
        const value = m[1].trim();
        const matches = st.appliedTop && key in st.appliedTop
          ? value === st.appliedTop[key]
          : key === 'model_provider' ? tomlScalar(value) === providerId
            : key === 'model_catalog_json' && isOurCatalogValue(value);
        if (matches) { lines[i] = null; owned = true; }
      }
      if (owned && rec.existed && !(key === 'model_catalog_json' && isOurCatalogValue(rec.oldValue))
        && !(key === 'model_provider' && tomlScalar(rec.oldValue) === providerId)) restore.push(`${key} = ${rec.oldValue}`);
    }
    lines = lines.filter(l => l != null);
    const secRe = new RegExp('^\\s*\\[model_providers\\.' + escapeRe(providerId) + '\\]\\s*$');
    const start = lines.findIndex(l => secRe.test(l));
    let restoreSection = [];
    if (start >= 0) {
      let end = start + 1;
      while (end < lines.length && !/^\s*\[/.test(lines[end])) end++;
      const current = lines.slice(start, end).join('\n').trim();
      const ours = st.appliedSection ? current === st.appliedSection.trim() : sectionIsOurProvider(current, providerId);
      if (ours) {
        lines.splice(start, end - start);
        if (st.section?.existed && !sectionIsOurProvider(st.section.oldText, providerId)) restoreSection = ['', st.section.oldText];
      }
    }
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    const text = [...restore, ...lines, ...restoreSection].join('\n').trim();
    // 自建文件也只有在清理后确实为空时才删除。
    if (!st.existed && !text) { if (fs.existsSync(configPath)) fs.unlinkSync(configPath); }
    else atomicWrite(configPath, text + '\n');
    if (fs.existsSync(bak)) fs.unlinkSync(bak);
    fs.unlinkSync(sp);
    return { ok: true };
  } catch (e) {
    // 保留备份和归属记录，供重试；不以旧备份覆盖用户的当前内容。
    return { ok: false, error: e.message };
  }
}

// ── Codex model_catalog_json 生成(对齐当前 Codex 实测 schema，缺元数据用默认值) ──
// 关键：supported_reasoning_levels / default_reasoning_level 必须覆盖 Codex 现用的
// low/medium/high/xhigh/max/ultra。旧版只声明 none/high，而 config 的
// model_reasoning_effort 默认 medium —— 模型不声明 medium，Codex Desktop 无法把
// 该自定义模型渲染出来，模型名就显示为空、回落成「自定义」。另补齐新 schema 增加的
// tool_mode / apply_patch_tool_type / use_responses_lite 等字段，保持条目可被识别。
// context_window 按模型解析（见 model-context-window），禁止全员硬编码 128k。
// truncation_policy 是工具输出截断预算，与会话窗口无关，保持官方默认 10000。
const { resolveContextWindow } = require('./model-context-window');

function catalogModel(modelId, priority, vision = false, contextWindow, label) {
  const window = (Number.isFinite(contextWindow) && contextWindow > 0)
    ? Math.floor(contextWindow)
    : resolveContextWindow(modelId);
  // description / display_name 用路由展示名；slug 仍为 wire model（model_key）
  const shown = (label && String(label).trim()) || modelId;
  return {
    additional_speed_tiers: [], apply_patch_tool_type: 'freeform', availability_nux: null,
    base_instructions: "You are Codex, a coding agent. You and the user share the same workspace and collaborate to achieve the user's goals.",
    comp_hash: '3000', context_window: window, default_reasoning_level: 'medium',
    default_reasoning_summary: 'none', default_verbosity: 'low',
    description: shown, display_name: shown, effective_context_window_percent: 95,
    experimental_supported_tools: [], include_skills_usage_instructions: false,
    // input_modalities：供给源图文，或场景配备识图增强时由调用方传 vision=true → 可附图。
    input_modalities: vision ? ['text', 'image'] : ['text'], max_context_window: window, multi_agent_version: 'v2',
    priority, service_tiers: [], shell_type: 'shell_command', slug: modelId,
    support_verbosity: false, supported_in_api: true,
    supported_reasoning_levels: [
      { effort: 'low', description: 'Fast responses with lighter reasoning' },
      { effort: 'medium', description: 'Balances speed and reasoning depth for everyday tasks' },
      { effort: 'high', description: 'Greater reasoning depth for complex problems' },
      { effort: 'xhigh', description: 'Extra high reasoning depth for complex problems' },
      { effort: 'max', description: 'Maximum reasoning depth for the hardest problems' },
    ],
    supports_image_detail_original: false, supports_parallel_tool_calls: false,
    supports_reasoning_summaries: true, supports_search_tool: false,
    tool_mode: 'code_mode_only',
    truncation_policy: { limit: 10000, mode: 'tokens' }, upgrade: null,
    use_responses_lite: true, visibility: 'list', web_search_tool_type: 'text_and_image',
  };
}

/**
 * 生成 <codexHome>/tokenbank-codex-catalog.json。
 * models 每项可为模型名字符串，或 { name, label, vision, contextWindow }。
 * contextWindow 优先；否则按模型名/供给源元数据解析。按 name 去重、保序。
 */
function writeCodexCatalog(codexHome, models, fileName = CATALOG_FILE, providers = []) {
  const seen = new Set();
  const uniq = [];
  for (const m of Array.isArray(models) ? models : []) {
    const name = typeof m === 'string' ? m : (m && m.name);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const vision = typeof m === 'object' ? !!m.vision : false;
    const label = typeof m === 'object' ? (m.label || m.display_name || m.description || '') : '';
    // 显式 contextWindow > 供给源字段 > 模型名启发式
    const explicit = typeof m === 'object'
      ? (Number(m.contextWindow) || Number(m.context_window) || null)
      : null;
    const contextWindow = (explicit && explicit > 0)
      ? Math.floor(explicit)
      : resolveContextWindow(name, providers);
    uniq.push({ name: String(name), label: String(label || ''), vision, contextWindow });
  }
  const doc = {
    models: uniq.map((m, i) => catalogModel(m.name, 1000 + i, m.vision, m.contextWindow, m.label)),
  };
  const file = path.join(codexHome, fileName);
  fs.writeFileSync(file, JSON.stringify(doc, null, 2), 'utf8');
  return { ok: true, count: uniq.length, file };
}

function removeCodexCatalog(codexHome, fileName = CATALOG_FILE) {
  try { const f = path.join(codexHome, fileName); if (fs.existsSync(f)) fs.unlinkSync(f); } catch {}
}

/** 我们的 provider 段（base_url 指向本机网关）。用户自己的同名段没有这组标记，还原时保留。 */
function sectionIsOurProvider(oldText, providerId) {
  const text = String(oldText || '');
  const head = (text.split('\n')[0] || '');
  const headRe = new RegExp('^\\s*\\[model_providers\\.' + escapeRe(providerId) + '\\]\\s*$');
  if (!headRe.test(head)) return false;
  return /experimental_bearer_token\s*=/.test(text) || /127\.0\.0\.1:11430/.test(text);
}

/**
 * 删掉指向本模块目录文件的 model_catalog_json。
 * 必须在 removeCodexCatalog 之后再调一次：还原若把引用写回去，文件已经不在，Codex 重载配置会 os error 2。
 */
function dropOurCatalogRef(configPath) {
  let text;
  try { text = fs.readFileSync(configPath, 'utf8'); } catch { return false; }
  const lines = text.split(/\r?\n/);
  const firstTable = lines.findIndex((l) => /^\s*\[/.test(l));
  const topEnd = firstTable < 0 ? lines.length : firstTable;
  let changed = false;
  for (let i = 0; i < Math.min(topEnd, lines.length); i++) {
    const m = lines[i] != null && lines[i].match(/^\s*model_catalog_json\s*=\s*(.*)$/);
    if (m && isOurCatalogValue(m[1])) { lines[i] = null; changed = true; }
  }
  if (!changed) return false;
  const out = lines.filter((l) => l != null);
  while (out.length && out[out.length - 1].trim() === '') out.pop();
  fs.writeFileSync(configPath, out.join('\n') + '\n', 'utf8');
  return true;
}

// ── 会话 provider 归一（让纳管态/直连态都看到全部会话）──
// Codex 会话 rollout 首行 session_meta 记了 payload.model_provider，Codex Desktop 按当前
// config 的 model_provider 过滤会话列表。切换纳管/直连时把所有 rollout 的 model_provider
// 归一到目标 provider，使当前 provider 组始终包含全部历史会话 → 两态都显示全部。
function retagRolloutProvider(file, target) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return false; }
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i] || !lines[i].trim()) continue;
    let o;
    try { o = JSON.parse(lines[i]); } catch { continue; }
    if (o && o.payload && typeof o.payload === 'object' && 'model_provider' in o.payload) {
      if (o.payload.model_provider === target) return false;      // 已是目标，跳过
      o.payload.model_provider = target;
      lines[i] = JSON.stringify(o);
      try { fs.writeFileSync(file, lines.join('\n'), 'utf8'); return true; } catch { return false; }
    }
  }
  return false;
}

/** 把 <codexHome>/sessions 下所有 rollout 的 model_provider 归一到 targetProvider。 */
function retagSessionsProvider(codexHome, targetProvider) {
  const root = path.join(codexHome, 'sessions');
  let changed = 0;
  let total = 0;
  const walk = (d) => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/^rollout-.+\.jsonl$/.test(e.name)) { total++; if (retagRolloutProvider(p, targetProvider)) changed++; }
    }
  };
  walk(root);
  return { changed, total };
}

// ── Codex Desktop 会话列表来源：state_*.sqlite 的 threads 表(按 model_provider 过滤)──
// 参考 cc-switch codex_history_migration：改 threads.model_provider 即可让 Desktop
// 在当前 provider 下显示这些会话。只改这一个字段，rollout_path 等不动。
function codexDebugLog(msg) {
  try { fs.appendFileSync(path.join(os.homedir(), '.tokenbank', 'codex-retag-debug.log'), new Date().toISOString() + ' ' + msg + '\n'); } catch {}
}

function retagThreadsProvider(codexHome, targetProvider) {
  let Database;
  try { Database = require('better-sqlite3'); }
  catch (e) { codexDebugLog('retagThreads: require better-sqlite3 FAILED: ' + (e && e.message)); return { changed: 0, dbs: 0, err: 'no-sqlite' }; }
  let dbs;
  try { dbs = fs.readdirSync(codexHome).filter((f) => /^state_\d+\.sqlite$/.test(f)); }
  catch (e) { codexDebugLog('retagThreads: readdir ' + codexHome + ' FAILED: ' + (e && e.message)); return { changed: 0, dbs: 0 }; }
  codexDebugLog(`retagThreads: home=${codexHome} target=${targetProvider} dbs=${JSON.stringify(dbs)}`);
  let changed = 0;
  for (const name of dbs) {
    const dbPath = path.join(codexHome, name);
    let conn;
    try {
      const bak = dbPath + '.tokenbank-bak';
      if (!fs.existsSync(bak)) { try { fs.copyFileSync(dbPath, bak); } catch {} }
      conn = new Database(dbPath, { timeout: 5000 });
      const tbl = conn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='threads'").get();
      if (tbl) {
        const cols = conn.prepare('PRAGMA table_info(threads)').all().map((r) => r.name);
        if (cols.includes('model_provider')) {
          const r = conn.prepare('UPDATE threads SET model_provider = ? WHERE model_provider IS NOT ?').run(targetProvider, targetProvider);
          changed += r.changes || 0;
          codexDebugLog(`retagThreads: ${name} changed=${r.changes}`);
        } else codexDebugLog(`retagThreads: ${name} threads 无 model_provider 列`);
      } else codexDebugLog(`retagThreads: ${name} 无 threads 表`);
    } catch (e) { codexDebugLog(`retagThreads: ${name} UPDATE FAILED: ${e && e.message}`); }
    finally { try { conn && conn.close(); } catch {} }
  }
  return { changed, dbs: dbs.length };
}

/**
 * Codex 会话 provider 归一(纳管/直连切换时调)：threads sqlite(决定 Desktop 列表显示)
 * + rollout jsonl(保持一致，打开会话时 provider 匹配)一并归一到 targetProvider。
 */
function syncCodexSessionProvider(codexHome, targetProvider) {
  const threads = retagThreadsProvider(codexHome, targetProvider);
  const rollout = retagSessionsProvider(codexHome, targetProvider);
  return { threads, rollout };
}

// ── auth.json：官方登录态检测 + 清第三方残留 key(保留官方 tokens.*) ──
function readCodexAuth(codexHome) {
  try { return JSON.parse(fs.readFileSync(path.join(codexHome, 'auth.json'), 'utf8')); } catch { return null; }
}

/** Desktop 门控要求官方 OAuth 登录态(tokens.access_token)才放行自定义模型。 */
function codexHasOfficialLogin(codexHome) {
  const a = readCodexAuth(codexHome);
  return !!(a && a.tokens && a.tokens.access_token);
}

/** 清掉 auth.json 里第三方残留的 OPENAI_API_KEY(仅当官方登录态在时)，不动 tokens.*。 */
function cleanupThirdPartyAuthKey(codexHome) {
  const p = path.join(codexHome, 'auth.json');
  const a = readCodexAuth(codexHome);
  if (a && a.OPENAI_API_KEY && a.tokens && a.tokens.access_token) {
    a.OPENAI_API_KEY = null;
    try { fs.writeFileSync(p, JSON.stringify(a, null, 2), 'utf8'); } catch {}
  }
}

module.exports = {
  applyCodexProvider,
  revertCodexProvider,
  writeCodexCatalog,
  removeCodexCatalog,
  dropOurCatalogRef,
  retagSessionsProvider,
  retagThreadsProvider,
  syncCodexSessionProvider,
  codexHasOfficialLogin,
  cleanupThirdPartyAuthKey,
  CATALOG_FILE,
  // 供单测
  editCodexToml,
};
