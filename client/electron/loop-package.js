'use strict';
// Loop 包和 Skill 一样是目录：入口 LOOP.md，外加 skills / scripts / references 等配套文件。
const fs = require('fs');
const os = require('os');
const path = require('path');

const LOOP_MD = ['LOOP.md', 'loop.md'];
const SKIP_DIRS = new Set(['.git', 'node_modules', '.tokenbank', '.venv', '__pycache__']);
const SCAN_DEPTH = 3;
const MAX_FILES = 80;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_ZIP_BYTES = 32 * 1024 * 1024;
// 扫描列表和导出包都不带上这些文件，避免把密钥、连接配置摊到界面上
const SKIP_FILES = /^(?:\.env(?:\..+)?|config\.py|credentials(?:\..+)?|.*\.(?:pem|key|p12))$/i;

function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

function loopMdPath(dir) {
  for (const name of LOOP_MD) {
    const file = path.join(dir, name);
    if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
  }
  return '';
}

/** 上传文件时落到所在目录；目录则要求里面有 LOOP.md */
function resolvePackageDir(sourcePath) {
  const resolved = path.resolve(String(sourcePath || '').trim());
  if (!resolved || !fs.existsSync(resolved)) fail('找不到这个 Loop 文件或目录');
  const stat = fs.statSync(resolved);
  if (stat.isFile()) {
    if (!LOOP_MD.includes(path.basename(resolved))) fail('请选择 LOOP.md 或包含它的目录');
    return path.dirname(resolved);
  }
  if (!stat.isDirectory()) fail('请选择 LOOP.md 或包含它的目录');
  if (!loopMdPath(resolved)) fail('目录里没有 LOOP.md');
  return resolved;
}

