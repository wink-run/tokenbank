// Count explicit assignments only. A shared route has no fixed host.
export function belongsToDevice(target, device, peers) {
  if (!target || !device || /^(community:|route:)/.test(target)) return false;
  const at = target.lastIndexOf('@mine');
  if (at < 0) return !!device.self && ['apps','assistants','externals'].some(
    key => device[key]?.some(a => a.id === target));
  if (target[at + 5] !== '/') return false;
  const name = target.slice(at + 6);
  const matches = peers.filter(p => [p.label, p.name, p.device_id, ...(p.aliases || [])].includes(name));
  return !!name && matches.length === 1 && matches[0].device_id === device.device_id;
}

export function relayParent(row, rows) {
  const m = row.m;
  if (!m?.online || m.connection !== 'relay' || m.via?.kind === 'official') return null;
  const id = m.via?.device_id;
  const candidates = rows.filter(r => r !== row && r.m?.online && r.m.connection === 'direct' &&
    (id ? r.m.device_id === id : m.via?.label && r.m.label === m.via.label));
  return candidates.length === 1 ? candidates[0] : null;
}

export function activeByAgent(targets) {
  const totals = new Map();
  for (const {agent_id, n} of targets || []) {
    if (!agent_id) continue;
    const id = agent_id.replace(/@mine(?:\/.*)?$/, '');
    totals.set(id, (totals.get(id) || 0) + n);
  }
  return totals;
}
