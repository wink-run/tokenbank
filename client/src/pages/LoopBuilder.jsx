import React, {useEffect,useRef,useState} from 'react';
import {loopApi} from '../api/loops';
import {useDisplayPolling} from '../hooks/usePageActivity';
import {buildQuestion} from '../lib/loop-board.mjs';
import {ObjectiveFields} from './LoopObjectives';
import {TriggerText} from './Loops';

const phases=['goal','split','resources','assemble','debug','release'];
const field='block w-full mt-1 py-2 px-3 border border-slate-200 dark:border-zinc-700 bg-transparent rounded-lg';
const action='min-h-10 text-blue-600 dark:text-blue-400 disabled:opacity-50';
const primary='min-h-10 rounded-xl bg-blue-600 px-4 text-white disabled:opacity-50';
const muted='text-xs leading-5 text-slate-500 dark:text-zinc-400';
const card='rounded-xl bg-slate-50 dark:bg-zinc-800 p-3 space-y-2 break-words';
const active=status=>['starting','running'].includes(status);

export function question(b,t) {
  return t('build.ask.'+buildQuestion(b),{n:b.total,i:Math.min(b.total,b.accepted+1)});
}

export function PhaseBar({phase,t}) {
  const index=phases.indexOf(phase);
  return (<ol className="flex gap-1 text-xs text-center">
      {phases.map((p,i)=><li key={p} aria-current={phase===p?'step':undefined}
        className={'flex-1 border-t-[3px] pt-2 '+(i===index?'border-blue-600 font-semibold text-blue-600 dark:text-blue-300':i<index?'border-teal-500 text-teal-700 dark:text-teal-300':'border-slate-200 text-slate-500')}>{t('build.'+p)}</li>)}
    </ol>);
}

function Schedule({value,set,t}) {
  const {kind}=value;
  const change=patch=>set({...value,...patch});
  return <div className="flex gap-2 flex-wrap">
    <label className="flex-1">{t('loops.when')}
      <select className={field} value={kind} onChange={e=>set({kind:e.target.value,time:'08:00',day:1,minutes:60,expr:'0 8 * * *'})}>
        {['manual','daily','weekly','interval','cron','event'].map(k=><option key={k} value={k}>{t('loops.'+k)}</option>)}
      </select>
    </label>
    {kind==='weekly' && <label>{t('loops.weekly')}<select className={field} value={value.day} onChange={e=>change({day:+e.target.value})}>
      {[1,2,3,4,5,6,0].map(d=><option key={d} value={d}>{t('loops.day'+d)}</option>)}</select></label>}
    {['weekly','daily'].includes(kind) && <label>{t('loops.time')}<input className={field} type="time" value={value.time} onChange={e=>change({time:e.target.value})}/></label>}
    {kind==='interval' && <label>{t('loops.minutes')}<input className={field} type="number" min="1" max="525600" value={value.minutes} onChange={e=>change({minutes:e.target.value})}/></label>}
    {kind==='cron' && <label>{t('loops.cronExpr')}<input className={field} value={value.expr} onChange={e=>change({expr:e.target.value})}/></label>}
  </div>;
}

