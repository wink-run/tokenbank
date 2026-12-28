import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import { loopApi } from '../api/loops';
import {Accounting,ObjectivePanel} from './LoopObjectives';
import LoopBuilder, {PhaseBar,question} from './LoopBuilder';
import { useDisplayPolling, usePageActive } from '../hooks/usePageActivity';
import { DEFAULT_SCENE, draftFor, sceneHealth, partitionScenes, assignments, buildSeed, buildQuestion, operationsBrief, workspaceFocus, workOrder, workforce, businessFeed, productionCounts } from '../lib/loop-board.mjs';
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
  const goals = scenes.flatMap(s=>s.loops);
  const metric = n => !data ? '…' : n==null ? t('board.unknown') : n.toLocaleString();
  const items = [
    ['loopCount',scenes.reduce((n,s)=>n+s.loops.length,0)],
    ['goals',goals.length ? goals.filter(s=>s.objective?.accepted).length+' / '+goals.length : t('board.noGoals')],
    ['agents',metric(data?.agents)],['usage',metric(data?.tokens)],
  ];
  return <dl className="grid grid-cols-2 gap-4 py-2">
      {items.map(([name,n])=><div key={name}><dt className={subtle}>{t('board.'+name)}</dt><dd className="font-semibold tabular-nums break-words">{n}</dd></div>)}
      <div className={subtle+' col-span-full'}><dt className="sr-only">{t('board.factory')}</dt><dd>{t('board.scope')}
        {!!data?.unmetered && <span className="text-amber-700 dark:text-amber-300"> {t('board.unmetered',{n:data.unmetered})}</span>}
      </dd></div>
  </dl>;
}

