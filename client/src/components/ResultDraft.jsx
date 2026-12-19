import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { loopApi } from '../api/loops';

// Only the reviewed text enters the composer. No automatic execution or file transfer.
export default function ResultDraft({ target, output, onLeave, t }) {
  const navigate = useNavigate();
  const [text, setText] = useState(null);
  const [agents, setAgents] = useState([]);
  const [id, setId] = useState(target);
  const open = text !== null;
  useEffect(() => {
    if (!open) return;
    let current = true;
    loopApi('targets').then(r => {
      if (current) setAgents((r.agents || []).filter(a => !a.offline && a.id !== target));
    }).catch(() => { if (current) setAgents([]); });
    return () => { current = false; };
  }, [open, target]);
  if (!target || typeof output !== 'string' || !output.trim()) return null;
  const button = 'text-xs px-2 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 disabled:opacity-40';
  const field = 'block w-full min-w-0 rounded-lg bg-transparent border border-zinc-200 dark:border-zinc-700 p-2';
  if (!open) return <button type="button" className={button} onClick={() => { setText(output); setId(target); }}>{t('gw2.draft.continue')}</button>;
  return <div className="space-y-2 text-xs mt-2 w-full min-w-0">
    <select className={field} aria-label={t('loops.who')} value={id} onChange={e=>setId(e.target.value)}>
      <option value={target}>{target}</option>
      {agents.map(a => <option key={a.id} value={a.id}>{a.name} · {a.device || a.id}</option>)}
    </select>
    <textarea className={field} rows={5} aria-label={t('gw2.draft.continue')} value={text} onChange={e=>setText(e.target.value)}/>
    <p>{t('gw2.draft.hint')}</p>
    <div className="flex flex-wrap gap-2">
      <button type="button" className={button} onClick={()=>setText(null)}>{t('loops.cancel')}</button>
      <button type="button" className={button} disabled={!text.trim()} onClick={()=>{
        onLeave?.();
        const destination = id.startsWith('agent-router-') ? { hubRoute: id } : { agentId: id };
        navigate('/debug', { state: { ...destination, draft: text } });
      }}>{t('gw2.draft.open')}</button>
    </div>
  </div>;
}
