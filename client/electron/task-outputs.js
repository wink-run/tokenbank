'use strict';

/**
 * 本机执行的任务的成品交付。
 *
 * 调用方不一定在这台电脑前（手机、网页版、别的电脑、网关接口），本机路径对它没有意义。
 * 这里做三件事，所有本机执行的任务都在结束时走一遍，不按调用方式各做各的：
 *   1. 开工时给任务一个输出目录（~/.tokenbank/outputs/<任务号>），用 TB_OUTPUT_DIR 告诉智能体；
 *   2. 结束时收取成品：输出目录里的文件，加上正文点名、本轮新写的成品文件（比如写进 /tmp 的图）；
 *   3. 临时目录或管理口读不到的文件复制进输出目录，正文里的原路径换成新路径，结果里带上 artifacts 清单。
 * 客户端按 artifacts 显示：本机窗口直接预览，手机和网页版经管理口 /api/fs 取文件。
 * 出租接单用同一套规则（contribute-session.harvestWorkspace 调这里），只是关在这一单自己的目录里：
 *   不收工作目录、这一单临时目录以外的文件（/tmp 里刚写、正文点名的成品除外），按开工快照只交本轮的，不复制。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const OUTPUTS_DIRNAME = 'outputs';
// 每轮最多交多少个、单个多大。只是本机复制，不经网络，所以比远程中转宽。
const MAX_FILES = 32;
const MAX_BYTES = 1024 * 1024 * 1024;
// 输出目录留 30 天
const TTL_MS = 30 * 24 * 3600 * 1000;
// 进程起得比文件写完稍晚、文件系统时间粗：给 2 秒误差
const CLOCK_SLACK_MS = 2000;

/** 算成品的文件类型。源码、配置不算：改代码时提到的文件不该被当成交付物。 */
const DELIVERABLE_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.bmp': 'image/bmp', '.heic': 'image/heic', '.avif': 'image/avif',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.flac': 'audio/flac',
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.doc': 'application/msword', '.xls': 'application/vnd.ms-excel', '.ppt': 'application/vnd.ms-powerpoint',
  '.csv': 'text/csv', '.zip': 'application/zip', '.epub': 'application/epub+zip',
  '.html': 'text/html', '.srt': 'text/plain', '.vtt': 'text/vtt',
};
const DELIVERABLE_EXT = Object.keys(DELIVERABLE_MIME).map((e) => e.slice(1));
// 任务自己的目录（出租那一单的工作目录）里，文字成品也算：报告、数据、脚本是交给调用方的。
// 用户自己的项目不在此列，改代码时动到的文件不当成品。
const OWN_DIR_MIME = {
  ...DELIVERABLE_MIME,
  '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json', '.py': 'text/x-python',
};
// 输出目录里是智能体明确交出来的，类型不限；没登记的按下载处理
const FALLBACK_MIME = 'application/octet-stream';

function outputsRoot() {
  return path.join(os.homedir(), '.tokenbank', OUTPUTS_DIRNAME);
}

function safeTaskSegment(taskId) {
  return String(taskId || 'task').replace(/[^\w.-]/g, '_').slice(0, 80) || 'task';
}

/** 任务的输出目录。建不了返回空串，任务照常跑，只是少了这条约定。 */
function prepareOutputDir(taskId, { under = '' } = {}) {
  // 出租接单在沙箱里跑，只能写自己的工作目录：输出目录放在工作目录里，由 agent-worker 照常收取
  const dir = under ? path.join(under, 'outputs') : path.join(outputsRoot(), safeTaskSegment(taskId));
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  } catch {
    return '';
  }
}

/** 给智能体的一段话。只说有文件成品时怎么做，普通问答不受影响。 */
function deliveryHint(outputDir, { confined = false } = {}) {
  if (!outputDir) return '';
  return [
    '【Token Bank 成品交付】',
    '这次的调用方可能不在这台电脑前（手机、网页、其它设备或程序），本机路径他未必打得开。只有当这轮要交给他图片、视频、音频、PDF、文档、表格等文件成品时：',
    `- 把成品写进输出目录 ${outputDir}（环境变量 TB_OUTPUT_DIR），平台会自动交过去；`,
    ...(confined
      ? ['- 回复里用文件名指代成品，例如 cover.png，不要写本机路径。']
      : [
        '- 用户指定了保存位置就按用户说的放，平台同样会收取；',
        '- 回复里用文件名指代输出目录里的成品；放在别处的写出完整路径，不要只写文件夹。',
      ]),
    '普通问答、改项目代码不需要写文件。',
  ].join('\n');
}

