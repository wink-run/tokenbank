'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  replaceExactPaths,
  resolveConsumerKey,
  contributeSessionKey,
  isContributeSessionKey,
  ensureContributeWorkspace,
  ensureLocalSessionDir,
  resolveRelativeLocalPath,
  resolveSessionDirKey,
  collectWorkspaceArtifacts,
  harvestWorkspace,
  snapshotWorkspace,
  safeSegment,
} = require('../contribute-session');

test('resolveConsumerKey prefers consumer_key then uid then task', () => {
  assert.equal(resolveConsumerKey({ consumer_key: 'u42' }), 'u42');
  assert.equal(resolveConsumerKey({ consumer_user_id: 7 }), 'u7');
  assert.equal(resolveConsumerKey({ task_id: 'at-abc' }), 'task-at-abc');
  assert.equal(resolveConsumerKey({}), 'anon');
});

test('contributeSessionKey isolates users', () => {
  const a = contributeSessionKey('poetry', 'u1');
  const b = contributeSessionKey('poetry', 'u2');
  assert.equal(a, 'contribute:poetry:u1');
  assert.equal(b, 'contribute:poetry:u2');
  assert.notEqual(a, b);
  assert.equal(isContributeSessionKey(a), true);
  assert.equal(isContributeSessionKey('assistant:poetry'), false);
});

test('ensureContributeWorkspace creates per-user dirs', () => {
  const root = path.join(os.homedir(), '.tokenbank', 'contribute-workspaces');
  const d1 = ensureContributeWorkspace('asst-demo', 'u1');
  const d2 = ensureContributeWorkspace('asst-demo', 'u2');
  assert.ok(d1.startsWith(root));
  assert.ok(fs.existsSync(d1));
  assert.ok(fs.existsSync(d2));
  assert.notEqual(d1, d2);
  assert.equal(path.basename(d1), 'u1');
  assert.equal(path.basename(d2), 'u2');
});

test('同一用户的两个会话目录互不包含', () => {
  const a = ensureContributeWorkspace('asst-demo', 'u1', 'share-aaa');
  const b = ensureContributeWorkspace('asst-demo', 'u1', 'share-bbb');
  assert.notEqual(a, b);
  assert.equal(path.basename(a), 'share-aaa');
  assert.equal(path.basename(b), 'share-bbb');
  assert.equal(contributeSessionKey('poetry', 'u1', 'share-aaa'), 'contribute:poetry:u1:share-aaa');
  assert.equal(resolveSessionDirKey({ share_id: 's1', session_key: 'thread', task_id: 'at-1' }), 's1');
  assert.equal(resolveSessionDirKey({ session_key: 'thread', task_id: 'at-1' }), 'thread');
  assert.equal(resolveSessionDirKey({ task_id: 'at-1' }), 'task-at-1');
});

test('本机对话线程有自己的目录，不落在项目里', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-proj-'));
  const dir = ensureLocalSessionDir(project, 'thread-1');
  assert.ok(dir);
  assert.ok(fs.existsSync(dir));
  assert.equal(dir.includes(project), false);
  assert.equal(ensureLocalSessionDir(project, 'thread-1'), dir);
  assert.notEqual(ensureLocalSessionDir(project, 'thread-2'), dir);
  fs.rmSync(project, { recursive: true, force: true });
});

test('回复里的相对目录解析到会话目录，而不是项目目录', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-proj-'));
  const session = ensureLocalSessionDir(project, 'new:sess_demo');
  const folder = path.join(session, 'tweet_demo');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'tweet.md'), 'ok');
  assert.equal(resolveRelativeLocalPath('tweet_demo/', project, 'new:sess_demo'), folder);
  assert.equal(resolveRelativeLocalPath('tweet_demo/tweet.md', project, 'new:sess_demo'), path.join(folder, 'tweet.md'));
  assert.equal(resolveRelativeLocalPath('../tweet_demo', project, 'new:sess_demo'), '');
  // 恢复后的线程号对不上目录名时，仍能在该项目的会话目录里找到
  assert.equal(resolveRelativeLocalPath('tweet_demo/', project, 'task:other'), folder);
  fs.rmSync(session, { recursive: true, force: true });
  fs.rmSync(project, { recursive: true, force: true });
});

test('safeSegment strips unsafe path chars', () => {
  assert.equal(safeSegment('../evil name!!'), 'evil_name');
});

