'use strict';
// 内置技能 tokenbank-skill：不能改库、不能恢复旧版，扫描也不把本机改动写回。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-builtin-lock-'));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.LLM_AGENT_CONFIG_DIR = path.join(HOME, '.llm-agent');

const localStats = require('../local-stats');
assert.ok(localStats.init(path.join(HOME, '.tokenbank'), { force: true }));
const rm = require('../resource-manager');
const scanner = require('../resource-skill-scanner');
rm.init();

const bundled = fs.readFileSync(path.join(__dirname, '../skills/tokenbank-skill/SKILL.md'), 'utf8');
const skillDir = path.join(HOME, '.agents', 'skills', 'tokenbank-skill');
fs.mkdirSync(skillDir, { recursive: true });
fs.writeFileSync(path.join(skillDir, 'SKILL.md'), bundled);

const created = rm.saveResource({
  type: 'skill',
  name: 'tokenbank-skill',
  content: bundled,
  source: 'builtin',
  metadata: {
    builtin: true,
    authorityPath: skillDir,
    scannedFrom: skillDir,
    // 测试里不要投射到本机真实应用目录
    autoProjectedBuiltin: true,
    autoProjectedFromAgentsHub: true,
  },
});
const id = created.resource.id;

test('内置技能不能保存修改，也不能恢复历史版本', () => {
  assert.throws(
    () => rm.saveResource({ id, type: 'skill', name: 'tokenbank-skill', content: `${bundled}\nedited\n` }),
    /内置技能不能修改/,
  );
  assert.equal(rm.getResource(id).content, bundled);
  assert.equal(rm.restoreResourceVersion({ resourceId: id, versionId: 'missing' }).error, '内置技能不能修改');
});

test('扫描不把改过的内置技能写回库，同步后再写回磁盘', () => {
  const edited = `${bundled}\n<!-- edited -->\n`;
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), edited);

  const origScanGlobal = scanner.scanGlobalSkills;
  scanner.scanGlobalSkills = () => [];
  try {
    rm.syncDiscoveredSkills({ customDirs: [path.dirname(skillDir)], includeManaged: true });
  } finally {
    scanner.scanGlobalSkills = origScanGlobal;
  }
  assert.equal(rm.getResource(id).content, bundled);

  rm.ensureBuiltinSkill();
  assert.equal(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8'), bundled);
  assert.equal(rm.getResource(id).source, 'builtin');
});
