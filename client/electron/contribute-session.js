/**
 * 社区接单：按调用方隔离 CLI session / 工作目录，避免多用户互相污染本机游乐场。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const CONTRIBUTE_SESSION_PREFIX = 'contribute:';
const WORKSPACE_ROOT = path.join(os.homedir(), '.tokenbank', 'contribute-workspaces');

/** 路径段安全化（保留字母数字与少量分隔符） */
function safeSegment(raw, fallback = 'x') {
  let s = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9._@+-]+/g, '_')
    .replace(/^\.+/, '') // 去掉前导 . 防 ../
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  if (!s || s === '.' || s === '..') s = fallback;
  return s;
}

/**
 * 调用方隔离键：优先用云端下发的 consumer_key；否则回退 uid / task。
 * @returns {string} 如 u12 / gabc123 / task-at-xxx
 */
function resolveConsumerKey(msg = {}) {
  const fromMsg = String(msg.consumer_key || '').trim();
  if (fromMsg) return safeSegment(fromMsg, 'anon');
  if (msg.consumer_user_id != null && String(msg.consumer_user_id).trim() !== '') {
    return safeSegment(`u${msg.consumer_user_id}`, 'anon');
  }
  const taskId = String(msg.task_id || msg.req_id || '').trim();
  return safeSegment(taskId ? `task-${taskId}` : 'anon', 'anon');
}

/**
 * 游乐场 sessionKey：contribute:<assistant>:<consumer>[:<session>]
 * 带上会话段之后，续聊（-c）不会接到同一用户的另一段对话。
 */
function contributeSessionKey(assistantId, consumerKey, sessionKey) {
  const head = `${CONTRIBUTE_SESSION_PREFIX}${safeSegment(assistantId)}:${safeSegment(consumerKey)}`;
  const session = safeSegment(sessionKey, '');
  return session ? `${head}:${session}` : head;
}

/**
 * 这一轮该用哪一层目录。
 * 分享接着聊用 share_id；游乐场同一条线程用 session_key；都没有就落到本轮 task，避免串到别人的成品。
 */
function resolveSessionDirKey(msg = {}) {
  const share = String(msg.share_id || '').trim();
  if (share) return share;
  const session = String(msg.session_key || '').trim();
  if (session) return session;
  const taskId = String(msg.task_id || msg.req_id || '').trim();
  return taskId ? `task-${taskId}` : '';
}

/** 是否社区接单 session（本机游乐场应忽略） */
function isContributeSessionKey(sessionKey) {
  return String(sessionKey || '').startsWith(CONTRIBUTE_SESSION_PREFIX);
}

/**
 * 为该调用方准备独立工作目录。
 * 同一用户的不同会话再分一层，否则看图和成品都会落到同一个目录，远程雇佣会把别的会话的文件一并返回。
 * 不传 sessionKey 时仍是「每人一个目录」，只给还没带上会话号的旧调用。
 */
function ensureContributeWorkspace(assistantId, consumerKey, sessionKey) {
  const parts = [
    WORKSPACE_ROOT,
    safeSegment(assistantId, 'assistant'),
    safeSegment(consumerKey, 'anon'),
  ];
  const session = safeSegment(sessionKey, '');
  if (session) parts.push(session);
  const dir = path.join(...parts);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * 本机游乐场：每个对话线程一个目录，放在项目外面。
 * Claude 的看图缓存按工作目录分，线程分开后就不会读到别的对话留下的图。
 */
function ensureLocalSessionDir(projectDir, threadId) {
  const thread = safeSegment(threadId, '');
  if (!thread) return '';
  const root = projectDir && fs.existsSync(projectDir) ? path.resolve(projectDir) : '';
  if (!root) return '';
  const slug = root.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(-60) || 'work';
  const dir = path.join(os.homedir(), '.tokenbank', 'agent-sessions', slug, thread);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// 回传给调用方的成品：图片和视频可直接看，字幕等其它文件可下载。
// 短视频常见 5–20MB，旧的 4MB 上限会把成片留在出租方磁盘上。
// 一批图常见十几张。少传的文件会在正文里留下出租方本机文件名。
const ARTIFACT_MAX = 16;
const ARTIFACT_MAX_BYTES = 32 * 1024 * 1024;
const ARTIFACT_TOTAL_CHARS = 64_000_000;
const ARTIFACT_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.zip': 'application/zip',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.m4v': 'video/x-m4v',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.srt': 'text/plain',
  '.vtt': 'text/vtt',
  '.py': 'text/x-python',
};
const ARTIFACT_EXT = Object.keys(ARTIFACT_MIME).map((ext) => ext.slice(1)).join('|').replace('jpeg|', 'jpe?g|');

// 配图、成片经常写进临时目录，不在工作目录里。只收图片和音视频，不收临时目录里的文本。
const TEMP_MEDIA_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg',
  '.mp4', '.m4v', '.webm', '.mov', '.mkv', '.mp3', '.wav', '.m4a',
]);