function tempRoots() {
  const roots = new Set();
  for (const dir of [os.tmpdir(), '/tmp', '/private/tmp', '/var/tmp', '/private/var/folders']) {
    try { roots.add(fs.realpathSync(dir)); } catch { /* 这台机器没有 */ }
  }
  return [...roots];
}

function within(root, p) {
  if (!root || !p) return false;
  const rel = path.relative(root, p);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** 管理口 /api/fs 读得到的目录（与 shared/file-serve.js 一致） */
function readableRoots() {
  try {
    return require('../shared/file-serve').allowedRoots();
  } catch {
    return [os.homedir()];
  }
}

function expandHome(p) {
  if (p === '~' || p.startsWith('~/')) return path.join(os.homedir(), p.slice(1));
  return p;
}

function trimMention(raw) {
  return String(raw || '').replace(/[)\]】》」』，。、；：,.!?;:'"`]+$/u, '');
}

/**
 * 正文里提到的成品路径：绝对路径（含 ~/、C:\），以及能在工作目录里找到的相对路径或文件名。
 * searchDirs 是任务自己的目录：只写了文件名（「封面：图.png」）时在里面按名字找。
 * 只返回候选，存不存在、是不是本轮写的由调用方判断。
 */
function mentionedCandidates(text, baseDirs = [], searchDirs = []) {
  const raw = String(text || '').normalize('NFC');
  const ext = DELIVERABLE_EXT.join('|');
  const out = [];
  const absRe = new RegExp(
    String.raw`(?:^|[^\w./\\~])((?:\/|~\/|[A-Za-z]:[\\/])[^\s'"\x60<>|*?\u0000]+?\.(?:${ext}))(?![\w.])`,
    'gimu',
  );
  let m;
  while ((m = absRe.exec(raw))) out.push(expandHome(trimMention(m[1])));
  // 相对路径或单独的文件名：只在给定目录下找，不猜别处
  const piece = String.raw`[^\s'"\x60<>|*?\u0000/\\：:，。、；;！!？?（）()【】《》「」『』]{1,120}`;
  const relRe = new RegExp(String.raw`(?:^|[\s'"\x60(（：:，、「『【《])((?:${piece}[\\/])*${piece}\.(?:${ext}))(?![\w.])`, 'gimu');
  while ((m = relRe.exec(raw))) {
    const rel = trimMention(m[1]);
    if (!rel || rel.split(/[\\/]/).includes('..') || /^[A-Za-z]:/.test(rel)) continue;
    for (const dir of baseDirs) {
      if (dir) out.push(path.resolve(dir, rel));
    }
    if (!/[\\/]/.test(rel)) {
      for (const dir of searchDirs) out.push(...findByName(dir, rel));
    }
  }
  return out;
}

/** 在目录里按文件名找，最多四层、最多四个，跳过隐藏目录和 node_modules */
function findByName(root, name) {
  const hits = [];
  const want = String(name || '').normalize('NFC');
  walkFiles(root, (full, ent) => {
    if (hits.length < 4 && ent.name.normalize('NFC') === want) hits.push(full);
  });
  return hits;
}

/** 逐个访问目录下的普通文件（不跟符号链接，跳过隐藏目录和 node_modules） */
function walkFiles(dir, visit, depth = 0) {
  if (!dir || depth > 4) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, visit, depth + 1);
    else if (ent.isFile()) visit(full, ent);
  }
}

/**
 * 文件是否能交：普通文件、不是空的、不在隐藏目录和 node_modules 里。
 * ownDirs 是任务自己的目录（输出目录、出租那一单的工作目录和临时目录），trustedDirs 是可以本身就在隐藏目录里的位置；
 * 隐藏目录只看它们下面的部分。
 */
function inspect(candidate, { ownDirs = [], trustedDirs = [] }) {
  let st;
  try { st = fs.lstatSync(candidate); } catch { return null; }
  if (st.isSymbolicLink() || !st.isFile()) return null;
  if (st.size <= 0) return null;
  let real;
  try { real = fs.realpathSync(candidate); } catch { return null; }
  const own = ownDirs.filter((d) => within(d, real)).sort((a, b) => b.length - a.length)[0] || '';
  const base = own || trustedDirs.filter((d) => within(d, real)).sort((a, b) => b.length - a.length)[0] || '';
  const rest = base ? path.relative(base, real) : real;
  const segs = rest.split(/[\\/]/).filter(Boolean);
  if (segs.some((seg) => seg.startsWith('.') || seg === 'node_modules')) return null;
  return { real, size: st.size, mtimeMs: st.mtimeMs, name: path.basename(real), ownDir: own, tooBig: st.size > MAX_BYTES };
}