function SceneEditor({ scene, candidates, onSubmit, onClose, busy, error, t }) {
  const [name,setName] = useState(scene.name);
  const [goal,setGoal] = useState(scene.goal);
  const [problem,setProblem] = useState(scene.problem || '');

  const [loopId,setLoopId] = useState('');
  const ref = {id:scene.id, version:scene.version};
  return <div className="mt-3 border-t border-zinc-200 dark:border-zinc-700 pt-3 space-y-3 text-sm">
    <form className="space-y-2" onSubmit={e=>{ e.preventDefault(); onSubmit('sceneEdit',{...ref,name,goal,problem:problem.trim()}); }}>
      <label className="block">{t('board.name')}<input className={field} value={name} maxLength={60} required onChange={e=>setName(e.target.value)} /></label>
      <label className="block">{t('board.goal')}<textarea className={field} value={goal} maxLength={300} required onChange={e=>setGoal(e.target.value)} /></label>
      {scene.criteria!=null && <>
        <label className="block">{t('board.problem')}<textarea className={field} value={problem} maxLength={500} onChange={e=>setProblem(e.target.value)}/></label>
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
      <button className={action} disabled={busy || !loopId || name!==scene.name || goal!==scene.goal || problem!==(scene.problem||'')}>{t('board.link')}</button>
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
  cards:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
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
function ProductForm({initial,edit,busy,t}) {
  const [requestId]=useState(()=>draftFor('',null,{agents:[]}).requestId);
  const [name,setName]=useState(''),[goal,setGoal]=useState(initial),[problem,setProblem]=useState('');
  const [error,setError]=useState('');
  return <form className="space-y-3 text-sm" onSubmit={async e=>{
    e.preventDefault();setError('');
    try {await edit('productCreate',{requestId,name,goal,problem});} catch(e){setError(e.message);}
  }}>
    <p className={muted}>{t('single.vision')}</p>
    <label className="block">{t('board.name')}<input className={field} autoFocus maxLength={60} required value={name} onChange={e=>setName(e.target.value)}/></label>
    <label className="block">{t('board.goal')}<textarea className={field} rows={3} required maxLength={300} placeholder={t('board.goalHint')} value={goal} onChange={e=>setGoal(e.target.value)}/></label>
    <label className="block">{t('board.problem')}<textarea className={field} rows={1} maxLength={500} placeholder={t('build.hint.problem')} value={problem} onChange={e=>setProblem(e.target.value)}/></label>
    {error && <p role="alert" className="text-red-600">{error}</p>}
    <button className={primary} disabled={busy||!name.trim()||!goal.trim()||goal.length>300}>{t('single.create')}</button>
    {goal.length>300 && <p role="alert">{t('single.limit')}</p>}
  </form>;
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
function LoopLine({row,rows,t,date,edit,busy,openLoop,schedule=false,show}) {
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
      {!schedule && 'objective' in row && <button className={link+' !text-blue-600'} onClick={()=>show('control',row)}>
        {t(!row.objective?'objective.add':row.objective.accepted?'objective.pass':row.objective.ready?'board.inspectGoal':'objective.title')} ›</button>}
      {failed && !schedule && <button className={action} onClick={()=>show('control',row)}>{t('board.resolve')}</button>}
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

function report(item,t,date,card=false) {
  const {row,group,kind,target,alert}=item;
  const name=target==='more'?group.name:row.name;
  if (!alert) return t('board.live.'+kind,{name,n:row.queued,time:date(row.next_run)});
  const upstream=group.loops.find(l=>l.id===row.trigger.loopId);
  return t((card?'board.watch.':'manager.')+kind,{name,source:upstream?.name||group.name,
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
  const label=kind==='review'||target==='more'?'inspectGoal':target==='approval'?'checkNow':kind==='failure'?'resolve':'control';
  const open=()=>target==='control' && !row.controlKey?openLoop(row.id):show(target,target==='more'?group:row);
  return <button type="button" className={'w-full flex gap-3 items-center text-left hover:bg-slate-500/5 '+(compact?'py-2 rounded-lg':'py-3')} onClick={open}>
    <span className={'shrink-0 '+dot+' '+(alert?'text-amber-500':'text-teal-600')}/>
    <span className="flex-1 min-w-0 text-[13px] leading-5 break-words">
      <span className={compact?'line-clamp-3':'block'}>
        {target!=='more' && <strong className="font-medium">{group.name} · </strong>}{message}
        {kind==='review' && row.objective && <span className={muted+' block truncate'}>{row.objective.business}</span>}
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

function Intervention({row,group,activity,impact,edit,show,t,date,openLoop,busy,offline}) {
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
    {'objective' in row && <ObjectivePanel key={row.id} {...{row,edit,t,busy,offline}}/>}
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
            {row.objective && <span className={muted+' block truncate'}>{t(row.objective.accepted?'objective.pass':row.objective.ready?'objective.ready':'objective.business')} · {row.objective.business}</span>}
            {run?.status==='completed' && run.summary && <span className="block truncate text-sm mt-1">{run.summary.split('\n')[0]}</span>}
          </span>
        </button>
      </li>;
    })}
    {ordered.length>4 && <li><button className={link} onClick={()=>show('more',scene)}>{t('board.remaining',{n:ordered.length-4})} ›</button></li>}
  </ol>;
}

function Handoff({row,edit,busy,t,date,criteria}) {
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
      {criteria && <p className="text-[13px]"><b>{t('board.criteria')} · </b>{criteria}</p>}
      <h3 className="font-semibold">{t('board.nextAction',{name:item.name,target:item.target})}</h3>
      <p className="whitespace-pre-wrap">{item.instructions}</p>
      {item.feedback && <p className="whitespace-pre-wrap">{t('loops.feedback')} · {item.feedback}</p>}
      <p className={muted}>{t('board.releaseScope')}</p>
      {(item.stale || !row.enabled || !item.enabled) && <p className="text-amber-700">{t(item.stale?'board.stale':'board.resumeFirst')}</p>}
      <div className="flex flex-wrap gap-2">
        <button className={primary} disabled={busy||item.stale||!item.enabled||!row.enabled||!item.summary?.trim()} onClick={()=>submit('approve')}>{t('board.release')}</button>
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

function ManagerNote({item,scope,select,text,t}) {
  return <button title={t('manager.open',{name:scope.name})} onClick={()=>select(scope)}
    className={'w-full rounded-xl flex gap-2 text-left items-center text-[13px] leading-5 px-3 py-2.5 '+(item?.alert?
      'bg-amber-500/10 text-amber-900 dark:text-amber-200':'bg-teal-500/[.08] text-teal-800 dark:text-teal-200')}>
    <span className="shrink-0"><Icon name="spark"/></span>
    <span className="flex-1 break-words"><b>{t('board.guardian')} · </b>{text}</span>
    <span className="shrink-0 flex items-center gap-1"><Icon name="ask" size={15}/>›</span>
  </button>;
}

function ResourceCount({steps,t}) {
  const {agents,routes}=assignments(steps);
  return <>{agents?t('manager.agents',{n:agents}):!routes?t('manager.unassigned'):''}
    {!!routes && (agents?' · ':'')+t('manager.routes',{n:routes})}</>;
}

function BuildCard({build,groupName,t,pinned,select,open,offline}) {
  const stage=buildQuestion(build);
  return <article className={panel+' min-w-0 px-4 sm:px-5 pt-5 pb-2 flex flex-col shadow-sm '+(pinned?'ring-2 ring-teal-500/60':'')}>
    <button className="flex items-center gap-3 text-left" disabled={offline} onClick={open}>
      <span className="w-11 h-11 shrink-0 grid place-items-center rounded-xl bg-blue-500/10 text-blue-600"><Icon name="branch" size={22}/></span>
      <span className="flex-1 min-w-0">
        <strong className="block break-words text-[17px]">{build.name}</strong>
        <span className={muted}>{build.single?groupName:t('build.total',{n:build.total})} · <ResourceCount steps={build.steps} t={t}/></span>
      </span>
      <span className="text-xs text-blue-600 dark:text-blue-400">{t('build.draft')}</span>
    </button>
    <p className="text-[13px] mt-3 break-words line-clamp-2">{build.goal}</p>
    <div className="my-4"><PhaseBar phase={build.phase} single={build.single} t={t}/></div>
    <div className="mt-auto">
      {!offline && <ManagerNote scope={build} text={build.total>1?t('single.legacy'):t('manager.stage.'+stage,{n:build.accepted+1})} {...{select,t}}/>}
      <div className="flex items-center justify-between mt-2">
        <span className={muted}>{build.single?t('build.'+build.phase):t('build.progress',{n:build.accepted,total:build.total})}</span>
        <button className={link+' !text-blue-600 dark:!text-blue-400'} disabled={offline} onClick={open}>{t('build.continue')} ›</button>
      </div>
    </div>
  </article>;
}

function SceneCard({begin,pinned,activity,scene,index,t,date,show,select,hasLog,item,offline}) {
  const {loops}=scene;
  const staff=workforce(activity,loops);
  const fallback=scene.id===DEFAULT_SCENE;
  const {next,enabled}=sceneHealth(loops);
  const totals=productionCounts(loops);
  const awaiting=loops.find(l=>l.pendingCount);
  const inlineReview=awaiting && !fallback && workOrder(loops).slice(0,4).includes(awaiting) && loops.some(l=>l.id===awaiting.trigger.loopId);

  if (!loops.length) return <article className={panel+' p-5 space-y-3 self-start shadow-sm'}>
    <button onClick={()=>show('more',scene)} className="w-full flex items-center gap-3 text-left">
      <span className="w-11 h-11 shrink-0 grid place-items-center rounded-xl bg-emerald-500/10 text-teal-700"><Icon name="branch" size={22}/></span>
      <strong className="break-words min-w-0 flex-1 text-[17px]">{scene.name}</strong>
      <span className={muted}>0 Loop</span>
    </button>
    <p className="text-sm break-words">{scene.goal}</p>
    <p className={muted}>{t('single.empty')}</p>
    <div className="flex items-center justify-between flex-wrap">
      <button className={primary} disabled={offline} onClick={()=>begin(scene,'create')}>＋ {t('board.add')}</button>
      <button className={link} onClick={()=>show('more',scene)}>{t('board.more')} ›</button>
    </div>
  </article>;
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
    {scene.goal && <p className="mt-2 text-[13px] leading-5 text-slate-600 dark:text-zinc-300 line-clamp-2 break-words" title={scene.goal}>{scene.goal}</p>}
    <button className="text-left mt-3 rounded-xl bg-slate-50 dark:bg-zinc-800 p-3" onClick={()=>show('more',scene)}>
      <Accounting data={scene.accounting} t={t} loops={loops}/>
    </button>
    {totals && <div className="flex flex-wrap gap-x-3 items-center text-xs text-slate-500 dark:text-zinc-400 mt-1 text-left py-1">
      <button className="flex flex-wrap items-center gap-x-3 hover:underline" onClick={()=>show('log',scene)}>

      <span className="text-slate-700 dark:text-zinc-200">{t('board.day')} · {t('board.finished',{n:totals.completed})}</span>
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
    <WorkTrace {...{scene,t,date,show,staff}}/>
    {next && loops.some(l=>l.lastRun) && <button className={muted+' text-left pt-2 mb-3 border-t border-zinc-200 dark:border-zinc-700 hover:underline truncate'} onClick={()=>show('schedule',scene)}>
      {t('board.next')} · {date(next.next_run)} · {next.name}
    </button>}
    </>}
    <div className="mt-auto">
      {awaiting && !inlineReview && <button className="w-full flex items-center gap-2 rounded-xl text-[13px] p-3 mb-1 bg-amber-500/10 text-amber-800 dark:text-amber-300" onClick={()=>show('approval',awaiting)}>
        <Icon name="task"/><span className="truncate">{t('board.checkBefore',{name:awaiting.name})}</span><span className="ml-auto">›</span></button>}
      {!offline && <ManagerNote scope={scene} {...{item,select,t}} text={item?report(item,t,date,true):
        t(enabled?'board.focus.onDemand':'board.focus.paused',{n:enabled})}/>}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-2">
        <button className={link} disabled={offline} onClick={()=>begin(scene,'create')}><Icon name="plus"/>{t('board.add')}</button>
        {hasLog && <button className={link} onClick={()=>show('log',scene)}><Icon name="results"/>{t('board.log')}</button>}
        <button className={link+' !text-blue-600 dark:!text-blue-400'} onClick={()=>show('more',scene)}>{t('board.more')}</button>
      </div>
    </div>
  </article>;
}

function Members({scene,unassigned,edit,begin,busy,t,line,show,suggest}) {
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
        <div className="my-3"><Accounting data={scene.accounting} detail t={t}/></div>
        {scene.criteria && <p className={muted+' break-words'}>{t('objective.legacy')} · {scene.criteria}</p>}
        <div className="flex flex-wrap items-center gap-x-4 py-2">
          {['runtime','api'].map(key=><button key={key} className={link} onClick={()=>show(key,scene)}>
            <Icon name={key}/>{t('board.'+key)}
          </button>)}
          {scene.id===DEFAULT_SCENE
            ? <button className={action} disabled={busy} onClick={()=>show('groupCreate')}>{t('board.groupCreate')}</button>
            : <button className={action} disabled={busy} onClick={()=>setEditing(scene)}>{t('board.manage')}</button>}
          {scene.loops.some(r=>r.controlKey) && <button className={link} onClick={()=>suggest(scene)}>{t('manager.suggest')}</button>}
          <button className={action+' ml-auto'} disabled={busy} onClick={()=>begin(scene,'create')}>＋ {t('board.add')}</button>
        </div>
      </>}
    <div className={split}>{workOrder(scene.loops).map(row=>line(row))}</div>
  </>;
}

function ViewSwitch({conversation,changeView,count,t}) {
  return <div role="group" aria-label={t('manager.view')} className="inline-flex rounded-xl bg-slate-200/70 dark:bg-zinc-800 p-1">
    {['cards','thread'].map((key,i)=>{
      const selected=conversation===(i===1);
      return <button key={key} aria-pressed={selected} className={'flex items-center gap-1.5 px-3 min-h-8 rounded-lg text-[13px] font-medium '+
        (selected?'bg-white dark:bg-zinc-700 shadow-sm':'text-slate-600 dark:text-zinc-300')} onClick={()=>changeView(i===1)}>
        <Icon name={i?'ask':'cards'}/>{t('manager.'+key)}
        {!!i && !!count && <span className="rounded-full px-1.5 text-xs bg-amber-500/15 text-amber-800 dark:text-amber-200">{count}</span>}
      </button>;
    })}
  </div>;
}

function MessageHistory({scope,groups,t,date,show,revision}) {
  const [items,setItems]=useState([]),[expanded,setExpanded]=useState(false),[error,setError]=useState('');
  const seq=useRef(0);
  async function refresh() {
    const request=++seq.current;
    try {
      const res=await loopApi('workLog',scope?{id:scope.id,version:scope.version}:{all:true});
      if (request===seq.current) {setItems(res.items);setError('');}
    } catch(e){if(request===seq.current)setError(e.message);}
  }
  useDisplayPolling(refresh,15000);
  const seen=useRef(revision);
  useEffect(()=>{
    if (revision!==seen.current) {seen.current=revision;refresh();}
  },[revision]);
  if (error) return <p className={muted} role="alert">{error}</p>;
  const history=items.filter(item=>item.kind!=='run'||!['running','starting'].includes(item.status))
    .map(item=>({item,group:scope||groups.find(g=>g.id===item.sceneId)})).filter(entry=>entry.group);
  return <>
    {history.length>3 && <button className={link+' self-center'} onClick={()=>setExpanded(!expanded)}>
      {t(expanded?'manager.less':'manager.earlier')} {expanded?'↑':'↓'}
    </button>}
    {(expanded?history:history.slice(0,3)).reverse().map(({item,group},i)=>{
      const human=['control','decision','goal','objective'].includes(item.kind);
      const row=group.loops.find(r=>r.id===item.loop_id);
      const status=human?t('manager.reply.'+item.status,{name:item.name}):
        item.kind==='plan'?t('board.goal'):item.name+' · '+t('loops.'+item.status);
      return <div key={[item.at,item.kind,item.id,i].join('-')} className={'flex flex-col max-w-[92%] sm:max-w-[82%] '+(human?'self-end items-end':'self-start items-start')}>
        <div className={subtle+' mb-1 flex gap-x-2 flex-wrap items-center'}>
          <b className="font-medium">{t(human?'manager.human':'board.guardian')}</b>
          {!scope && <span className="truncate">{group.name}</span>}<time>{date(item.at)}</time>
        </div>
        <button onClick={()=>(item.kind==='objective'&&row)||(item.kind==='run' && row?.lastRun?.id===item.id)?show('control',row):show('log',group)}
          className={'text-left px-4 py-3 rounded-2xl break-words text-sm max-w-full '+(human?'bg-blue-600 text-white rounded-tr-sm':panel+' rounded-tl-sm')}>
          <span className="font-medium">{status}</span>
          {item.summary && <span className="block mt-1 leading-5 line-clamp-2 whitespace-pre-wrap">{item.summary}</span>}
          {!!item.executor && <span className={subtle+' block mt-1'}>{item.executor} ›</span>}
        </button>
      </div>;
    })}
  </>;
}

function ReplyMessages({messages,t,date}) {
  const end=useRef(null);
  const last=messages.at(-1);
  const [expanded,setExpanded]=useState(false);
  useEffect(()=>{
    if (last) end.current?.scrollIntoView({block:'nearest'});
  },[last?.id,last?.pending]);
  if (!last) return null;
  return <div className="flex flex-col gap-3" aria-live="polite">
    {messages.length>4 && <button className={link+' self-center'} onClick={()=>setExpanded(!expanded)}>{t(expanded?'manager.less':'manager.previous')}</button>}
    {(expanded?messages:messages.slice(-4)).map(m=>{
      const human=m.from==='user';
      return <div key={m.id} className={'max-w-[90%] sm:max-w-[80%] '+(human?'self-end':'self-start')}>
        <p className={subtle+' mb-1 '+(human?'text-right':'')}>{human?t('manager.you'):t('board.guardian')} · {date(m.at)}</p>
        <div className={'rounded-2xl px-4 py-2.5 text-sm leading-6 select-text whitespace-pre-wrap break-words '+(human?'bg-blue-600 text-white rounded-tr-sm':panel+' rounded-tl-sm')}>
          {m.text||t('manager.thinking')}
        </div>
      </div>;
    })}
    <div ref={end}/>
  </div>;
}

function ReplyComposer({scopeId,canSuggest,context,drafts,setThread,begin,suggest,t,disabled}) {
  const key='reply:'+scopeId;
  const [text,setText]=useState(()=>drafts.current.get(key)||'');
  const [intent,setIntent]=useState('reply');
  const [sending,setSending]=useState(false),[error,setError]=useState(''),[pending,setPending]=useState(false);
  const seq=useRef(0),lock=useRef(false);
  const selected=canSuggest||intent!=='change'?intent:'reply';
  const limit=selected==='change'?1000:selected==='goal'?20000:4000;
  const blocked=disabled||sending||!text.trim()||text.trim().length>limit||(selected==='reply'&&pending);
  const update=value=>{
    setText(value);
    if (value) drafts.current.set(key,value);else drafts.current.delete(key);
  };
  const apply=messages=>{
    setThread({scopeId,messages});
    const last=messages.at(-1);
    setPending(!!last?.pending && Date.now()-last.at<300000);
  };
  useEffect(()=>()=>{++seq.current;},[]);
  useDisplayPolling(async()=>{
    if (lock.current) return;
    const request=++seq.current;
    try {
      const messages=await loopApi('threadMessages',{scopeId});
      if (request===seq.current) apply(messages);
    } catch { /* Sending reports actionable errors. A read failure must not erase the draft. */ }
  },pending?1000:15000,!disabled);
  async function send(e) {
    e.preventDefault();
    if (blocked||lock.current) return;
    const value=text.trim();
    if (selected==='goal') {begin(value,key);return;}
    if (selected==='change') {suggest(value,key);return;}
    const request=++seq.current;
    lock.current=true;setSending(true);setError('');
    try {
      const messages=await loopApi('threadSay',{scopeId,text:value,context});
      if (request===seq.current) {update('');apply(messages);}
      else if (drafts.current.get(key)===text) drafts.current.delete(key);
    } catch(e) {setError(e.message||t('board.noChat'));}
    finally {lock.current=false;setSending(false);}
  }
  const label=t('manager.'+selected);
  return <div className="w-full shrink-0 px-4 sm:px-7 pb-3 sm:pb-5 pt-1">
    <form onSubmit={send} aria-label={t('manager.compose')} className={panel+' max-w-3xl mx-auto px-3 sm:px-4 py-2.5 shadow-md shadow-slate-900/5 focus-within:ring-2 focus-within:ring-blue-500/40'}>
      <textarea aria-label={t('manager.compose')} placeholder={t('manager.placeholder.'+selected)} rows={1} maxLength={20000}
        className="w-full resize-none block bg-transparent py-1 outline-none text-base sm:text-[15px] leading-6"
        style={{fieldSizing:'content',maxHeight:'18dvh'}} disabled={sending||disabled}
        value={text} onChange={e=>{update(e.target.value);setError('');}}
        onKeyDown={e=>{if (e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing&&e.keyCode!==229) send(e);}}/>
      <div className="flex items-center gap-2 mt-1">
        <label className={link+' text-teal-700 dark:text-teal-300'}>
          <Icon name="spark" size={19}/>
          <select className="bg-transparent min-h-9 font-medium" aria-label={t('manager.intent')} value={selected}
            disabled={sending||disabled} onChange={e=>{setIntent(e.target.value);setError('');}}>
            <option value="reply">{t('manager.reply')}</option>
            <option value="goal">{t('manager.goal')}</option>
            {canSuggest && <option value="change">{t('manager.change')}</option>}
          </select>
        </label>
        {selected==='reply' && pending && <span className={subtle}>{t('manager.thinking')}</span>}
        {text.trim().length>limit && <span className="text-xs text-red-600">{text.trim().length} / {limit}</span>}
        <button type="submit" aria-label={label} title={label} disabled={blocked} className="rounded-full bg-blue-600 hover:bg-blue-700 disabled:opacity-50 h-9 min-w-9 grid place-items-center ml-auto text-white">
          <Icon name="arrow" size={19}/>
        </button>
      </div>
      {error && <p role="alert" className="text-xs text-red-600 break-words">{error}</p>}
    </form>
  </div>;
}

function BusinessConversation({messages,groups,builds,updates,scopeId,setScopeId,show,openLoop,openBuild,suggest,t,date,inspection,revision}) {
  const scope=groups.find(g=>g.id===scopeId);
  const draft=builds.find(b=>b.id===scopeId);
  const {build,lead,attention,outside,totals,health}=operationsBrief(groups,builds,updates,scopeId);
  const missing=scopeId&&!scope&&!draft;
  const canSuggest=!missing&&!draft && (scope?[scope]:groups).some(g=>g.loops.some(l=>l.controlKey));
  const next=health.next;
  const nextGroup=!scope && next && groups.find(g=>g.loops.includes(next));
  return <section aria-label={t('board.guardian')} className="max-w-3xl mx-auto pb-4">
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 border-b border-slate-200 dark:border-zinc-700 mb-4">
      <span className="w-9 h-9 rounded-xl grid place-items-center bg-teal-500/10 text-teal-700 dark:text-teal-300"><Icon name="spark" size={24}/></span>
      <div className="flex-1 min-w-32">
        <h2 className="font-semibold">{t('board.guardian')}</h2>
        {totals && <p className={subtle}>{t('board.day')} · {t('board.finished',{n:totals.completed})}{!!totals.failed && ' · '+t('board.faults',{n:totals.failed})}</p>}
      </div>
      <label className={link+' min-w-0 max-w-full'}>
        <Icon name="group"/>
        <select className="min-w-0 max-w-[42vw] sm:max-w-[16rem] truncate bg-transparent" aria-label={t('board.pickGroup')} value={scopeId}
          onChange={e=>setScopeId(e.target.value)}>
          <option value="">{t('board.pickGroup')}</option>
          {missing && <option value={scopeId}>{t('board.changed')}</option>}
          {builds.map(b=><option key={b.id} value={b.id}>{t('build.draft')} · {b.name}</option>)}
          {groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}
        </select>
      </label>
      {scopeId && <button className={link} onClick={()=>setScopeId('')}>{t('board.unpin')}</button>}
    </div>
    {missing ? <p className={muted}>{t('board.changed')}</p> : <div className="flex flex-col gap-4">
      {scope && <button className="text-left" onClick={()=>show('more',scope)}><Accounting data={scope.accounting} t={t}/></button>}
      {!draft && !!groups.length && <MessageHistory key={scopeId} {...{scope,groups,t,date,show,revision}}/>}
      {draft && <div className="self-end max-w-[90%]">
        <p className={subtle+' text-right mb-1'}>{t('build.draft')} · {draft.name}</p>
        <p className="rounded-2xl rounded-tr-sm bg-blue-600 text-white text-sm px-4 py-3 break-words">{draft.goal}</p>
      </div>}
      <div className="max-w-[98%] sm:max-w-[90%] self-start min-w-0">
        <div className={subtle+' mb-1 flex items-center gap-2'}>
          <b className="text-teal-700 dark:text-teal-300">{t('board.guardian')}</b>
          {attention>0 && <span className="text-amber-700 dark:text-amber-300">{t('board.alerts',{n:attention})}</span>}
        </div>
        <div className={panel+' rounded-tl-sm px-4 py-1 shadow-sm min-w-[min(70vw,28rem)]'}>
          <div aria-live="polite">
            {build ? <BuildUpdate {...{build,t,openBuild}}/> : lead ? <Update compact item={lead} {...{t,date,show,openLoop}}/> :
              <button className="flex gap-3 w-full items-center text-left py-3 text-sm" onClick={()=>show('schedule',scope)}>
                <span className="flex-1 break-words">{next?t('board.focus.next',{time:date(next.next_run),name:next.name}):
                  t(health.enabled?'board.focus.onDemand':'board.focus.paused',{n:health.enabled})}</span>
                <span className="shrink-0 text-blue-600 dark:text-blue-400">{t('board.schedule')} ›</span>
              </button>}
          </div>
          {inspection==null && !draft && <p className="text-xs text-amber-700 dark:text-amber-400">{t('manager.unverified')}</p>}
          {next && (lead||build) && <button className={subtle+' max-w-full truncate py-1 hover:underline'} onClick={()=>show('schedule',scope)}>
            {t('board.next')} · {date(next.next_run)} · {nextGroup && nextGroup.name+' / '}{next.name} ›
          </button>}
        </div>
        <div className="flex flex-wrap gap-x-4 mt-1">
          {!draft && <button className={link} onClick={()=>show('inspection',scope)}>{t('board.inspection')} ›</button>}
          {canSuggest && <button className={link} onClick={()=>suggest(scope)}>{t('manager.suggest')}</button>}
          {scope && <button className={link} onClick={()=>show('more',scope)}>{t('board.more')} ›</button>}
          {outside>0 && <button className={link+' !text-amber-700 dark:!text-amber-400'} onClick={()=>setScopeId('')}>{t('board.elsewhere',{n:outside})} ›</button>}
        </div>
      </div>
      <ReplyMessages {...{messages,t,date}}/>
    </div>}
  </section>;
}

function BuildUpdate({build,t,openBuild}) {
  return <button onClick={()=>openBuild(build)} className="w-full flex gap-3 items-center text-left py-2 text-[13px]">
    <span className="flex-1 break-words"><b>{build.name} · </b>{question(build,t)}</span>
    <span className="shrink-0 text-blue-600 dark:text-blue-400">{t('build.continue')} ›</span>
  </button>;
}

export default function LoopWorkspace() {
  const location=useLocation();
  const {t,lang}=useLang(), navigate=useNavigate(), active=usePageActive(), native=isNativeApp();
  const [sheet,setSheet]=useState(null);
  const [conversation,setConversation]=useState(()=>{
    try {return localStorage.getItem('tb:loop-view')==='conversation';} catch {return false;}
  });
  const [revision,setRevision]=useState(0);
  const scroll=useRef(null);
  const changeView=value=>{
    setConversation(value);
    if (scroll.current) scroll.current.scrollTop=0;
    try {localStorage.setItem('tb:loop-view',value?'conversation':'cards');} catch { /* Session only */ }
  };
  const [builder,setBuilder]=useState(null), [buildBusy,setBuildBusy]=useState(false);
  const [suggestion,setSuggestion]=useState(null);
  const [thread,setThread]=useState({scopeId:'',messages:[]});
  const fromReply=useRef(null);
  const [board,setBoard]=useState(null), [failure,setFailure]=useState('');
  const [prompt,setPrompt]=useState(''), [scopeId,setScopeId]=useState('');
  const [mode,setMode]=useState('');
  const draftText=useRef(new Map());
  const [plan,setPlan]=useState(null), [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState(''), [error,setError]=useState('');
  const seq=useRef(0), lock=useRef(false), previousScope=useRef('');
  const {groups,unassigned}=partitionScenes(board?.scenes || [],t('board.default'));
  const builds=board?.builds||[];
  const populated=!!(groups.length||builds.length);
  const rows=groups.flatMap(s=>s.loops);
  const activity=failure ? null : board?.activity;
  const staff=workforce(activity);
  const pending=rows.filter(l=>l.needs_attention || l.lastRun?.waiting);
  const scope=groups.find(s=>s.id===scopeId);
  const reviewing=sheet?.key==='approval' ? rows.find(l=>l.id===sheet.id && l.pendingRun && l.pendingRun===sheet.runId) : null;
  const watching=sheet?.key==='control' ? rows.find(l=>l.id===sheet.id) : null;
  const scene=watching?groups.find(s=>s.loops.includes(watching)):sheet?.key==='approval'?null:groups.find(s=>s.id===sheet?.id);
  const updates=board && !failure ? businessFeed(groups,board.inspection) : [];
  const date=ms=>ms==null?'—':new Date(ms).toLocaleString(lang==='zh'?'zh-CN':'en-US',{
    timeZone:board?.timezone,month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23',
  });
  const activeBuild=builds.find(b=>b.id===scopeId);
  const brief=conversation?operationsBrief(groups,builds,updates,scopeId):null;
  const replyContext=conversation?[
    scope?.name||activeBuild?.name||t('board.pickGroup'),scope?.goal||activeBuild?.goal,
    brief.build?brief.build.name+' · '+question(brief.build,t):brief.lead?brief.lead.group.name+' · '+report(brief.lead,t,date):
      brief.health.next && brief.health.next.name+' · '+date(brief.health.next.next_run),
    ...(scope?.loops||activeBuild?.steps||[]).slice(0,8).map(l=>[l.name,l.target,l.lastRun?.status,l.objective?.business,l.objective?.technical].filter(Boolean).join(' · ')),
  ].filter(Boolean).join(' / ').slice(0,1200):'';
  const impact=watching && updates.find(item=>item.row===watching && item.target==='control' && item.alert)?.affected;
  const submitText=t(mode==='goal'?'board.goalPlan':'board.plan');
  const formLabel=t(mode==='goal'?'board.delegate':mode==='event'?'board.addEvent':'loops.new');
  const close=()=>setSheet(null);
  const show=(key,group)=>{
    if (key==='control' && !group?.controlKey) {openLoop(group.id);return;}
    setSheet({key,id:group?.id,runId:group?.pendingRun});
  };
  const openLoop=id=>{close();navigate('/loops',{state:id ? {openLoop:id} : {workFilter:'all'}});};
  const begin=(group,nextMode='',example,replyKey=null)=>{
    fromReply.current=replyKey;
    if (board?.singleLoop && (nextMode==='create'||nextMode==='event')) {
      close();setMode('');setNotice('');setError('');
      setBuilder(buildSeed(example||'',group,nextMode));return;
    }
    if (nextMode) previousScope.current=scopeId;
    close();setMode(nextMode);setScopeId(group?.id || '');setError('');setNotice('');
    setPrompt(example || draftText.current.get(nextMode+':'+(group?.id||'')) || '');
  };
  const hideForm=()=>{
    draftText.current.set(mode+':'+scopeId,prompt);
    setScopeId(previousScope.current);
    setMode('');setError('');
  };
  const suggest=(group,text='',replyKey=null)=>{
    if (busy || failure) return;
    const choices=(group?[group]:groups).map(g=>({name:g.name,id:g.id,loops:g.loops.filter(l=>l.controlKey)}))
      .filter(g=>g.loops.length);
    if (!choices.length) return;
    const only=choices.length===1 && choices[0].loops.length===1?choices[0].loops[0].id:'';
    close();setError('');setNotice('');
    setSuggestion({group,choices,text,replyKey,selected:only});
  };
  const select=group=>{
    if (!busy) {setError('');setScopeId(group.id);changeView(true);}
  };
  const openBuild=build=>{close();setBuilder({id:build.id});};
  useEffect(()=>{
    const nav=location.state;
    if (!active || !board || busy || mode || plan || builder || suggestion || !(nav?.loopWatch||nav?.loopGoal)) return;
    if (nav.loopWatch) changeView(true);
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
  },[active,location,board,busy,mode,plan,navigate,builder,suggestion]);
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
      setRevision(v=>v+1);
      await load();
      if (op==='productCreate') {
        if (fromReply.current) draftText.current.delete(fromReply.current);
        setMode('');setPrompt('');setScopeId(saved.id);changeView(false);close();
        setNotice(t('single.created'));
      }
      if (op==='archive') { close();setScopeId('');setNotice(t('board.archived')); }
      if (op==='sceneGroup') { close();setScopeId('');setNotice(t('board.groupSaved')); }
      if (op==='handoffDecide') {
        close();setNotice(t('board.decided.'+data.decision));
      }
      if (op==='sceneCreate' || op==='scenePlan') {
        if (fromReply.current) draftText.current.delete(fromReply.current);
        draftText.current.delete(mode+':'+scopeId);
        setPlan(null);begin(null);setPrompt('');
        setNotice(t(saved.enabled?'board.activated':'board.parked'));
      }
    } catch (error) {
      await load();
      throw error;
    } finally { lock.current=false;setBusy(false); }
  }
  function finishBuild(id,draftId) {
    setBuilder(null);setMode('');setScopeId(id||draftId||'');
    if (builder?.plan) {if(fromReply.current) draftText.current.delete(fromReply.current);draftText.current.delete('goal:');setPrompt('');}
    setNotice(id?t('build.live'):draftId?t('build.saved'):'');
    load();
  }
  async function submit(e,quick=false) {
    e.preventDefault();
    const goal=prompt.trim();
    if (!mode || !goal || lock.current) return;
    setError('');setNotice('');
    if (scopeId && !scope) {setError(t('board.changed'));return;}
    if (failure || !board) {setError(t('board.offline'));return;}
    if (mode==='goal' && !quick && Array.isArray(board.builds) && !board.singleLoop) {setError(t('objective.upgrade'));return;}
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
      initial.loopObjectives=!!board.loopObjectives;
      if(mode==='event') initial.trigger={kind:'event'};
      if(mode==='goal') initial.sceneId='';
      setPlan({targets,initial});
    } catch(e) {setError(e.message);}
    finally {clearTimeout(timer);lock.current=false;setBusy(false);}
  }
  const line=(row,schedule=false)=><LoopLine key={row.id} {...{row,rows,t,date,edit,busy,openLoop,schedule,show}}/>;
  const section=sheet?.key;
  const cards=section==='inspection' && !scene ? builds : [];
  const inspectionFeed=section==='inspection' ? updates.filter(i=>!scene||i.group===scene) : [];
  const title=section && [scene?.name,t('board.'+section)].filter(Boolean).join(' · ');
  const scheduled=[...(scene?.loops || rows)].sort((a,b)=>(a.next_run??Infinity)-(b.next_run??Infinity));
  return <div className={'h-full min-h-0 flex flex-col text-zinc-900 dark:text-zinc-100 '+(native?'tb-ios-screen':'')}>
    <div ref={scroll} className="min-h-0 flex-1 overflow-y-auto">
      <div className="w-full max-w-6xl mx-auto px-4 pt-5 pb-6 sm:px-7 sm:pt-8">
        <header className="flex flex-wrap items-center justify-between gap-2 mb-4">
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
          {board && <div className="flex items-center gap-3 max-sm:w-full max-sm:justify-between flex-wrap">
            <ViewSwitch {...{conversation,changeView,t}} count={operationsBrief(groups,builds,updates).attention}/>
            {populated && <button className={primary+' inline-flex items-center gap-1 shrink-0'} disabled={busy || !!failure}
              onClick={()=>begin(null,'goal')}><Icon name="plus"/>{t('board.delegate')}</button>}
          </div>}
        </header>
        {!conversation && board && !failure && !!groups.length && (board.inspection===undefined || (!updates.length && unassigned.length>1)) && <Focus {...{groups,show,date,t}}/>}
        {native && (!conversation||!populated) && <WorkHome compact/>}
        {failure && !groups.length && <button className={link} onClick={()=>openLoop()}>{t('board.all')} ›</button>}
        {failure && <div role="alert" className={panel+' p-4 mb-3 break-words text-sm'}>{t('board.offline')} {failure} <button className={action} onClick={load}>{t('board.refresh')}</button></div>}
        {notice && <p role="status" className="text-sm mb-3 text-emerald-700 dark:text-emerald-400">{notice}</p>}
        {!board && !failure && <p role="status">{t('loops.working')}</p>}
        {board && !failure && !populated && <div className={panel+' p-6 sm:p-10'}>
          <h2 className="font-semibold">{t('board.first')}</h2>
          <p className="text-sm mt-2 mb-4">{t('board.guide')}</p>
          <button className={primary+' mb-3'} onClick={()=>begin(null,'goal')}>{t('board.start')}</button>
          <button className={action+' ml-2'} onClick={()=>begin(null,'create')}>{t('loops.new')}</button>
          {!board.singleLoop && ['news',board.handoffs?'reviewSample':'weekly'].map(key=><button key={key} className={link+' w-full !justify-start text-left'} onClick={()=>begin(null,'goal',t('board.'+key))}><Icon name="schedule"/>{t('board.'+key)} ↘</button>)}
        </div>}
        {conversation && !failure && populated && <BusinessConversation messages={thread.scopeId===scopeId?thread.messages:[]} {...{groups,builds,updates,scopeId,setScopeId,show,openLoop,openBuild,suggest,t,date,revision}} inspection={board.inspection}/>}
        {conversation && !populated && !failure && <div className="max-w-3xl mx-auto flex flex-col gap-3 mt-4">
          <ReplyMessages messages={thread.scopeId===scopeId?thread.messages:[]} {...{t,date}}/>
        </div>}
        {!conversation && populated && <div className="grid gap-4 mb-4" style={{gridTemplateColumns:'repeat(auto-fit,minmax(min(100%, 328px),1fr))'}}>
          {builds.map(build=><BuildCard groupName={groups.find(g=>g.id===build.groupId)?.name||t('board.default')} key={build.id} {...{t,select,build}} offline={!!failure} pinned={scopeId===build.id} open={()=>setBuilder({id:build.id})}/>)}
          {groups.map((scene,index)=><SceneCard begin={begin} item={updates.find(u=>u.group===scene)} offline={!!failure} pinned={scopeId===scene.id} activity={activity} hasLog={board?.handoffs} key={scene.id} {...{scene,index,t,date,show,select}}/>)}
        </div>}
        {!conversation && board && !!groups.length && <div className="flex items-center gap-x-5 flex-wrap mt-3 px-1">
          {['results','schedule','factory'].map(key=><button key={key} className={link} onClick={()=>show(key)}><Icon name={key==='factory'?'group':key}/>{t('board.'+key)}</button>)}
          <button className={link+' ml-auto'} disabled={!!failure} onClick={()=>begin(null,'create')}><Icon name="plus"/>{t('loops.new')}</button>
          <button className={link} onClick={()=>openLoop()}><Icon name="filter"/>{t('board.all')}</button>
        </div>}
      </div>
    </div>
    {conversation && board && !mode && !suggestion && !plan && !builder && <ReplyComposer key={scopeId}
      scopeId={scopeId} context={replyContext} drafts={draftText} setThread={setThread} t={t}
      disabled={busy||!!failure||!!(scopeId&&!scope&&!activeBuild)}
      canSuggest={!activeBuild && (scope?.loops||rows).some(l=>l.controlKey)}
      begin={(value,key)=>begin(null,'goal',value,key)} suggest={(value,key)=>suggest(scope,value,key)}/>}
    {active && mode==='goal' && board?.singleLoop && <Sheet title={formLabel} busy={busy} t={t} onClose={hideForm}>
      <ProductForm initial={prompt} {...{edit,busy,t}}/>
    </Sheet>}
    {active && mode && !(mode==='goal' && board?.singleLoop) && !builder && !plan && <Sheet title={[scope?.name,formLabel].filter(Boolean).join(' · ')} busy={busy} t={t} onClose={hideForm}>
      <form onSubmit={submit} className="space-y-3 text-sm">
        <label className="block">{t(mode==='goal'?'board.defineHint':'board.write')}
          <textarea autoFocus rows={4} disabled={busy} maxLength={20000} className={field}
            placeholder={t(mode==='goal'?'board.goalHint':'board.write')} value={prompt} onChange={e=>setPrompt(e.target.value)}/>
        </label>
        {mode==='goal' && board?.handoffs && !prompt && <button type="button" className={link+' text-left'} onClick={()=>setPrompt(t('board.reviewSample'))}>{t('board.reviewSample')} ↘</button>}
        {error && <p role="alert" className="break-words text-red-600">{error}</p>}
        <div className="flex items-center justify-end gap-3">
          {mode==='goal' && Array.isArray(board?.builds) && <button type="button" className={link} disabled={!prompt.trim()||busy} onClick={e=>submit(e,true)}>{t('build.quick')}</button>}
          <button type="submit" className={primary} disabled={busy||!prompt.trim()}>{submitText}</button>
        </div>
      </form>
    </Sheet>}
    {active && builder && <Sheet title={t(builder.id?'build.continue':'build.title')} busy={buildBusy} t={t} onClose={()=>{setBuilder(null);load();}}>
      <LoopBuilder groups={groups} seed={builder} t={t} date={date} busy={buildBusy} setBusy={setBuildBusy} update={id=>{
        if (id && builder.plan) {if (fromReply.current) draftText.current.delete(fromReply.current);draftText.current.delete('goal:');setPrompt('');setScopeId(id);setMode('');}
        load();
      }} finish={finishBuild}/>
    </Sheet>}
    {active && suggestion && <Sheet title={[suggestion.group?.name,t('manager.suggest')].filter(Boolean).join(' · ')} busy={busy} t={t} onClose={()=>{setSuggestion(null);setError('');}}>
      <label className="block text-sm">{t('manager.which')}
        <select className={field} disabled={busy} value={suggestion.selected} onChange={e=>setSuggestion({...suggestion,selected:e.target.value})}>
          <option value="">{t('manager.choose')}</option>
          {suggestion.choices.map(g=><optgroup label={g.name} key={g.id}>
            {g.loops.map(r=><option key={r.id} value={r.id}>{!suggestion.group && g.name+' · '}{r.name} · {r.target}</option>)}
          </optgroup>)}
        </select>
      </label>
      <label className="block mt-4 text-sm">{t('board.askScope')}
        <textarea rows={4} className={field} maxLength={1000} disabled={busy} placeholder={t('loops.feedbackHint')} value={suggestion.text}
          onChange={e=>setSuggestion({...suggestion,text:e.target.value})}/>
      </label>
      <p className={muted+' my-3'}>{t('board.confirm.append')}</p>
      {error && <p role="alert" className="text-red-600 text-sm">{error}</p>}
      <button className={primary} disabled={busy||!suggestion.selected||!!failure||!suggestion.text.trim()} onClick={async()=>{
        const {id,controlKey}=suggestion.choices.flatMap(g=>g.loops).find(r=>r.id===suggestion.selected);
        try {
          await edit('intervene',{id,controlKey,action:'append',note:suggestion.text});
          if (suggestion.replyKey) draftText.current.delete(suggestion.replyKey);
          setSuggestion(null);setError('');setNotice(t('board.receipt.append'));
        } catch(e){setError(e.message);}
      }}>{t('board.apply.append')}</button>
    </Sheet>}
    {active && sheet && <Sheet key={section} {...{title,t,busy}} onClose={close}>
      {sheet.id && ((!scene && !reviewing) || (section==='control' && !watching)) ? <p>{t('board.changed')}</p> : <>
        {reviewing && <Handoff key={reviewing.pendingRun} row={reviewing} criteria={reviewing.objective && [reviewing.objective.business,reviewing.objective.technical].join(' · ')} {...{edit,busy,t,date}}/>}
        {section==='groupCreate' && <GroupForm {...{unassigned,t,edit,busy}}/>}
        {section==='workforce' && <Workforce activity={scene?workforce(activity,scene.loops):activity} {...{groups,openLoop,t}}/>}
        {section==='inspection' && <div className={split}>
          {inspectionFeed.filter(i=>i.alert).map(item=><Update key={item.kind+item.row.id} {...{item,t,date,show,openLoop}}/>)}
          {!failure && cards.map(build=><BuildUpdate key={build.id} {...{build,t,openBuild}}/>)}
          {inspectionFeed.filter(i=>!i.alert).map(item=><Update key={item.kind+item.row.id} {...{item,t,date,show,openLoop}}/>)}
          {failure ? <p>{t('board.offline')}</p> : !cards.length && !inspectionFeed.length && <p>{t('board.clear')}</p>}
        </div>}
        {watching && <Intervention key={watching.id} row={watching} group={scene} offline={!!failure} {...{activity,impact,edit,show,t,date,openLoop,busy}}/>}
        {section==='factory' && <FactorySummary scenes={groups} t={t}/>}
        {section==='log' && <WorkLog {...{scene,t,date,openLoop}}/>}
        {section==='results' && <Results {...{date,t,openLoop}}/>}
        {section==='runtime' && <Execution {...{scene,t,openLoop}}/>}
        {section==='api' && <GroupApi {...{scene,t,begin,busy}}/>}
        {section==='more' && <Members {...{scene,unassigned,edit,begin,busy,t,line,show,suggest}}/>}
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
