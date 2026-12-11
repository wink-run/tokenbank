#!/usr/bin/env node
/**
 * 生成 release notes：上一个 tag → 当前 tag/HEAD 的提交，收成几条用户能看懂的变化。
 * 不按提交逐条罗列。写到 client/release-notes.md，供 electron-builder 与 GitHub Release 正文使用。
 *
 * 用法：
 *   node scripts/gen-changelog.js
 *   node scripts/gen-changelog.js --from v0.4.9 --to v0.5.0
 *   CHANGELOG_FROM=v0.4.9 CHANGELOG_TO=v0.5.0 node scripts/gen-changelog.js
 *
 * 默认：上一可达 tag → 当前 tag（HEAD 在 tag 上）或 HEAD（尚未打 tag 时）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

function git(args) {
  try {
    return execSync(`git ${args}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--from' && argv[i + 1]) out.from = argv[++i];
    else if (argv[i] === '--to' && argv[i + 1]) out.to = argv[++i];
  }
  return out;
}

const pkg = require('../package.json');
const args = parseArgs(process.argv.slice(2));

// 当前版本锚点：显式 --to / env > HEAD 精确 tag > GITHUB_REF_NAME（CI push tag）> package.json
const envTo = process.env.CHANGELOG_TO || '';
const githubTag = (process.env.GITHUB_REF_NAME || '').match(/^v[\w.-]+$/)
  ? process.env.GITHUB_REF_NAME
  : '';
const headTag = git('describe --tags --exact-match HEAD');
const currentRef = args.to || envTo || headTag || githubTag || 'HEAD';
const version = (currentRef !== 'HEAD' ? currentRef : (pkg.version || '')).replace(/^v/i, '');

// 上一 tag：显式 --from / env > currentRef~1 最近 tag > HEAD~1
const envFrom = process.env.CHANGELOG_FROM || '';
let prevTag = args.from || envFrom;
if (!prevTag) {
  // 用 ~1 不用 ^：Windows 上 execSync 走 cmd.exe，^ 是转义符会被吃掉
  const base = currentRef !== 'HEAD' ? currentRef : 'HEAD';
  prevTag = git(`describe --tags --abbrev=0 ${base}~1`)
    || (currentRef === 'HEAD' ? git('describe --tags --abbrev=0') : '');
}

const range = prevTag
  ? `${prevTag}..${currentRef === 'HEAD' ? 'HEAD' : currentRef}`
  : (currentRef === 'HEAD' ? 'HEAD' : currentRef);
const raw = git(`log ${range} --no-merges --pretty=format:%s`);
const lines = raw ? raw.split('\n').filter(Boolean) : [];

// 主题按用户能感知的变化归，一条主题只留一句，避免把几十个提交摊成流水账
const THEMES = [
  { title: '设备网络', keys: ['地址簿', '设备', '握手', '中继', '网卡', '入网', '连接图', '拓扑', '直连'] },
  { title: '手机', keys: ['手机', 'iOS', 'App', '工作台'] },
  { title: '市场与积分', keys: ['雇佣', '市场', '出租', '积分', '社区智能体', '签到', '转盘', '邀请'] },
  { title: '成品与文件', keys: ['成品', '文件', '下载', '路径', '产出', '附件'] },
  { title: '对话', keys: ['会话', '回复', '流式', '对话', '游乐场', '历史'] },
  { title: '登录与后端', keys: ['登录', 'Docker', '容器', '账号', 'Cookie', '管理口', '钥匙'] },
  { title: '智能体', keys: ['智能体', '管家', '技能', '路由', '投射'] },
];
const MAX_BULLETS = 8;
const MAX_LEN = 42;

/** 去掉构建号和提交前缀。冒号前已经是结论就只用结论，否则只留第一句 */
function oneLine(subj) {
  let s = String(subj || '')
    .replace(/^(?:feat|fix|perf|refactor|chore|docs|test|ci|build|style)(?:\([^)]*\))?!?:\s*/i, '')
    .replace(/[（(]?\s*iOS 构建号\s*\d+\s*[）)]?/g, '')
    .replace(/iOS 版本号对齐\s*[\d.]+[。.]?/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  s = (s.split(/[。！？]/)[0] || s).trim();
  const colon = s.indexOf('：');
  const comma = s.search(/[，、；]/);
  // 这仓库的提交常写成「结论：展开」，结论本身就是摘要
  if (colon >= 8 && colon <= MAX_LEN) s = s.slice(0, colon);
  else if (s.length > MAX_LEN && comma >= 10 && comma <= MAX_LEN) s = s.slice(0, comma);
  else if (s.length > MAX_LEN) s = s.slice(0, MAX_LEN);
  return s.replace(/[。；;，,：:\s]+$/g, '').trim();
}