/** 输出目录里不重名的位置 */
function freeName(dir, name) {
  const ext = path.extname(name);
  const stem = path.basename(name, ext) || 'file';
  let candidate = path.join(dir, name);
  for (let n = 2; fs.existsSync(candidate); n += 1) candidate = path.join(dir, `${stem}-${n}${ext}`);
  return candidate;
}

/** 同一个文件的几种写法：/tmp 与 /private/tmp，/Users/名字 与 ~/ */
function pathAliases(real) {
  try {
    return require('./contribute-session').pathAliases(real);
  } catch {
    return [real];
  }
}

function replacePaths(text, pairs) {
  if (!pairs.length) return text;
  try {
    return require('./contribute-session').replaceExactPaths(text, pairs);
  } catch {
    let out = text;
    for (const [from, to] of pairs) out = out.split(from).join(to);
    return out;
  }
}

function mimeOf(name) {
  return OWN_DIR_MIME[path.extname(name).toLowerCase()] || FALLBACK_MIME;
}

/** 开工快照里一个文件的记号。contribute-session.snapshotWorkspace 也用它 */
function fileStamp(info) {
  return `${info.size}:${info.mtimeMs}`;
}

function kindOf(mime) {
  if (mime.startsWith('image/') && mime !== 'image/svg+xml') return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'file';
}

/**
 * 收取本轮成品。本机执行和出租接单同一套规则：
 *   - 任务自己的目录（输出目录；出租那一单的工作目录和临时目录）里本轮新增或改过的文件都交，
 *     输出目录里类型不限，其它自己的目录里只收成品和文字成品（OWN_DIR_MIME）；
 *   - 正文点名的文件：在自己的目录里的照收（哪怕是之前写的）；在别处的只收成品类型、只收本轮新写的；
 *   - 一轮最多 MAX_FILES 个、单个 MAX_BYTES，超出的记进 missing，不悄悄丢掉。
 * @param {object} p
 * @param {string} p.outputDir    prepareOutputDir 给的目录
 * @param {string} p.text         最终回复正文
 * @param {number} p.startedAt    开工时间（毫秒）
 * @param {string[]} [p.workDirs] 工作目录，用来找正文里的相对路径
 * @param {string[]} [p.ownDirs]  输出目录以外、也只属于这个任务的目录（出租那一单的工作目录、临时目录）
 * @param {Map} [p.before]        开工快照（真实路径 → fileStamp）。给了就按它判断哪些是本轮的，否则按修改时间
 * @param {boolean} [p.confine]   出租：自己的目录以外只收临时目录里刚写的成品，不碰这台机器上的其它文件
 * @param {boolean} [p.copy]      临时目录、管理口读不到的文件复制进输出目录（本机执行）；出租时不复制，直接读原文件
 * @returns {{ artifacts: object[], missing: object[], text: string }}
 *   artifacts: [{ name, mime, kind, size, path }]，path 是这台机器上的绝对路径；不复制时另带 localPath（正文里的写法）
 *   text: 正文，复制过的文件路径已换成输出目录里的新路径
 */