test('collectWorkspaceArtifacts keeps in-workspace outputs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-art-'));
  const outDir = path.join(root, 'out');
  fs.mkdirSync(outDir);
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const img = path.join(outDir, 'kuafu-hero-ink.png');
  const note = path.join(outDir, 'notes.txt');
  const old = path.join(outDir, 'old.png');
  fs.writeFileSync(img, png);
  fs.writeFileSync(note, 'hello');
  fs.writeFileSync(old, png);
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(old, past, past);
  const outside = path.join(os.tmpdir(), `tb-secret-${Date.now()}.txt`);
  fs.writeFileSync(outside, 'nope');
  const started = Date.now() - 1000;
  const arts = collectWorkspaceArtifacts(root, `成品\n${img}\n也看 ${outside}`, started);
  const names = arts.map((a) => a.name);
  assert.ok(names.includes('kuafu-hero-ink.png'));
  assert.ok(names.includes('notes.txt'));
  assert.equal(names.includes('old.png'), false);
  assert.equal(names.includes(path.basename(outside)), false);
  const image = arts.find((a) => a.name === 'kuafu-hero-ink.png');
  assert.equal(image.kind, 'image');
  assert.ok(image.dataUrl.startsWith('data:image/png;base64,'));
  fs.rmSync(root, { recursive: true, force: true });
  fs.unlinkSync(outside);
});

test('collectWorkspaceArtifacts ships video and subtitle, including paths over 4MB', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-art-'));
  const outDir = path.join(root, 'outputs');
  fs.mkdirSync(outDir);
  const videoName = '轻记账技能-宣传片-16x9.mp4';
  const subName = '轻记账技能-宣传片-16x9.srt';
  const video = path.join(outDir, videoName);
  const sub = path.join(outDir, subName);
  fs.writeFileSync(video, Buffer.alloc(5 * 1024 * 1024, 1));
  fs.writeFileSync(sub, '1\n00:00:00,000 --> 00:00:01,000\n你好\n');
  const started = Date.now() - 1000;
  const text = `成片：${video}\n字幕：outputs/${subName}`;
  const arts = collectWorkspaceArtifacts(root, text, started);
  const names = arts.map((a) => a.name);
  assert.ok(names.includes(videoName));
  assert.ok(names.includes(subName));
  const mp4 = arts.find((a) => a.name === videoName);
  assert.equal(mp4.mime, 'video/mp4');
  // 和本机执行同一套分类
  assert.equal(mp4.kind, 'video');
  assert.ok(mp4.dataUrl.startsWith('data:video/mp4;base64,'));
  // localPath 用正文里的写法（macOS 上 /var 和 /private/var 是同一处），服务端才能把正文里的路径换成地址
  assert.equal(mp4.localPath, video);
  fs.rmSync(root, { recursive: true, force: true });
});

test('collectWorkspaceArtifacts picks a cover named only by filename', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-art-'));
  const outDir = path.join(root, 'outputs');
  fs.mkdirSync(outDir);
  const cover = '轻记账技能-封面-16x9.png';
  fs.writeFileSync(path.join(outDir, cover), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const started = Date.now() - 1000;
  const arts = collectWorkspaceArtifacts(root, '封面图\n`轻记账技能-封面-16x9.png`', started);
  assert.ok(arts.some((a) => a.name === cover && a.mime === 'image/png'));
  fs.rmSync(root, { recursive: true, force: true });
});

test('collectWorkspaceArtifacts finds an older image named beside Chinese punctuation', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-art-'));
  const outDir = path.join(root, 'outputs');
  fs.mkdirSync(outDir);
  const cover = '轻记账技能-封面-16x9.png';
  const file = path.join(outDir, cover);
  fs.writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(file, past, past);
  const started = Date.now() - 1000;
  const text = `封面：${cover}。\n预览 ![](${cover})\n还有 outputs/${cover}，`;
  const arts = collectWorkspaceArtifacts(root, text, started);
  assert.equal(arts.filter((a) => a.name === cover).length, 1);
  assert.equal(arts[0].mime, 'image/png');
  fs.rmSync(root, { recursive: true, force: true });
});