/** 这一单自己的临时目录。整份 /tmp 不扫，避免把别的任务的文件交出去。 */
function sessionOutputDirs(workingDir) {
  if (!workingDir) return [];
  try {
    const sandbox = require('./workspace-sandbox');
    return [sandbox.sessionTempDir(workingDir), ...sandbox.claudeScratchDirs(workingDir)];
  } catch {
    return [];
  }
}

function realDir(dir) {
  if (!dir || !fs.existsSync(dir)) return '';
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return '';
    return fs.realpathSync(dir);
  } catch {
    return '';
  }
}

/** 工作目录，加上这一单的临时目录。临时目录标成 extra，只收成品类型。 */
function outputRoots(workingDir) {
  const roots = [];
  const main = realDir(workingDir);
  if (main) roots.push({ real: main, extra: false });
  for (const dir of sessionOutputDirs(workingDir)) {
    const real = realDir(dir);
    if (!real || roots.some((r) => r.real === real)) continue;
    roots.push({ real, extra: true });
  }
  return roots;
}

function tempRoots() {
  const roots = [];
  const add = (dir) => {
    try {
      const real = fs.realpathSync(dir);
      if (real && !roots.includes(real)) roots.push(real);
    } catch { /* 这台机器没有这个临时目录 */ }
  };
  add(os.tmpdir());
  add('/tmp');
  add('/private/tmp');
  return roots;
}

function underTemp(real) {
  return tempRoots().some((root) => {
    const rel = path.relative(root, real);
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  });
}

/**
 * 正文点名、并且是这一轮刚写进临时目录的图片或音视频。
 * 工作目录外的文本不收。文件必须是本轮新写的，避免把临时目录里原有的文件交出去。
 */
function freshTempMedia(candidate, startedAt) {
  const started = Number(startedAt) || 0;
  if (!started) return null;
  const ext = path.extname(String(candidate || '')).toLowerCase();
  if (!TEMP_MEDIA_EXT.has(ext)) return null;
  let st;
  try { st = fs.lstatSync(candidate); } catch { return null; }
  if (st.isSymbolicLink() || !st.isFile()) return null;
  if (st.mtimeMs + 2000 < started) return null;
  let real;
  try { real = fs.realpathSync(candidate); } catch { return null; }
  if (!underTemp(real)) return null;
  const segs = real.split(path.sep);
  if (segs.some((seg) => seg.startsWith('.') || seg === 'node_modules')) return null;
  return { real, size: st.size, mtimeMs: st.mtimeMs, name: path.basename(real) };
}

/** 正文里点名的临时目录成品。调用方拿不到执行端 /tmp 里的原路径。 */
function mentionedTempOutputs(text, startedAt) {
  const raw = String(text || '').normalize('NFC');
  const ext = [...TEMP_MEDIA_EXT].map((item) => item.slice(1)).join('|').replace('jpeg|', 'jpe?g|');
  const absRe = new RegExp(
    String.raw`(?:^|[^\w./\\~])((?:\/|~\/|[A-Za-z]:[\\/])[^\s'"\`<>|*?\u0000]+?\.(?:${ext}))`,
    'gim',
  );
  const out = [];
  const seen = new Set();
  let m;
  while ((m = absRe.exec(raw))) {
    let p = m[1];
    if (p.startsWith('~/')) p = path.join(os.homedir(), p.slice(2));
    const info = freshTempMedia(p, startedAt);
    if (!info || seen.has(info.real)) continue;
    seen.add(info.real);
    out.push({ path: info.real, name: info.name, size: info.size, mtimeMs: info.mtimeMs });
  }
  return out;
}

