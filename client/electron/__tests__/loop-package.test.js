'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pack = require('../loop-package');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tb-loop-pack-'));
}

test('parseLoopMarkdown 读取当前生成的 LOOP.md 字段', () => {
  const parsed = pack.parseLoopMarkdown(`---
name: "写入新闻"
revision: 1
trigger: "手动启动"
---

## Goal
- 业务目标　每天入库20条
- 技术目标　支持10个用户的任务

## 过程说明
执行入口  claude-code

定时抓取信源，加工，过滤，写入到pings 新闻库

## Eval
- 自动　支持10个用户的任务
- 人工　每天入库20条
`);
  assert.equal(parsed.name, '写入新闻');
  assert.equal(parsed.target, 'claude-code');
  assert.deepEqual(parsed.trigger, { kind: 'manual' });
  assert.equal(parsed.objective.business, '每天入库20条');
  assert.equal(parsed.goal, '每天入库20条\n支持10个用户的任务');
  assert.equal(parsed.eval, '支持10个用户的任务\n每天入库20条');
  assert.equal(parsed.prompt, '定时抓取信源，加工，过滤，写入到pings 新闻库');
});

test('parseLoopMarkdown 读取自然语言 Goal 和 Eval', () => {
  const parsed = pack.parseLoopMarkdown(`---
name: "写入新闻"
trigger: "手动启动"
target: "claude-code"
---

## Goal
每天入库 20 条有出处的新闻，并支持 10 个用户同时使用。

## 过程说明
执行入口  claude-code

定时抓取信源，加工，过滤，写入到pings 新闻库

## Eval
抽查入库记录均有原始出处，重复 URL 为 0。
`);
  assert.equal(parsed.goal, '每天入库 20 条有出处的新闻，并支持 10 个用户同时使用。');
  assert.equal(parsed.eval, '抽查入库记录均有原始出处，重复 URL 为 0。');
  assert.equal(parsed.objective.business, parsed.goal);
  assert.equal(parsed.objective.eval, parsed.eval);
});

