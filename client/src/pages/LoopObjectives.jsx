import React,{useState} from 'react';
import {goalText,evalText} from '../lib/loop-board.mjs';

const muted='text-xs leading-5 text-zinc-500 dark:text-zinc-400';
const link='text-blue-600 dark:text-blue-400 text-sm min-h-9 disabled:opacity-50';

/** 目标和验收各用一段自然语言，不再拆业务/技术或自动/人工 */
export function ObjectiveFields({value,onChange,t}) {
  const goal=value?.eval!=null && String(value.eval).trim() ? (value.business||'') : goalText(value);
  const ev=evalText(value);
  return <div className="grid gap-2">
    <label className="block text-sm">{t('objective.goal')}
      <textarea className="tb-soft-field block w-full text-sm mt-1 p-2 rounded-lg"
        value={goal} maxLength={600} required rows={3} placeholder={t('objective.goalHint')}
        onChange={e=>onChange({...value,business:e.target.value,eval:ev,technical:ev})}/>
    </label>
    <label className="block text-sm">{t('objective.eval')}
      <textarea className="tb-soft-field block w-full text-sm mt-1 p-2 rounded-lg"
        value={ev} maxLength={600} required rows={3} placeholder={t('objective.evalHint')}
        onChange={e=>onChange({...value,business:goal,eval:e.target.value,technical:e.target.value})}/>
    </label>
  </div>;
}

export function Accounting({data,t,detail=false,loops}) {
  if (!data) return <span className={muted}>{t('objective.noLedger')}</span>;
  const number=(n,incomplete)=>n==null?'—':(incomplete?'≥ ':'')+n.toLocaleString();
  if (loops) return <div className="tabular-nums">
    <div className={muted+' flex justify-between gap-2 flex-wrap'}>
      <span>{t('objective.window')}</span>
      {!!(data.unknown||data.missing) && <span className="text-amber-700 dark:text-amber-400">{t('objective.partial')}</span>}
    </div>
    <div className="mt-1 grid grid-cols-3 gap-2">
      {[[t('objective.passed'),loops.filter(r=>r.objective?.accepted).length+' / '+loops.length],
        [t('objective.participants'),number(data.participants,data.unknown)],
        ['Token',number(data.tokens,data.missing)]].map(([label,n])=><div key={label}>
          <strong className="block font-semibold text-[16px] break-words">{n}</strong>
          <span className={muted}>{label}</span>
        </div>)}
    </div>
  </div>;
  return <div className={muted+' break-words tabular-nums'}>
    <div className="flex flex-wrap gap-x-3">
      <span>{t('board.day')}</span>
      <span>{t('objective.people',{n:number(data.participants,data.unknown)})}</span>
      <span>{number(data.tokens,data.missing)} Token</span>
      {!!(data.unknown||data.missing) && <span className="text-amber-700 dark:text-amber-400">{t('objective.partial')}</span>}
    </div>
    {detail && <p className="mt-1">{t('objective.receipts')}</p>}
  </div>;
}

export function ObjectivePanel({row,edit,t,busy,offline}) {
  const o=row.objective, version=o?.version||0;
  const [draft,setDraft]=useState(null),[error,setError]=useState('');
  const disabled=busy||offline;
  async function submit(save) {
    setError('');
    try {
      if (save) await edit('objectiveSave',{...draft,id:row.id});
      else await edit('objectiveReview',{id:row.id,version,revision:o.revision,runId:row.lastRun?.id,accepted:!o.accepted});
      setDraft(null);
    } catch(e) {setError(e.message);}
  }
  return <section className="space-y-2">
    <Accounting data={row.accounting} t={t}/>
    <div className="flex items-center flex-wrap gap-x-3">
      <b>{t('objective.title')}{o && ' · v'+version}</b>
      {o && <span className={o.accepted?'text-teal-700 dark:text-teal-300':muted}>{t(o.accepted?'objective.pass':o.ready?'objective.ready':'objective.wait')}</span>}
      {!draft && <button className={link+' ml-auto'} disabled={disabled} onClick={()=>setDraft({version,business:goalText(o),technical:evalText(o),eval:evalText(o)})}>{t(o?'objective.edit':'objective.add')}</button>}
    </div>
    {draft?<form className="space-y-2" onSubmit={e=>{e.preventDefault();submit(true);}}>
      <ObjectiveFields value={draft} onChange={v=>setDraft(v)} t={t}/>
      <p className={muted}>{t('objective.change')}</p>
      <button className={link} disabled={disabled||!draft.business.trim()||!(draft.eval||draft.technical||'').trim()}>{t('loops.save')}</button>
      <button className={link+' ml-4'} type="button" onClick={()=>{setDraft(null);setError('');}}>{t('loops.cancel')}</button>
    </form>:o && <div className="text-[13px] space-y-1 break-words">
      <p className="whitespace-pre-wrap">{goalText(o)}</p>
      <p className="whitespace-pre-wrap"><span className={muted}>{t('objective.eval')} · </span>{evalText(o)}</p>
      {o.accepted && <p className={muted}>{t('objective.proof')} #{o.evidence.slice(-8)}</p>}
      {o.ready && <p className={muted}>{t('objective.proof')} #{row.lastRun.id.slice(-8)}</p>}
      {(o.ready||o.accepted) && <button className={link} disabled={disabled} onClick={()=>submit(false)}>{t(o.accepted?'objective.undo':'objective.confirm')}</button>}
    </div>}
    {error && <p role="alert" className="text-red-600">{error}</p>}
  </section>;
}