/** 同一份文件的几种写法：/tmp 与 /private/tmp，以及 /Users/名字 与 ~/。 */
function pathAliases(real) {
  const list = [];
  const add = (p) => {
    const norm = String(p || '').replace(/\\/g, '/');
    if (norm && !list.includes(norm)) list.push(norm);
  };
  add(real);
  const raw = String(real || '').replace(/\\/g, '/');
  if (raw.startsWith('/private/tmp/')) add(`/tmp/${raw.slice('/private/tmp/'.length)}`);
  else if (raw.startsWith('/tmp/')) add(`/private/tmp/${raw.slice('/tmp/'.length)}`);
  const home = raw.match(/^\/(?:Users|home)\/[^/]+(\/.*)?$/);
  if (home) add(`~${home[1] || ''}`);
  return list;
}

// 路径字符。两侧都不是路径字符，才算一整段，避免命中更长路径的中间。
const PATH_EDGE = '[\\p{L}\\p{N}._/\\\\-]';

/**
 * 一次换完。同一段路径若对应两个目的地，这段不换。
 * 换进去的文字不会再被拆开。
 * @param {string} text
 * @param {Array<[string, string]>} pairs
 */
function replaceExactPaths(text, pairs) {
  const map = new Map();
  const add = (from, to) => {
    const key = String(from || '').replace(/\\/g, '/');
    if (!key || !to || key === to) return;
    if (map.has(key) && map.get(key) !== to) map.set(key, null);
    else if (!map.has(key)) map.set(key, to);
  };
  for (const pair of pairs || []) {
    const from = pair && pair[0];
    const to = pair && pair[1];
    add(from, to);
    const slash = String(from || '').replace(/\\/g, '/');
    if (slash && !slash.startsWith('/') && !slash.startsWith('~/') && !/^[A-Za-z]:\//.test(slash)) {
      add(`./${slash.replace(/^\.\//, '')}`, to);
    }
  }
  const keys = [...map.keys()].filter((key) => map.get(key)).sort((a, b) => b.length - a.length);
  if (!keys.length) return String(text || '');
  const forms = [];
  for (const key of keys) {
    forms.push(key);
    const win = key.replace(/\//g, '\\');
    if (win !== key) forms.push(win);
  }
  forms.sort((a, b) => b.length - a.length);
  const alt = forms.map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const re = new RegExp(`(?<!${PATH_EDGE})(?:${alt})(?!${PATH_EDGE})`, 'gu');
  return String(text || '').replace(re, (hit) => map.get(hit.replace(/\\/g, '/')) || hit);
}

/** 正文里出现的那种写法优先，服务端才能把这句话换成调用方打得开的地址。 */
function preferMentioned(real, text) {
  const raw = String(text || '');
  const hits = pathAliases(real).filter((p) => raw.includes(p));
  if (!hits.length) return real;
  hits.sort((a, b) => b.length - a.length);
  return hits[0];
}

/** 真实路径必须落在工作目录内，挡掉符号链接和工作目录外的路径。 */
function containedFile(rootReal, candidate) {
  let st;
  try { st = fs.lstatSync(candidate); } catch { return null; }
  if (st.isSymbolicLink() || !st.isFile()) return null;
  let real;
  try { real = fs.realpathSync(candidate); } catch { return null; }
  const rel = path.relative(rootReal, real);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const segs = rel.split(path.sep);
  if (segs.some((seg) => seg.startsWith('.') || seg === 'node_modules')) return null;
  return { real, size: st.size, mtimeMs: st.mtimeMs, name: path.basename(real) };
}

function containedInRoots(roots, candidate) {
  for (const root of roots || []) {
    const info = containedFile(root.real, candidate);
    if (info) return info;
  }
  return null;
}

/** 文件名两侧的标点。中文冒号、句号也要切开，否则「封面：图.png。」对不上磁盘上的文件。 */
const MENTION_STOP = '：:，。、；;！!？?）)】》」』';

function mentionName(raw) {
  return String(raw || '').normalize('NFC').replace(/[)\]】》」』，。、；：,.!?;:]+$/u, '');
}

