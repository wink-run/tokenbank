#!/usr/bin/env node
// iOS App 的版本号跟 git 发布版本走：版本号 = 离当前提交最近的 v* 发布标签，构建号 = 提交数（只增不减，TestFlight 要求）。
// 桌面版和 Docker 由 release.yml 在打标签时同步版本；iOS 不走 CI，所以在 ios:sync 前跑这个。
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const PBXPROJ = path.join(__dirname, '..', 'ios', 'App', 'App.xcodeproj', 'project.pbxproj');

function git(args) {
  return execFileSync('git', args, { cwd: path.join(__dirname, '..'), encoding: 'utf8' }).trim();
}

function releaseVersion() {
  // 最近的发布标签，不按版本号大小挑：仓库里有更早打的 v1.x 标签
  const tag = git(['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*']);
  const m = tag.match(/^v(\d+\.\d+\.\d+)$/);
  if (!m) throw new Error(`release tag is not vX.Y.Z: ${tag}`);
  return m[1];
}

function main() {
  const version = process.env.TOKENBANK_IOS_VERSION || releaseVersion();
  const build = process.env.TOKENBANK_IOS_BUILD || git(['rev-list', '--count', 'HEAD']);
  const src = fs.readFileSync(PBXPROJ, 'utf8');
  const out = src
    .replace(/MARKETING_VERSION = [^;]+;/g, `MARKETING_VERSION = ${version};`)
    .replace(/CURRENT_PROJECT_VERSION = [^;]+;/g, `CURRENT_PROJECT_VERSION = ${build};`);
  if (out !== src) fs.writeFileSync(PBXPROJ, out);
  console.log(`[ios-version] ${version} (${build})`);
}

main();