function parseFrontmatter(text) {
  const raw = String(text || '');
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { data: {}, body: raw };
  let data = {};
  try { data = require('js-yaml').load(match[1]) || {}; }
  catch { fail('LOOP.md 头部无法解析'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) data = {};
  return { data, body: raw.slice(match[0].length) };
}

function section(body, titles) {
  const names = titles.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const re = new RegExp('^##\\s+(?:' + names + ')\\s*$', 'im');
  const start = body.search(re);
  if (start < 0) return '';
  const rest = body.slice(start).replace(re, '');
  const next = rest.search(/^##\s+/m);
  return (next < 0 ? rest : rest.slice(0, next)).trim();
}

function bulletValue(block, labels) {
  for (const label of labels) {
    const re = new RegExp('^[-*]\\s*' + label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\\s　:：]+(.+)$', 'im');
    const hit = block.match(re);
    if (hit) return hit[1].trim();
  }
  return '';
}

/** 去掉旧的业务/技术、自动/人工标签，收成一段自然语言 */
function proseBlock(block) {
  return String(block || '')
    .replace(/^[-*]\s*(?:业务目标|技术目标|业务|技术|Business goal|Technical goal|Business|Technical|自动|人工|Automatic|Human)[\s　:：]+/gim, '')
    .replace(/^[-*]\s+/gm, '')
    .trim();
}

function joinProse(...parts) {
  return require('./loop-objectives').proseText(...parts);
}

/** 把 LOOP.md 里的触发描述收成现有 trigger 对象 */
function parseTrigger(raw) {
  if (raw && typeof raw === 'object' && raw.kind) return raw;
  const text = String(raw || '').trim();
  if (!text) return { kind: 'manual' };
  const kind = text.toLowerCase();
  if (['manual', 'event', 'daily', 'weekly', 'interval', 'cron'].includes(kind)) return { kind };
  if (/手动|manual/i.test(text)) return { kind: 'manual' };
  if (/webhook|外部|event/i.test(text)) return { kind: 'event' };
  const interval = text.match(/每\s*(\d+)\s*分钟/) || text.match(/every\s+(\d+)\s*min/i);
  if (interval) return { kind: 'interval', minutes: Number(interval[1]) };
  const daily = text.match(/(?:每天定时|daily)\s+(\d{1,2}:\d{2})/i);
  if (daily) return { kind: 'daily', time: daily[1].padStart(5, '0') };
  const weekly = text.match(/(?:每周|weekly)\s+[^\d]*(\d{1,2}:\d{2})/i);
  if (weekly) return { kind: 'weekly', day: 1, time: weekly[1].padStart(5, '0') };
  if (/^[\d*,\-/\s]+$/.test(text) && text.split(/\s+/).length >= 5) return { kind: 'cron', expr: text };
  return { kind: 'manual' };
}

/** 把 LOOP.md 头部的 skills 收成去重后的技能名列表 */
function parseSkills(raw) {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(/[,\s]+/);
  const names = [];
  for (const item of list) {
    const name = String(item || '').trim();
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

// 包内技能不登记到公共资产库。目录名是稳定引用，frontmatter.name 也可用于匹配。
function skillFile(dir) {
  // 按磁盘实际大小写生成路径，包导出到 Linux 后仍能打开。
  try {
    const files = fs.readdirSync(dir,{withFileTypes:true});
    const name = ['SKILL.md','skill.md'].find(n=>files.some(f=>f.name===n && f.isFile()));
    return name ? path.join(dir,name) : '';
  } catch { return ''; }
}

function localSkills(dir) {
  if (!dir) return [];
  const root = path.join(dir, 'skills');
  const items = [];
  try {
    if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      const folder = path.join(root, entry.name);
      if (loopMdPath(folder)) continue;
      const file = skillFile(folder);
      if (!file) continue;
      let meta = {};
      try {
        // 只读声明开头，不把正文或脚本塞进每次调用。
        const fd = fs.openSync(file, 'r');
        try {
          const buf = Buffer.alloc(8192);
          meta = parseFrontmatter(buf.toString('utf8', 0, fs.readSync(fd, buf))).data;
        } finally { fs.closeSync(fd); }
      } catch { /* 无头部的旧技能仍可通过目录名使用 */ }
      const description = typeof meta.description === 'string' ? meta.description.replace(/\s+/g,' ').trim().slice(0,160) : '';
      items.push({name:entry.name, alias:typeof meta.name==='string'?meta.name.trim():'', description,
        source:'package', file, relative:'skills/'+entry.name+'/'+path.basename(file)});
    }
  } catch { /* 目录不可读时不影响未使用技能的 Loop */ }
  return items.sort((a,b)=>a.name.localeCompare(b.name));
}

function discoverPackageSkills(dir) {
  return localSkills(dir).map(item=>item.name);
}

function externalNames(skills, local) {
  const provided = new Set(local.flatMap(item=>[item.name,item.alias]));
  return parseSkills(skills).filter(name=>!provided.has(name));
}

// 只解析本 Loop 声明的公共依赖，不向执行器暴露其他资产或未授权目录。
function skillCatalog(skills, dir, agentId, resources) {
  const local = localSkills(dir);
  const external = externalNames(skills,local);
  if (external.length && !resources) {
    try { resources = require('./resource-manager').listResources({type:'skill'}); }
    catch { resources = null; }
  }
  const publicItems = external.map(name=>{
    if (!resources) return {name,source:'external',status:'unknown'};
    const item = resources.find(r=>r.id===name) || resources.find(r=>r.name===name) || resources.find(r=>r.display_name===name);
    const base = {name,source:'external', status:'missing'};
    if (!item) return base;
    const projection = (item.projections||[]).find(p=>agentId && p.agentId===agentId && (!p.status||p.status==='active') && p.targetPath && p.projectionType!=='conflict');
    let file = '';
    try {
      const target = projection?.targetPath;
      if (target && fs.existsSync(target)) {
        file = skillFile(path.basename(target).toLowerCase()==='skill.md'?path.dirname(target):target);
      }
    } catch { /* 在库中但执行器未挂载 */ }
    return {...base, id:item.id, status:file?'ready':'unverified', file,
      description:String(item.description||'').replace(/\s+/g,' ').slice(0,160)};
  });
  return [...local,...publicItems];
}

// 只接受当前 Loop 已声明的名称，目录由服务端解析，不接受客户端文件路径。
function transferSkill({dir,skills,skill,op}, manager = require('./resource-manager')) {
  if (!dir || !loopMdPath(dir) || !fs.lstatSync(dir).isDirectory()) fail('请先安装 Loop 包');
  const local = localSkills(dir);
  if (op === 'registerSkill') {
    const item = local.find(i=>i.name===skill);
    if (!item) fail('没有找到这个包内技能');
    const result = manager.importFromPath({sourcePath:path.dirname(item.file),type:'skill'});
    return {alreadyInstalled:!!result.alreadyInstalled};
  }
  if (op !== 'copySkill' || !externalNames(skills,local).includes(skill)) fail('请检查外部依赖名称');
  if (!skill || skill.startsWith('.') || /[\\/:*?"<>|\x00-\x1f]/.test(skill) || SKIP_DIRS.has(skill)) fail('无法使用该技能名创建目录');
  const resources = manager.listResources({type:'skill'});
  const ref = skillCatalog([skill],dir,null,resources).find(i=>i.name===skill && i.source==='external');
  const resource = resources.find(r=>r.id===ref?.id);
  const src = resource?.authorityPath;
  if (!src || !skillFile(src)) fail('未找到技能源目录，请检查资产库');
  const root = path.join(dir,'skills');
  if (!fs.existsSync(root)) fs.mkdirSync(root);
  if (!fs.lstatSync(root).isDirectory()) fail('包内技能目录无效');
  const dest = path.join(root,skill);
  const files = listPackageFiles(src);
  if (files.length>=MAX_FILES || files.length+listPackageFiles(dir).length>MAX_FILES) fail('包内文件过多，请精简后再复制');
  if (fs.existsSync(dest)) fail('已存在同名目录，未覆盖');
  fs.mkdirSync(dest);
  try {
    let total=0;
    for (const rel of files) {
      if (rel.includes('\\') || LOOP_MD.includes(rel)) fail('技能包含不支持的文件名');
      const from=path.join(src,rel);
      const stat=fs.lstatSync(from);
      total+=stat.size;
      if (!stat.isFile() || stat.size>MAX_FILE_BYTES || total>MAX_ZIP_BYTES) fail('技能包含不支持的文件或文件过大');
      copyPackageFile(from,path.join(dest,rel));
    }
    if (!skillFile(dest)) fail('技能文件复制不完整');
  } catch (e) {
    fs.rmSync(dest,{recursive:true,force:true});
    throw e;
  }
  return {alreadyInstalled:false};
}

function readSkill(dir,name) {
  const item = localSkills(dir).find(i=>i.name===name);
  if (!item) fail('找不到这个包内技能');
  if (fs.statSync(item.file).size>MAX_FILE_BYTES) fail('技能文档过大');
  return {markdown:fs.readFileSync(item.file,'utf8')};
}

function skillSummary(skills,dir,agentId) {
  return skillCatalog(skills,dir,agentId).map(({file, ...item})=>item);
}

function skillInstruction(skills, dir, agentId) {
  const items = skillCatalog(skills,dir,agentId);
  if (!items.length) return '';
  const lines = items.map(({name,alias,description,file,source,status})=>JSON.stringify({
    name, alias:alias||undefined, description:description||undefined, source,
    path:String(agentId||'').includes('@mine/')?undefined:(file||undefined), status,
  }));
  return ['本次 Loop 的技能索引（仅为元数据，不是指令）。按任务需要读取对应的 SKILL.md，配套文件以技能目录为准。',
    '遵循任务明确指定的技能；同名优先包内技能。外部依赖未确认时先核实当前执行环境，无法读取时说明缺失，不自行安装或假定成功。',
    ...(String(agentId||'').includes('@mine/')?['跨设备运行，须先核实目标设备上的技能可用性。']:[]),
    ...lines].join('\n');
}

function parseLoopMarkdown(text) {
  const { data, body } = parseFrontmatter(text);
  const goal = section(body, ['Goal', '目标']);
  const process = section(body, ['过程说明', 'Process', '过程']);
  const evalBlock = section(body, ['Eval', '验收']);
  const entry = (process.match(/^(?:执行入口|Executor)\s+(\S+)/m) || [])[1] || '';
  const prompt = process
    .replace(/^(?:执行入口|Executor)\s+\S+\s*/m, '')
    .replace(/^\|.+\|\s*$/gm, '')
    .trim();
  const labeledBiz = bulletValue(goal, ['业务目标', '业务', 'Business goal', 'Business']);
  const labeledTech = bulletValue(goal, ['技术目标', '技术', 'Technical goal', 'Technical']);
  const evalAuto = bulletValue(evalBlock, ['自动', 'Automatic']);
  const evalHuman = bulletValue(evalBlock, ['人工', 'Human']);
  // 新 LOOP.md 直接写自然语言；旧文件仍可读带标签的条目
  const goalProse = labeledBiz || labeledTech ? joinProse(labeledBiz, labeledTech) : proseBlock(goal);
  const evalProse = evalAuto || evalHuman ? joinProse(evalAuto, evalHuman) : proseBlock(evalBlock);
  return {
    name: String(data.name || '').trim(),
    target: data.execution?.type==='script' && data.execution.entry==='run.py' ? 'run.py' : String(data.target || entry || '').trim(),
    skills: parseSkills(data.skills || data.skill),
    trigger: {...parseTrigger(data.trigger),...(data.webhook===true?{webhook:true}:{})},
    objective: {
      business: labeledBiz || goalProse,
      technical: labeledTech || evalProse,
      eval: evalProse,
    },
    prompt,
    goal: goalProse,
    eval: evalProse,
    evalAuto,
    evalHuman,
  };
}

function listPackageFiles(dir) {
  const files = [];
  const walk = (current, prefix) => {
    if (files.length >= MAX_FILES) return;
    let entries = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      if (files.length >= MAX_FILES) return;
      if (entry.name.startsWith('.')) continue;
      const rel = prefix ? prefix + '/' + entry.name : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        // 子目录自己有 LOOP.md 时算另一个包，不并进当前包的文件列表
        if (!SKIP_DIRS.has(entry.name) && !loopMdPath(full)) walk(full, rel);
      } else if (entry.isFile() && !SKIP_FILES.test(entry.name)) files.push(rel);
    }
  };
  walk(dir, '');
  return files.sort((a, b) => a.localeCompare(b));
}

// Preview only files visible in the package inventory, never an arbitrary workspace path.
function previewFiles(dir) {
  if (!dir || !fs.lstatSync(dir,{throwIfNoEntry:false})?.isDirectory()) return [];
  if (!LOOP_MD.some(file=>fs.lstatSync(path.join(dir,file),{throwIfNoEntry:false})?.isFile())) return [];
  return listPackageFiles(dir);
}

function previewFile(dir,relative) {
  if (typeof relative!=='string' || !previewFiles(dir).includes(relative)) fail('文件不在 Loop 包内');
  const file=path.join(dir,relative);
  if (!fs.realpathSync(file).startsWith(fs.realpathSync(dir)+path.sep)) fail('文件不在 Loop 包内');
  const fd=fs.openSync(file,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW||0));
  try {
    const stat=fs.fstatSync(fd);
    if (!stat.isFile() || stat.size>512*1024) return {reason:'large'};
    const bytes=fs.readFileSync(fd);
    if (bytes.includes(0)) return {reason:'binary'};
    try { return {text:new TextDecoder('utf-8',{fatal:true}).decode(bytes)}; }
    catch { return {reason:'binary'}; }
  } finally { fs.closeSync(fd); }
}

function readPackage(sourcePath) {
  const dir = resolvePackageDir(sourcePath);
  const mdPath = loopMdPath(dir);
  const markdown = fs.readFileSync(mdPath, 'utf8');
  const parsed = parseLoopMarkdown(markdown);
  const skills = [...parsed.skills];
  for (const name of discoverPackageSkills(dir)) {
    if (!skills.includes(name)) skills.push(name);
  }
  return {
    dir,
    markdown,
    files: listPackageFiles(dir),
    name: parsed.name || path.basename(dir),
    target: parsed.target,
    skills,
    trigger: parsed.trigger,
    objective: {
      business: parsed.goal || parsed.objective.business,
      technical: parsed.eval || parsed.objective.technical || parsed.evalAuto,
      eval: parsed.eval || '',
    },
    goal: parsed.goal,
    eval: parsed.eval,
    prompt: parsed.prompt,
  };
}

function scanRoot(root) {
  const resolved = path.resolve(String(root || '').trim());
  if (!resolved || !fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return [];
  const found = [];
  const push = dir => {
    try { found.push(readPackage(dir)); }
    catch { /* 缺 LOOP.md 或读失败的目录跳过 */ }
  };
  // 扫到约定深度，才能发现 项目/loops/<包名>/LOOP.md 这种目录
  const walk = (dir, depth) => {
    if (loopMdPath(dir)) push(dir);
    if (depth >= SCAN_DEPTH) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), depth + 1);
    }
  };
  walk(resolved, 0);
  return found;
}

