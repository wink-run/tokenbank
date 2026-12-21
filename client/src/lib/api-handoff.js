import { callModes } from './agent-examples.js';

// Deliberately accept only public configuration. Never serialize the app or its API key.
export function buildApiHandoff(skill, { origin, target, kind, mode }) {
  const url = new URL(origin);
  if (!['https:', 'http:'].includes(url.protocol) || !target) throw new Error('Invalid API target');
  const model = kind === 'model';
  const modes = model ? ['sync'] : callModes(kind);
  const config = {
    base_url: url.origin,
    endpoint: model ? '/v1/chat/completions' : '/v1/agent/responses',
    // 调模型用应用 Key；调智能体一律用网关 Key
    key_env: model ? 'TOKENBANK_APP_KEY' : 'TOKENBANK_KEY',
    ...(model ? { model: target } : { harness_id: target }),
    mode: modes.includes(mode) ? mode : modes[0],
    modes,
  };
  const data = JSON.stringify(config, null, 2).replaceAll('`', '\\u0060').replaceAll('<', '\\u003c');
  return skill.trimEnd() + '\n\n## 当前接入目标\n\n```json\n' + data + '\n```\n';
}
