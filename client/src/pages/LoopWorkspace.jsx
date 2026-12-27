import React, { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { loopApi } from '../api/loops';
import GuardianChat from '../components/GuardianChat';
import { useDisplayPolling, usePageActive } from '../hooks/usePageActivity';
import { draftFor, sceneHealth } from '../lib/loop-board.mjs';
import WorkHome from '../mobile/WorkHome';
import { isNativeApp } from '../platform/native';
import { useLang } from '../store/lang';
import { LoopForm } from './Loops';

const panel = 'rounded-2xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-zinc-900';
const action = 'tb-press min-h-10 px-2 rounded-xl text-sm font-medium text-blue-600 dark:text-blue-400 hover:bg-blue-500/10 disabled:opacity-50';
const primary = 'tb-press min-h-10 px-4 rounded-xl text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50';
const field = 'block w-full min-h-11 mt-1 p-2 border border-zinc-200 dark:border-zinc-700 bg-transparent rounded-lg';
const subtle = 'text-xs leading-5 text-zinc-500 dark:text-zinc-400';

function FactorySummary({scenes,t}) {
  const [open,setOpen] = useState(false);
  const [data,setData] = useState(null);
  useDisplayPolling(async()=>{
    try { setData(await loopApi('factoryResources')); }
    catch { setData({}); }
  },120000,open);
  const goals = scenes.filter(s=>s.goal);
  const metric = n => !data ? '…' : n==null ? t('board.unknown') : n.toLocaleString();
  const items = [
    ['loopCount',scenes.reduce((n,s)=>n+s.loops.length,0)],
    ['goals',goals.length ? goals.filter(s=>s.review?.confirmed).length+' / '+goals.length : '—'],
    ['agents',metric(data?.agents)],['usage',metric(data?.tokens)],
  ];
  return <details className="mb-4" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary className="cursor-pointer text-sm text-zinc-600 dark:text-zinc-300 py-2">{t('board.factory')}</summary>
    <dl className={panel+' grid grid-cols-2 sm:grid-cols-4 gap-3 px-4 py-3'}>
      {items.map(([name,n])=><div key={name}><dt className={subtle}>{t('board.'+name)}</dt><dd className="font-semibold tabular-nums break-words">{n}</dd></div>)}
      <div className={subtle+' col-span-full'}><dt className="sr-only">{t('board.factory')}</dt><dd>{t('board.scope')}
        {!!data?.unmetered && <span className="text-amber-700 dark:text-amber-300"> {t('board.unmetered',{n:data.unmetered})}</span>}
      </dd></div>
    </dl>
  </details>;
}

function GoalReview({scene,edit,busy,t}) {
  const [error,setError] = useState('');
  const confirmed = scene.review.confirmed;
  const evidence = scene.loops.filter(l=>l.lastRun?.forGoal && l.lastRun.status==='completed')
    .sort((a,b)=>b.lastRun.created_at-a.lastRun.created_at)[0];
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
  const [loopId,setLoopId] = useState('');
  const ref = {id:scene.id, version:scene.version};
  return <div className="mt-3 border-t border-zinc-200 dark:border-zinc-700 pt-3 space-y-3 text-sm">
    <form className="space-y-2" onSubmit={e=>{ e.preventDefault(); onSubmit('sceneEdit',{...ref,name,goal}); }}>
      <label className="block">{t('board.name')}<input className={field} value={name} maxLength={60} required onChange={e=>setName(e.target.value)} /></label>
      <label className="block">{t('board.goal')}<textarea className={field} value={goal} maxLength={300} required onChange={e=>setGoal(e.target.value)} /></label>
      <button className={primary} disabled={busy || !name.trim() || !goal.trim()}>{t('loops.save')}</button>
      <button type="button" className={action} onClick={onClose} disabled={busy}>{t('loops.cancel')}</button>
    </form>
    {!!candidates.length && <form onSubmit={e=>{e.preventDefault();onSubmit('sceneJoin',{...ref,loopId});}}>
      <label>{t('board.link')}<select required className={field} value={loopId} onChange={e=>setLoopId(e.target.value)}>
        <option value="">{t('board.pick')}</option>
        {candidates.map(row=><option key={row.id} value={row.id}>{row.name} · {row.target} · {row.id.slice(-6)}</option>)}
      </select></label>
      <p className={subtle}>{t('board.linkHint')}</p>
      <button className={action} disabled={busy || !loopId || name!==scene.name || goal!==scene.goal}>{t('board.link')}</button>
    </form>}
    {error && <p role="alert" className="text-red-600 break-words">{error}</p>}
  </div>;
}

function SceneCard({scene, scenes, openLoop, begin, ask, edit, busy, t, timezone}) {
  const [open,setOpen] = useState(false);
  const [editing,setEditing] = useState(null);
  const [error,setError] = useState('');
  const {latest,next,enabled,attention,running} = sceneHealth(scene.loops);
  const run = latest?.lastRun;
  const date = ms => new Date(ms).toLocaleString(undefined,{timeZone:timezone,month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
  const trigger = row => row.next_run != null && row.enabled ? date(row.next_run) : t('loops.'+row.trigger.kind);
  const state = attention ? 'loops.attention' : running ? 'loops.running' : enabled ? 'loops.enabled' : 'loops.paused';
  const pending = scene.loops.find(l=>l.needs_attention || l.lastRun?.waiting);
  const close = () => { setEditing(null); setError(''); };
  return <article className={panel+' min-w-0 p-4 sm:p-5 self-start'}>
    <button type="button" className="flex w-full items-start gap-3 text-left" aria-expanded={open}
      onClick={()=>{setOpen(!open);close();}} disabled={busy}>
      <span className="min-w-0 flex-1">
        <strong className="block break-words">{scene.name}</strong>
        <span className={subtle}>{t('board.count',{n:scene.loops.length,enabled})}{scene.version>0 && ' · v'+scene.version}</span>
      </span>
      <span className={attention?'text-xs text-amber-600':enabled?'text-xs text-emerald-600':subtle}>{t(state)}{attention?' · '+attention:''}</span>
    </button>
    {scene.goal && <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-300 whitespace-pre-wrap break-words">{scene.goal}</p>}
    <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 my-4 text-sm">
      <span className={subtle}>{t('board.recent')}</span>
      {run ? <button className="text-left break-words hover:underline" onClick={()=>openLoop(latest.id)}>
        {latest.name} · {t('loops.'+run.status)}
        {run.summary && <span className={subtle+' block line-clamp-2'}>{run.summary}</span>}
      </button> : <span>{t('loops.noRuns')}</span>}
      <span className={subtle}>{t('loops.next')}</span>
      <span className="break-words">{next ? trigger(next)+' · '+next.name : !enabled ? t('loops.paused') : t('board.onDemand')}</span>
    </div>
    {pending && <button className="w-full px-3 py-2 rounded-xl text-sm bg-amber-500/10 text-amber-700 dark:text-amber-300 text-left break-words"
      onClick={()=>openLoop(pending.id)}>{t('loops.attention')} · {pending.name} ›</button>}
    {open && <div className="mt-3 border-t border-zinc-200 dark:border-zinc-700">
      {scene.goal && scene.review && !editing && <GoalReview key={scene.version} {...{scene,edit,busy,t}}/>}
      {scene.loops.map(row=><button key={row.id} className="w-full flex items-center text-left py-3 gap-2 hover:text-blue-600" onClick={()=>openLoop(row.id)}>
        <span className="min-w-0 flex-1 break-words"><b className="block text-sm font-medium">{row.name}</b>
          <span className={subtle}>{trigger(row)} · {row.target}{row.collaboration && ' · '+t('board.'+row.collaboration)}{row.queued ? ' · '+t('loops.queued',{count:row.queued}) : ''}</span>
        </span>
        <span className={subtle}>{t(row.needs_attention?'loops.attention':row.enabled?'loops.enabled':'loops.paused')} ›</span>
      </button>)}
      {!editing && <button className={action} onClick={()=>setEditing(scene)}>{t('board.manage')}</button>}
      {editing && <SceneEditor scene={editing} t={t} busy={busy} error={error} onClose={close}
        candidates={scenes.filter(s=>s.id!==scene.id && !s.version && s.loops.length===1).map(s=>s.loops[0])}
        onSubmit={async (op,input)=>{setError('');try{await edit(op,input);close();}catch(e){setError(e.message);}}} />}
    </div>}
    <div className="flex flex-wrap justify-between gap-1 mt-2 -mx-1">
      <button className={action} onClick={()=>ask(scene)}>{t('board.ask')}</button>
      <button className={action} disabled={busy} onClick={()=>begin(scene)}>＋ {t('board.add')}</button>
      <button className={action} disabled={busy} aria-expanded={open} onClick={()=>{setOpen(!open);close();}}>{t(open?'board.less':'board.more')}</button>
    </div>
  </article>;
}

export default function LoopWorkspace() {
  const {t} = useLang();
  const navigate = useNavigate();
  const active = usePageActive();
  const native = isNativeApp();
  const [board,setBoard] = useState(null);
  const [failure,setFailure] = useState('');
  const [prompt,setPrompt] = useState('');
  const [scope,setScope] = useState(null);
  const [question,setQuestion] = useState(null);
  const [plan,setPlan] = useState(null);
  const [busy,setBusy] = useState(false);
  const [notice,setNotice] = useState('');
  const [error,setError] = useState('');
  const [attentionOnly,setAttentionOnly] = useState(false);
  const input = useRef(null), seq = useRef(0), lock = useRef(false);
  const scenes = board?.scenes || [];
  const pending = scenes.filter(s=>sceneHealth(s.loops).attention);
  const visible = attentionOnly ? pending : scenes;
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
  useDisplayPolling(load,15000);
  const openLoop = id => navigate('/loops',{state:id ? {openLoop:id} : {workFilter:'all'}});
  const begin = (scene,example) => {
    setScope(scene);setQuestion(null);setError('');setNotice('');
    if (example) setPrompt(example);
    requestAnimationFrame(()=>input.current?.focus());
  };
  const ask = scene => {
    const text = scene ? t('board.question',{name:scene.name}) : prompt;
    if (!window.electronAPI?.guardian?.convoOpen) { setError(t('board.noChat')); return; }
    setQuestion(text);
  };
  async function edit(op,data) {
    if (lock.current) return;
    lock.current=true;setBusy(true);
    try {
      const saved=await loopApi(op,data);
      await load();
      if (op==='sceneCreate') {
        setPlan(null);setScope(null);setPrompt('');setAttentionOnly(false);
        setNotice(t(saved.enabled?'board.activated':'board.parked'));

      }
    } finally { lock.current=false;setBusy(false); }
  }
  async function propose(e) {
    e.preventDefault();
    const goal=prompt.trim();
    if (!goal || lock.current || failure || !board) return;
    setError('');setNotice('');
    const matches=scenes.filter(s=>!scope || s.id===scope.id).flatMap(s=>s.loops).filter(l=>l.name===goal);
    if (matches.length===1) { openLoop(matches[0].id);return; }
    if (matches.length>1) { setError(t('board.chooseGroup'));return; }
    lock.current=true;setBusy(true);
    let timer;
    try {
      const targets=await Promise.race([loopApi('targets'),new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(new Error(t('reliability.agentTimeout'))),15000);
      })]);
      if (!targets.agents.length && !targets.routes.length) throw new Error(t('board.noTargets'));
      setPlan({targets,initial:draftFor(goal,scope,targets)});
    } catch(e) {setError(e.message);}
    finally {clearTimeout(timer);lock.current=false;setBusy(false);}
  }
  return <div className={'h-full min-h-0 flex flex-col text-zinc-900 dark:text-zinc-100 '+(native?'tb-ios-screen':'')}>
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="w-full max-w-6xl mx-auto px-4 py-5 sm:px-7">
        {native && <WorkHome compact />}
        <header className="flex items-center justify-between flex-wrap gap-2 mb-4">
          <h1 className="tb-page-title text-lg font-semibold">{t('board.groups')}</h1>
          <div className="flex gap-1 items-center">
            {(!!pending.length || attentionOnly) && <button className={action} aria-pressed={attentionOnly} onClick={()=>setAttentionOnly(v=>!v)}>{attentionOnly?t('loops.all'):t('loops.attention')+' · '+pending.length}</button>}
            <button className={action} onClick={()=>openLoop()}>{t('board.all')} ›</button>
          </div>
        </header>
        {failure && <div role="alert" className={panel+' p-4 mb-3 break-words text-sm'}>{t('board.offline')} {failure} <button className={action} onClick={load}>{t('board.refresh')}</button></div>}
        {board && !failure && <FactorySummary scenes={scenes} t={t}/>}
        {notice && <p role="status" className="text-sm mb-3 text-emerald-700 dark:text-emerald-400">{notice}</p>}
        {!board && !failure && <p role="status">{t('loops.working')}</p>}
        {board && !failure && !scenes.length && <div className={panel+' p-6 sm:p-10'}>
          <h2 className="font-semibold">{t('board.first')}</h2>
          <p className="text-sm mt-2 mb-4">{t('board.guide')}</p>
          {['news','weekly'].map(key=><button key={key} className={action+' block text-left'} onClick={()=>begin(null,t('board.'+key))}>{t('board.'+key)} ↘</button>)}
        </div>}
        {attentionOnly && !pending.length && <p>{t('board.clear')}</p>}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {visible.map(scene=><SceneCard key={scene.id} {...{scene,scenes,openLoop,begin,ask,edit,busy,t}} timezone={board.timezone} />)}
        </div>
        {board?.timezone && <p className={subtle+' mt-3'}>{t('loops.timezone',{zone:board.timezone})}</p>}
      </div>
    </div>
    <div className="mx-auto max-w-3xl w-full px-3 pb-3 pt-1 shrink-0">
      {question!==null ? <div className={panel+' relative h-[48dvh] pt-8'}>
        <button className={action+' absolute right-2 top-0'} onClick={()=>setQuestion(null)}>{t('loops.close')} ×</button>
        <GuardianChat key={question} embedded initialQuestion={question}/>
      </div> : <form onSubmit={propose} className={panel+' px-4 py-3 shadow-sm'}>
        <div className="flex items-center gap-2 text-sm mb-1">
          <b className="font-medium shrink-0">{t('guardian.title')}</b>
          {scope && <button type="button" className="text-blue-600 truncate" onClick={()=>begin(null)}>{scope.name} ×</button>}
        </div>
        <textarea ref={input} disabled={busy} rows={2} className="w-full resize-none bg-transparent outline-none text-base" maxLength={20000}
          aria-label={t('board.hint')} placeholder={t('board.hint')} value={prompt} onChange={e=>setPrompt(e.target.value)}
          onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing) propose(e);}}/>
        {error && !plan && <p role="alert" className="text-sm break-words text-red-600">{error}</p>}
        <div className="flex items-center justify-between gap-2">
          <button type="button" className={action} disabled={busy} onClick={()=>ask(null)}>{t('board.ask')}</button>
          <button className={primary} disabled={busy||!board||!!failure||!prompt.trim()}>{t('board.plan')}</button>
        </div>
      </form>}
    </div>
    {active && plan && createPortal(<LoopForm workspace rows={scenes.flatMap(s=>s.loops)} initial={plan.initial} targets={plan.targets}
      busy={busy} error={error} t={t} onClose={()=>{setError('');setPlan(null);}}
      onSave={async value=>{setError('');try{await edit('sceneCreate',value);}catch(e){setError(e.message);}}}/>,document.body)}
  </div>;
}