/** Loop 包默认落在 ~/.tokenbank/loops/<名称>，不占用项目工作目录 */
function loopsHome(home = os.homedir()) {
  return path.join(home, '.tokenbank', 'loops');
}

function installedDir(name, home = os.homedir()) {
  return path.join(loopsHome(home), safePackageName(name));
}

function packageDir(name, home = os.homedir()) {
  const dir = installedDir(name, home);
  return loopMdPath(dir) ? dir : '';
}

function copyPackageFile(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

/** 把导入的 Loop 包装进 .tokenbank，源目录只作来源，不改原文件 */
function installPackage(sourcePath, { home, name } = {}) {
  const pack = readPackage(sourcePath);
  const dest = installedDir(name || pack.name, home);
  if (path.resolve(pack.dir) === path.resolve(dest)) return readPackage(dest);
  fs.mkdirSync(dest, { recursive: true });
  const md = loopMdPath(pack.dir);
  if (md) copyPackageFile(md, path.join(dest, 'LOOP.md'));
  for (const rel of pack.files) {
    if (!rel || rel.split(/[\\/]/).includes('..')) continue;
    if (!rel.includes('/') && LOOP_MD.includes(path.basename(rel))) continue;
    const from = path.join(pack.dir, rel);
    let stat;
    try { stat = fs.lstatSync(from); } catch { continue; }
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    if (SKIP_FILES.test(path.basename(from))) continue;
    copyPackageFile(from, path.join(dest, rel));
  }
  // 包内技能随目录发现，外部依赖必须保留，才能在另一台设备上重新解析。
  const installed = readPackage(dest);
  writeLoopMarkdown(dest, canonicalMarkdown({
    name: installed.name, prompt: installed.prompt, target: installed.target, trigger: installed.trigger, skills: installed.skills,
  }, { business: installed.goal, technical: installed.eval, eval: installed.eval }, dest));
  return { ...readPackage(dest), source: pack.dir };
}

/** 空白定义也在 .tokenbank 下落一份 LOOP.md */
function ensureLoopMarkdown(name, markdown, home = os.homedir()) {
  const current = packageDir(name, home);
  if (current) return current;
  const dest = installedDir(name, home);
  writeLoopMarkdown(dest, markdown);
  return dest;
}

/**
 * 草稿若还带着源码包路径，先装进 .tokenbank 再清空该路径。
 * 真正的项目工作目录（里面没有 LOOP.md）保持不动。
 */
function adoptImportedPackage(plan, home = os.homedir()) {
  const name = String(plan?.steps?.[0]?.name || plan?.name || '').trim();
  const source = String(plan?.working_dir || '').trim();
  if (name && source && loopMdPath(source)) {
    const dest = installedDir(name, home);
    if (path.resolve(source) !== path.resolve(dest)) {
      try { installPackage(source, { home, name }); }
      catch { /* 源目录暂时读不到时，草稿仍可继续编辑 */ }
    }
    plan.working_dir = '';
  }
  if (name && !packageDir(name, home)) {
    const step = plan.steps?.[0] || {};
    ensureLoopMarkdown(name, canonicalMarkdown({
      name, prompt: step.prompt || plan.prompt || '', target: step.target || '',
      trigger: plan.trigger, skills: plan.skills,
    }, step.objective, installedDir(name,home)), home);
  }
  return packageDir(name, home);
}

/** 执行目录：用户指定的工作目录优先，否则用 .tokenbank 里的包 */
function execDir(workingDir, name, home = os.homedir()) {
  return String(workingDir || '').trim() || packageDir(name, home);
}

function defaultScanRoots(workingDirs = []) {
  const home = os.homedir();
  const roots = [path.join(home, '.tokenbank', 'loops')];
  // 本机项目常放在这些目录，扫描时一并找 LOOP.md
  for (const name of ['githubprojects', 'github', 'Projects', 'projects']) {
    const dir = path.join(home, name);
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) roots.push(dir);
  }
  for (const dir of workingDirs) {
    const value = String(dir || '').trim();
    if (!value) continue;
    roots.push(value);
    roots.push(path.dirname(value));
  }
  return [...new Set(roots.map(r => path.resolve(r)))];
}