/** 从回复正文里找出工作目录内的文件路径（绝对路径或相对路径）。 */
function mentionedPaths(text, workingDir) {
  const raw = String(text || '').normalize('NFC');
  const found = [];
  const absRe = new RegExp(
    String.raw`(?:^|[^\w./\\~])((?:\/|~\/|[A-Za-z]:[\\/])[^\s'"\`<>|*?\u0000]+?\.(?:${ARTIFACT_EXT}))`,
    'gim',
  );
  let m;
  while ((m = absRe.exec(raw))) {
    let p = m[1];
    if (p.startsWith('~/')) p = path.join(os.homedir(), p.slice(2));
    found.push(p);
  }
  // 文件名本体。标点不算进名字，中文也能当名字。反引号单独放进字符类，避免 u 标志把转义判错。
  const piece = `[^\\s'"\`<>|*?\\u0000/\\\\${MENTION_STOP}]{1,120}`;
  // 目录和文件名可以是中文，例如 outputs/宣传片.srt
  const relRe = new RegExp(
    `((?:${piece}[\\\\/])+${piece}\\.(?:${ARTIFACT_EXT}))`,
    'gi',
  );
  while ((m = relRe.exec(raw))) {
    const rel = mentionName(m[1]);
    if (!rel || rel.split(/[\\/]/).includes('..')) continue;
    if (/^[a-z]+:/i.test(rel)) continue;
    found.push(path.resolve(workingDir, rel));
  }
  // 封面常只写文件名，例如 封面：轻记账.png。没有目录、也没有反引号，也要能找到。
  const bareRe = new RegExp(
    `(?<![\\w\\u4e00-\\u9fff._/-])(${piece}\\.(?:${ARTIFACT_EXT}))`,
    'gi',
  );
  const bareNames = [];
  while ((m = bareRe.exec(raw))) bareNames.push(mentionName(m[1]));
  for (const name of bareNames) {
    if (!name) continue;
    for (const hit of findByBasename(workingDir, name)) found.push(hit);
  }
  return found;
}

/** 在工作目录里按文件名查找，深度与最近文件扫描一致。 */
function findByBasename(root, base) {
  const hits = [];
  const walk = (dir, depth) => {
    if (depth > 4 || hits.length >= 4) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (hits.length >= 4) return;
      if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (ent.isFile() && ent.name.normalize('NFC') === String(base || '').normalize('NFC')) hits.push(full);
    }
  };
  walk(root, 0);
  return hits;
}

function visitWorkspaceFiles(dir, rootReal, depth, visit) {
  if (depth > 4) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
    const full = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) {
      visitWorkspaceFiles(full, rootReal, depth + 1, visit);
      continue;
    }
    if (!ent.isFile()) continue;
    const info = containedFile(rootReal, full);
    if (info) visit(info);
  }
}

function fileStamp(info) {
  return `${info.size}:${info.mtimeMs}`;
}

/** 任务开始前记下工作目录。结束时用这份对照，不靠正文猜哪些文件是这轮写的。 */
function snapshotWorkspace(workingDir) {
  const index = new Map();
  // 临时目录里这一轮之前就有的文件不算本轮成品
  for (const root of outputRoots(workingDir)) {
    visitWorkspaceFiles(root.real, root.real, 0, (info) => {
      index.set(info.real, fileStamp(info));
    });
  }
  return index;
}

/**
 * 收集本轮成品。正文点名的文件优先；有开工快照时，多出来或改过的文件都算交付。
 * 没有快照时仍按修改时间。不读工作目录以外的路径。
 */
/**
 * opts.asFiles：不读进内存转 base64，只给本机路径和大小（交给 COS 直传），单个上限 opts.maxBytes
 */
