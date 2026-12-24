// Use the actual execution id, including the device, even when the sidebar groups variants.
export function mentionChoices(agents) {
  const unique = new Map();
  for (const row of agents || []) {
    for (const a of row?.variants?.length ? row.variants : [row]) {
      const raw = a?.raw || a;
      if (!a?.id || a.kind === 'route' || raw.guardian || a.id === 'assistant:tb-guardian'
          || raw.mesh?.base === 'assistant:tb-guardian' || raw.online === false || a.online === false
          || raw.installed === false || raw.mesh?.why !== undefined
          || (raw.mesh?.device && !raw.mesh.device.online)) continue;
      const name = a.name || a.id;
      const device = raw.mesh?.device?.label || '';
      const paid = a.hired || raw.community || raw.type === 'community' || a.id.startsWith('community:');
      const token = ('@' + name + (device ? '@' + device : '')).replace(/\s+/g, '_');
      unique.set(a.id, { agent: a, name, device, paid, token });
    }
  }
  const choices = [...unique.values()];
  const ids = new Set(choices.map(c => '@' + c.agent.id.toLowerCase()));
  const counts = new Map();
  for (const { token } of choices) counts.set(token.toLowerCase(), (counts.get(token.toLowerCase()) || 0) + 1);
  for (const c of choices) {
    const key = c.token.toLowerCase();
    if (counts.get(key) > 1 || (ids.has(key) && key !== '@' + c.agent.id.toLowerCase())) {
      c.token = '@' + c.agent.id.replace(/\s/g, encodeURIComponent);
      c.duplicate = true;
    }
  }
  return choices;
}

export function readMention(text, choices) {
  let body = text.trimStart();
  const items = [];
  while (body.startsWith('@')) {
    const [word] = body.match(/^\S+/);
    const key = word.toLowerCase();
    const hits = choices.filter(c => c.token.toLowerCase() === key || '@' + c.agent.id.toLowerCase() === key);
    if (hits.length !== 1) return { invalid: true, items };
    const hit = hits[0];
    if (!items.some(c => c.agent.id === hit.agent.id)) items.push(hit);
    body = body.slice(word.length).trimStart();
  }
  if (!items.length) return null;
  const token = items.map(c => c.token).join(' ');
  const agent = items.length === 1 ? items[0].agent : {
    id: 'multi-assignment', name: token, playground: true,
    assignedIds: items.map(c => c.agent.id),
  };
  return { items, agent, token, body, invalid: false };
}

export function insertMention(value, range, choice, choices) {
  const rest = (value.slice(0, range.start) + value.slice(range.end)).trimStart();
  const prior = readMention(rest, choices);
  const tokens = prior?.items.map(c => c.token) || [];
  if (!tokens.includes(choice.token)) tokens.push(choice.token);
  if (prior?.invalid) return choice.token + ' ' + rest;
  return tokens.join(' ') + ' ' + (prior?.body ?? rest);
}

export function mentionQuery(text, caret) {
  const match = text.slice(0, caret).match(/(?:^|\s)@([^\s]*)$/);
  if (!match) return null;
  const start = caret - match[1].length - 1;
  const end = caret + text.slice(caret).match(/^\S*/)[0].length;
  return { start, end, query: match[1].toLowerCase() };
}
