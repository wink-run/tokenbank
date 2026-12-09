// 谁算桌面版（不当中继）：Electron 应用算；命令行网关（TOKENBANK_CLI=1）不算，不管在不在 Docker 里
'use strict';

const test = require('node:test');
const assert = require('node:assert');

test('命令行网关可以当中继，桌面应用不行', () => {
  const glue = require('../mesh/glue');
  const prev = process.env.TOKENBANK_CLI;
  try {
    process.env.TOKENBANK_CLI = '1';
    assert.strictEqual(glue._internal.isDesktopApp(), false);
    delete process.env.TOKENBANK_CLI;
    // 测试机不是 Docker：没有 TOKENBANK_CLI 就当桌面应用
    assert.strictEqual(glue._internal.isDesktopApp(), !require('fs').existsSync('/.dockerenv'));
  } finally {
    if (prev === undefined) delete process.env.TOKENBANK_CLI; else process.env.TOKENBANK_CLI = prev;
  }
});