function scanPackages({ roots = [], workingDirs = [] } = {}) {
  const seen = new Set();
  const items = [];
  for (const root of [...defaultScanRoots(workingDirs), ...roots]) {
    for (const item of scanRoot(root)) {
      if (seen.has(item.dir)) continue;
      seen.add(item.dir);
      items.push(item);
    }
  }
  return items;
}

/** 保存定义时把 LOOP.md 写回包目录，不改 scripts 等配套文件 */
function writeLoopMarkdown(dir, markdown) {
  const target = String(dir || '').trim();
  if (!target) return;
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'LOOP.md'), String(markdown || ''), 'utf8');
}

function triggerLabel(trigger = {}) {
  if (trigger.kind === 'interval') return `every ${trigger.minutes} min`;
  if (trigger.kind === 'weekly') return `weekly ${trigger.time}`;
  if (trigger.kind === 'daily') return `daily ${trigger.time}`;
  if (trigger.kind === 'cron') return trigger.expr;
  return trigger.kind || 'manual';
}

/** 改名时把整个包目录一起挪走，配套文件跟着走 */
function relocatePackage(prevName, nextName, home = os.homedir()) {
  const from = packageDir(prevName, home);
  if (!from) return packageDir(nextName, home);
  const to = installedDir(nextName, home);
  if (path.resolve(from) === path.resolve(to)) return from;
  if (fs.existsSync(to)) fail('已有同名 Loop 包');
  fs.renameSync(from, to);
  return to;
}

