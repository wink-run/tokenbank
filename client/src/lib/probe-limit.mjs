// Two consecutive 429s on one Claude source pause it for this batch only.
// A single model can have its own quota. Never suppress other accounts.
export function createProbeLimit() {
  const counts = new Map();
  function key(route) {
    return route.provider && /^claude-/i.test(route.model || '') ? route.provider : null;
  }
  return {
    paused(route) { return (counts.get(key(route)) || 0) >= 2; },
    record(route, status) {
      const id = key(route);
      if (id) counts.set(id, status === 429 ? (counts.get(id) || 0) + 1 : 0);
    },
  };
}