function harvestTaskOutputs({
  outputDir, text = '', startedAt = 0, workDirs = [], ownDirs = [], before = null, confine = false, copy = true,
} = {}) {
  const body = String(text || '');
  const realOf = (d) => { try { return fs.realpathSync(d); } catch { return ''; } };
  let outReal = outputDir ? (realOf(outputDir) || outputDir) : '';
  const owned = [...new Set([outReal, ...(ownDirs || []).map(realOf)].filter(Boolean))];
  if (!owned.length) return { artifacts: [], missing: [], text: body };
  const temps = tempRoots();
  const readable = readableRoots();
  const started = Number(startedAt) || 0;
  const snapshot = before instanceof Map ? before : null;

  const trusted = [path.join(os.homedir(), '.tokenbank'), ...(workDirs || [])]
    .filter(Boolean)
    .map((d) => realOf(d) || d);

  const picked = [];
  const seen = new Set();
  const replacements = [];

  // 本该交、却没交出去的：告诉调用方，不悄悄丢掉
  const missing = [];
  const miss = (name, reason) => {
    if (missing.length < MAX_FILES) missing.push({ name, reason });
  };
  const fresh = (info) => (snapshot
    ? snapshot.get(info.real) !== fileStamp(info)
    : !!started && info.mtimeMs + CLOCK_SLACK_MS >= started);

  const take = (candidate, { mentioned }) => {
    const info = inspect(candidate, { ownDirs: owned, trustedDirs: trusted });
    if (!info || seen.has(info.real)) return;
    if (mentioned && !info.ownDir) {
      // 正文点名的、自己目录外的：只收成品类型、只收本轮新写的；出租时还得在临时目录里
      if (!DELIVERABLE_MIME[path.extname(info.name).toLowerCase()]) return;
      if (!started || info.mtimeMs + CLOCK_SLACK_MS < started) return;
      if (confine && !temps.some((t) => within(t, info.real))) return;
    }
    seen.add(info.real);
    if (info.tooBig) { miss(info.name, `超过 ${MAX_BYTES / 1048576 / 1024}GB`); return; }
    if (picked.length >= MAX_FILES) { miss(info.name, `一轮最多交 ${MAX_FILES} 个文件`); return; }
    let finalPath = info.real;
    const unreachable = copy && !info.ownDir
      && (temps.some((t) => within(t, info.real)) || !readable.some((r) => r === info.real || within(r, info.real)));
    if (unreachable) {
      // 临时目录会被清掉，管理口也读不到：复制一份进输出目录
      try {
        fs.mkdirSync(outReal, { recursive: true, mode: 0o700 });
        const dest = freeName(outReal, info.name);
        fs.copyFileSync(info.real, dest, fs.constants.COPYFILE_FICLONE);
        finalPath = dest;
        seen.add(dest);
        for (const alias of pathAliases(info.real)) replacements.push([alias, dest]);
        if (candidate !== info.real) replacements.push([candidate, dest]);
      } catch (e) {
        miss(info.name, `复制失败：${e.code || e.message}`);
        return;
      }
    }
    const mime = mimeOf(info.name);
    picked.push({
      name: path.basename(finalPath), mime, kind: kindOf(mime), size: info.size, path: finalPath,
      // 不复制时正文里还是原来的写法，转发方按它把正文换成调用方打得开的地址
      ...(copy ? {} : { localPath: preferMentioned(info.real, body) }),
    });
  };

  // 正文点名的先收（复制时能对上原路径），再收自己目录里本轮新增、改过的
  const dirs = [...new Set([...(workDirs || []).filter(Boolean), outReal].filter(Boolean))];
  for (const c of mentionedCandidates(body, dirs, owned)) take(c, { mentioned: true });
  const produced = [];
  for (const root of owned) {
    walkFiles(root, (full) => {
      let st;
      try { st = fs.lstatSync(full); } catch { return; }
      const info = { real: realOf(full) || full, size: st.size, mtimeMs: st.mtimeMs };
      const inOutput = !!outReal && (info.real === outReal || within(outReal, info.real));
      // 输出目录是专门交东西的，类型不限；没有快照时它里面的都算（每个任务一个新目录）
      if (!inOutput && !OWN_DIR_MIME[path.extname(full).toLowerCase()]) return;
      if (snapshot || !inOutput) { if (!fresh(info)) return; }
      produced.push({ full, mtimeMs: st.mtimeMs });
    });
  }
  produced.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const f of produced) take(f.full, { mentioned: false });

  // 本机执行：什么都没交的空输出目录不留
  if (copy && !picked.length && outReal) {
    try { fs.rmdirSync(outReal); } catch { /* 不空或不存在 */ }
  }
  return { artifacts: picked, missing, text: replacePaths(body, replacements) };
}

/** 正文里出现的那种写法优先（/tmp 与 /private/tmp、~/），转发方才能把这句话换成调用方打得开的地址 */
function preferMentioned(real, text) {
  const raw = String(text || '');
  const hits = pathAliases(real).filter((p) => raw.includes(p));
  if (!hits.length) return real;
  hits.sort((a, b) => b.length - a.length);
  return hits[0];
}

/** 没交出去的成品，写在正文末尾一句话说明。没有就返回空串 */
function missingNote(missing) {
  if (!Array.isArray(missing) || !missing.length) return '';
  return `\n\n未能交付的文件：${missing.map((m) => `${m.name}（${m.reason}）`).join('、')}`;
}

/** 清掉过期的输出目录。顶层一次 readdir，开销很小，每次收取时顺手做。 */
function cleanupOutputs({ now = Date.now(), ttlMs = TTL_MS } = {}) {
  const root = outputsRoot();
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return 0; }
  let removed = 0;
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const dir = path.join(root, ent.name);
    try {
      if (fs.statSync(dir).mtimeMs >= now - ttlMs) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      removed += 1;
    } catch { /* 下次再清 */ }
  }
  return removed;
}