function collectWorkspaceArtifacts(workingDir, text, startedAt = 0, before = null, opts = {}) {
  const asFiles = !!opts.asFiles;
  const maxBytes = asFiles ? Number(opts.maxBytes) || ARTIFACT_MAX_BYTES : ARTIFACT_MAX_BYTES;
  const roots = outputRoots(workingDir);
  if (!roots.length) return [];
  const rootReal = roots.find((r) => !r.extra)?.real || roots[0].real;

  const picked = [];
  const seen = new Set();
  let totalChars = 0;

  const pushFile = (abs) => {
    if (picked.length >= ARTIFACT_MAX) return;
    // 工作目录、这一单的临时目录，或正文点名且刚写进 /tmp 的图片和音视频
    const info = containedInRoots(roots, abs) || freshTempMedia(abs, started);
    if (!info || seen.has(info.real)) return;
    const ext = path.extname(info.name).toLowerCase();
    const mime = ARTIFACT_MIME[ext];
    if (!mime) return;
    if (info.size <= 0 || info.size > maxBytes) return;
    if (asFiles) {
      seen.add(info.real);
      picked.push({
        name: info.name.normalize('NFC').slice(0, 120), mime,
        kind: mime.startsWith('image/') && ext !== '.svg' ? 'image' : 'file',
        path: info.real, size: info.size, localPath: preferMentioned(info.real, text),
      });
      return;
    }
    const dataUrl = `data:${mime};base64,${fs.readFileSync(info.real).toString('base64')}`;
    if (totalChars + dataUrl.length > ARTIFACT_TOTAL_CHARS) return;
    seen.add(info.real);
    totalChars += dataUrl.length;
    const kind = mime.startsWith('image/') && ext !== '.svg' ? 'image' : 'file';
    picked.push({
      name: info.name.normalize('NFC').slice(0, 120),
      mime,
      kind,
      dataUrl,
      // 服务端用它把正文里的本机路径换成中转地址，不会原样发给调用方
      localPath: preferMentioned(info.real, text),
    });
  };

  const started = Number(startedAt) || 0;
  for (const p of mentionedPaths(text, rootReal)) pushFile(p);
  const produced = [];
  const hasBefore = before instanceof Map;
  // 工作目录和这一单的临时目录都看。临时目录里的成图不在项目树里，也要交出去
  for (const root of roots) {
    visitWorkspaceFiles(root.real, root.real, 0, (info) => {
      if (root.extra && !ARTIFACT_MIME[path.extname(info.name).toLowerCase()]) return;
      if (hasBefore) {
        if (before.get(info.real) !== fileStamp(info)) produced.push(info);
        return;
      }
      // 没有快照时，只带本轮新写的文件，给 2 秒时钟误差
      if (started && info.mtimeMs + 2000 < started) return;
      produced.push(info);
    });
  }
  produced.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const item of produced) pushFile(item.real);
  return picked;
}

/**
 * 开工快照之后新增或改过的文件。工作目录里的都算；这一单临时目录里只算成品类型。
 * @param {string} workingDir
 * @param {Map} before snapshotWorkspace 的结果
 * @param {{ max?: number, skip?: (abs: string) => boolean }} [opts]
 * @returns {{ path: string, name: string, size: number, mtimeMs: number }[]} 工作目录里的在前
 */
function listChangedFiles(workingDir, before, { max = 50, skip } = {}) {
  if (!(before instanceof Map)) return [];
  const roots = outputRoots(workingDir);
  if (!roots.length) return [];
  const workspace = [];
  const extra = [];
  for (const root of roots) {
    visitWorkspaceFiles(root.real, root.real, 0, (info) => {
      if (before.get(info.real) === fileStamp(info)) return;
      if (typeof skip === 'function' && skip(info.real)) return;
      const item = { path: info.real, name: info.name, size: info.size, mtimeMs: info.mtimeMs };
      if (root.extra) {
        if (!ARTIFACT_MIME[path.extname(info.name).toLowerCase()]) return;
        extra.push(item);
        return;
      }
      workspace.push(item);
    });
  }
  const byTime = (a, b) => b.mtimeMs - a.mtimeMs;
  workspace.sort(byTime);
  extra.sort(byTime);
  return [...workspace, ...extra].slice(0, max);
}

module.exports = {
  listChangedFiles,
  CONTRIBUTE_SESSION_PREFIX,
  WORKSPACE_ROOT,
  safeSegment,
  resolveConsumerKey,
  contributeSessionKey,
  isContributeSessionKey,
  resolveSessionDirKey,
  ensureContributeWorkspace,
  ensureLocalSessionDir,
  collectWorkspaceArtifacts,
  snapshotWorkspace,
  mentionedTempOutputs,
  pathAliases,
  replaceExactPaths,
};