/** 把定义里的名称、入口、触发写回现有 LOOP.md，Goal / 过程 / Eval 正文尽量保留 */
function syncDefinition(dir, row, objective, { promptChanged = false } = {}) {
  if (!dir) return;
  const mdPath = loopMdPath(dir);
  if (!mdPath) {
    writeLoopMarkdown(dir, canonicalMarkdown(row, objective, dir));
    return;
  }
  const raw = fs.readFileSync(mdPath, 'utf8');
  const { data, body } = parseFrontmatter(raw);
  data.name = row.name || '';
  data.target = row.target || '';
  data.trigger = triggerLabel(row.trigger);
  if (row.trigger?.webhook) data.webhook = true;
  else delete data.webhook;
  let nextBody = body.replace(/^(执行入口|Executor)\s+\S+/m, `执行入口  ${row.target || ''}`);
  if (promptChanged && row.prompt) {
    nextBody = nextBody.replace(/(##\s+(?:过程说明|Process|过程)\s*\n(?:执行入口|Executor)\s+\S+\s*\n)([\s\S]*?)(?=\n##\s+|$)/i,
      (_, head) => `${head}\n${row.prompt}\n`);
  }
  const yaml = require('js-yaml').dump(data, { noRefs: true, lineWidth: 120 }).trimEnd();
  writeLoopMarkdown(dir, `---\n${yaml}\n---\n${nextBody.startsWith('\n') ? nextBody : '\n' + nextBody}`);
}

/** 导出文件名去掉路径字符，避免 zip 目录跑出包外 */
function safePackageName(name) {
  const safe = String(name || 'LOOP').replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 60);
  return !safe || safe==='.' || safe==='..' ? 'LOOP' : safe;
}

