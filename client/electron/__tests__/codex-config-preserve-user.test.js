'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cfg = require('../codex-config');
const options = { baseUrl: 'http://127.0.0.1:11430/v1', model: 'managed', allowCreate: true };

test('新建配置经重复纳管后还原，保留用户新增内容与修改的模型', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-preserve-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.toml');
  assert.ok(cfg.applyCodexProvider(file, options).ok);
  assert.ok(cfg.applyCodexProvider(file, options).ok);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('model = "managed"', 'model = "user-model"') + '\n[features]\nuser_added = true\n');
  assert.ok(cfg.revertCodexProvider(file).ok);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /user-model/);
  assert.match(text, /user_added = true/);
  assert.doesNotMatch(text, /model_provider =|model_catalog_json|\[model_providers.tokenbank\]/);
});

test('原有配置恢复原模型，同时保留后来添加的段', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-restore-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.toml');
  fs.writeFileSync(file, 'model = "original"\n');
  cfg.applyCodexProvider(file, options);
  fs.appendFileSync(file, '\n[features]\nnew_feature = true\n');
  assert.ok(cfg.revertCodexProvider(file).ok);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /model = "original"/);
  assert.match(text, /new_feature = true/);
});

test('配置替换失败时保留原文件与可重试状态', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-atomic-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.toml');
  const original = 'model = "original"\n[features]\nkeep = true\n';
  fs.writeFileSync(file, original);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file) throw new Error('injected write failure');
    return rename(from, to);
  });
  const result = cfg.applyCodexProvider(file, options);
  assert.equal(result.ok, false);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});
