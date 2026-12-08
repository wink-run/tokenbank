'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 输出目录在家目录下：换成临时家目录，不碰真实的 ~/.tokenbank
const realTmp = fs.realpathSync(os.tmpdir());
const HOME = fs.mkdtempSync(path.join(realTmp, 'tb-home-'));
// 家目录本身在临时目录里，测试「临时目录要复制」时用另一个临时目录
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;

const outputs = require('../task-outputs');

function tmpWork() {
  return fs.mkdtempSync(path.join(realTmp, 'tb-paint-'));
}

test('output dir lives under ~/.tokenbank/outputs and hint names it', () => {
  const dir = outputs.prepareOutputDir('task-1');
  assert.equal(dir, path.join(HOME, '.tokenbank', 'outputs', 'task-1'));
  assert.ok(fs.statSync(dir).isDirectory());
  const hint = outputs.deliveryHint(dir);
  assert.match(hint, /TB_OUTPUT_DIR/);
  assert.ok(hint.includes(dir));
  assert.equal(outputs.deliveryHint(''), '');
});

test('file the reply names in /tmp is copied into the output dir and the path is swapped', () => {
  const started = Date.now();
  const work = tmpWork();
  const png = path.join(work, 'painting.png');
  fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  const dir = outputs.prepareOutputDir('task-tmp');
  const text = `图：\`${png}\`（2.0 MB）\n脚本：${path.join(work, 'painting.js')}`;
  const { artifacts, text: out } = outputs.harvestTaskOutputs({ outputDir: dir, text, startedAt: started });
  assert.equal(artifacts.length, 1);
  const art = artifacts[0];
  assert.equal(art.name, 'painting.png');
  assert.equal(art.kind, 'image');
  assert.equal(art.mime, 'image/png');
  assert.equal(path.dirname(art.path), fs.realpathSync(dir));
  assert.ok(fs.existsSync(art.path));
  assert.ok(out.includes(art.path), out);
  assert.ok(!out.includes(png), out);
  // 源码不算成品，路径原样留着
  assert.ok(out.includes('painting.js'));
});

test('files the agent wrote into the output dir are delivered even if not named', () => {
  const dir = outputs.prepareOutputDir('task-outdir');
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'report.pdf'), 'pdf');
  fs.writeFileSync(path.join(dir, 'sub', 'data.parquet'), 'x');
  fs.writeFileSync(path.join(dir, '.hidden.png'), 'x');
  const { artifacts, text } = outputs.harvestTaskOutputs({ outputDir: dir, text: '好了', startedAt: Date.now() });
  const names = artifacts.map((a) => a.name).sort();
  assert.deepEqual(names, ['data.parquet', 'report.pdf']);
  assert.equal(artifacts.find((a) => a.name === 'data.parquet').mime, 'application/octet-stream');
  assert.equal(text, '好了');
});

test('old files the reply mentions are not delivered', () => {
  const work = tmpWork();
  const old = path.join(work, 'old.png');
  fs.writeFileSync(old, 'x');
  const past = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(old, past, past);
  const dir = outputs.prepareOutputDir('task-old');
  const { artifacts, text } = outputs.harvestTaskOutputs({ outputDir: dir, text: `参考 ${old}`, startedAt: Date.now() });
  assert.equal(artifacts.length, 0);
  assert.equal(text, `参考 ${old}`);
  // 什么都没交的空目录删掉
  assert.ok(!fs.existsSync(dir));
});

test('file saved where the user asked (desktop) is delivered', () => {
  const started = Date.now();
  const desk = path.join(HOME, 'Desktop');
  fs.mkdirSync(desk, { recursive: true });
  const f = path.join(desk, '海报.png');
  fs.writeFileSync(f, 'x');
  const dir = outputs.prepareOutputDir('task-home');
  const { artifacts, text } = outputs.harvestTaskOutputs({ outputDir: dir, text: `已保存到 ${f}。`, startedAt: started });
  // 家目录在本测试里位于临时目录之下，会被当成临时文件复制；只检查能交出去、正文换成了可读路径
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0].name, '海报.png');
  assert.ok(text.includes(artifacts[0].path));
});

test('relative names resolve against the working dir', () => {
  const started = Date.now();
  const work = path.join(HOME, 'proj');
  fs.mkdirSync(path.join(work, 'out'), { recursive: true });
  fs.writeFileSync(path.join(work, 'out', 'cover.webp'), 'x');
  const dir = outputs.prepareOutputDir('task-rel');
  const { artifacts } = outputs.harvestTaskOutputs({
    outputDir: dir, text: '封面：out/cover.webp，另见 missing.png', startedAt: started, workDirs: [work],
  });
  assert.deepEqual(artifacts.map((a) => a.name), ['cover.webp']);
});

test('files in the default workspace under ~/.tokenbank are delivered', () => {
  const started = Date.now();
  const work = path.join(HOME, '.tokenbank', 'mesh-workspaces', 'default');
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, 'clip.mp4'), 'x');
  const dir = outputs.prepareOutputDir('task-default-ws');
  const { artifacts } = outputs.harvestTaskOutputs({
    outputDir: dir, text: '成片 clip.mp4', startedAt: started, workDirs: [work],
  });
  assert.deepEqual(artifacts.map((a) => [a.name, a.kind]), [['clip.mp4', 'video']]);
});