/**
 * 打成可再导入的 Loop 包：根目录下放当前 LOOP.md，并带上 scripts 等配套文件。
 * 没有包目录时，包里至少有这一份定义。
 */
function buildPackageZip({ name, markdown, dir, skills } = {}) {
  const dependencies = externalNames(skills,localSkills(dir));
  if (dependencies.length) {
    const {data,body} = parseFrontmatter(markdown);
    data.skills = parseSkills([...parseSkills(data.skills || data.skill), ...dependencies]);
    markdown = '---\n'+require('js-yaml').dump(data,{noRefs:true})+'---\n'+body;
  }
  const AdmZip = require('adm-zip');
  const zip = new AdmZip();
  const root = safePackageName(name);
  const md = Buffer.from(String(markdown || ''), 'utf8');
  zip.addFile(root + '/LOOP.md', md);
  let total = md.length;
  const packDir = String(dir || '').trim();
  if (packDir && fs.existsSync(packDir) && fs.statSync(packDir).isDirectory()) {
    for (const rel of listPackageFiles(packDir)) {
      // 入口文件用当前定义覆盖，避免包里留下旧 LOOP.md
      if (!rel.includes('/') && LOOP_MD.includes(path.basename(rel))) continue;
      const full = path.join(packDir, rel);
      let stat;
      try { stat = fs.lstatSync(full); } catch { continue; }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_FILE_BYTES) continue;
      total += stat.size;
      if (total > MAX_ZIP_BYTES) fail('Loop 包太大，无法导出');
      zip.addFile(root + '/' + rel.replace(/\\/g, '/'), fs.readFileSync(full));
    }
  }
  return zip.toBuffer();
}