export default function LoopBuilder({seed,t,date,busy,setBusy,update,finish}) {
  const [state,setState]=useState(seed.plan?seed:null), [error,setError]=useState('');
  const [targets,setTargets]=useState(null),[preview,setPreview]=useState(null);
  const [choice,setChoice]=useState(null);
  const lock=useRef(false),top=useRef(null);
  const phase=state?.phase,plan=state?.plan, trials=state?.trials || [], last=trials.at(-1);
  const running=active(last?.status);
  useEffect(()=>{
    if (seed.plan) return;
    let ignore=false;
    loopApi('buildGet',{id:seed.id}).then(b=>{
      if (!ignore) b.sceneId?finish(b.sceneId):setState(b);
    }).catch(e=>{if (!ignore)setError(e.message);});
    return ()=>{ignore=true;};
  },[seed]);
  useDisplayPolling(async()=>{
    if (lock.current) return;
    const b=await loopApi('buildGet',{id:state.id}).catch(e=>{setError(e.message);});
    if (!b || lock.current || b.revision<=state.revision) return;
    if (b.sceneId) {finish(b.sceneId);return;}
    setState(prev=>prev.revision<b.revision?b:prev);setError('');update();
  },1600,running);
  useEffect(()=>{
    setChoice(null);
    const box=top.current?.closest('dialog');
    if (box) box.scrollTop=0;
    if (phase!=='resources') return;
    let ignore=false;
    setTargets(null);
    loopApi('targets').then(res=>{
      if (ignore) return;
      setTargets(res);
      const local=res.agents.filter(a=>!a.deviceId && !a.community && !a.offline);
      if (local.length===1) setState(b=>({...b,plan:{...b.plan,
        steps:b.plan.steps.map(s=>s.target?s:{...s,target:local[0].id})}}));
    }).catch(e=>{if (!ignore)setError(e.message);});
    return ()=>{ignore=true;};
  },[phase]);
  useEffect(()=>{
    if (!['assemble','release'].includes(phase)) return;
    let ignore=false;
    setPreview(null);
    const timer=setTimeout(()=>loopApi('preview',{trigger:plan.trigger})
      .then(v=>{if(!ignore)setPreview(v);}).catch(e=>{if(!ignore)setPreview({error:e.message});}),220);
    return ()=>{ignore=true;clearTimeout(timer);};
  },[phase,plan?.trigger]);
  if (!state) return <p role="status">{error||t('loops.working')}</p>;
  const {steps,trigger,independent}=plan;
  function remove(i) {
    const remaining=steps.filter((_,j)=>j!==i);
    if (remaining[i] && independent) remaining[i]={...remaining[i],linked:false,approval:false};
    patch({steps:remaining,...(!i && independent?{trigger:remaining[0].trigger}:{})});
  }
  const index=phases.indexOf(phase);
  const accepted=trials.filter(v=>v.accepted).length;
  const patch=values=>setState({...state,plan:{...plan,...values}});
  const step=(i,values)=>patch({steps:steps.map((s,j)=>i===j?{...s,...values}:s)});
  async function run(op,extra={},close=false) {
    if (lock.current) return;
    lock.current=true;setBusy(true);setError('');
    try {
      const result=await loopApi(op,{id:state.id,revision:state.revision,...extra});
      setChoice(null);
      if (op==='buildPublish') finish(result.id);
      else if (op==='buildDiscard') finish(null);
      else if (close) finish(null,result.id);
      else {setState(result);update(result.id);}
    } catch (e) {setError(e.message);update();}
    finally {lock.current=false;setBusy(false);}
  }
  const save=(to,close=false)=>run('buildSave',{phase:to,plan,requestId:state.requestId},close);
  const ready=phase==='goal'?plan.name.trim()&&plan.goal.trim()&&(independent||plan.criteria.trim()):
    phase==='split'?steps.every(s=>s.name.trim()&&s.prompt.trim()&&(!independent||(s.objective.business.trim()&&s.objective.technical.trim()))):
    phase==='resources'?steps.every(s=>[...(targets?.agents||[]),...(targets?.routes||[])].some(a=>a.id===s.target&&!a.offline)):
    preview&&!preview.error;
  const ask=question({phase:phase==='debug' && accepted===steps.length?'release':phase,total:steps.length,accepted,tested:trials.length,status:last?.status},t);
  return <fieldset disabled={busy} ref={top} className="min-w-0 space-y-3 text-sm">
    <PhaseBar phase={phase} t={t}/>
    <p className="text-teal-800 dark:text-teal-200 bg-teal-500/10 rounded-xl p-3 leading-5"><b>{t('board.guardian')} · </b>{ask}</p>
    {phase==='goal' && <>
      <label className="block">{t('build.name')}<input className={field} maxLength={60} value={plan.name} onChange={e=>patch({name:e.target.value})}/></label>
      {(independent?['goal','problem']:['goal','criteria','problem']).map(k=><label className="block" key={k}>{t(k==='goal'?'build.objective':'board.'+k)}
        <textarea className={field} rows={k==='problem'?1:2} value={plan[k]} maxLength={k==='problem'?500:300} placeholder={t('build.hint.'+k)} onChange={e=>patch({[k]:e.target.value})}/></label>)}
    </>}
    {phase==='split' && <>
      {steps.map((s,i)=><div key={i} className={card}>
        <div className="flex items-center gap-2"><b className="shrink-0">Loop {i+1}</b>
          <input className={field} aria-label={t('loops.name')} maxLength={50} value={s.name} onChange={e=>step(i,{name:e.target.value})}/>
          {steps.length>1 && <button className={action+' shrink-0'} onClick={()=>remove(i)}>{t('build.remove')}</button>}
        </div>
        <textarea className={field} aria-label={t('build.task')} placeholder={t('build.task')} maxLength={20000} rows={2} value={s.prompt} onChange={e=>step(i,{prompt:e.target.value})}/>
        {independent && <ObjectiveFields value={s.objective} onChange={objective=>step(i,{objective})} t={t}/>}
        {i>0 && independent && <label className="block">{t('objective.relation')}
          <select className={field} value={s.linked?s.approval?'gate':'auto':'solo'} onChange={e=>step(i,{linked:e.target.value!=='solo',approval:e.target.value==='gate'})}>
            {['solo','auto','gate'].map(key=><option key={key} value={key}>{t('objective.'+key,{name:steps[i-1].name||'Loop '+i})}</option>)}
          </select></label>}
        {i>0 && !independent && <label className="flex gap-2 items-center"><input type="checkbox" checked={s.approval} onChange={e=>step(i,{approval:e.target.checked})}/>{t('build.gate')}</label>}
      </div>)}
      {steps.length<20 && <button className={action} onClick={()=>patch({steps:[...steps,{name:'',prompt:'',target:'',approval:false,collaboration:'',linked:false,trigger:{kind:'manual'},objective:{business:'',technical:''}}]})}>＋ {t('build.add')}</button>}
    </>}
    {phase==='resources' && <>
      <p className={muted}>{t('build.inherit')}</p>
      {!targets ? !error && <p>{t('loops.working')}</p> : <>
        {!targets.agents.length&&!targets.routes.length && <p>{t('board.noTargets')}</p>}
        {steps.map((s,i)=><div key={i} className={card}>
          <label className="block">Loop {i+1} · {s.name}
            <select className={field} value={s.target} onChange={e=>step(i,{target:e.target.value,collaboration:''})}>
              <option value="">{t('loops.chooseAgent')}</option>
              {!targets.agents.concat(targets.routes).some(a=>a.id===s.target) && s.target && <option disabled value={s.target}>{s.target} · {t('loops.offline')}</option>}
              {['agents','routes'].map(k=><optgroup key={k} label={t('loops.'+k)}>
                {targets[k].map(a=><option key={a.id} disabled={a.offline} value={a.id}>{[a.name,a.device,a.offline&&t('loops.offline')].filter(Boolean).join(' · ')}</option>)}
              </optgroup>)}
            </select>
          </label>
          {targets.routes.some(a=>a.id===s.target) && <label className="block">{t('board.collaboration')}
            <select className={field} value={s.collaboration} onChange={e=>step(i,{collaboration:e.target.value})}>
              {['','steps','parallel','mixed'].map(k=><option key={k} value={k}>{t('board.'+(k||'defaultMode'))}</option>)}
            </select><span className={muted}>{t('board.modeHint')}</span>
          </label>}
        </div>)}
      </>}
    </>}
    {index>=3 && <>
      {!independent && phase==='assemble' && <Schedule value={trigger} set={trigger=>patch({trigger})} t={t}/>}
      {!independent && phase==='release' && <p className="font-semibold break-words">{plan.name} · <TriggerText trigger={trigger} t={t}/></p>}
      {!independent && phase!=='debug' && preview && <p className={muted}>{preview.error || [preview.timezone,preview.next?t('board.next')+' '+date(preview.next):t('loops.'+trigger.kind+'Ready')].join(' · ')}</p>}
      {!independent && <p className="break-words">{t('board.criteria')} · {plan.criteria}</p>}
      {steps.map((s,i)=>{
        const trial=phase==='assemble'?null:trials[i];
        return <div key={i} className={card}>
          <div className="flex items-start justify-between gap-2">
            <strong>Loop {i+1} · {s.name}</strong>
            {trial && <span className="text-teal-700 dark:text-teal-300 shrink-0">{t(trial.accepted?'build.pass':'loops.'+trial.status)}</span>}
          </div>
          {independent && <>
            <p className={muted}>{t('objective.business')} · {s.objective.business}</p>
            <p className={muted}>{t('objective.technical')} · {s.objective.technical}</p>
            {!s.linked && (phase==='assemble'?<Schedule value={i?s.trigger:trigger} set={v=>i?step(i,{trigger:v}):patch({trigger:v})} t={t}/>:
              <p><TriggerText trigger={i?s.trigger:trigger} t={t}/></p>)}
            {!i && phase!=='debug' && preview && <p className={muted}>{preview.error || [preview.timezone,preview.next&&date(preview.next)].filter(Boolean).join(' · ')}</p>}
          </>}
          <p className={muted}>{i>0 && (!independent||s.linked) && t(s.approval?'build.human':'build.auto')+' · '}{s.target}{s.collaboration && ' · '+t('board.'+s.collaboration)}</p>
          {trial?.summary && <p className="select-text whitespace-pre-wrap">{trial.summary}</p>}
          {trial?.issue && <p className="text-amber-700 dark:text-amber-300">{t(trial.issue==='empty'?'build.empty':'board.fix.'+trial.issue)}</p>}
          {phase==='debug' && i<=accepted && !running && choice==null && <div className="flex gap-4">
            {trial?.status==='completed' && !trial.accepted && <button className={primary} onClick={()=>run('buildAccept')}>{t('build.accept')}</button>}
            <button className={action} onClick={()=>setChoice(i)}>{t(trial?'build.retest':'build.test')}</button>
          </div>}
          {choice===i && <div className="space-y-2">
            <p className="text-amber-800 dark:text-amber-300">{t('build.risk')}</p>
            <button className={primary} onClick={()=>run('buildTrial',{index:i,confirm:true})}>{t('build.execute')}</button>
            <button className={action+' ml-4'} onClick={()=>setChoice(null)}>{t('loops.cancel')}</button>
          </div>}
        </div>;
      })}
      {phase==='assemble' && <label className="block">{t('build.sample')}<textarea className={field} maxLength={3000} value={plan.sample} onChange={e=>patch({sample:e.target.value})}/></label>}
      {!independent && phase==='release' && <p className={muted}>{t('build.scope')}</p>}
    </>}
    {error && <p role="alert" className="text-red-600 break-words">{error}</p>}
    <div className="flex items-center flex-wrap gap-x-4 gap-y-1 pt-1 border-t border-slate-200 dark:border-zinc-700">
      {running ? last.status==='running' && <button className={action} onClick={()=>run('buildCancel')}>{t('build.stop')}</button> : <>
        {index>0 && <button className={action} onClick={()=>{setState({...state,phase:phases[index-1]});setError('');}}>{t('build.back')}</button>}
        {state.id && <button className={muted+' min-h-10'} onClick={()=>window.confirm(t('build.discardConfirm')) && run('buildDiscard')}>{t('build.discard')}</button>}
        {index<4 && <>
          <button className={action+' ml-auto'} onClick={()=>save(phase,true)}>{t('build.save')}</button>
          <button className={primary} disabled={!ready} onClick={()=>save(phases[index+1])}>{t('build.next')} · {t('build.'+phases[index+1])}</button>
        </>}
        {phase==='debug' && accepted===steps.length && choice==null && <button className={primary+' ml-auto'} onClick={()=>setState({...state,phase:'release'})}>{t('build.next')} · {t('build.release')}</button>}
        {phase==='release' && <button className={primary+' ml-auto'} disabled={!ready} onClick={()=>window.confirm(t('build.confirm',{n:steps.length,name:plan.name})) && run('buildPublish',{confirm:true})}>{t('build.publish')}</button>}
      </>}
    </div>
  </fieldset>;
}