/** 本进程自己从别的设备拉下来、校验过的文件。只认对象本身（不是字段），对方发来的 path 冒充不了 */
const trustedLocal = new WeakSet();
function trustLocalArtifact(item) {
  if (item && typeof item === 'object' && item.path) trustedLocal.add(item);
  return item;
}

/**
 * 远端（雇佣的、社区的）带回来的成品：内容在 data URL 里的落成本机文件，清单里只留路径。
 * 只有中转地址的照旧用地址。对方给的 path 一律不认：那是对方机器上的路径。
 * @param {string} taskId
 * @param {object[]} raw 对方交回的成品
 * @param {(list: object[]) => object[]} normalizeRemote 校验只有地址的项（agent-executor 的 normalizeCommunityArtifacts）
 */
function persistRelayedArtifacts(taskId, raw, normalizeRemote) {
  if (!Array.isArray(raw) || !raw.length) return [];
  const out = [];
  const rest = [];
  let dir = '';
  for (const item of raw) {
    if (out.length >= MAX_FILES) break;
    if (!item || typeof item !== 'object') continue;
    if (trustedLocal.has(item)) {
      // 本机已经拉下来、校验过的（设备通道上的雇佣）：挪进这单的输出目录
      if (!dir) dir = prepareOutputDir(taskId);
      if (!dir) continue;
      try {
        const dest = freeName(dir, path.basename(item.path));
        try { fs.renameSync(item.path, dest); } catch { fs.copyFileSync(item.path, dest); }
        const mime = item.mime || mimeOf(dest);
        out.push({ name: path.basename(dest), mime, kind: kindOf(mime), size: item.size, path: dest });
      } catch { /* 文件没了就跳过 */ }
      continue;
    }
    const m = /^data:([^;,]*)?(?:;[^,]*)?;base64,(.*)$/s.exec(String(item.dataUrl || ''));
    if (!m) {
      rest.push(item);
      continue;
    }
    let buf;
    try { buf = Buffer.from(m[2], 'base64'); } catch { continue; }
    if (!buf.length || buf.length > MAX_BYTES) continue;
    if (!dir) dir = prepareOutputDir(taskId);
    if (!dir) { rest.push(item); continue; }
    const name = String(item.name || 'file').replace(/\\/g, '/').split('/').pop().replace(/^\.+/, '').slice(0, 120) || 'file';
    try {
      const dest = freeName(dir, name);
      fs.writeFileSync(dest, buf, { mode: 0o600 });
      const mime = String(m[1] || item.mime || '').split(';')[0].trim() || mimeOf(name);
      const url = String(item.url || '');
      out.push({ name: path.basename(dest), mime, kind: kindOf(mime), size: buf.length, path: dest, ...(url ? { url } : {}) });
    } catch {
      rest.push(item);
    }
  }
  const remote = typeof normalizeRemote === 'function' ? normalizeRemote(rest) : [];
  return [...out, ...remote].slice(0, MAX_FILES);
}

/**
 * 给不在这台电脑上的接口调用方：成品换成公网下载地址，正文里的本机路径换成地址。
 * 没登录或换不了的项只留 path（本机仍能用），不阻断结果。
 * @returns {Promise<{ artifacts: object[], text: string }>}
 */
async function publishForRelay(artifacts, text, { link, log } = {}) {
  const linkFile = link || ((f) => require('./cloud-files').linkFile(f));
  const out = [];
  const pairs = [];
  for (const a of artifacts || []) {
    if (!a?.path || a.url) { out.push(a); continue; }
    try {
      const got = await linkFile({ name: a.name, mime: a.mime, path: a.path });
      if (got?.url) {
        out.push({ ...a, url: got.url });
        for (const alias of pathAliases(a.path)) pairs.push([alias, got.url]);
        continue;
      }
    } catch (e) {
      log?.(`[outputs] ${a.name} 换下载地址失败：${e.message}`);
    }
    out.push(a);
  }
  return { artifacts: out, text: replacePaths(String(text || ''), pairs) };
}

module.exports = {
  prepareOutputDir,
  persistRelayedArtifacts,
  trustLocalArtifact,
  publishForRelay,
  deliveryHint,
  harvestTaskOutputs,
  missingNote,
  mentionedCandidates,
  cleanupOutputs,
  outputsRoot,
  kindOf,
  mimeOf,
  fileStamp,
  OWN_DIR_MIME,
  MAX_FILES,
  MAX_BYTES,
};
