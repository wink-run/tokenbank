import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import { loopApi } from '../api/loops';
import LoopBuilder, {PhaseBar,question} from './LoopBuilder';
import {assignments,buildSeed,priorityBuild} from '../lib/loop-board.mjs';
import GuardianChat from '../components/GuardianChat';
import { useDisplayPolling, usePageActive } from '../hooks/usePageActivity';
import { DEFAULT_SCENE, draftFor, sceneHealth, partitionScenes, shouldDraft, workspaceFocus, workOrder, goalEvidence, workforce, businessFeed, productionCounts } from '../lib/loop-board.mjs';
import WorkHome from '../mobile/WorkHome';
import { isNativeApp } from '../platform/native';
import { useLang } from '../store/lang';
import { LoopForm, TriggerText, WebhookPanel } from './Loops';

const panel = 'rounded-2xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-zinc-900';
const action = 'tb-press min-h-10 px-2 rounded-xl text-sm font-medium text-blue-600 dark:text-blue-400 hover:bg-blue-500/10 disabled:opacity-50';
const primary = 'tb-press min-h-10 px-4 rounded-xl text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50';
const field = 'block w-full min-h-11 mt-1 p-2 border border-zinc-200 dark:border-zinc-700 bg-transparent rounded-lg';
const subtle = 'text-xs leading-5 text-zinc-500 dark:text-zinc-400';

function FactorySummary({scenes,t}) {
  const [data,setData] = useState(null);
  useDisplayPolling(async()=>{
    try { setData(await loopApi('factoryResources')); }
    catch { setData({}); }
  },120000);
  const goals = scenes.filter(s=>s.goal);
  const metric = n => !data ? '…' : n==null ? t('board.unknown') : n.toLocaleString();
  const items = [
    ['loopCount',scenes.reduce((n,s)=>n+s.loops.length,0)],
    ['goals',goals.length ? goals.filter(s=>s.review?.confirmed).length+' / '+goals.length : t('board.noGoals')],
    ['agents',metric(data?.agents)],['usage',metric(data?.tokens)],
  ];
  return <dl className="grid grid-cols-2 gap-4 py-2">
      {items.map(([name,n])=><div key={name}><dt className={subtle}>{t('board.'+name)}</dt><dd className="font-semibold tabular-nums break-words">{n}</dd></div>)}
      <div className={subtle+' col-span-full'}><dt className="sr-only">{t('board.factory')}</dt><dd>{t('board.scope')}
        {!!data?.unmetered && <span className="text-amber-700 dark:text-amber-300"> {t('board.unmetered',{n:data.unmetered})}</span>}
      </dd></div>
  </dl>;
}

function GoalReview({scene,edit,busy,t}) {
  const [error,setError] = useState('');
  const confirmed = scene.review.confirmed;
  const evidence = goalEvidence(scene);
  async function submit() {
    setError('');
    try {
      await edit('sceneReview',{id:scene.id,version:scene.version,revision:scene.review.revision,
        runId:evidence?.lastRun.id,confirmed:!confirmed});
    } catch(e) { setError(e.message); }
  }
  return <div className="mt-3 text-sm">
    <span>{t(confirmed?'board.met':'board.pending')}</span>
    {(confirmed || evidence) && <button disabled={busy} className={action} onClick={submit}>{t(confirmed?'board.undo':'board.confirm')}</button>}
    {!confirmed && <p className={subtle+' break-words'}>{evidence
      ? t('board.basis',{name:evidence.name})+' · '+(evidence.lastRun.summary || evidence.lastRun.id)
      : t('board.wait')}</p>}
    {error && <p role="alert" className="text-red-600">{error}</p>}
  </div>;
}

function SceneEditor({ scene, candidates, onSubmit, onClose, busy, error, t }) {
  const [name,setName] = useState(scene.name);
  const [goal,setGoal] = useState(scene.goal);
  const [problem,setProblem] = useState(scene.problem || '');
  const [criteria,setCriteria] = useState(scene.criteria || '');
  const [loopId,setLoopId] = useState('');
  const ref = {id:scene.id, version:scene.version};
  return <div className="mt-3 border-t border-zinc-200 dark:border-zinc-700 pt-3 space-y-3 text-sm">
    <form className="space-y-2" onSubmit={e=>{ e.preventDefault(); onSubmit('sceneEdit',{...ref,name,goal,problem:problem.trim(),criteria:criteria.trim()}); }}>
      <label className="block">{t('board.name')}<input className={field} value={name} maxLength={60} required onChange={e=>setName(e.target.value)} /></label>
      <label className="block">{t('board.goal')}<textarea className={field} value={goal} maxLength={300} required onChange={e=>setGoal(e.target.value)} /></label>
      {scene.criteria!=null && <>
        <label className="block">{t('board.problem')}<textarea className={field} value={problem} maxLength={500} onChange={e=>setProblem(e.target.value)}/></label>
        <label className="block">{t('board.criteria')}<textarea className={field} value={criteria} maxLength={300} onChange={e=>setCriteria(e.target.value)}/></label>
        <p className={subtle}>{t('board.scopeHint')}</p>
      </>}
      <button className={primary} disabled={busy || !name.trim() || !goal.trim()}>{t('loops.save')}</button>
      <button type="button" className={action} onClick={onClose} disabled={busy}>{t('loops.cancel')}</button>
    </form>
    {!!candidates.length && <form onSubmit={e=>{e.preventDefault();onSubmit('sceneJoin',{...ref,loopId});}}>
      <label>{t('board.link')}<select required className={field} value={loopId} onChange={e=>setLoopId(e.target.value)}>
        <option value="">{t('board.pick')}</option>
        {candidates.map(row=><option key={row.id} value={row.id}>{row.name} · {row.target} · {row.id.slice(-6)}</option>)}
      </select></label>
      <p className={subtle}>{t('board.linkHint')}</p>
      <button className={action} disabled={busy || !loopId || name!==scene.name || goal!==scene.goal || problem!==(scene.problem||'') || criteria!==(scene.criteria||'')}>{t('board.link')}</button>
    </form>}
    <details className="pt-2">
      <summary className="cursor-pointer">{t('board.retire')}</summary>
      {scene.loops.map(row=><div key={row.id} className="flex gap-2 items-center justify-between">
        <span className="truncate">{row.name}</span>
        <button className={action+' shrink-0'} disabled={busy || !!row.pendingCount} onClick={()=>{
          if(window.confirm(t('board.retireConfirm',{name:row.name}))) onSubmit('archive',{id:row.id,archived:true});
        }}>{t('loops.archive')}</button>
      </div>)}
    </details>
    {error && <p role="alert" className="text-red-600 break-words">{error}</p>}
  </div>;
}

const paths = {
  group:'M3 4h18v16H3z M7 8h4v4H7z M14 8h3 M14 12h3 M7 16h10',
  branch:'M4 7a2 2 0 1 1 4 0 2 2 0 1 1-4 0 M16 7a2 2 0 1 1 4 0 2 2 0 1 1-4 0 M6 9v10m12-10v2q0 4-4 4H6',
  ask:'M4 5h15v11H9l-5 4z M8 9h7 M8 12h4',
  runtime:'M12 17H3V5h16v4 M7 20h5 M9 17v3 M15 11h6v10h-6z',
  api:'m7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16',
  results:'M3 12a9 9 0 1 0 2-6L3 8m0-5v5h5m4 0v5l3 2',
  schedule:'M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0 M12 7v6h4',
  filter:'M3 6h18M6 12h12m-9 6h6',
  task:'M3 13l4-8h10l4 8v6H3z M3 13h5l2 3h4l2-3h5',
  plus:'M12 5v14M5 12h14', arrow:'M12 20V4m-7 7 7-7 7 7',
  spark:'M2 12c0-8 7-7 10 0s10 8 10 0-7-7-10 0-10 8-10 0z',
};
function Icon({name,size=16}) {
  return <svg width={size} height={size} viewBox="0 0 24 24" className="shrink-0" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={paths[name]}/></svg>;
}
const link='inline-flex items-center justify-center gap-1.5 min-h-9 text-[13px] text-slate-600 dark:text-zinc-300 hover:text-blue-600 dark:hover:text-blue-400 disabled:opacity-50';
const muted='text-[13px] leading-5 text-slate-500 dark:text-zinc-400';
const mark='inline-flex items-center gap-1.5 text-xs whitespace-nowrap';
const dot='inline-block rounded-full w-1.5 h-1.5 bg-current';
const split='divide-y divide-zinc-200/80 dark:divide-zinc-700';
function Sheet({title,children,onClose,busy,t}) {
  const ref=useRef(null);
  useEffect(()=>{
    const dialog=ref.current;
    dialog.showModal();
    return ()=>dialog.close();
  },[]);
  return createPortal(<dialog ref={ref} aria-labelledby="workspace-sheet" onCancel={e=>{e.preventDefault();if(!busy)onClose();}}
    onClick={e=>{if(!busy && e.target===ref.current)onClose();}}
    className={panel+' w-[min(94vw,36rem)] p-0 max-h-[82dvh] text-zinc-900 dark:text-zinc-100 backdrop:bg-slate-950/25 shadow-xl'}>
    <div className="px-4 sm:px-6 pb-5">
      <div className="sticky top-0 z-10 bg-white dark:bg-zinc-900 flex items-center gap-3 py-3">
        <h2 className="text-base font-semibold break-words min-w-0 flex-1" id="workspace-sheet">{title}</h2>
        <button type="button" className={action} disabled={busy} onClick={onClose}>{t('loops.close')} ×</button>
      </div>
      {children}
    </div>
  </dialog>,document.body);
}
function GroupForm({unassigned,edit,busy,t}) {
  const [ids,setIds]=useState([]);
  const [name,setName]=useState(''), [goal,setGoal]=useState('');
  const [error,setError]=useState('');
  return <form className="space-y-3 text-sm" onSubmit={async e=>{
    e.preventDefault(); setError('');
    try { await edit('sceneGroup',{loopIds:ids,name,goal}); } catch(e){ setError(e.message); }
  }}>
    <p className={muted}>{t('board.linkHintShort')}</p>
    <fieldset className={split}>{unassigned.map(row=><label key={row.id} className="flex items-center gap-3 min-h-11 cursor-pointer">
      <input type="checkbox" checked={ids.includes(row.id)} onChange={e=>setIds(e.target.checked?[...ids,row.id]:ids.filter(id=>id!==row.id))}/>
      <span className="break-words min-w-0">{row.name} <span className={muted}>· {row.target} · {row.id.slice(-6)}</span></span>
    </label>)}</fieldset>
    <label className="block">{t('board.name')}<input className={field} required maxLength={60} value={name} onChange={e=>setName(e.target.value)}/></label>
    <label className="block">{t('board.goal')}<textarea className={field} required maxLength={300} value={goal} onChange={e=>setGoal(e.target.value)}/></label>
    {error && <p role="alert" className="text-red-600">{error}</p>}
    <button className={primary} disabled={busy||!ids.length||!name.trim()||!goal.trim()}>{t('board.groupCreate')}</button>
  </form>;
}