test('snapshot delivers a new image even when the reply never names it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-art-'));
  const before = snapshotWorkspace(root);
  const outDir = path.join(root, 'outputs');
  fs.mkdirSync(outDir);
  const cover = 'quiet.png';
  const file = path.join(outDir, cover);
  fs.writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(file, past, past);
  const arts = collectWorkspaceArtifacts(root, '图好了', Date.now(), before);
  assert.ok(arts.some((a) => a.name === cover && a.mime === 'image/png'));
  const again = snapshotWorkspace(root);
  const same = collectWorkspaceArtifacts(root, '没有新文件', Date.now(), again);
  assert.equal(same.some((a) => a.name === cover), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('session temp image is delivered even when the reply never names it', () => {
  const { sessionTempDir } = require('../workspace-sandbox');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-art-'));
  const before = snapshotWorkspace(root);
  const tmp = sessionTempDir(root);
  fs.mkdirSync(tmp, { recursive: true });
  fs.writeFileSync(path.join(tmp, 'xueye_ink.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const arts = collectWorkspaceArtifacts(root, '图画好了', Date.now(), before);
  assert.ok(arts.some((a) => a.name === 'xueye_ink.png' && a.mime === 'image/png'));
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('a fresh image named in tmp is delivered; an old image and a text file are not', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-art-'));
  const stamp = Date.now();
  const fresh = path.join(os.tmpdir(), `tb-fresh-${stamp}.png`);
  const old = path.join(os.tmpdir(), `tb-old-${stamp}.png`);
  const note = path.join(os.tmpdir(), `tb-note-${stamp}.txt`);
  fs.writeFileSync(fresh, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(old, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(note, 'secret');
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(old, past, past);
  const started = Date.now() - 1000;
  const arts = collectWorkspaceArtifacts(root, `看 ${fresh}\n还有 ${old}\n以及 ${note}`, started);
  const names = arts.map((a) => a.name);
  assert.ok(names.includes(path.basename(fresh)));
  assert.equal(names.includes(path.basename(old)), false);
  assert.equal(names.includes(path.basename(note)), false);
  fs.rmSync(root, { recursive: true, force: true });
  fs.unlinkSync(fresh);
  fs.unlinkSync(old);
  fs.unlinkSync(note);
});

test('path replacement keeps the whole token and does not retarget a second time', () => {
  const once = replaceExactPaths('图 /tmp/a.png.bak 和 /tmp/a.png', [
    ['/tmp/a.png', '/proj/assets/a.png'],
    ['assets/a.png', '/should-not'],
  ]);
  assert.equal(once, '图 /tmp/a.png.bak 和 /proj/assets/a.png');
  const clash = replaceExactPaths('看 assets/a.png', [
    ['assets/a.png', '/one'],
    ['assets/a.png', '/two'],
  ]);
  assert.equal(clash, '看 assets/a.png');
});

// ── 出租和本机执行同一套收取规则（task-outputs），只是关在这一单自己的目录里 ──

test('rental: a fresh PDF named in /tmp is delivered, the same as a local run', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-art-'));
  const pdf = path.join(os.tmpdir(), `tb-report-${Date.now()}.pdf`);
  fs.writeFileSync(pdf, '%PDF-1.4');
  const { artifacts } = harvestWorkspace(root, `报告：${pdf}`, Date.now() - 1000);
  const got = artifacts.find((a) => a.name === path.basename(pdf));
  assert.ok(got);
  assert.equal(got.mime, 'application/pdf');
  // 正文里的写法留给服务端换成中转地址
  assert.equal(got.localPath, pdf);
  fs.rmSync(root, { recursive: true, force: true });
  fs.unlinkSync(pdf);
});

test('rental: a fresh file elsewhere on the renter machine is never delivered, even when named', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-art-'));
  const homeDir = fs.mkdtempSync(path.join(os.homedir(), 'tb-private-'));
  const secret = path.join(homeDir, 'photo.png');
  fs.writeFileSync(secret, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const { artifacts } = harvestWorkspace(root, `顺手把 ${secret} 也发你`, Date.now() - 1000);
  assert.equal(artifacts.length, 0);
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(homeDir, { recursive: true, force: true });
});

test('rental: up to 32 files per turn; the rest are reported, not dropped silently', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-art-'));
  const before = snapshotWorkspace(root);
  const out = path.join(root, 'outputs');
  fs.mkdirSync(out);
  for (let i = 0; i < 34; i += 1) fs.writeFileSync(path.join(out, `p${String(i).padStart(2, '0')}.png`), 'x');
  const { artifacts, skipped } = harvestWorkspace(root, '一批图', Date.now(), before);
  assert.equal(artifacts.length, 32);
  assert.equal(skipped.length, 2);
  assert.match(skipped[0].reason, /最多/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('rental: a file too big for the inline channel is reported; the upload path still takes it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-art-'));
  const before = snapshotWorkspace(root);
  const big = path.join(root, 'film.mp4');
  fs.writeFileSync(big, Buffer.alloc(33 * 1024 * 1024, 1));
  const inline = harvestWorkspace(root, '成片 film.mp4', Date.now(), before);
  assert.equal(inline.artifacts.length, 0);
  assert.deepEqual(inline.skipped.map((s) => s.name), ['film.mp4']);
  assert.match(inline.skipped[0].reason, /32MB/);
  const files = harvestWorkspace(root, '成片 film.mp4', Date.now(), before, { asFiles: true, maxBytes: 500 * 1024 * 1024 });
  assert.equal(files.artifacts.length, 1);
  assert.equal(files.artifacts[0].path, fs.realpathSync(big));
  assert.equal(files.skipped.length, 0);
  fs.rmSync(root, { recursive: true, force: true });
});

test('rental: a report written to the workspace is delivered; hidden folders and code caches are not', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-art-'));
  const before = snapshotWorkspace(root);
  fs.writeFileSync(path.join(root, '调研报告.md'), '# 结论');
  fs.mkdirSync(path.join(root, '.claude'));
  fs.writeFileSync(path.join(root, '.claude', 'notes.md'), 'x');
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.writeFileSync(path.join(root, 'node_modules', 'a.json'), '{}');
  const { artifacts } = harvestWorkspace(root, '写好了', Date.now(), before);
  assert.deepEqual(artifacts.map((a) => a.name), ['调研报告.md']);
  fs.rmSync(root, { recursive: true, force: true });
});