test('hidden directories and node_modules are never harvested from mentions', () => {
  const started = Date.now();
  const work = path.join(HOME, 'proj2');
  fs.mkdirSync(path.join(work, '.secret'), { recursive: true });
  fs.writeFileSync(path.join(work, '.secret', 'a.png'), 'x');
  const dir = outputs.prepareOutputDir('task-hidden');
  const { artifacts } = outputs.harvestTaskOutputs({
    outputDir: dir, text: `${path.join(work, '.secret', 'a.png')}`, startedAt: started,
  });
  assert.equal(artifacts.length, 0);
});

test('mentionedCandidates finds absolute, tilde and windows paths', () => {
  const list = outputs.mentionedCandidates('a /tmp/x/y.mp4, b ~/Pictures/z.jpg。c C:\\out\\v.pdf', []);
  assert.ok(list.includes('/tmp/x/y.mp4'));
  assert.ok(list.includes(path.join(HOME, 'Pictures/z.jpg')));
  assert.ok(list.includes('C:\\out\\v.pdf'));
});

test('cleanupOutputs removes expired task dirs only', () => {
  const keep = outputs.prepareOutputDir('fresh');
  const drop = outputs.prepareOutputDir('stale');
  const past = new Date(Date.now() - 40 * 24 * 3600 * 1000);
  fs.utimesSync(drop, past, past);
  outputs.cleanupOutputs();
  assert.ok(fs.existsSync(keep));
  assert.ok(!fs.existsSync(drop));
});

test('rental output dir sits inside the sandboxed working dir and the hint asks for file names', () => {
  const work = path.join(HOME, 'rent-ws');
  fs.mkdirSync(work, { recursive: true });
  const dir = outputs.prepareOutputDir('rent-1', { under: work });
  assert.equal(dir, path.join(work, 'outputs'));
  const hint = outputs.deliveryHint(dir, { confined: true });
  assert.match(hint, /用文件名指代成品/);
  assert.doesNotMatch(hint, /完整路径/);
});

test('relayed data URL artifacts are written to disk; url-only items go through the remote check', () => {
  const png = `data:image/png;base64,${Buffer.from('png-bytes').toString('base64')}`;
  const seen = [];
  const list = outputs.persistRelayedArtifacts('hire-1', [
    { name: '../../evil/封面.png', dataUrl: png, path: '/etc/passwd' },
    { name: 'clip.mp4', url: '/media/agent/at-1/clip.mp4' },
  ], (rest) => { seen.push(...rest); return rest.map((r) => ({ name: r.name, url: r.url, kind: 'file', mime: 'video/mp4' })); });
  assert.equal(list.length, 2);
  const img = list[0];
  assert.equal(img.name, '封面.png');
  assert.equal(img.kind, 'image');
  assert.equal(path.dirname(img.path), path.join(HOME, '.tokenbank', 'outputs', 'hire-1'));
  assert.equal(fs.readFileSync(img.path, 'utf8'), 'png-bytes');
  assert.ok(!('dataUrl' in img));
  assert.deepEqual(seen.map((s) => s.name), ['clip.mp4']);
  assert.equal(list[1].url, '/media/agent/at-1/clip.mp4');
});

test('relay delivery swaps local paths for download links and keeps going when a link fails', async () => {
  const dir = outputs.prepareOutputDir('relay-1');
  const a = path.join(dir, 'a.png');
  const b = path.join(dir, 'b.pdf');
  fs.writeFileSync(a, 'a');
  fs.writeFileSync(b, 'b');
  const arts = [
    { name: 'a.png', mime: 'image/png', kind: 'image', size: 1, path: a },
    { name: 'b.pdf', mime: 'application/pdf', kind: 'file', size: 1, path: b },
  ];
  const lines = [];
  const { artifacts, text } = await outputs.publishForRelay(arts, `图 ${a}\n文档 ${b}`, {
    link: async (f) => {
      if (f.name === 'b.pdf') throw new Error('boom');
      return { url: `https://cdn.example/${f.name}` };
    },
    log: (l) => lines.push(l),
  });
  assert.equal(artifacts[0].url, 'https://cdn.example/a.png');
  assert.equal(artifacts[1].url, undefined);
  assert.equal(artifacts[1].path, b);
  assert.ok(text.includes('https://cdn.example/a.png'));
  assert.ok(!text.includes(a));
  assert.ok(text.includes(b));
  assert.equal(lines.length, 1);
});

test('files over the per-turn limit are reported, not silently dropped', () => {
  const dir = outputs.prepareOutputDir('task-many');
  for (let i = 0; i < outputs.MAX_FILES + 2; i += 1) fs.writeFileSync(path.join(dir, `p${String(i).padStart(2, '0')}.png`), 'x');
  const { artifacts, missing } = outputs.harvestTaskOutputs({ outputDir: dir, text: '', startedAt: Date.now() });
  assert.equal(artifacts.length, outputs.MAX_FILES);
  assert.equal(missing.length, 2);
  assert.match(missing[0].reason, /最多/);
  const note = outputs.missingNote(missing);
  assert.match(note, /未能交付的文件/);
  assert.equal(outputs.missingNote([]), '');
});