function Results({t,openLoop,date}) {
  const [items,setItems]=useState([]), [more,setMore]=useState(true);
  const [loading,setLoading]=useState(false), [error,setError]=useState('');
  async function load(before) {
    setLoading(true);setError('');
    try {
      const data=await loopApi('boardResults',{before});
      setItems(prev=>before?[...prev,...data.items]:data.items);setMore(data.more);
    } catch(e) {setError(e.message);} finally {setLoading(false);}
  }
  useEffect(()=>{load();},[]);
  return <div className={split}>
    <p className={muted+' pb-2'}>{t('board.historyScope')}</p>
    {items.map(r=><div key={r.id} className="py-3 text-sm break-words">
      <button onClick={()=>openLoop(r.loop_id)} className="text-left font-medium hover:text-blue-600">{r.name} ›</button>
      <span className={muted+' ml-2'}>{date(r.finished_at)}</span>
      <p className="whitespace-pre-wrap mt-1">{r.summary || t('loops.completed')}</p>
    </div>)}
    {error && <p role="alert" className="text-red-600">{error}</p>}
    {!items.length && !more && <p className="py-3 text-sm">{t('board.none')}</p>}
    {more && <button className={action} disabled={loading} onClick={()=>load(items.at(-1)?.id)}>{t(loading?'loops.working':error?'board.refresh':'loops.moreHistory')}</button>}
  </div>;
}

function Execution({scene,t,openLoop}) {
  const [targets,setTargets]=useState(null);
  useEffect(()=>{
    let live=true;
    loopApi('targets').then(data=>{if(live)setTargets(data);}).catch(()=>{if(live)setTargets({});});
    return ()=>{live=false;};
  },[]);
  return <div className={split}>
    <p className={muted+' pb-3'}>{t('board.configured')}</p>
    {scene.loops.map(l=>{
      const route=targets?.routes?.find(r=>r.id===l.target);
      const agent=targets?.agents?.find(a=>a.id===l.target);
      return <button key={l.id} className="w-full text-left py-3 text-sm break-words" onClick={()=>openLoop(l.id)}>
        <b className="font-medium">{l.name} ›</b>
        <span className={muted+' block'}>{route ? [t('loops.routes'),route.name,t('board.'+(l.collaboration||'defaultMode'))].join(' · ')
          : agent ? [agent.name,agent.device,agent.offline && t('loops.offline')].filter(Boolean).join(' · ')
          : l.target+' · '+t(targets?'board.unknown':'loops.working')}</span>
      </button>;
    })}
  </div>;
}
function GroupApi({scene,t,begin,busy}) {
  const [selected,setSelected]=useState('');
  const events=scene.loops.filter(l=>l.trigger.kind==='event');
  return <>
    <p className={muted}>{t('board.apiScope')}</p>
    {events.map(l=><div key={l.id}>
      <button className={action+' text-left'} aria-expanded={selected===l.id} onClick={()=>setSelected(selected===l.id?'':l.id)}>{l.name} · {t('loops.eventSetup')} ›</button>
      {selected===l.id && <WebhookPanel row={l} t={t}/>}
    </div>)}
    {!events.length && <p className="text-sm mt-4">{t('board.noEvent')}</p>}
    <button className={action+' mt-2'} disabled={busy} onClick={()=>begin(scene,'event')}>＋ {t('board.addEvent')}</button>
  </>;
}

function Status({loops,t}) {
  const {running,enabled,attention}=sceneHealth(loops);
  if (!attention && loops.some(row=>row.pendingCount)) return <span className={mark+' text-amber-700 dark:text-amber-300'}><span className={dot}/>{t('board.pendingNode')}</span>;
  const color=attention?'text-amber-700 dark:text-amber-400':running?'text-blue-600':enabled?'text-emerald-600':'text-zinc-500';
  return <span className={mark+' '+color}><span className={dot}/>{t(attention?'loops.attention':running?'loops.running':enabled?'loops.enabled':'loops.paused')}</span>;
}
function resultText(row,t) {
  const run=row.lastRun;
  if (!run) return t('loops.noRuns');
  if (run.waiting) return t('loops.wait.'+run.waiting);
  if (run.status==='failed') return t('loops.failed')+' · '+t('board.'+(run.issue||'inspect'));
  return run.status==='completed' && run.summary ? run.summary : t('loops.'+run.status);
}
function LoopLine({row,rows,t,date,edit,busy,openLoop,schedule=false,show,assist}) {
  const [error,setError]=useState('');
  const run=row.lastRun;
  const failed=run?.status==='failed';
  const running=['starting','running'].includes(run?.status);
  async function act(retry) {
    if (retry && !window.confirm(t('loops.retryConfirm'))) return;
    if (!retry && !row.enabled && !window.confirm(t('loops.resumeConfirm'))) return;
    setError('');
    try { await edit(retry?'retry':'pause',retry?{id:row.id,runId:run.id}:{id:row.id,enabled:!row.enabled}); }
    catch(e){setError(e.message);}
  }
  return <div className="flex gap-x-4 items-center py-3 flex-wrap">
    <button className="flex-1 min-w-[min(100%,12rem)] text-left break-words" onClick={()=>openLoop(row.id)}>
      <span className="flex items-center flex-wrap gap-2 text-sm"><b className="font-medium break-all">{row.name} ›</b><Status loops={[row]} t={t}/></span>
      <span className={muted+' block mt-1'}><TriggerText rows={rows} targets={{agents:[]}} trigger={row.trigger} t={t}/>
        {row.enabled && row.next_run!=null && ' · '+t('board.next')+' '+date(row.next_run)}
        {!!row.queued && ' · '+t('loops.queued',{count:row.queued})}
      </span>
      {!schedule && <span className={muted+' block truncate'}>{run ? run.executor || t('board.unknown') : row.target}
        {run && ' · '+date(run.finished_at || run.created_at)+' · '+run.id.slice(-8)}
        {run?.sourceRun && ' · '+t('board.fromRun',{id:run.sourceRun.slice(-8)})}
        {run?.sentFeedback && ' · '+t('loops.sentFeedback')}
      </span>}
      {!schedule && row.decision && <span className={muted+' block'}>{t('board.decision.'+row.decision)} · {date(row.decidedAt)}</span>}
      {!schedule && <span className={(failed?'text-amber-700 dark:text-amber-400':muted)+' line-clamp-2 mt-1 text-[13px]'}>{resultText(row,t)}</span>}
    </button>
    <div className="flex items-center flex-wrap gap-3">
      {!!row.pendingCount && <button className={action} onClick={()=>show('approval',row)}>{t('board.waitingCount',{n:row.pendingCount})}</button>}
      {failed && !schedule && <button className={action} onClick={()=>assist(row,'diagnose')}>{t('board.diagnose')}</button>}
      {failed && !schedule && <button className={link+' !text-blue-600'} disabled={busy} onClick={()=>act(true)}>{t('board.retry')}</button>}
      {row.trigger.kind!=='manual' && <button className={link} disabled={busy||running} onClick={()=>act(false)}>{t(row.enabled?'board.pause':'board.resume')}</button>}
      <button className={link} onClick={()=>openLoop(row.id)}>{t('board.detail')} ›</button>
    </div>
    {failed && !schedule && <p className={subtle+' basis-full mt-2'}>{t('board.fix.'+(run.issue || 'inspect'))}</p>}
    {error && <p role="alert" className="basis-full text-red-600 text-sm">{error}</p>}
  </div>;
}

