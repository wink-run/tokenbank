'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const billing = require('../billing-config');
const gateway = require('../local-gateway');

test('OpenRouter 同步保留账户选定的付费模型，仍清理目录外免费模型', () => {
  const source = { id: 'openrouter', category: 'payg', source_id: 'openrouter', models: ['vendor/example:free'] };
  require('../config-loader').setRegistryDocForTests({ providers: [source], billing_sources: [source] });
  const model = 'deepseek/deepseek-v4.1-flash-1214';
  const custom = { name: 'vendor/custom-model:extended', type: 'chat' };
  const account = {
    provider_id: 'openrouter', gateway_id: 'openrouter', enabled: true,
    models: [model, custom, 'vendor/removed:free', 'invalid'],
  };
  const { cfg } = billing.pruneLocalBillingAgainstServer({ user_payg_providers: [account] });
  assert.deepEqual(cfg.user_payg_providers[0].models, [model, custom]);
  const [provider] = billing.enrichProvidersFromAccounts([{ id: 'openrouter', models: [] }], cfg);
  assert.equal(gateway._providerHasModel(provider, model), true);
  assert.equal(gateway._providerHasModel(provider, 'vendor/unselected'), false);
  assert.equal(gateway._providerHasModel(provider, 'vendor/removed:free'), false);
});
