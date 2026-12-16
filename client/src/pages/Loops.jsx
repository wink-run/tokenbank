import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import { useLang } from '../store/lang';
import { useDisplayPolling } from '../hooks/usePageActivity';
import { loopApi } from '../api/loops';
import { getGateway } from '../api/adapter';
import { resolveLocalGatewayBase } from '../api/gatewayModels';
import { copyText } from '../lib/resource-enable';
import ExecutionResult from '../components/ExecutionResult';

const button = 'tb-press min-h-[40px] px-3 py-2 rounded-xl text-sm font-medium border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40';
const primary = `${button} bg-blue-600 border-blue-600 text-white hover:bg-blue-700 dark:hover:bg-blue-700`;
const field = 'w-full min-h-[44px] rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-blue-500';
const card = 'rounded-2xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-zinc-900';
const active = run => ['starting', 'running'].includes(run?.status);
const blank = { name: '', prompt: '', target: '', working_dir: '', trigger: { kind: 'interval', minutes: 60, time: '09:00', day: 5 } };
function TriggerText({ trigger, t }) {
  if (trigger.kind === 'interval') return <>{t('loops.every')} {trigger.minutes} {t('loops.minutes')}</>;
  if (trigger.kind === 'weekly') return <>{t('loops.weekly')} {t(`loops.day${trigger.day}`)} {trigger.time}</>;
  if (trigger.kind === 'daily') return <>{t('loops.daily')} {trigger.time}</>;
  return <>{t(`loops.${trigger.kind}`)}</>;
}
function Form({ initial, targets, busy, error, onSave, onClose, t }) {
  const [value, setValue] = useState(() => ({ ...blank, ...initial, trigger: { ...blank.trigger, ...initial?.trigger } }));
  const formRef = useRef(null);
  const set = (key, val) => setValue(v => ({ ...v, [key]: val }));
  useEffect(() => { const fn = e => { if (e.key === 'Escape' && !busy) onClose(); }; window.addEventListener('keydown', fn); return () => window.removeEventListener('keydown', fn); }, [busy, onClose]);
  const entries = [...(targets.agents || []), ...(targets.routes || [])];
  return <div className="fixed inset-0 z-50 bg-black/30 flex items-center justify-center p-4" role="presentation" style={{paddingTop:'max(16px, env(safe-area-inset-top))',paddingBottom:'max(16px, env(safe-area-inset-bottom))'}}>
    <form style={{maxHeight:'calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 32px)'}} ref={formRef} onKeyDown={e=>{
      if(e.key!=='Tab') return;
      const nodes=[...formRef.current.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),summary')].filter(el=>el.getClientRects().length);
      const first=nodes[0],last=nodes.at(-1);
      if(e.shiftKey&&document.activeElement===first){e.preventDefault();last?.focus();}
      if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first?.focus();}
    }} role="dialog" aria-modal="true" aria-labelledby="loop-form-title" onSubmit={e => { e.preventDefault(); onSave(value); }} className={`${card} w-full max-w-lg max-h-[90dvh] overflow-y-auto p-5 space-y-5 shadow-xl`}>
      <div className="flex items-center justify-between gap-2"><h2 id="loop-form-title" className="text-lg font-semibold">{t(initial?.id ? 'loops.edit' : 'loops.new')}</h2><button type="button" aria-label={t('loops.close')} disabled={busy} className={button} onClick={onClose}>×</button></div>
      <label className="block text-sm font-medium space-y-2"><span>{t('loops.when')}</span><select className={field} value={value.trigger.kind} onChange={e => set('trigger', { ...value.trigger, kind: e.target.value })}>{['interval','daily','weekly','event','manual'].map(kind => <option key={kind} value={kind}>{t(`loops.${kind}`)}</option>)}</select></label>
      {value.trigger.kind === 'interval' && <label className="flex items-center gap-3 text-sm">{t('loops.every')}<input aria-label={t('loops.interval')} className={`${field} !w-28`} type="number" min="1" max="525600" required value={value.trigger.minutes} onChange={e => set('trigger',{ ...value.trigger, minutes: Number(e.target.value) })} />{t('loops.minutes')}</label>}
      {value.trigger.kind === 'weekly' && <label className="block text-sm space-y-2"><span>{t('loops.weekday')}</span><select className={field} value={value.trigger.day} onChange={e=>set('trigger',{...value.trigger,day:Number(e.target.value)})}>{[1,2,3,4,5,6,0].map(day=><option key={day} value={day}>{t(`loops.day${day}`)}</option>)}</select></label>}
      {['daily','weekly'].includes(value.trigger.kind) && <label className="block text-sm space-y-2"><span>{t('loops.time')}</span><input className={field} type="time" required value={value.trigger.time} onChange={e => set('trigger',{...value.trigger,time:e.target.value})} /></label>}
      <label className="block text-sm font-medium space-y-2"><span>{t('loops.who')}</span><select className={field} value={value.target} required onChange={e => set('target',e.target.value)}>
        <option value="">{t('loops.chooseAgent')}</option>
        {value.target && !entries.some(a => a.id === value.target) && <option value={value.target}>{value.target}</option>}
        <optgroup label={t('loops.agents')}>{(targets.agents || []).map(a => <option key={a.id} value={a.id}>{a.name} · {a.community?t('loops.community'):a.device}{a.offline ? ` · ${t('loops.offline')}` : ''}</option>)}</optgroup>
        <optgroup label={t('loops.routes')}>{(targets.routes || []).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</optgroup>
      </select></label>
      <label className="block text-sm font-medium space-y-2"><span>{t('loops.what')}</span><textarea autoFocus className={`${field} min-h-28 resize-y`} maxLength={20000} required value={value.prompt} placeholder={t('loops.taskHint')} onChange={e => set('prompt',e.target.value)} /></label>
      <p className="text-xs leading-relaxed text-zinc-500">{t('loops.memory')}</p>
      <details className="text-sm"><summary className="cursor-pointer text-zinc-500">{t('loops.advanced')}</summary><div className="mt-3 space-y-3"><label className="block space-y-1"><span>{t('loops.name')}</span><input className={field} maxLength={50} value={value.name} placeholder={t('loops.autoName')} onChange={e => set('name',e.target.value)} /></label><label className="block space-y-1"><span>{t('loops.directory')}</span><input className={field} value={value.working_dir} placeholder={t('loops.defaultDir')} onChange={e => set('working_dir',e.target.value)} /></label></div></details>
      <p className="text-xs text-zinc-500 leading-relaxed">{t('loops.scheduleHint')}</p>
      {error && <p role="alert" className="text-sm text-red-600 break-words">{error}</p>}
      <div className="flex justify-end gap-2"><button type="button" className={button} disabled={busy} onClick={onClose}>{t('loops.cancel')}</button><button className={primary} disabled={busy}>{t(busy ? 'loops.working' : initial?.id ? 'loops.save' : 'loops.create')}</button></div>
    </form>
  </div>;
}
export default function Loops({ embedded = false }) {
  const path = embedded ? '/gateway' : '/loops';
  const { t } = useLang(), location = useLocation(), navigate = useNavigate();
  const [rows,setRows] = useState([]), [targets,setTargets] = useState({ agents: [],routes: [] });
  const [sourceError,setSourceError] = useState('');
  const [loaded,setLoaded] = useState(false), [error,setError] = useState(''), [busy,setBusy] = useState(false);
  const [filter,setFilter] = useState('all'), [query,setQuery] = useState(''), [selected,setSelected] = useState(null), [detail,setDetail] = useState(null);
  const [form,setForm] = useState(null), [formError,setFormError] = useState(''), [feedback,setFeedback] = useState(''), [notice,setNotice] = useState('');
  const [olderRuns,setOlderRuns] = useState([]), [olderHasMore,setOlderHasMore] = useState(null);
  const [viewRun,setViewRun] = useState(null), [task,setTask] = useState(null), [events,setEvents] = useState(null);
  const selectedRef = useRef(selected); selectedRef.current = selected;
  const request = useRef(0), taskRequest = useRef(0);
  const date = value => value ? new Date(value).toLocaleString() : '—';
  const load = async () => {
    try {
      const result = await loopApi('list'); setRows(result.loops); setError(''); setLoaded(true);
      const id = selectedRef.current;
      if (id) { const rev = ++request.current; const next = await loopApi('get',{id}); if (id === selectedRef.current && rev === request.current) setDetail(next); }
    } catch(e) { setError(e.message); }
  };
  useDisplayPolling(load, 5000);
  const targetRequest = useRef(0);
  const loadTargets = async () => {
    const rev = ++targetRequest.current;
    let timer;
    try {
      const result = await Promise.race([loopApi('targets'),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(t('reliability.agentTimeout'))),15000);})]);
      if (rev===targetRequest.current) { setTargets(result); setSourceError(''); }
    } catch(e) { if(rev===targetRequest.current) setSourceError(e.message); }
    finally { clearTimeout(timer); }
  };
  useEffect(() => { loadTargets(); return()=>{targetRequest.current++;}; }, []);
  useEffect(() => { if(detail?.id) setFeedback(detail.feedback || ''); },[detail?.id]);
  useEffect(() => {
    if (location.pathname !== path || !location.state?.createLoop) return;
    setForm(location.state.createLoop); setFormError('');
    navigate(path,{replace:true,state:null});
  },[location.pathname,location.state,path]);
  useEffect(() => {
    setOlderRuns([]);setOlderHasMore(null);
    setDetail(null); setEvents(null); setViewRun(null); setTask(null); setNotice('');
    const rev = ++request.current;
    if (!selected) return;
    loopApi('get',{id:selected}).then(v => { if (selectedRef.current===selected && rev===request.current) {setDetail(v);setFeedback(v.feedback);} }).catch(e=>setError(e.message));
  },[selected]);
  const allRuns = [...(detail?.runs || []),...olderRuns.filter(r=>!detail?.runs?.some(next=>next.id===r.id))];
  const chosenRun = allRuns.find(r=>r.id===viewRun) || allRuns[0];
  const loadMore = async () => {
    if(!allRuns.length) return;setBusy(true);const id=selected;
    try{const result=await loopApi('get',{id,before:allRuns.at(-1).id});if(id===selectedRef.current){setOlderRuns(prev=>[...new Map([...prev,...result.runs].map(run=>[run.id,run])).values()]);setOlderHasMore(result.hasMore);}}
    catch(e){setError(e.message);}finally{setBusy(false);}
  };
  useEffect(() => {
    setTask(null);
    const rev=++taskRequest.current;
    if (!chosenRun?.task_id) return;
    loopApi('task',{id:selected,runId:chosenRun.id}).then(v=>{if(taskRequest.current===rev) setTask(v);}).catch(e=>setError(e.message));
  },[chosenRun?.id,chosenRun?.status]);
  const act = async (action,data={}) => {
    if(busy) return;
    setBusy(true);setError('');setNotice('');
    try {await loopApi(action,{id:selected,...data});await load();if(action==='feedback')setNotice(t('loops.feedbackSaved'));}
    catch(e){setError(e.message);}finally{setBusy(false);}
  };
  const save = async value => {
    setBusy(true);setFormError('');
    try {const result=await loopApi('save',value);setForm(null);setSelected(result.id);setDetail(result);setFeedback(result.feedback);await load();}
    catch(e){setFormError(e.message);}finally{setBusy(false);}
  };
  const showEvents = async () => {try {const value=await loopApi('eventInfo',{id:selected});const status=await getGateway().status();setEvents({...value,url:`${resolveLocalGatewayBase(status?.port || 11430).replace(/\/v1\/?$/,'')}${value.path}`});}catch(e){setError(e.message);}};
  const copy = async value => {try {if(!await copyText(value)) throw new Error(t('loops.copyFailed'));setNotice(t('loops.copied'));}catch(e){setError(e.message);}};
  const attention = rows.filter(r=>!r.archived&&r.needs_attention).length;
  const visible = rows.filter(r=>(filter==='archived'?r.archived:!r.archived)&&(filter!=='attention'||r.needs_attention)&&`${r.name} ${r.prompt} ${r.target}`.toLowerCase().includes(query.toLowerCase()));
  const emptyTitle = !query && filter==='attention' ? 'loops.noAttention' : !query && filter==='archived' ? 'loops.noArchived' : !query && !rows.some(r=>!r.archived) ? 'loops.empty' : 'loops.noMatches';
  const emptyDescription = { 'loops.noAttention':'loops.noAttentionDesc','loops.noArchived':'loops.noArchivedDesc','loops.empty':'loops.emptyDesc','loops.noMatches':'loops.noMatchesDesc' }[emptyTitle];
  const agentName = id => [...targets.agents,...targets.routes].find(a=>a.id===id)?.name || id;
  const targetEntry = detail && targets.agents.find(a=>a.id===detail.target);
  return <div className={`${embedded ? 'px-2.5 py-3 min-w-0' : 'h-full overflow-y-auto p-4 md:p-6'} text-zinc-900 dark:text-zinc-100`}>
    <header className="flex flex-wrap items-start justify-between gap-4 mb-5"><div className="flex-1">{!embedded && <h1 className="text-2xl font-semibold tracking-tight">{t('loops.title')}</h1>}<p className="text-sm text-zinc-500 mt-1">{t('loops.intro')}</p></div><button className={primary} onClick={()=>{setForm({});setFormError('');}}>{t('loops.new')}</button></header>
    {(error || sourceError) && <div role="alert" className="mb-4 p-3 rounded-xl bg-amber-50 dark:bg-amber-950 text-amber-800 dark:text-amber-200 text-sm flex flex-wrap gap-2 items-center"><span className="flex-1 break-words">{error || sourceError}</span><button className={button} onClick={()=>{load();loadTargets();}}>{t('loops.refresh')}</button></div>}
    {notice && <p role="status" className="text-sm text-blue-600 mb-3">{notice}</p>}
    <div className={`grid gap-5 ${selected?'lg:grid-cols-[minmax(250px,1fr)_minmax(0,2fr)]':''}`}>
      <section className={`${selected?'hidden lg:block':''} min-w-0`}>
        <div className="flex flex-wrap gap-2 mb-3" role="tablist"><button role="tab" aria-selected={filter==='all'} className={`${button} ${filter==='all'?'bg-zinc-100 dark:bg-zinc-800':''}`} onClick={()=>setFilter('all')}>{t('loops.all')} · {rows.filter(r=>!r.archived).length}</button><button role="tab" aria-selected={filter==='attention'} className={`${button} ${filter==='attention'?'bg-amber-50 dark:bg-amber-950 text-amber-700 dark:text-amber-200':''}`} onClick={()=>setFilter('attention')}>{t('loops.attention')} · {attention}</button><button role="tab" aria-selected={filter==='archived'} className={button} onClick={()=>setFilter('archived')}>{t('loops.archived')}</button></div>
        <input type="search" aria-label={t('loops.search')} className={`${field} mb-3`} value={query} placeholder={t('loops.search')} onChange={e=>setQuery(e.target.value)} />
        {!loaded&&!error&&<p className="text-sm text-zinc-500 p-5">{t('common.loading')}</p>}
        {loaded&&!visible.length&&<div className={`${card} p-8 text-center`}><h2 className="font-medium">{t(emptyTitle)}</h2><p className="text-sm text-zinc-500 mt-2">{t(emptyDescription)}</p></div>}
        <div className={`grid gap-3 ${!selected?'xl:grid-cols-2':''}`}>{visible.map(row=><button key={row.id} onClick={()=>setSelected(row.id)} className={`${card} p-4 text-left hover:border-blue-400 min-w-0 ${selected===row.id?'ring-2 ring-blue-500':''}`}>
          <div className="flex gap-2 justify-between items-start"><h2 className="font-semibold break-words">{row.name}</h2><span className={`text-xs whitespace-nowrap rounded-full px-2 py-1 ${row.needs_attention?'bg-amber-50 text-amber-700 dark:bg-amber-950 dark:text-amber-200':active(row.lastRun)?'bg-blue-50 text-blue-700 dark:bg-blue-950 dark:text-blue-200':'bg-zinc-100 text-zinc-500 dark:bg-zinc-800'}`}>{t(row.archived?'loops.archived':row.needs_attention?'loops.attention':active(row.lastRun)?`loops.${row.lastRun.status}`:row.enabled?'loops.enabled':'loops.paused')}</span></div>
          <p className="text-sm text-zinc-500 mt-2 truncate">{agentName(row.target)} · <TriggerText trigger={row.trigger} t={t}/></p>
          <p className="text-sm text-zinc-600 dark:text-zinc-400 mt-3 line-clamp-2">{row.lastRun?.summary || row.lastRun?.error || row.prompt}</p>
          <div className="text-xs text-zinc-400 mt-3">{row.lastRun?`${t(`loops.${row.lastRun.status}`)} · ${date(row.lastRun.created_at)}`:t('loops.noRuns')}</div>
        </button>)}</div>
      </section>
      {selected && <section className="min-w-0">
        <button className={`${button} mb-3 lg:hidden`} onClick={()=>setSelected(null)}>‹ {t('loops.back')}</button>
        {!detail?<p className="text-sm text-zinc-500">{t('common.loading')}</p>:<div className="space-y-4">
          <div className={`${card} p-5`}><div className="flex flex-wrap items-start justify-between gap-3"><h2 className="text-xl font-semibold break-words">{detail.name}</h2><button className={button} disabled={detail.archived} onClick={()=>{setForm(detail);setFormError('');}}>{t('loops.edit')}</button></div>
            <p className="text-sm text-zinc-500 mt-2 break-words">{agentName(detail.target)}{targetEntry?.device?` · ${targetEntry.community?t('loops.community'):targetEntry.device}`:''} · <TriggerText trigger={detail.trigger} t={t}/></p>
            <p className="whitespace-pre-wrap break-words text-sm leading-relaxed mt-4">{detail.prompt}</p>
            <p className="text-xs text-zinc-500 mt-4">{t('loops.hostNote',{host:detail.host})}</p><p className="text-xs text-zinc-400 mt-1">{t('loops.timezone',{zone:detail.timezone})}{detail.next_run?` · ${t('loops.next')} ${date(detail.next_run)}`:''}{detail.working_dir?` · ${detail.working_dir}`:''}</p>
            <div className="flex flex-wrap gap-2 mt-4"><button className={primary} disabled={busy||detail.archived||active(detail.lastRun)} onClick={()=>act('run')}>{t(detail.needs_attention?'loops.retry':'loops.run')}</button><button className={button} disabled={busy||detail.archived} onClick={()=>act('pause',{enabled:!detail.enabled})}>{t(detail.enabled?'loops.pause':'loops.resume')}</button>{active(detail.lastRun)&&<button className={button} disabled={busy||!detail.lastRun.task_id} onClick={()=>act('cancel')}>{t('loops.stop')}</button>}<button className={button} disabled={busy} onClick={()=>act('archive',{archived:!detail.archived})}>{t(detail.archived?'loops.restore':'loops.archive')}</button>{detail.trigger.kind==='event'&&<button className={button} onClick={showEvents}>{t('loops.eventSetup')}</button>}</div>
          </div>
          {detail.needs_attention&&<div role="status" className="rounded-xl p-4 bg-amber-50 dark:bg-amber-950 text-amber-800 dark:text-amber-200 text-sm"><p>{t('loops.failureHint')}</p><button className={`${button} mt-3`} disabled={busy} onClick={()=>act('acknowledge')}>{t('loops.reviewed')}</button></div>}
          {events&&<div className={`${card} p-4 space-y-3`}><h3 className="font-medium">{t('loops.eventSetup')}</h3><p className="text-sm text-zinc-500">{t('loops.eventHint')}</p><code className="block text-xs break-all">{events.url}</code><pre className="text-xs p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 overflow-x-auto">{'{\n  \"event_id\": \"update-001\",\n  \"payload\": {\"message\": \"new update\"}\n}'}</pre><div className="flex flex-wrap gap-2"><button className={button} onClick={()=>copy(events.url)}>{t('loops.copyAddress')}</button><button className={button} onClick={()=>copy(events.token)}>{t('loops.copyToken')}</button></div><p className="text-xs text-zinc-500">{t('loops.eventSecretHint')}</p></div>}
          <div className={`${card} p-4`}><h3 className="font-semibold mb-3">{t('loops.history')}</h3>{!detail.runs.length?<p className="text-sm text-zinc-500">{t('loops.noRuns')}</p>:<><div className="flex gap-2 overflow-x-auto pb-3">{allRuns.map(run=><button key={run.id} className={`${button} shrink-0 text-left ${chosenRun?.id===run.id?'border-blue-500 bg-blue-50 dark:bg-blue-950':''}`} onClick={()=>setViewRun(run.id)}><span className="block">{t(`loops.${run.status}`)}</span><span className="text-xs text-zinc-500">{date(run.created_at)}</span></button>)}</div>{(olderHasMore??detail.hasMore)&&<button className={`${button} mb-3`} disabled={busy} onClick={loadMore}>{t('loops.moreHistory')}</button>}
            {chosenRun&&<div className="pt-3 border-t border-zinc-100 dark:border-zinc-800"><h4 className="text-sm font-medium mb-2">{t('loops.result')}</h4>{chosenRun.error&&<p className="text-sm text-amber-700 dark:text-amber-300 whitespace-pre-wrap break-words mb-3">{chosenRun.error}</p>}<div className="text-sm whitespace-pre-wrap break-words leading-relaxed">{String(task?.result?.summary || task?.result?.output || chosenRun.summary || '') || (active(chosenRun)?t(`loops.${chosenRun.status}`):'—')}</div>{task?.result&&(task.result.files?.length||task.result.artifacts?.length)?<div className="mt-4"><ExecutionResult result={{...task.result,success:chosenRun.status==='completed'}} task={task}/></div>:null}{chosenRun.task_id&&<p className="text-xs text-zinc-400 mt-4 break-all">{t('loops.taskId')} · {chosenRun.task_id}</p>}</div>}</>}
          </div>
          <div className={`${card} p-4`}><h3 className="font-semibold mb-2">{t('loops.feedback')}</h3><p className="text-xs text-zinc-500 mb-3">{t('loops.memory')}</p><textarea className={`${field} min-h-24`} aria-label={t('loops.feedback')} maxLength={6000} value={feedback} placeholder={t('loops.feedbackHint')} onChange={e=>setFeedback(e.target.value)}/><button className={`${button} mt-3`} disabled={busy} onClick={async()=>{await act('feedback',{feedback});}}>{t('loops.saveFeedback')}</button></div>
        </div>}
      </section>}
    </div>
    {form && location.pathname === path && createPortal(<Form key={form.id||'new'} initial={form} targets={targets} busy={busy} error={formError} onSave={save} onClose={()=>setForm(null)} t={t}/>, document.body)}
  </div>;
}