function Workforce({activity,groups,openLoop,t}) {
  const staff=workforce(activity);
  if (!staff) return <p>{t('board.activityUnknown')}</p>;
  const assignments=new Map(groups.flatMap(group=>group.loops.map(row=>[row.id,{group,row}])));
  return <>
    <p className={muted}>{t('board.agentScope')}</p>
    {staff.uncertain && <p className="text-sm text-amber-700 mt-2">{t('board.unverified')}</p>}
    {!staff.agents.length && <p className="mt-4">{t('board.noActive')}</p>}
    <div className={split}>{staff.agents.map(agent=>{
      const work=staff.work.filter(task=>task.agent===agent);
      return <div key={agent} className="py-3 text-sm">
        <div className="flex gap-2 items-center">
          <span className={dot+' text-teal-600'}/><strong className="break-all">{agent}</strong>
          <span className={muted+' ml-auto shrink-0'}>{t('board.tasks',{n:work.length})}</span>
        </div>
        {work.map(({loopId,delegated},i)=>{
          const job=assignments.get(loopId);
          return job ? <button className={link+' w-full !justify-start text-left'} key={i} onClick={()=>openLoop(loopId)}>
            <span className="truncate">{job.group.name} · {job.row.name}</span>
            <span className="shrink-0 text-blue-600">{t(delegated?'board.worker':'board.lead')} ›</span>
          </button> : <p className={muted+' mt-1'} key={i}>{t('board.outside')}</p>;
        })}
      </div>;
    })}</div>
  </>;
}

function report(item,t,date) {
  const {row,group,kind,target,alert}=item;
  const name=target==='more'?group.name:row.name;
  if (!alert) return t('board.live.'+kind,{name,n:row.queued,time:date(row.next_run)});
  const upstream=group.loops.find(l=>l.id===row.trigger.loopId);
  return t('manager.'+kind,{name,source:upstream?.name||group.name,
    reason:t('board.'+(row.lastRun?.issue||'inspect')),n:row.pendingCount});
}

function upstreamSummary(group,row) {
  const upstream=group.loops.find(l=>l.id===row.trigger.loopId);
  const source=upstream?.lastRun;
  return source && source.id===row.pendingRun ? source.summary?.split('\n')[0] : '';
}

function Update({item,t,date,show,openLoop,compact=false}) {
  const {row,group,kind,target,affected,alert}=item;
  const message=report(item,t,date);
  const evidence=compact && kind==='approval' && upstreamSummary(group,row);
  const impact=affected?.length?t(affected.length===1?'board.impactOne':'board.impact',{name:affected[0],n:affected.length}):'';
  const label=target==='approval'?'checkNow':target==='more'?'inspectGoal':kind==='failure'?'resolve':'control';
  const open=()=>target==='control' && !row.controlKey?openLoop(row.id):show(target,target==='more'?group:row);
  return <button type="button" className={'w-full flex gap-3 items-center text-left hover:bg-slate-500/5 '+(compact?'py-2 rounded-lg':'py-3')} onClick={open}>
    <span className={'shrink-0 '+dot+' '+(alert?'text-amber-500':'text-teal-600')}/>
    <span className="flex-1 min-w-0 text-[13px] leading-5 break-words">
      <span className={compact?'line-clamp-3':'block'}>
        {target!=='more' && <strong className="font-medium">{group.name} · </strong>}{message}
        {evidence && <span className={muted+' block truncate'}>{evidence}</span>}
        {kind==='completed' && row.lastRun?.summary && <span> · {row.lastRun.summary.split('\n')[0]}</span>}
        {impact && <span className="text-amber-700 dark:text-amber-300"> · {impact}</span>}
      </span>
      {!compact && <span className={subtle+' block'}>{alert && kind==='failure'?t('board.fix.'+(row.lastRun?.issue||'inspect')):
        item.at && kind!=='planned'?date(item.at):group.goal}</span>}
    </span>
    <span className="shrink-0 text-blue-600 dark:text-blue-400 font-medium text-[13px]">{t('board.'+label)} ›</span>
  </button>;
}

