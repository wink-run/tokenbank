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
  resolveSessionDirKey,
  collectWorkspaceArtifacts,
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
  assert.equal(mp4.kind, 'file');
  assert.ok(mp4.dataUrl.startsWith('data:video/mp4;base64,'));
  assert.equal(mp4.localPath, fs.realpathSync(video));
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
