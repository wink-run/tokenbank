import { activeByAgent } from '../lib/service-runtime.mjs';

export function agentStatus(result) {
  const stats = result?.stats;
  if (!result?.success || stats?.unavailable || !Array.isArray(stats?.active_targets)) return null;
  return { running: activeByAgent(stats.active_targets).size, failed: stats.failedToday };
}

export function loopStatus(result) {
  if (!Array.isArray(result?.loops)) return null;
  const rows = result.loops.filter(r => !r.archived);
  const attention = rows.filter(r => r.needs_attention || r.lastRun?.waiting);
  return {
    enabled: rows.filter(r => r.enabled).length,
    attention: attention.length,
    state: attention.length === 1 ? { openLoop: attention[0].id } : { workFilter: attention.length ? 'attention' : 'all' },
  };
}

export function modelCount(result) {
  if (!Array.isArray(result?.data)) return null;
  return new Set(result.data.map(m => m?.id).filter(Boolean)).size;
}