function Intervention({row,group,activity,impact,edit,show,t,date,openLoop,busy,offline,assist}) {
  const [choice,setChoice]=useState(null), [note,setNote]=useState('');
  const [error,setError]=useState(''), [receipt,setReceipt]=useState('');
  const run=row.lastRun, staff=workforce(activity,[row]);
  const active=['starting','running'].includes(run?.status);
  const changed=choice && choice.key!==row.controlKey;
  function choose(action) {
    setError('');setReceipt('');
    setChoice(action?{action,key:row.controlKey,runId:run?.id}:null);
  }
  async function apply() {
    if (busy || changed || offline) return;
    const {action,key,runId}=choice;
    const op=action==='cancel'||action==='retry'?action:'intervene';
    setError('');
    try {
      await edit(op,{id:row.id,controlKey:key,runId,action,...(action==='append'?{note}:{})});
      setChoice(null);setNote('');setReceipt(t('board.receipt.'+action));
    } catch(e) {setError(e.message);}
  }
  const actions=[];
  if (active && run.status==='running' && !run.stopping) actions.push('cancel');
  if (run?.status==='failed' || run?.status==='cancelled') actions.push('retry');
  if (row.trigger.kind!=='manual') actions.push(row.enabled?'pause':'resume');
  actions.push('append');
  return <div className="space-y-3 text-sm pb-1">
    <div className="flex flex-wrap items-center gap-x-3">
      <strong className="break-words">{row.name}</strong>
      <span className={muted}>{t(row.enabled?'loops.enabled':'loops.paused')}</span>
      {row.next_run && row.enabled && <span className={muted}>{t('board.next')} · {date(row.next_run)}</span>}
    </div>
    {group.goal && <p className={muted+' break-words'}>{group.goal}</p>}
    <div className="p-3 rounded-xl bg-slate-50 dark:bg-zinc-800 space-y-1">
      <p className="flex flex-wrap items-center justify-between gap-1">
        <b className={run?.waiting || run?.status==='failed'?'text-amber-700 dark:text-amber-300':'font-medium'}>
          {run?.stopping?t('loops.wait.cancel'):run?.status==='completed'?t('loops.completed'):resultText(row,t)}
        </b>
        {run && <span className={subtle}>{date(run.finished_at || run.created_at)} · #{run.id.slice(-8)}</span>}
      </p>
      {run?.summary && <p className="text-[13px] whitespace-pre-wrap break-words select-text">{run.summary}</p>}
      {run?.issue && <p className={muted}>{t('board.fix.'+run.issue)}</p>}
      {!!impact?.length && <p className="text-amber-700 dark:text-amber-300 text-[13px] break-words">{t('board.affected',{n:impact.length})} · {impact.join(' · ')}</p>}
      {active && staff?.work.length ? staff.work.map(({agent,delegated,last},i)=><div key={i} className="flex items-center gap-x-2 text-[13px] flex-wrap pt-1">
        <span className={dot+' text-teal-600'}/><span className="break-all">{agent}</span>
        <span className={subtle}>{t(delegated?'board.worker':'board.lead')}</span>
        {last && <span className={subtle+' ml-auto'}>{t('board.step.'+last.kind)} · {date(last.at)}</span>}
      </div>) : <p className={subtle+' break-all'}>{t('board.executorLabel')} · {run?.executor || row.target}</p>}
      {!!row.queued && <p className={muted}>{t('loops.queued',{count:row.queued})}</p>}
    </div>
    {!!row.pendingCount && <button className={action} disabled={busy || offline} onClick={()=>show('approval',row)}>{t('board.waitingCount',{n:row.pendingCount})} ›</button>}
    {offline && <p role="alert">{t('board.offline')}</p>}
    {receipt && <p role="status" className="text-teal-700 dark:text-teal-300">{receipt}</p>}
    {!choice ? <>
      <div className="flex flex-wrap gap-2">{actions.map(key=><button key={key} className={action+' border border-slate-200 dark:border-zinc-700'} disabled={busy||offline} onClick={()=>choose(key)}>{t('board.act.'+key)}</button>)}</div>
      {active && <p className={subtle}>{t('loops.pauseHint')}</p>}
    </> : <div className="rounded-xl border border-slate-200 dark:border-zinc-700 p-3 space-y-2">
      <p className="font-medium">{t('board.act.'+choice.action)} · {row.name}</p>
      <p className={muted}>{t('board.confirm.'+choice.action)}</p>
      {choice.action==='append' && <textarea aria-label={t('board.act.append')} className={field} maxLength={1000} value={note} onChange={e=>setNote(e.target.value)} placeholder={t('loops.feedbackHint')}/>}
      {changed && <p role="alert" className="text-amber-700">{t('board.recheck')}</p>}
      <div className="flex gap-3">
        <button className={primary} disabled={busy || offline || !!changed || (choice.action==='append' && !note.trim())} onClick={apply}>{t('board.apply.'+choice.action)}</button>
        <button className={action} disabled={busy} onClick={()=>choose(null)}>{t('loops.cancel')}</button>
      </div>
    </div>}
    {error && <p role="alert" className="text-red-600 break-words">{error}</p>}
    <div className="flex items-center flex-wrap gap-4 border-t border-slate-200 dark:border-zinc-700 pt-2">
      <button className={link} onClick={()=>show('log',group)}>{t('board.log')}</button>
      <button className={link} disabled={busy||offline} onClick={()=>assist(row,run?.issue?'diagnose':'progress')}>{t('board.ask')}</button>
      <button className={link+' ml-auto'} onClick={()=>openLoop(row.id)}>{t('board.detail')} ›</button>
    </div>
  </div>;
}

function Focus({groups,show,date,t}) {
  const focus=workspaceFocus(groups);
  if (!focus) return null;
  const {kind,row,scene,count}=focus;
  const actionKey={
    approval:'checkNow',attention:'todo',review:'inspectGoal',running:'schedule',organize:'groupCreate',
    next:'schedule',paused:'schedule',onDemand:'allSchedules',
  }[kind];
  const target={approval:'approval',attention:'todo',review:'more',organize:'groupCreate'}[kind] || 'schedule';
  const title=t('board.focus.'+kind,{name:row?.name || scene?.name,n:count,time:date(row?.next_run)});
  return <div className="flex items-center flex-wrap gap-x-3 gap-y-1 mb-4 text-sm">
    <span className="min-w-0 max-w-full flex gap-2 items-center">
      <span className={kind==='attention'?'text-amber-600':'text-teal-600 dark:text-teal-400'}><Icon name={kind==='attention'?'task':'spark'} size={19}/></span>
      <span className="truncate text-slate-700 dark:text-zinc-200" title={title}>{title}</span>
    </span>
    <button className="min-h-8 text-blue-600 dark:text-blue-400 font-medium text-[13px]" onClick={()=>show(target,kind==='approval'?row:scene)}>{t('board.'+actionKey)} ›</button>
  </div>;
}

function DefaultMembers({loops,date,show,t}) {
  const priority=l=>l.pendingCount || l.needs_attention || l.lastRun?.waiting ? 0 : l.lastRun?.status==='running' ? 1 : l.enabled ? 2 : 3;
  const items=[...loops].sort((a,b)=>priority(a)-priority(b) || (a.next_run??Infinity)-(b.next_run??Infinity));
  return <div className="mt-3 mb-1 text-sm">
    <div className={split}>
      {items.slice(0,3).map(row=>{
        const issue=row.lastRun?.status==='failed' || row.lastRun?.waiting;
        const note=row.pendingCount?t('board.waitingCount',{n:row.pendingCount}):issue ? resultText(row,t) : row.lastRun?.status==='running'?t('loops.running'):row.enabled && row.next_run ? t('board.next')+' '+date(row.next_run)
          : t(row.enabled?'loops.'+row.trigger.kind:'loops.paused');
        return <button key={row.id} onClick={()=>row.pendingCount?show('approval',row):show('control',row)}
          className="flex items-center min-h-11 gap-3 w-full text-left hover:text-blue-600">
          <span className="truncate flex-1" title={row.name}>{row.name}</span>
          <span className={'truncate max-w-[55%] text-xs '+(issue?'text-amber-700 dark:text-amber-400':muted)} title={note}>{note}</span>
        </button>;
      })}
    </div>
    {items.length>3 && <button className={link} onClick={()=>show('more',{id:DEFAULT_SCENE})}>{t('board.remaining',{n:items.length-3})} ›</button>}
  </div>;
}

function WorkLog({scene,t,date,openLoop}) {
  const [items,setItems]=useState(null),[error,setError]=useState('');
  useDisplayPolling(async()=>{
    try {
      const data=await loopApi('workLog',{id:scene.id,version:scene.version});
      setItems(data.items);setError('');
    } catch(e){setError(e.message);}
  },10000);
  return <>
    <p className={muted}>{t('board.logHint')}</p>
    {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
    {!error && !items?.length && <p className="py-4 text-sm">{t(items?'board.none':'loops.working')}</p>}
    <ol className="pl-3 mt-3">{items?.map((item,i)=>{
      const run=item.kind==='run';
      const tone=item.status==='failed'?'text-amber-600':run?'text-teal-700 dark:text-teal-300':'text-blue-600 dark:text-blue-400';
      return <li className="relative pl-5 border-l border-slate-200 dark:border-zinc-700 pb-4 text-sm" key={i}>
        <span className={'absolute -left-1 top-1 rounded-full bg-current h-2 w-2 '+tone}/>
        <div className="flex flex-wrap gap-2 items-baseline">
          <time className={muted}>{date(item.at)}</time>
          <strong className={tone}>{t((run?'loops.':item.kind==='control'?'board.controlLog.':item.kind==='decision'?'board.log.':'board.decision.')+item.status)}</strong>
          {item.loop_id ? <button className="text-left break-all hover:underline" onClick={()=>openLoop(item.loop_id)}>{item.name} ›</button>:item.name}
        </div>
        <p className={subtle+' break-words'}>{[item.executor,item.version && 'v'+item.version,item.id && '#'+item.id.slice(-8),
          item.source && t('board.fromRun',{id:item.source.slice(-8)}),item.retry_of && t('board.retried',{id:item.retry_of.slice(-8)})].filter(Boolean).join(' · ')}</p>
        {item.summary && <p className="mt-1 whitespace-pre-wrap break-words select-text">{item.summary}</p>}
      </li>;
    })}</ol>
  </>;
}

// Show the latest observation per loop. Connect only configured dependencies.
function WorkTrace({scene,t,date,show,staff}) {
  const ordered=workOrder(scene.loops);
  return <ol className="mt-1 mb-2">
    {ordered.slice(0,4).map(row=>{
      const run=row.lastRun, needs=row.pendingCount>0;
      const parent=ordered.find(l=>l.id===row.trigger.loopId);
      const workers=workforce(staff,[row])?.agents || [];
      const active=run && ['starting','running'].includes(run.status);
      const warn=row.needs_attention || run?.waiting;
      const tone=warn?'text-amber-700 dark:text-amber-400':active?'text-blue-600':
        run?.status==='completed'?'text-teal-700 dark:text-teal-400':muted;
      const note=needs && !run?t('loops.noRuns'):warn?resultText(row,t):
        active?t('loops.'+run.status):!row.enabled?t('loops.paused'):run?t('loops.'+run.status):parent?t('loops.noRuns'):
        row.next_run?date(row.next_run):t('loops.'+row.trigger.kind);
      return <li key={row.id} className="py-2">
        {parent && row.trigger.kind==='loopCompleted' && <div className={muted+' flex items-center gap-2 mb-2 text-xs'}>
          <span className="w-6 text-center" aria-hidden>↓</span>
          <span className="truncate">{t('board.afterLoop',{name:parent.name})}</span>
          <span className="flex-1 border-t border-current opacity-20"/>
        </div>}
        {parent && row.trigger.kind==='loopApproved' && <button onClick={()=>needs?show('approval',row):show('more',scene)}
          className={'flex items-center gap-2 w-full text-xs mb-3 '+(needs?'bg-amber-500/10 text-amber-800 dark:text-amber-300 py-3 pr-3 rounded-lg':muted)}>
          <span className="w-6" aria-hidden>↓</span>
          <span>{t('board.reviewNode')}</span>
          <span className="border-t border-dashed border-current opacity-30 flex-1"/>
          <span>{t(needs?'board.checkNow':row.decision?'board.decision.'+row.decision:'board.waitingUpstream')}{needs && ' ›'}</span>
        </button>}
        <button className="flex w-full gap-2 items-start text-left group" onClick={()=>show('control',row)}>
          <span className={'grid place-items-center w-6 h-6 mt-0.5 shrink-0 rounded-full bg-slate-100 dark:bg-zinc-800 '+tone}>
            {warn?'!':active?'…':run?.status==='completed'?'✓':<Icon name="schedule" size={14}/>}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap gap-x-2 justify-between items-baseline">
              <strong className="text-[13px] font-medium truncate group-hover:underline">{row.name}</strong>
              <span className={'text-xs truncate '+tone}>{note}</span>
            </span>
            <span className="block text-xs truncate text-slate-500 dark:text-zinc-400">
              {workers.length ? workers.join(' · ') : run ? run.executor || t('board.unknown') : row.target}
              {parent && row.trigger.kind==='loopApproved' && ' · '+t('board.afterHuman',{name:parent.name})}
              {run?' · '+date(run.finished_at || run.created_at):!parent && ' · '+t('loops.noRuns')}
            </span>
            {run?.status==='completed' && run.summary && <span className="block truncate text-sm mt-1">{run.summary.split('\n')[0]}</span>}
          </span>
        </button>
      </li>;
    })}
    {ordered.length>4 && <li><button className={link} onClick={()=>show('more',scene)}>{t('board.remaining',{n:ordered.length-4})} ›</button></li>}
  </ol>;
}

function Handoff({row,edit,busy,t,date,assist}) {
  const [item,setItem]=useState(null),[note,setNote]=useState(''),[error,setError]=useState('');
  const id=row.id,runId=row.pendingRun;
  useEffect(()=>{
    let cancelled=false;
    loopApi('handoffInspect',{id,runId}).then(v=>{if(!cancelled)setItem(v);})
      .catch(e=>{if(!cancelled)setError(e.message);});
    return ()=>{cancelled=true;};
  },[id,runId]);
  async function submit(decision) {
    if (decision==='approve' && !window.confirm(t('board.releaseConfirm',{name:item.name,target:item.target}))) return;
    if (decision==='skip' && !window.confirm(t('board.skipConfirm'))) return;
    setError('');
    try { await edit('handoffDecide',{id,runId,token:item.token,decision,note}); }
    catch(e){setError(e.message);}
  }
  return <div className="space-y-3 text-sm break-words">
    {!item && !error && <p>{t('loops.working')}</p>}
    {item && <>
      <p className={muted}>{item.source} · {date(item.at)} · {runId.slice(-8)}</p>
      <p className="p-3 text-[13px] whitespace-pre-wrap bg-slate-50 dark:bg-zinc-800 rounded-xl select-text">{item.summary || t('board.noSummary')}</p>
      <h3 className="font-semibold">{t('board.nextAction',{name:item.name,target:item.target})}</h3>
      <p className="whitespace-pre-wrap">{item.instructions}</p>
      {item.feedback && <p className="whitespace-pre-wrap">{t('loops.feedback')} · {item.feedback}</p>}
      <p className={muted}>{t('board.releaseScope')}</p>
      {(item.stale || !row.enabled || !item.enabled) && <p className="text-amber-700">{t(item.stale?'board.stale':'board.resumeFirst')}</p>}
      <div className="flex flex-wrap gap-2">
        <button className={primary} disabled={busy||item.stale||!item.enabled||!row.enabled||!item.summary?.trim()} onClick={()=>submit('approve')}>{t('board.release')}</button>
        <button className={action} disabled={busy} onClick={()=>assist(row,'check')}>{t('board.getAdvice')}</button>
        <button className={link+' ml-auto'} disabled={busy} onClick={()=>submit('skip')}>{t('board.skip')}</button>
      </div>
      {!item.stale && <details>
        <summary className="cursor-pointer">{t('board.sendBack')}</summary>
        <p className={muted+' my-2'}>{t('board.returnHint',{name:item.source})}</p>
        <textarea className={field} maxLength={1000} value={note} aria-label={t('board.sendBack')} onChange={e=>setNote(e.target.value)}/>
        <button className={action} disabled={busy||!note.trim()} onClick={()=>submit('return')}>{t('board.saveReturn')}</button>
      </details>}
    </>}
    {error && <p role="alert" className="text-red-600">{error}</p>}
  </div>;
}

function ManagerNote({item,scope,pinned,select,text,t}) {
  return <button aria-pressed={pinned} onClick={()=>select(scope)}
    className={'w-full rounded-xl flex gap-2 text-left items-center text-[13px] leading-5 px-3 py-2.5 '+(item?.alert?
      'bg-amber-500/10 text-amber-900 dark:text-amber-200':'bg-teal-500/[.08] text-teal-800 dark:text-teal-200')}>
    <span className="shrink-0"><Icon name="spark"/></span>
    <span className="flex-1 break-words"><b>{t('board.guardian')} · </b>{text}</span>
    <span className="shrink-0">{pinned?t('board.unpin'):'›'}</span>
  </button>;
}

function ResourceCount({steps,t}) {
  const {agents,routes}=assignments(steps);
  return <>{agents?t('manager.agents',{n:agents}):!routes?t('manager.unassigned'):''}
    {!!routes && (agents?' · ':'')+t('manager.routes',{n:routes})}</>;
}

function BuildCard({build,t,pinned,select,open,offline}) {

  return <article className={panel+' min-w-0 px-4 sm:px-5 pt-5 pb-2 flex flex-col shadow-sm '+(pinned?'ring-2 ring-teal-500/60':'')}>
    <button className="flex items-center gap-3 text-left" disabled={offline} onClick={open}>
      <span className="w-11 h-11 shrink-0 grid place-items-center rounded-xl bg-blue-500/10 text-blue-600"><Icon name="branch" size={22}/></span>
      <span className="flex-1 min-w-0">
        <strong className="block break-words text-[17px]">{build.name}</strong>
        <span className={muted}>{t('build.total',{n:build.total})} · <ResourceCount steps={build.steps} t={t}/></span>
      </span>
      <span className="text-xs text-blue-600 dark:text-blue-400">{t('build.draft')}</span>
    </button>
    <p className="text-[13px] mt-3 break-words line-clamp-2">{build.goal}</p>
    <div className="my-4"><PhaseBar phase={build.phase} t={t}/></div>
    <div className="space-y-2 mb-4">{build.steps.slice(0,4).map((s,i)=><div className="flex gap-2 items-center text-[13px]" key={i}>
      <span className={muted}>Loop {i+1}</span><span className="truncate flex-1">{s.name||t('build.task')}</span>
      <span className={muted+' max-w-[42%] truncate'}>{s.target||t('manager.unassigned')}</span>
    </div>)}</div>
    <div className="mt-auto">
      {!offline && <ManagerNote scope={build} text={question(build,t)} {...{select,pinned,t}}/>}
      <div className="flex items-center justify-between mt-2">
        <span className={muted}>{t('build.progress',{n:build.accepted,total:build.total})}</span>
        <button className={link+' !text-blue-600 dark:!text-blue-400'} disabled={offline} onClick={open}>{t('build.continue')} ›</button>
      </div>
    </div>
  </article>;
}

function SceneCard({pinned,activity,scene,index,t,date,show,select,hasLog,item,offline}) {
  const {loops}=scene;
  const staff=workforce(activity,loops);
  const fallback=scene.id===DEFAULT_SCENE;
  const {next,enabled}=sceneHealth(loops);
  const totals=productionCounts(loops);
  const awaiting=loops.find(l=>l.pendingCount);
  const inlineReview=awaiting && !fallback && workOrder(loops).slice(0,4).includes(awaiting) && loops.some(l=>l.id===awaiting.trigger.loopId);

  const color=fallback?'bg-slate-100 text-slate-600 dark:bg-zinc-800 dark:text-zinc-300':index%2?'bg-violet-500/10 text-violet-700 dark:text-violet-300':'bg-emerald-500/10 text-teal-700 dark:text-teal-300';
  return <article className={panel+' min-w-0 px-4 sm:px-5 pt-5 pb-2 flex flex-col shadow-sm '+(pinned?'ring-2 ring-teal-500/60':'')}>
    <button className="flex items-center gap-3 w-full text-left" onClick={()=>show('more',scene)}>
      <span className={'w-11 h-11 shrink-0 grid place-items-center rounded-xl '+color}><Icon name={fallback?'group':'branch'} size={22}/></span>
      <span className="min-w-0 flex-1">
        <strong className="block break-words text-[17px] leading-6">{scene.name}</strong>
        <span className={muted}>{t('board.count',{n:loops.length,enabled})} · <ResourceCount steps={loops} t={t}/></span>
      </span>
      <Status loops={loops} t={t}/>
    </button>
    {totals && <div className="flex flex-wrap gap-x-3 items-center text-xs text-slate-500 dark:text-zinc-400 mt-3 text-left py-1">
      <button className="flex flex-wrap items-center gap-x-3 hover:underline" onClick={()=>show('log',scene)}>
      <span>{t('board.day')}</span>
      <span className="text-slate-700 dark:text-zinc-200">{t('board.finished',{n:totals.completed})}</span>
      {!!totals.failed && <span className="text-amber-700 dark:text-amber-400">{t('board.faults',{n:totals.failed})}</span>}
      </button>
      {!!totals.queued && <button onClick={()=>show('inspection',scene)}>{t('loops.queued',{count:totals.queued})}</button>}
      {!!totals.pending && <button className="ml-auto text-amber-700 dark:text-amber-400 hover:underline" onClick={()=>show('approval',awaiting)}>{t('board.toReview',{n:totals.pending})} ›</button>}
    </div>}
    {!!staff?.agents.length && <button className="flex gap-2 items-center py-2 text-left text-[13px] text-teal-700 dark:text-teal-300" onClick={()=>show('workforce',scene)}>
      <span className={dot}/><strong className="shrink-0 font-medium">{t('board.activeAgents',{n:staff.agents.length})}</strong>
      <span className="truncate">· {scene.id===DEFAULT_SCENE?staff.agents.join(' · '):t('board.tasks',{n:staff.work.length})}</span><span className="ml-auto">›</span>
    </button>}
    {fallback ? <DefaultMembers {...{loops,date,show,t}}/> : <>
    {scene.goal!==scene.name && <p className="mt-1 text-[13px] leading-5 text-slate-600 dark:text-zinc-300 line-clamp-2 break-words" title={scene.goal}>{scene.goal || t('board.noGoal')}</p>}
    <WorkTrace {...{scene,t,date,show,staff}}/>
    {next && loops.some(l=>l.lastRun) && <button className={muted+' text-left pt-2 mb-3 border-t border-zinc-200 dark:border-zinc-700 hover:underline truncate'} onClick={()=>show('schedule',scene)}>
      {t('board.next')} · {date(next.next_run)} · {next.name}
    </button>}
    </>}
    <div className="mt-auto">
      {awaiting && !inlineReview && <button className="w-full flex items-center gap-2 rounded-xl text-[13px] p-3 mb-1 bg-amber-500/10 text-amber-800 dark:text-amber-300" onClick={()=>show('approval',awaiting)}>
        <Icon name="task"/><span className="truncate">{t('board.checkBefore',{name:awaiting.name})}</span><span className="ml-auto">›</span></button>}
      {!offline && <ManagerNote scope={scene} {...{item,pinned,select,t}} text={item?report(item,t,date):
        t(enabled?'board.focus.onDemand':'board.focus.paused',{n:enabled})}/>}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-2">
        {scene.goal && (scene.review?.confirmed || goalEvidence(scene)) && <button className={link} onClick={()=>show('more',scene)}>
          <Icon name="task"/>{t(scene.review?.confirmed?'board.met':'board.inspectGoal')}</button>}
        {hasLog && <button className={link} onClick={()=>show('log',scene)}><Icon name="results"/>{t('board.log')}</button>}
        <button className={link+' !text-blue-600 dark:!text-blue-400'} onClick={()=>show('more',scene)}>{t('board.more')}</button>
      </div>
    </div>
  </article>;
}

function Members({scene,unassigned,edit,begin,busy,t,line,show,assist}) {
  const [editing,setEditing]=useState(null), [error,setError]=useState('');
  const close=()=>{setEditing(null);setError('');};
  return <>
    {editing ? <SceneEditor scene={editing} t={t} busy={busy} error={error} onClose={close}
      candidates={unassigned}
      onSubmit={async(op,input)=>{setError('');try{await edit(op,input);close();}catch(e){setError(e.message);}}}/>
      : <>
        <p className="text-sm break-words whitespace-pre-wrap">{scene.id===DEFAULT_SCENE ? t('board.defaultHint') : scene.goal || t('board.noGoal')}</p>
        {!!scene.version && <span className={subtle}>{t('board.version',{n:scene.version})}</span>}
        {scene.problem && <p className={muted+' break-words mt-2'}>{t('board.problem')} · {scene.problem}</p>}
        {scene.criteria && <p className={muted+' break-words mt-2'}>{t('board.criteria')} · {scene.criteria}</p>}
        {scene.goal && scene.review && <GoalReview key={scene.version} {...{scene,edit,busy,t}}/>}
        <div className="flex flex-wrap items-center gap-x-4 py-2">
          {['runtime','api'].map(key=><button key={key} className={link} onClick={()=>show(key,scene)}>
            <Icon name={key}/>{t('board.'+key)}
          </button>)}
          {scene.id===DEFAULT_SCENE
            ? <button className={action} disabled={busy} onClick={()=>show('groupCreate')}>{t('board.groupCreate')}</button>
            : <button className={action} disabled={busy} onClick={()=>setEditing(scene)}>{t('board.manage')}</button>}
          <button className={link} onClick={()=>assist(scene,'improve')}>{t('board.improve')}</button>
          <button className={action+' ml-auto'} disabled={busy} onClick={()=>begin(scene,'create')}>＋ {t('board.add')}</button>
        </div>
      </>}
    <div className={split}>{workOrder(scene.loops).map(row=>line(row))}</div>
  </>;
}

export default function LoopWorkspace() {
  const location=useLocation();
  const {t,lang}=useLang(), navigate=useNavigate(), active=usePageActive(), native=isNativeApp();
  const [sheet,setSheet]=useState(null);
  const [builder,setBuilder]=useState(null), [buildBusy,setBuildBusy]=useState(false);
  const [suggestion,setSuggestion]=useState(null);
  const [board,setBoard]=useState(null), [failure,setFailure]=useState('');
  const [prompt,setPrompt]=useState(''), [scopeId,setScopeId]=useState('');
  const [mode,setMode]=useState(''), [chat,setChat]=useState(false);
  const [plan,setPlan]=useState(null), [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState(''), [error,setError]=useState('');
  const input=useRef(null), seq=useRef(0), lock=useRef(false);
  const {groups,unassigned}=partitionScenes(board?.scenes || [],t('board.default'));
  const builds=board?.builds||[];
  const populated=!!(groups.length||builds.length);
  const draft=builds.find(b=>b.id===scopeId);
  const rows=groups.flatMap(s=>s.loops);
  const activity=failure ? null : board?.activity;
  const staff=workforce(activity);
  const pending=rows.filter(l=>l.needs_attention || l.lastRun?.waiting);
  const scope=groups.find(s=>s.id===scopeId);
  const reviewing=sheet?.key==='approval' ? rows.find(l=>l.id===sheet.id && l.pendingRun && l.pendingRun===sheet.runId) : null;
  const watching=sheet?.key==='control' ? rows.find(l=>l.id===sheet.id) : null;
  const scene=watching?groups.find(s=>s.loops.includes(watching)):sheet?.key==='approval'?null:groups.find(s=>s.id===sheet?.id);
  const updates=board && !failure ? businessFeed(groups,board.inspection) : [];
  const feed=scopeId?updates.filter(item=>item.group.id===scopeId):updates;
  const impact=watching && updates.find(item=>item.row===watching && item.target==='control' && item.alert)?.affected;
  const alerts=feed.filter(item=>item.alert).length;
  const outside=updates.filter(item=>item.alert && item.group!==scope).length;
  const focusBuild=!mode && !failure && priorityBuild(builds,feed,scopeId);
  const feedback=!!scope && !mode && scope.loops.some(row=>row.controlKey);
  const newGoal=!mode && !scopeId && Array.isArray(board?.builds);
  const live=!!board && !failure && !!groups.length && !mode && (!scopeId || !!scope) && board.inspection!==undefined;
  const creating=mode!=='consult' && (!!mode || newGoal || (!feedback && !draft && shouldDraft(prompt)));
  const submitText=t(feedback?'manager.suggest':creating?(mode==='goal'||newGoal?'board.goalPlan':'board.plan'):'guardian.chat.send');
  const date=ms=>ms==null?'—':new Date(ms).toLocaleString(lang==='zh'?'zh-CN':'en-US',{
    timeZone:board?.timezone,month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23',
  });
  const close=()=>setSheet(null);
  const show=(key,group)=>{
    if (key==='control' && !group?.controlKey) {openLoop(group.id);return;}
    setSheet({key,id:group?.id,runId:group?.pendingRun});
  };
  const openLoop=id=>{close();navigate('/loops',{state:id ? {openLoop:id} : {workFilter:'all'}});};
  const begin=(group,nextMode='',example)=>{
    close();setChat(false);setMode(nextMode);setScopeId(group?.id || '');setError('');setNotice('');
    if (example) setPrompt(example);
    requestAnimationFrame(()=>input.current?.focus());
  };
  const assist=(item,kind)=>{
    if (busy) return;
    const group=item.loops ? item : groups.find(s=>s.loops.includes(item));
    const symptom=item.lastRun?.issue ? t('board.'+item.lastRun.issue) : t('board.inspect');
    begin(group,'consult',t('board.ask.'+kind,{name:item.name,issue:symptom}));
  };
  const select=group=>{
    if (busy) return;
    setChat(false);setMode('');setError('');
    setScopeId(group.id===scopeId?'':group.id);
  };
  useEffect(()=>{
    const nav=location.state;
    if (!active || !board || busy || plan || builder || suggestion || !(nav?.loopWatch||nav?.loopGoal)) return;
    setChat(false);
    if (nav.loopGoal) begin(null,'goal');
    else if (nav.loopBuild) {
      if (builds.some(b=>b.id===nav.loopBuild)) {
        setScopeId(nav.loopBuild);setMode('');setBuilder({id:nav.loopBuild});
      } else setNotice(t('board.changed'));
    } else {
      const item=updates.find(u=>u.row.id===nav.loopId && u.kind===nav.kind);
      if (item) {
        setMode('');setScopeId(item.group.id);
        show(item.target,item.target==='more'?item.group:item.row);
      } else show('inspection');
    }
    navigate(location.pathname,{replace:true,state:null});
  },[active,location,board,busy,plan,navigate,builder,suggestion]);
  const load = async () => {
    const revision = ++seq.current;
    try {
      const result = await loopApi('board');
      if (revision===seq.current) {
        setBoard(result);
        setFailure('');
        window.dispatchEvent(new CustomEvent('tb:loops-count',{detail:result.scenes.reduce((n,s)=>n+s.loops.length,0)}));
      }
    } catch (e) { if (revision===seq.current) setFailure(e.message || t('board.offline')); }
  };
  useDisplayPolling(load,builds.some(b=>['starting','running'].includes(b.status)) || staff?.work.length || rows.some(l=>['starting','running'].includes(l.lastRun?.status))?3000:15000);
  async function edit(op,data) {
    if (lock.current) return;
    lock.current=true;setBusy(true);
    try {
      const saved=await loopApi(op,data);
      await load();
      if (op==='archive') { close();setScopeId('');setNotice(t('board.archived')); }
      if (op==='sceneGroup') { close();setScopeId('');setNotice(t('board.groupSaved')); }
      if (op==='handoffDecide') {
        close();setNotice(t('board.decided.'+data.decision));
      }
      if (op==='sceneCreate' || op==='scenePlan') {
        setPlan(null);begin(null);setPrompt('');
        setNotice(t(saved.enabled?'board.activated':'board.parked'));
      }
    } catch (error) {
      await load();
      throw error;
    } finally { lock.current=false;setBusy(false); }
  }
  const context=scope && !failure ? [scope.name,scope.goal?.slice(0,60),scope.criteria?.slice(0,50),board?.timezone,...scope.loops.map(l=>[
    l.name,l.target,l.pendingCount && t('board.waitingCount',{n:l.pendingCount}),t(l.enabled?'loops.enabled':'loops.paused'),l.lastRun && t('loops.'+l.lastRun.status),
    workforce(activity,[l])?.agents.join(', '),l.lastRun?.issue && t('board.'+l.lastRun.issue),l.next_run && t('board.next')+' '+date(l.next_run),
  ].filter(Boolean).join(' · '))].filter(Boolean).join(' / ').slice(0,240) : '';
  function finishBuild(id,draftId) {
    setBuilder(null);setMode('');setChat(false);setScopeId(id||draftId||'');
    if (builder?.plan) setPrompt('');
    setNotice(id?t('build.live'):draftId?t('build.saved'):'');
    load();
  }
  async function submit(e,quick=false) {
    e.preventDefault();
    const goal=prompt.trim();
    if (!goal || lock.current) return;
    setError('');setNotice('');
    if (scopeId && failure) {setError(t('board.offline'));return;}
    if (feedback) {
      if (goal.length>1000) {setError(t('manager.length'));return;}
      setSuggestion({group:scope,rows:scope.loops.filter(l=>l.controlKey),text:goal,selected:''});
      return;
    }
    if (scopeId && !scope) {setError(t('board.changed'));return;}
    if (!creating) {
      const api=window.electronAPI?.guardian;
      if (!api?.convoOpen || !api.convoSay) {setError(t('board.noChat'));return;}
      lock.current=true;setBusy(true);
      try {
        const res=await api.convoSay(context?{text:goal,quote:context}:goal);
        if (res?.success===false || res?.ok===false) throw new Error(res.error || t('board.noChat'));
        setChat(true);setPrompt('');
      } catch(err) {setError(err.message);}
      finally {lock.current=false;setBusy(false);}
      return;
    }
    if (failure || !board) {setError(t('board.offline'));return;}
    if ((mode==='goal'||newGoal) && !quick && Array.isArray(board.builds)) {
      setBuilder(buildSeed(goal));return;
    }
    const matches=groups.filter(s=>!scope || s.id===scope.id).flatMap(s=>s.loops).filter(l=>l.name===goal);
    if (matches.length===1) { openLoop(matches[0].id);return; }
    if (matches.length>1) { setError(t('board.chooseGroup'));return; }
    lock.current=true;setBusy(true);
    let timer;
    try {
      const targets=await Promise.race([loopApi('targets'),new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(new Error(t('reliability.agentTimeout'))),15000);
      })]);
      if (!targets.agents.length && !targets.routes.length && mode!=='goal') throw new Error(t('board.noTargets'));
      const initial=draftFor(goal,scope,targets);
      initial.canPlan=!!board.handoffs;
      if(mode==='event') initial.trigger={kind:'event'};
      if(mode==='goal') initial.sceneId='';
      setPlan({targets,initial});
    } catch(e) {setError(e.message);}
    finally {clearTimeout(timer);lock.current=false;setBusy(false);}
  }
  const line=(row,schedule=false)=><LoopLine key={row.id} {...{row,rows,t,date,edit,busy,openLoop,schedule,show,assist}}/>;
  const section=sheet?.key;
  const title=section && [scene?.name,t('board.'+section)].filter(Boolean).join(' · ');
  const scheduled=[...(scene?.loops || rows)].sort((a,b)=>(a.next_run??Infinity)-(b.next_run??Infinity));
  return <div className={'h-full min-h-0 flex flex-col text-zinc-900 dark:text-zinc-100 '+(native?'tb-ios-screen':'')}>
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="w-full max-w-6xl mx-auto px-4 pt-5 pb-6 sm:px-7 sm:pt-8">
        <header className="flex items-center justify-between gap-2 mb-4">
          <div className="flex flex-wrap items-center gap-x-4">
            <h1 className="text-xl sm:text-2xl font-semibold tracking-tight">{t('board.title')}</h1>
            {board && (!!groups.length || !!staff?.work.length) && <button className={link+' !justify-start flex-wrap'} disabled={!staff} onClick={()=>show('workforce')}>
              <span className={'inline-flex gap-2 items-center font-semibold text-sm '+(staff?.agents.length?'text-teal-700 dark:text-teal-300':muted)} aria-live="polite">
                <span className={dot}/>{staff?t('board.activeAgents',{n:staff.agents.length}):t('board.activityUnknown')}
              </span>
              {!!staff?.work.length && <span>· {t('board.tasks',{n:staff.work.length})}</span>}
              {staff?.uncertain && <span className="text-amber-700 dark:text-amber-400">· {t('board.partial')}</span>}
              {staff && ' ›'}
            </button>}
          </div>
          {populated && <button className={primary+' inline-flex items-center gap-1 shrink-0'} disabled={busy || !!failure}
            onClick={()=>begin(null,'goal')}><Icon name="plus"/>{t('board.delegate')}</button>}
        </header>
        {board && !failure && !!groups.length && (!updates.length || board.inspection===undefined) && <Focus {...{groups,show,date,t}}/>}
        {native && <WorkHome compact/>}
        {failure && !groups.length && <button className={link} onClick={()=>openLoop()}>{t('board.all')} ›</button>}
        {failure && <div role="alert" className={panel+' p-4 mb-3 break-words text-sm'}>{t('board.offline')} {failure} <button className={action} onClick={load}>{t('board.refresh')}</button></div>}
        {notice && <p role="status" className="text-sm mb-3 text-emerald-700 dark:text-emerald-400">{notice}</p>}
        {!board && !failure && <p role="status">{t('loops.working')}</p>}
        {board && !failure && !populated && <div className={panel+' p-6 sm:p-10'}>
          <h2 className="font-semibold">{t('board.first')}</h2>
          <p className="text-sm mt-2 mb-4">{t('board.guide')}</p>
          <button className={primary+' mb-3'} onClick={()=>begin(null,'goal')}>{t('board.start')}</button>
          <button className={action+' ml-2'} onClick={()=>begin(null,'consult',t('board.ask.define'))}>{t('board.define')}</button>
          {['news',board.handoffs?'reviewSample':'weekly'].map(key=><button key={key} className={link+' w-full !justify-start text-left'} onClick={()=>begin(null,'goal',t('board.'+key))}><Icon name="schedule"/>{t('board.'+key)} ↘</button>)}
        </div>}
        {populated && <div className="grid gap-4 mb-4" style={{gridTemplateColumns:'repeat(auto-fit,minmax(min(100%, 328px),1fr))'}}>
          {builds.map(build=><BuildCard key={build.id} {...{t,select,build}} offline={!!failure} pinned={scopeId===build.id} open={()=>setBuilder({id:build.id})}/>)}
          {groups.map((scene,index)=><SceneCard item={updates.find(u=>u.group===scene)} offline={!!failure} pinned={scopeId===scene.id} activity={activity} hasLog={board?.handoffs} key={scene.id} {...{scene,index,t,date,show,select}}/>)}
        </div>}
        {board && !!groups.length && <div className="flex items-center gap-x-5 flex-wrap mt-3 px-1">
          {['results','schedule','factory'].map(key=><button key={key} className={link} onClick={()=>show(key)}><Icon name={key==='factory'?'group':key}/>{t('board.'+key)}</button>)}
          <button className={link+' ml-auto'} onClick={()=>openLoop()}><Icon name="filter"/>{t('board.all')}</button>
        </div>}
      </div>
    </div>
    <div className="mx-auto max-w-[948px] w-full px-3 sm:px-6 pb-3 sm:pb-5 pt-1 shrink-0">
      {chat ? <div className={panel+' relative h-[48dvh] pt-8'}>
        {live && !!feed.length && <button className={link+' absolute left-4 top-0'} onClick={()=>show('inspection',scope)}>{t('board.inspection')} · {feed.length} ›</button>}
        <button className={action+' absolute right-2 top-0'} onClick={()=>setChat(false)}>{t('loops.close')} ×</button>
        <GuardianChat embedded contextQuote={context} onDraft={text=>begin(null,'goal',text)}/>
      </div> : <form onSubmit={submit} className={panel+' px-4 pb-3 pt-2 shadow-lg shadow-slate-900/5'}>
        <div className="flex flex-wrap items-center gap-x-2 text-sm mb-1">
          <span className="text-teal-600"><Icon name="spark" size={24}/></span><b className="shrink-0">{t('board.guardian')}</b>
          {!mode && !draft && !!window.electronAPI?.guardian?.convoOpen && <button type="button" className={link+' !min-h-7'} aria-label={t('board.chatHistory')} title={t('board.chatHistory')} disabled={busy} onClick={()=>setChat(true)}><Icon name="ask"/></button>}
          {live && feed.length>0 && <button type="button" className={link+' !min-h-7 !gap-1'} onClick={()=>show('inspection',scope)}>
            {t('board.inspection')}{!!alerts && <span className="text-amber-700 dark:text-amber-400">{t('board.alerts',{n:alerts})}</span>} ›
          </button>}
          {!failure && (scope||draft) && outside>0 && <button type="button" className={link+' !min-h-7 max-sm:hidden'} onClick={()=>show('inspection')}>{t('board.elsewhere',{n:outside})}</button>}
          {mode && <button className="text-blue-600 text-xs shrink-0" type="button" onClick={()=>setMode('')}>{t(mode==='consult'?'board.guardian':mode==='event'?'board.addEvent':mode==='goal'?'board.delegate':'loops.new')} ×</button>}
          {!mode && (populated || !!scopeId) && <label className={link+' ml-auto min-w-0 max-w-[38%]'}>
            <Icon name="group"/>
            <select className="min-w-0 max-w-full truncate bg-transparent" aria-label={t('board.pickGroup')} value={scopeId} disabled={busy}
              onChange={e=>{setScopeId(e.target.value);setError('');}}>
              <option value="">{t('board.pickGroup')}</option>
              {builds.map(b=><option key={b.id} value={b.id}>{t('build.draft')} · {b.name}</option>)}
              {scopeId && !scope && !draft && <option value={scopeId}>{t('board.changed')}</option>}
              {groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}
            </select>
          </label>}
        </div>
        {focusBuild ? <button type="button" onClick={()=>setBuilder({id:focusBuild.id})} className="w-full flex gap-3 items-center text-left py-2 border-t border-slate-100 dark:border-zinc-800 text-[13px]">
          <span className="flex-1 break-words"><b>{focusBuild.name} · </b>{question(focusBuild,t)}</span>
          <span className="shrink-0 text-blue-600 dark:text-blue-400">{t('build.continue')} ›</span>
        </button> : live && (feed.length ? <div className="border-t border-slate-100 dark:border-zinc-800" aria-live="polite">
          <Update compact item={feed[0]} {...{t,date,show,openLoop}}/>
        </div> : scope && <button type="button" className={link} onClick={()=>show('more',scope)}>{t('board.focus.'+(sceneHealth(scope.loops).enabled?'onDemand':'paused'),{n:sceneHealth(scope.loops).enabled})} ›</button>)}
        {mode==='goal' && <div className={muted+' mb-2'}>
          {Array.isArray(board?.builds) && !!prompt.trim() && <button type="button" className="float-right text-blue-600 dark:text-blue-400" onClick={e=>submit(e,true)}>{t('build.quick')} ›</button>}{t('board.defineHint')} <button type="button" className="text-blue-600 dark:text-blue-400" onClick={()=>begin(null,'consult',t('board.ask.define')+prompt)}>{t('board.define')} ›</button>
          {board?.handoffs && !prompt && <button type="button" className="block py-1 text-left text-blue-600 dark:text-blue-400" onClick={()=>begin(null,'goal',t('board.reviewSample'))}>{t('board.reviewSample')} ↘</button>}
        </div>}
        {error && !plan && <p role="alert" className="text-sm break-words text-red-600">{error}</p>}
        {draft ? <button type="button" className={link} onClick={()=>select(draft)}>{t('board.unpin')} ›</button> : <div className="flex items-end gap-2">
          <button type="button" title={t('loops.new')} aria-label={t('loops.new')} disabled={busy} onClick={()=>begin(scope,'create')}
            className="w-9 h-9 shrink-0 grid place-items-center rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300"><Icon name="plus" size={20}/></button>
          <textarea ref={input} rows={1} disabled={busy} aria-label={t('board.hint')} maxLength={20000}
            className="min-w-0 flex-1 resize-none bg-transparent outline-none py-2 leading-5 text-base sm:text-[15px]"
            style={{fieldSizing:'content',maxHeight:'16dvh'}} placeholder={t(mode==='goal'?'board.goalHint':mode?'board.write':scope?'board.askScope':'board.hint')}
            value={prompt} onChange={e=>setPrompt(e.target.value)}
            onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing) submit(e);}}/>
          <button type="submit" disabled={busy||!prompt.trim()} title={submitText}
            aria-label={submitText} className="bg-blue-600 text-white rounded-full h-9 min-w-9 shrink-0 grid place-items-center disabled:opacity-50">
            {creating||feedback?<span className="px-3 text-[13px]">{submitText}</span>:<Icon name="arrow" size={19}/>}
          </button>
        </div>}
      </form>}
    </div>
    {active && builder && <Sheet title={t('build.title')} busy={buildBusy} t={t} onClose={()=>{setBuilder(null);load();}}>
      <LoopBuilder seed={builder} t={t} date={date} busy={buildBusy} setBusy={setBuildBusy} update={id=>{
        if (id && builder.plan) {setPrompt('');setScopeId(id);setMode('');}
        load();
      }} finish={finishBuild}/>
    </Sheet>}
    {active && suggestion && <Sheet title={suggestion.group.name+' · '+t('manager.suggest')} busy={busy} t={t} onClose={()=>{setSuggestion(null);setError('');}}>
      <p className="text-sm whitespace-pre-wrap break-words">{suggestion.text}</p>
      <p className="mt-4 text-sm font-medium">{t('manager.which')}</p>
      <select className={field} value={suggestion.selected} onChange={e=>setSuggestion({...suggestion,selected:e.target.value})}>
        <option value="">{t('manager.choose')}</option>
        {suggestion.rows.map(r=><option key={r.id} value={r.id}>{r.name} · {r.target}</option>)}
      </select>
      <p className={muted+' my-3'}>{t('board.confirm.append')}</p>
      {error && <p role="alert" className="text-red-600 text-sm">{error}</p>}
      <button className={primary} disabled={busy||!suggestion.selected||!!failure||suggestion.text.length>1000} onClick={async()=>{
        const {id,controlKey}=suggestion.rows.find(r=>r.id===suggestion.selected);
        try {
          await edit('intervene',{id,controlKey,action:'append',note:suggestion.text});
          setSuggestion(null);setPrompt('');setError('');setNotice(t('board.receipt.append'));
        } catch(e){setError(e.message);}
      }}>{t('board.apply.append')}</button>
    </Sheet>}
    {active && sheet && <Sheet key={section} {...{title,t,busy}} onClose={close}>
      {sheet.id && ((!scene && !reviewing) || (section==='control' && !watching)) ? <p>{t('board.changed')}</p> : <>
        {reviewing && <Handoff key={reviewing.pendingRun} row={reviewing} {...{edit,busy,t,date,assist}}/>}
        {section==='groupCreate' && <GroupForm {...{unassigned,t,edit,busy}}/>}
        {section==='workforce' && <Workforce activity={scene?workforce(activity,scene.loops):activity} {...{groups,openLoop,t}}/>}
        {section==='inspection' && <div className={split}>
          {(scene?updates.filter(i=>i.group===scene):updates).map(item=><Update key={item.kind+item.row.id} {...{item,t,date,show,openLoop}}/>)}
          {failure ? <p>{t('board.offline')}</p> : !(scene?updates.some(i=>i.group===scene):updates.length) && <p>{t('board.clear')}</p>}
        </div>}
        {watching && <Intervention key={watching.id} row={watching} group={scene} offline={!!failure} {...{activity,impact,edit,show,t,date,openLoop,busy,assist}}/>}
        {section==='factory' && <FactorySummary scenes={groups} t={t}/>}
        {section==='log' && <WorkLog {...{scene,t,date,openLoop}}/>}
        {section==='results' && <Results {...{date,t,openLoop}}/>}
        {section==='runtime' && <Execution {...{scene,t,openLoop}}/>}
        {section==='api' && <GroupApi {...{scene,t,begin,busy}}/>}
        {section==='more' && <Members {...{scene,unassigned,edit,begin,busy,t,line,show,assist}}/>}
        {section==='todo' && <div className={split}>{pending.length?pending.map(row=>line(row)):<p>{t('board.clear')}</p>}</div>}
        {section==='schedule' && <>
          {board?.timezone && <p className={muted}>{t('loops.timezone',{zone:board.timezone})}</p>}
          <div className={split}>{scheduled.length ? scheduled.map(row=>line(row,true)):<p>{t('board.none')}</p>}</div>
        </>}
      </>}
    </Sheet>}
    {active && plan && createPortal(<LoopForm workspace rows={rows} initial={plan.initial} targets={plan.targets}
      busy={busy} error={error} t={t} onClose={()=>{setError('');setPlan(null);}}
      onSave={async value=>{setError('');try{await edit(value.afterReview || value.criteria || value.problem?'scenePlan':'sceneCreate',value);}catch(e){setError(e.message);}}}/>,document.body)}
  </div>;
}
