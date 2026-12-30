import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { loopApi } from '../api/loops';
import { loopHref } from '../lib/loop-board.mjs';
import { useLang } from '../store/lang';
import { useDisplayPolling } from '../hooks/usePageActivity';
import { belongsToDevice } from '../lib/service-runtime.mjs';

export default function DeviceWork({ device, peers, reachable, downstream }) {
  const { t } = useLang();
  const navigate = useNavigate();
  const [loops, setLoops] = useState(null);
  const [tasks, setTasks] = useState(null);
  useDisplayPolling(async () => {
    await Promise.all([
      loopApi('list').then(r => setLoops(r.loops)).catch(() => setLoops(null)),
      Promise.resolve().then(() => window.electronAPI?.agent?.taskStats?.())
        .then(r => setTasks(r?.stats?.active_targets)).catch(() => setTasks(null)),
    ]);
  }, 10000);
  const matches = id => belongsToDevice(id, device, peers);
  const bound = loops?.filter(l => !l.archived && matches(l.target));
  const active = reachable ? tasks?.filter(r => matches(r.agent_id)) : null;
  const agents = device?.assistants;
  const metrics = [
    ['agents', agents?.length],
    ['active', active?.reduce((n,r) => n+r.n, 0)],
    ['loops', device ? bound?.length : null],
  ];
  return <div className="space-y-2 text-xs">
    <div className="grid grid-cols-3 gap-2">
      {metrics.map(([key, count]) => <div key={key} className="bg-zinc-500/5 rounded-lg text-center py-2">
        <b className="block text-sm">{count ?? '—'}</b>{t('runtime.'+key)}
      </div>)}
    </div>
    {!reachable && <p className="text-amber-600">{t('runtime.unreachable')}</p>}
    {!!downstream.length && <p>{t('runtime.via')} · {downstream.join('、')}</p>}
    {!!agents?.length && <p className="break-words">{agents.map(a => a.name || a.id).join('、')}</p>}
    {active?.map(r => <div key={r.agent_id}>{r.agent_id} · {t('runtime.busy',{n:r.n})}</div>)}
    {bound?.map(l => <button key={l.id} type="button"
      className="flex w-full items-center gap-2 min-h-9 text-left text-blue-600 dark:text-blue-400"
      onClick={() => { const href=loopHref(l.id); navigate(href.to, href.state ? {state:href.state} : undefined); }}>
      <span className="truncate flex-1">{l.name || l.target}</span>
      {t(l.needs_attention ? 'loops.attention' : l.enabled ? 'loops.enabled' : 'loops.paused')} ›
    </button>)}
    <p className="text-[11px] text-zinc-500">{t('runtime.scope')}</p>
  </div>;
}