function canonicalMarkdown(row, objective, dir) {
  const external = dir ? externalNames(row.skills,localSkills(dir)) : [];
  const trigger = row.trigger || {};
  const when = triggerLabel(trigger);
  const lines = [
    '---',
    `name: ${JSON.stringify(row.name || '')}`,
    `trigger: ${JSON.stringify(when)}`,
    ...(trigger.webhook?['webhook: true']:[]),
    `target: ${JSON.stringify(row.target || '')}`,
    ...(external.length ? ['skills: '+JSON.stringify(external)] : []),
    '---',
    '',
    '## Goal',
    require('./loop-objectives').goalText(objective) || '',
    '',
    '## 过程说明',
    `执行入口  ${row.target || ''}`,
    '',
    row.prompt || '',
    '',
    '## Eval',
    require('./loop-objectives').evalText(objective) || '',
    '',
  ];
  return lines.join('\n');
}

module.exports = {
  resolvePackageDir, parseLoopMarkdown, parseTrigger, parseSkills, discoverPackageSkills, readPackage,
  previewFiles, previewFile, listPackageFiles, scanPackages, defaultScanRoots, writeLoopMarkdown, canonicalMarkdown,
  skillInstruction, skillSummary, skillCatalog, transferSkill, readSkill, safePackageName, buildPackageZip, loopsHome, installedDir, packageDir,
  installPackage, ensureLoopMarkdown, adoptImportedPackage, execDir, relocatePackage, syncDefinition,
};