test('canonicalMarkdown 用自然语言写 Goal 和 Eval', () => {
  const md = pack.canonicalMarkdown({
    name: '写入新闻', target: 'claude-code', prompt: '抓取并入库', trigger: { kind: 'manual' },
  }, { business: '每天入库20条', technical: '重复入库 0 条' });
  assert.match(md, /## Goal\n每天入库20条\n重复入库 0 条/);
  assert.match(md, /## Eval\n重复入库 0 条\n每天入库20条/);
  assert.doesNotMatch(md, /业务目标|技术目标|自动|人工/);
  assert.doesNotMatch(pack.canonicalMarkdown({
    name: '写入新闻', target: 'claude-code', prompt: '抓取并入库', trigger: { kind: 'manual' },
    skills: ['pings-news-ingest'],
  }, { business: '每天入库20条', technical: '重复入库 0 条' }), /skills:|pings-news-ingest/);
});

test('readPackage 列出 LOOP.md 与 scripts 配套文件', () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(path.join(dir, 'LOOP.md'), pack.canonicalMarkdown({
      name: '写入新闻', target: 'claude-code', prompt: '抓取并入库', trigger: { kind: 'manual' },
    }, { business: '每天入库20条', technical: '重复入库 0 条' }));
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.writeFileSync(path.join(dir, 'scripts', 'dedupe.py'), 'print(1)\n');
    const item = pack.readPackage(dir);
    assert.equal(item.name, '写入新闻');
    assert.equal(item.target, 'claude-code');
    assert.ok(item.files.includes('LOOP.md'));
    assert.ok(item.files.includes('scripts/dedupe.py'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildPackageZip 导出 LOOP.md 和 scripts 配套文件', () => {
  const dir = tempDir();
  const zipPath = path.join(tempDir(), 'news.zip');
  try {
    fs.writeFileSync(path.join(dir, 'LOOP.md'), pack.canonicalMarkdown({
      name: '写入新闻', target: 'claude-code', prompt: '抓取并入库', trigger: { kind: 'manual' },
    }, { business: '每天入库20条', technical: '重复入库 0 条' }));
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.writeFileSync(path.join(dir, 'scripts', 'dedupe.py'), 'print(1)\n');
    const buf = pack.buildPackageZip({
      name: '写入新闻', markdown: '# current\n', dir,
    });
    fs.writeFileSync(zipPath, buf);
    const zip = new (require('adm-zip'))(zipPath);
    const names = zip.getEntries().map(entry => entry.entryName).sort();
    assert.deepEqual(names, ['写入新闻/LOOP.md', '写入新闻/scripts/dedupe.py']);
    assert.equal(zip.readAsText('写入新闻/LOOP.md'), '# current\n');
    assert.equal(zip.readAsText('写入新闻/scripts/dedupe.py'), 'print(1)\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(path.dirname(zipPath), { recursive: true, force: true });
  }
});

test('readPackage 读取头部技能并发现包内 skills 目录', () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(path.join(dir, 'LOOP.md'), `---
name: "新闻入库"
trigger: "手动启动"
target: "claude-code"
skills:
  - pings-news-ingest
---

## Goal
每天入库

## 过程说明
执行入口  claude-code

按技能原子能力执行

## Eval
有入库条数
`);
    fs.mkdirSync(path.join(dir, 'skills', 'pings-news-ingest'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'skills', 'pings-news-ingest', 'SKILL.md'), '---\nname: pings-news-ingest\n---\n');
    const item = pack.readPackage(dir);
    assert.deepEqual(item.skills, ['pings-news-ingest']);
    assert.match(pack.skillInstruction(item.skills, dir), /pings-news-ingest/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('scanPackages 能发现两层目录下的 LOOP.md', () => {
  const root = tempDir();
  try {
    const hit = path.join(root, 'loops', 'news-ingest');
    fs.mkdirSync(hit, { recursive: true });
    fs.writeFileSync(path.join(hit, 'LOOP.md'), pack.canonicalMarkdown({
      name: '新闻入库', target: 'claude-code', prompt: '按技能入库', trigger: { kind: 'manual' },
    }, { business: '每天入库20条', technical: '重复入库 0 条' }));
    fs.mkdirSync(path.join(hit, 'skills', 'pings-news-ingest'), { recursive: true });
    fs.writeFileSync(path.join(hit, 'skills', 'pings-news-ingest', 'SKILL.md'), '---\nname: pings-news-ingest\n---\n');
    const found = pack.scanPackages({ roots: [root] }).filter(item => item.dir === hit);
    assert.equal(found.length, 1);
    assert.deepEqual(found[0].skills, ['pings-news-ingest']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scanPackages 发现根目录下一层的 LOOP.md，忽略没有入口的目录', () => {
  const root = tempDir();
  try {
    const hit = path.join(root, 'news-loop');
    const miss = path.join(root, 'notes');
    fs.mkdirSync(hit);
    fs.mkdirSync(miss);
    fs.writeFileSync(path.join(hit, 'LOOP.md'), pack.canonicalMarkdown({
      name: '写入新闻', target: 'claude-code', prompt: '抓取并入库', trigger: { kind: 'interval', minutes: 60 },
    }, { business: '每天入库20条', technical: '重复入库 0 条' }));
    fs.writeFileSync(path.join(miss, 'README.md'), 'no loop\n');
    const found = pack.scanPackages({ roots: [root] }).filter(item => item.dir === hit);
    assert.equal(found.length, 1);
    assert.equal(found[0].dir, hit);
    assert.equal(found[0].trigger.kind, 'interval');
    assert.equal(found[0].trigger.minutes, 60);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readPackage 不列出密钥文件，也不把子 Loop 包算进当前包', () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(path.join(dir, 'LOOP.md'), pack.canonicalMarkdown({
      name: '写入新闻', target: 'claude-code', prompt: '抓取并入库', trigger: { kind: 'manual' },
    }, { business: '每天入库20条', technical: '重复入库 0 条' }));
    fs.writeFileSync(path.join(dir, 'config.py'), 'SECRET=1\n');
    fs.writeFileSync(path.join(dir, '.env'), 'TOKEN=1\n');
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.writeFileSync(path.join(dir, 'scripts', 'dedupe.py'), 'print(1)\n');
    const nested = path.join(dir, 'loops', 'news-ingest');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, 'LOOP.md'), pack.canonicalMarkdown({
      name: '新闻入库', target: 'claude-code', prompt: '按技能入库', trigger: { kind: 'manual' },
    }, { business: '每天入库20条', technical: '重复入库 0 条' }));
    fs.writeFileSync(path.join(nested, 'note.md'), 'nested\n');
    const item = pack.readPackage(dir);
    assert.ok(item.files.includes('LOOP.md'));
    assert.ok(item.files.includes('scripts/dedupe.py'));
    assert.equal(item.files.includes('config.py'), false);
    assert.equal(item.files.includes('.env'), false);
    assert.equal(item.files.some(name => name.startsWith('loops/news-ingest')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installPackage 把包装进 .tokenbank/loops，不改源目录', () => {
  const home = tempDir();
  const source = tempDir();
  try {
    fs.writeFileSync(path.join(source, 'LOOP.md'), pack.canonicalMarkdown({
      name: '新闻入库', target: 'claude-code', prompt: '按技能入库', trigger: { kind: 'manual' },
      skills: ['pings-news-ingest'],
    }, { business: '每天入库20条', technical: '重复入库 0 条' }));
    fs.mkdirSync(path.join(source, 'skills', 'pings-news-ingest'), { recursive: true });
    fs.writeFileSync(path.join(source, 'skills', 'pings-news-ingest', 'SKILL.md'), '---\nname: pings-news-ingest\n---\n');
    fs.writeFileSync(path.join(source, '.env'), 'TOKEN=1\n');
    const installed = pack.installPackage(source, { home, name: '新闻入库' });
    const dest = path.join(home, '.tokenbank', 'loops', '新闻入库');
    assert.equal(installed.dir, dest);
    assert.equal(pack.packageDir('新闻入库', home), dest);
    assert.ok(fs.existsSync(path.join(dest, 'LOOP.md')));
    assert.ok(fs.existsSync(path.join(dest, 'skills', 'pings-news-ingest', 'SKILL.md')));
    assert.equal(fs.existsSync(path.join(dest, '.env')), false);
    assert.ok(fs.existsSync(path.join(source, 'LOOP.md')));
    const plan = { name: '新闻入库', working_dir: source, skills: ['pings-news-ingest'], steps: [{ name: '新闻入库', prompt: '按技能入库', target: 'claude-code' }] };
    pack.adoptImportedPackage(plan, home);
    assert.equal(plan.working_dir, '');
    assert.equal(pack.execDir('', '新闻入库', home), dest);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(source, { recursive: true, force: true });
  }
});

test('skills resolve locally first, use only active target projections and omit skill bodies', t => {
  const dir=tempDir();
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  const local=path.join(dir,'skills','local'),shared=path.join(dir,'shared');
  fs.mkdirSync(local,{recursive:true});fs.mkdirSync(shared);
  fs.writeFileSync(path.join(local,'skill.md'),'---\nname: local-alias\ndescription: package description\n---\nBODY_ONLY');
  fs.writeFileSync(path.join(shared,'SKILL.md'),'SHARED_BODY');
  fs.symlinkSync(shared,path.join(dir,'skills','linked'),'dir');
  const projection={agentId:'codex',targetPath:shared,status:'active'};
  const resources=['local-alias','shared','disabled'].map(name=>({name,id:name,projections:[{...projection,status:name==='disabled'?'disabled':'active'}]}));
  const skills=['local-alias','shared','disabled','missing'];
  const catalog=pack.skillCatalog(skills,dir,'codex',resources);
  assert.deepEqual(catalog.map(i=>i.name),['local','shared','disabled','missing']);
  assert.equal(catalog[1].file,path.join(shared,'SKILL.md'));
  assert.equal(catalog[2].status,'unverified');
  assert.equal(catalog[3].status,'missing');
  assert.equal(pack.skillCatalog(['shared'],dir,'other',resources)[1].file,'');
  const prompt=pack.skillInstruction([],dir,'codex');
  assert.match(prompt,/package description/);
  assert.match(prompt,/local-alias/);
  assert.ok(prompt.includes(path.join(local,'skill.md')));
  assert.doesNotMatch(prompt,/BODY_ONLY|SHARED_BODY|linked/);
  assert.ok(!pack.skillInstruction([],dir,'codex@mine/remote').includes(dir));
  assert.equal(pack.skillInstruction([],shared),'');
});

test('install, export and reimport retain external names without copying public files', t=>{
  const home=tempDir(),src=path.join(home,'src');
  t.after(()=>fs.rmSync(home,{force:true,recursive:true}));
  fs.mkdirSync(path.join(src,'skills','inside'),{recursive:true});
  fs.writeFileSync(path.join(src,'LOOP.md'),'---\nname: sample\nskills: [shared, inside]\n---\n## Goal\ntest');
  fs.writeFileSync(path.join(src,'skills','inside','SKILL.md'),'# example');
  const installed=pack.installPackage(src,{home});
  assert.deepEqual(pack.parseLoopMarkdown(installed.markdown).skills,['shared']);
  const buf=pack.buildPackageZip({...installed,markdown:'# old definition'});
  const zip=new (require('adm-zip'))(buf);
  assert.deepEqual(zip.getEntries().map(e=>e.entryName),['sample/LOOP.md','sample/skills/inside/SKILL.md']);
  const md=zip.readAsText('sample/LOOP.md');
  assert.deepEqual(pack.parseLoopMarkdown(md).skills,['shared']);
  assert.ok(!md.includes(home));
  zip.extractAllTo(path.join(home,'out'));
  assert.deepEqual(pack.readPackage(path.join(home,'out','sample')).skills,['shared','inside']);
});

test('explicit transfers respect declared dependencies and do not overwrite or copy secrets',t=>{
  const dir=tempDir(),src=path.join(dir,'shared');
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  fs.mkdirSync(src);fs.writeFileSync(path.join(dir,'LOOP.md'),'# example');
  fs.writeFileSync(path.join(src,'SKILL.md'),'content');
  fs.writeFileSync(path.join(src,'.env'),'secret');
  fs.writeFileSync(path.join(src,'run.py'),'pass');
  let registration;
  const manager={listResources:()=>[{id:'lib',name:'shared',authorityPath:src}],
    importFromPath:opts=>{registration=opts;return {alreadyInstalled:false};}};
  const args={dir,skills:['shared'],skill:'shared',op:'copySkill'};
  assert.throws(()=>pack.transferSkill({...args,skills:[]},manager));
  assert.throws(()=>pack.transferSkill({...args,skill:'../shared'},manager));
  pack.transferSkill(args,manager);
  const local=path.join(dir,'skills','shared');
  assert.deepEqual(fs.readdirSync(local).sort(),['SKILL.md','run.py']);
  assert.throws(()=>pack.transferSkill(args,manager));
  assert.equal(registration,undefined);
  pack.transferSkill({...args,op:'registerSkill'},manager);
  assert.deepEqual(registration,{sourcePath:local,type:'skill'});
});

test('Python picker copies a script into new and existing packages without replacing files',t=>{
  const home=tempDir();
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const {attachPython}=require('../loop-program');
  const source=path.join(home,'batch.py');
  fs.writeFileSync(source,'print(42)');
  pack.ensureLoopMarkdown('existing','# Existing',home);
  for (const name of ['new','existing']) {
    assert.ok(attachPython(name,source,home).available);
    const dir=pack.packageDir(name,home);
    assert.equal(fs.readFileSync(path.join(dir,'run.py'),'utf8'),'print(42)');
    assert.throws(()=>attachPython(name,source,home),/未覆盖/);
    if (name==='existing') assert.equal(fs.readFileSync(path.join(dir,'LOOP.md'),'utf8'),'# Existing');
  }
  assert.equal(fs.readFileSync(source,'utf8'),'print(42)');
  assert.throws(()=>attachPython('../outside',source,home),/名称/);
});

test('package preview reads nested text only from the visible Loop inventory',t=>{
  const dir=tempDir();
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.mkdirSync(path.join(dir,'skills','demo'),{recursive:true});
  const file='skills/demo/SKILL.md';
  fs.writeFileSync(path.join(dir,file),'包内技能');
  assert.deepEqual(pack.previewFiles(dir),[]);
  fs.writeFileSync(path.join(dir,'LOOP.md'),'Test');
  fs.writeFileSync(path.join(dir,'.env'),'secret');
  fs.writeFileSync(path.join(dir,'config.py'),'secret');
  fs.symlinkSync(path.join(dir,'.env'),path.join(dir,'link.txt'));
  fs.writeFileSync(path.join(dir,'binary.dat'),Buffer.from([0,1]));
  fs.writeFileSync(path.join(dir,'large.txt'),'a'.repeat(512*1024+1));
  assert.equal(pack.previewFile(dir,file).text,'包内技能');
  assert.equal(pack.previewFile(dir,'large.txt').reason,'large');
  assert.equal(pack.previewFile(dir,'binary.dat').reason,'binary');
  for (const key of ['../secret','.env','link.txt','config.py','skills/../LOOP.md']) assert.throws(()=>pack.previewFile(dir,key));
});
