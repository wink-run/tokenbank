export function callModes(kind) {
  return ['sync', ...(kind === 'external' ? [] : ['stream']),
    ...(['app', 'pro'].includes(kind) ? ['follow'] : []), 'async'];
}

export function agentExamples(origin, harness, mode, input, follow) {
  const url = origin + '/v1/agent/responses';
  // 通用智能体和其他智能体一样，调用都用网关 Key
  const auth = '-H "Authorization: Bearer $TOKENBANK_KEY"';
  const join = [' ', String.fromCharCode(92), '\n  '].join('');
  const post = (text, options) => {
    const data = JSON.stringify({ input: text, ...options, metadata: { harness_id: harness } });
    return ['curl ' + (mode === 'stream' ? '-N ' : '') + url, auth, '-H "Content-Type: application/json"',
      "-d '" + data.replaceAll("'", "'\\''") + "'"].join(join);
  };
  const options = mode === 'stream' ? { stream: true } : mode === 'async' ? { background: true } : {};
  const steps = [post(input, options)];
  if (mode === 'async') steps.push(['curl ' + url + '/TASK_ID', auth].join(join));
  if (mode === 'follow') steps.push(post(follow, { previous_response_id: 'RESPONSE_ID' }));
  return steps;
}
