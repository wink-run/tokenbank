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
 * 只计算路径，不创建。
 */
function localSessionDir(projectDir, threadId) {
  const thread = safeSegment(threadId, '');
  if (!thread) return '';
  const root = projectDir && fs.existsSync(projectDir) ? path.resolve(projectDir) : '';
  if (!root) return '';
  const slug = root.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(-60) || 'work';
  return path.join(os.homedir(), '.tokenbank', 'agent-sessions', slug, thread);
}

function ensureLocalSessionDir(projectDir, threadId) {
  const dir = localSessionDir(projectDir, threadId);
  if (!dir) return '';
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * 把本机回复里的相对路径解析成真实文件。
 * Claude 本机对话写在会话目录，其它情况落在工作目录；两处都找，先会话目录。
 * 只给本机执行用：跨设备回复里的相对路径属于那台机器，调用方不要拿来查本机。
 */
function resolveRelativeLocalPath(targetPath, workingDir, historyThreadId) {
  const rel = String(targetPath || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!rel || path.isAbsolute(rel) || rel.split('/').includes('..')) return '';
  const bases = [];
  const sessionDir = localSessionDir(workingDir, historyThreadId);
  if (sessionDir) bases.push(sessionDir);
  if (workingDir && fs.existsSync(workingDir)) bases.push(path.resolve(workingDir));
  for (const base of bases) {
    const abs = path.resolve(base, rel);
    const root = base.endsWith(path.sep) ? base : base + path.sep;
    if (abs !== base && !abs.startsWith(root)) continue;
    if (fs.existsSync(abs)) return abs;
  }
  // 历史会话恢复后，线程号可能已不是当初的目录名。到同一项目的会话目录里再找一次。
  const root = workingDir && fs.existsSync(workingDir) ? path.resolve(workingDir) : '';
  if (!root) return '';
  const slug = root.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(-60) || 'work';
  const sessionsRoot = path.join(os.homedir(), '.tokenbank', 'agent-sessions', slug);
  let best = '';
  let bestTime = -1;
  try {
    for (const name of fs.readdirSync(sessionsRoot)) {
      const abs = path.resolve(sessionsRoot, name, rel);
      const prefix = path.resolve(sessionsRoot, name) + path.sep;
      if (!abs.startsWith(prefix) || !fs.existsSync(abs)) continue;
      const mtime = fs.statSync(abs).mtimeMs;
      if (mtime >= bestTime) {
        best = abs;
        bestTime = mtime;
      }
    }
  } catch { /* 没有会话目录 */ }
  return best;
}

// 收哪些文件、一轮几个由 task-outputs 统一定；这里只管 base64 送法的上限（与服务端 /media/agent 一致）。
// 短视频常见 5–20MB，旧的 4MB 上限会把成片留在出租方磁盘上。
const ARTIFACT_MAX_BYTES = 32 * 1024 * 1024;
const ARTIFACT_TOTAL_CHARS = 64_000_000;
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
  // macOS 的 /tmp、/var（$TMPDIR 在 /var/folders 下）都是 /private 的链接，正文里两种写法都有
  const priv = raw.match(/^\/private\/(tmp|var)\/(.*)$/);
  const pub = raw.match(/^\/(tmp|var)\/(.*)$/);
  if (priv) add(`/${priv[1]}/${priv[2]}`);
  else if (pub) add(`/private/${pub[1]}/${pub[2]}`);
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

/** 和 task-outputs 的收取对照用同一种记号 */
function fileStamp(info) {
  return require('./task-outputs').fileStamp(info);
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
 * 收集本轮成品，和本机执行同一套规则（task-outputs.harvestTaskOutputs），关在这一单自己的目录里：
 * 工作目录、这一单的临时目录里本轮新增或改过的文件，加上正文点名、刚写进 /tmp 的成品。
 * 有开工快照按快照判断哪些是本轮的，没有就按修改时间。不读这些地方以外的文件。
 *
 * 再按送法打包：
 *   opts.asFiles：不读进内存，只给本机路径和大小（交给 COS 直传），单个上限 opts.maxBytes；
 *   否则读成 data URL，单个 32MB、一轮合计 64M 字符（与服务端 /media/agent 一致）。
 * 送不了的记进 skipped（名字和原因），由调用方写进正文告诉对方，不悄悄丢掉。
 * @returns {{ artifacts: object[], skipped: { name: string, reason: string }[] }}
 */
function harvestWorkspace(workingDir, text, startedAt = 0, before = null, opts = {}) {
  const roots = outputRoots(workingDir);
  if (!roots.length) return { artifacts: [], skipped: [] };
  const outputs = require('./task-outputs');
  const main = roots.find((r) => !r.extra)?.real || roots[0].real;
  const got = outputs.harvestTaskOutputs({
    outputDir: path.join(main, 'outputs'),
    text,
    startedAt,
    workDirs: [main],
    ownDirs: roots.map((r) => r.real),
    before,
    confine: true,
    copy: false,
  });
  const files = got.artifacts.map((a) => ({
    name: a.name.normalize('NFC').slice(0, 120), mime: a.mime, kind: a.kind, path: a.path, size: a.size, localPath: a.localPath,
  }));
  const packed = packArtifacts(files, opts);
  return { artifacts: packed.artifacts, skipped: [...got.missing, ...packed.skipped] };
}

/**
 * 收好的成品（本机路径）按送法打包。
 *   asFiles：只给路径和大小（交给 COS 直传、或经设备通道按需拉），单个上限 maxBytes；
 *   否则读成 data URL，单个 32MB、一轮合计 64M 字符（与服务端 /media/agent 一致）。
 * @param {{ name, mime, kind, path, size, localPath }[]} files
 * @returns {{ artifacts: object[], skipped: { name: string, reason: string }[] }}
 */
function packArtifacts(files, opts = {}) {
  const skipped = [];
  const artifacts = [];
  const mb = (n) => `${Math.round(n / 1048576)}MB`;
  if (opts.asFiles) {
    const maxBytes = Number(opts.maxBytes) || ARTIFACT_MAX_BYTES;
    for (const a of files || []) {
      if (a.size > maxBytes) { skipped.push({ name: a.name, reason: `超过 ${mb(maxBytes)} 的上传上限` }); continue; }
      artifacts.push({ ...a });
    }
    return { artifacts, skipped };
  }
  let totalChars = 0;
  for (const a of files || []) {
    if (a.size > ARTIFACT_MAX_BYTES) { skipped.push({ name: a.name, reason: `超过 ${mb(ARTIFACT_MAX_BYTES)}，这条通道送不了` }); continue; }
    // base64 约是原大小的 4/3：先估再读，超了不读进内存
    const est = Math.ceil(a.size / 3) * 4 + String(a.mime).length + 13;
    if (totalChars + est > ARTIFACT_TOTAL_CHARS) { skipped.push({ name: a.name, reason: '这一轮的文件合计太大' }); continue; }
    let dataUrl;
    try {
      dataUrl = `data:${a.mime};base64,${fs.readFileSync(a.path).toString('base64')}`;
    } catch (e) {
      skipped.push({ name: a.name, reason: `读不出来：${e.code || e.message}` });
      continue;
    }
    totalChars += dataUrl.length;
    artifacts.push({
      name: a.name,
      mime: a.mime,
      kind: a.kind,
      dataUrl,
      // 服务端用它把正文里的本机路径换成中转地址，不会原样发给调用方
      localPath: a.localPath,
    });
  }
  return { artifacts, skipped };
}

/** 只要成品清单的旧调用 */
function collectWorkspaceArtifacts(workingDir, text, startedAt = 0, before = null, opts = {}) {
  return harvestWorkspace(workingDir, text, startedAt, before, opts).artifacts;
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
        if (!require('./task-outputs').OWN_DIR_MIME[path.extname(info.name).toLowerCase()]) return;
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
  localSessionDir,
  resolveRelativeLocalPath,
  collectWorkspaceArtifacts,
  harvestWorkspace,
  packArtifacts,
  snapshotWorkspace,
  mentionedTempOutputs,
  pathAliases,
  replaceExactPaths,
};
