#!/usr/bin/env node
// Android 版本号跟 git 发布版本走，规则和 ios-version.js 相同：
// 版本名 = 离当前提交最近的 v* 发布标签，versionCode = 提交数（只增不减）。
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const GRADLE = path.join(__dirname, '..', 'android', 'app', 'build.gradle');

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
  const version = process.env.TOKENBANK_ANDROID_VERSION || releaseVersion();
  const build = process.env.TOKENBANK_ANDROID_BUILD || git(['rev-list', '--count', 'HEAD']);
  const src = fs.readFileSync(GRADLE, 'utf8');
  const out = src
    .replace(/versionCode\s+\d+/, `versionCode ${build}`)
    .replace(/versionName\s+"[^"]+"/, `versionName "${version}"`);
  if (out !== src) fs.writeFileSync(GRADLE, out);
  console.log(`[android-version] ${version} (${build})`);
}

main();