/** 文档、测试、误提交、只剩构建号的，不进发布说明 */
function isNoise(subj) {
  const line = oneLine(subj);
  if (line.length < 8) return true;
  if (/^(README|文档|删掉误提交|修好 .{0,12}测试)/.test(line)) return true;
  if (/\b(test|tests|ci|chore)\b/i.test(subj) && line.length < 24) return true;
  return false;
}

function themeOf(text) {
  let best = null;
  let bestScore = 0;
  for (const theme of THEMES) {
    let score = 0;
    for (const key of theme.keys) if (text.includes(key)) score += 1;
    if (score > bestScore) { best = theme; bestScore = score; }
  }
  return best;
}

/** 同一主题里挑最贴题的一句；后一句若已被前一句包含就丢掉 */
function pickLine(items) {
  const ranked = items
    .map((text) => ({ text, line: oneLine(text), theme: themeOf(text) }))
    .filter((x) => x.line.length >= 8)
    .sort((a, b) => {
      const score = (x) => (x.theme ? x.theme.keys.filter((k) => x.text.includes(k)).length : 0);
      return score(b) - score(a) || a.line.length - b.line.length;
    });
  return ranked[0] ? ranked[0].line : '';
}

function summarize(subjects) {
  const kept = subjects.filter((s) => !isNoise(s));
  const linesOf = kept.map(oneLine).filter((s) => s.length >= 8);
  // 提交少就直接列，仍然只留第一句
  if (linesOf.length <= MAX_BULLETS) {
    const seen = new Set();
    const out = [];
    for (const line of linesOf) {
      if ([...seen].some((s) => s.includes(line) || line.includes(s))) continue;
      seen.add(line);
      out.push(line);
    }
    return out;
  }
  const buckets = new Map();
  const rest = [];
  for (const text of kept) {
    const theme = themeOf(text);
    if (!theme) { rest.push(text); continue; }
    if (!buckets.has(theme.title)) buckets.set(theme.title, []);
    buckets.get(theme.title).push(text);
  }
  const ordered = [...buckets.entries()].sort((a, b) => b[1].length - a[1].length);
  const bullets = [];
  for (const [title, items] of ordered) {
    if (bullets.length >= MAX_BULLETS) break;
    let line = pickLine(items);
    if (!line) continue;
    if (line.startsWith(title)) line = line.slice(title.length).replace(/^[：:\s]+/, '');
    if (!line) continue;
    bullets.push(`${title}：${line}`);
  }
  if (rest.length && bullets.length < MAX_BULLETS) {
    const line = pickLine(rest);
    if (line && !bullets.some((b) => b.includes(line))) bullets.push(line);
  }
  return bullets;
}

const today = git(`log -1 --pretty=format:%cs ${currentRef === 'HEAD' ? '' : currentRef}`.trim()) || '';
const header = `## Changelog — v${version}${today ? ` (${today})` : ''}`;
const bullets = summarize(lines);
const body = bullets.length ? bullets.map((item) => `- ${item}`) : ['_No notable changes._'];

const compare = prevTag ? `${prevTag}...v${version}` : '';
const md = `${header}\n\n${body.join('\n')}\n${compare ? `\n**Full changelog**: ${compare}\n` : ''}`;

const outPath = path.join(__dirname, '..', 'release-notes.md');
fs.writeFileSync(outPath, md);
process.stdout.write(md + '\n');
process.stderr.write(`\n[gen-changelog] ${lines.length} commits (${range}) -> ${path.relative(process.cwd(), outPath)}\n`);
