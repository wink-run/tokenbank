import LoopPackage from '../components/LoopPackage';
import React, {useEffect,useRef,useState} from 'react';
import {useNavigate} from 'react-router-dom';
import {loopApi} from '../api/loops';
import {isNativeApp} from '../platform/native';
import {useDisplayPolling} from '../hooks/usePageActivity';
import {DEFAULT_SCENE,buildQuestion,buildSeed,goalText,evalText} from '../lib/loop-board.mjs';
import {ObjectiveFields} from './LoopObjectives';
import {TriggerText} from './Loops';

const phases=['goal','split','resources','assemble','debug','release'];
const field='tb-soft-field block w-full mt-1 py-1.5 px-3 rounded-lg text-sm';
const action='tb-press min-h-8 text-xs text-blue-600 dark:text-blue-400 disabled:opacity-50';
const primary='tb-press text-xs font-medium px-3.5 py-1.5 rounded-lg bg-blue-600 text-white hover:bg-blue-500 shadow-sm shadow-blue-600/20 disabled:opacity-50';
const muted='text-xs leading-5 text-zinc-500 dark:text-zinc-400';
const card='tb-soft-card rounded-xl p-3 space-y-2 break-words';
const active=status=>['starting','running'].includes(status);

export function question(b,t) {
  if (b.total>1) return t('single.legacy');
  return t('build.ask.'+buildQuestion(b),{n:b.total,i:Math.min(b.total,b.accepted+1)});
}

export function PhaseBar({phase,t,single}) {
  const index=phases.indexOf(phase);
  return (<ol className="flex gap-1 text-xs text-center">
      {phases.map((p,i)=>single&&p==='goal'?null:<li key={p} aria-current={phase===p?'step':undefined}
        className={'flex-1 border-t-[3px] pt-2 '+(i===index?'border-blue-600 font-semibold text-blue-600 dark:text-blue-300':i<index?'border-teal-500 text-teal-700 dark:text-teal-300':'border-zinc-200 text-zinc-500')}>{t('build.'+p)}</li>)}
    </ol>);
}

function Schedule({value,set,t,rows=[],agents=[],whenLabel}) {
  const {kind}=value;
  const change=patch=>set({...value,...patch});
  return <div className="flex gap-2 flex-wrap">
    <label className="flex-1">{whenLabel||t('loops.when')}
      <select className={field} value={kind} onChange={e=>set({kind:e.target.value,...(value.webhook && ['manual','daily','weekly','interval','cron'].includes(e.target.value)?{webhook:true}:{}),time:'08:00',day:1,minutes:60,expr:'0 8 * * *'})}>
        {['manual','daily','weekly','interval','cron','event',...(rows.length||value.loopId?['loopCompleted','loopApproved']:[]),...(agents.length||value.agentId?['taskCompleted','taskFailed']:[])].map(k=><option key={k} value={k}>{t('loops.'+k)}</option>)}
      </select>
    </label>
    {['loopCompleted','loopApproved'].includes(kind) && <label className="w-full">{t('loops.upstream')}
      <select className={field} value={value.loopId||''} onChange={e=>change({loopId:e.target.value})}>
        <option value="">{t('loops.selectSource')}</option>
        {rows.map(r=><option key={r.id} value={r.id}>{r.groupName} · {r.name}{r.enabled?'':' · '+t('loops.paused')}</option>)}
      </select>
      <span className={muted}>{t(kind==='loopApproved'?'board.gateGuide':'loops.chainGuide')}</span>
    </label>}
    {['taskCompleted','taskFailed'].includes(kind) && <label className="w-full">{t('loops.sourceAgent')}
      <select className={field} value={value.agentId||''} onChange={e=>change({agentId:e.target.value})}>
        <option value="">{t('loops.selectSource')}</option>
        <option value="*">{t('loops.anyAgent')}</option>
        {agents.map(a=><option key={a.id} value={a.id}>{a.name||a.id}</option>)}
      </select>
    </label>}
    {kind==='weekly' && <label>{t('loops.weekly')}<select className={field} value={value.day} onChange={e=>change({day:+e.target.value})}>
      {[1,2,3,4,5,6,0].map(d=><option key={d} value={d}>{t('loops.day'+d)}</option>)}</select></label>}
    {['weekly','daily'].includes(kind) && <label>{t('loops.time')}<input className={field} type="time" value={value.time} onChange={e=>change({time:e.target.value})}/></label>}
    {kind==='interval' && <label>{t('loops.minutes')}<input className={field} type="number" min="1" max="525600" value={value.minutes} onChange={e=>change({minutes:e.target.value})}/></label>}
    {kind==='cron' && <label>{t('loops.cronExpr')}<input className={field} value={value.expr} onChange={e=>change({expr:e.target.value})}/></label>}
  </div>;
}

/** 把当前草稿字段写成只读 LOOP.md，不补未填写的内容 */
function draftMarkdown(plan,groupName,targetName,t) {
  const step=plan.steps[0]||{};
  const trigger=plan.trigger||{};
  const when=trigger.kind==='interval'?`${t('loops.every')} ${trigger.minutes} ${t('loops.minutes')}`
    :trigger.kind==='weekly'?`${t('loops.weekly')} ${t('loops.day'+trigger.day)} ${trigger.time}`
    :trigger.kind==='daily'?`${t('loops.daily')} ${trigger.time}`
    :trigger.kind==='cron'?trigger.expr
    :t('loops.'+trigger.kind);
  return [
    '---',
    `name: ${JSON.stringify(step.name||plan.name||'')}`,
    `group: ${JSON.stringify(groupName||'')}`,
    `trigger: ${JSON.stringify(when||'')}`,
    `target: ${JSON.stringify(step.target||targetName||'')}`,
    ...(trigger.webhook?['webhook: true']:[]),
    '---',
    '',
    '## Goal',
    goalText(step.objective)||'',
    '',
    '## '+t('ia.loop.process'),
    step.target==='run.py'?'python run.py':step.prompt||'',
    '',
    '## Eval',
    evalText(step.objective)||plan.sample||'',
  ].join('\n');
}

export default function LoopBuilder({groups,seed,t,date,busy,setBusy,update,finish}) {
  const navigate=useNavigate();
  const [state,setState]=useState(seed.plan?seed:null), [error,setError]=useState('');
  const [available,setAvailable]=useState(false);
  const [fileRevision,setFileRevision]=useState(0);
  const [targets,setTargets]=useState(null),[preview,setPreview]=useState(null);
  const [choice,setChoice]=useState(null),[showMd,setShowMd]=useState(false);
  const lock=useRef(false),top=useRef(null),evalBox=useRef(null);
  const phase=state?.phase,plan=state?.plan, trials=state?.trials || [], last=trials.at(-1);
  const running=active(last?.status);
  useEffect(()=>{
    // 从游乐场返回时建设页会重挂，必须按草稿 id 重新取试跑结果
    if (!seed.id) return;
    let ignore=false;
    loopApi('buildGet',{id:seed.id}).then(b=>{
      if (!ignore && !lock.current) b.sceneId?finish(b.sceneId):setState(prev=>prev?.id===b.id && prev.revision>=b.revision?prev:b);
    }).catch(e=>{if (!ignore)setError(e.message);});
    return ()=>{ignore=true;};
  },[seed.id]);
  useEffect(()=>{
    // 返回建设页时滚到试跑结果，避免只看到表单顶部
    if (!last) return;
    // 建设页真正滚动的是 overflow 容器，不是窗口本身
    const box=evalBox.current?.closest('.overflow-y-auto');
    if (box) box.scrollTop=box.scrollHeight;
    else evalBox.current?.scrollIntoView({block:'end'});
  },[seed.id,last?.status,last?.accepted]);
  useDisplayPolling(async()=>{
    if (lock.current) return;
    const b=await loopApi('buildGet',{id:state.id}).catch(e=>{setError(e.message);});
    if (!b || lock.current || b.revision<=state.revision) return;
    if (b.sceneId) {finish(b.sceneId);return;}
    setState(prev=>prev.revision<b.revision?b:prev);setError('');update(b);
  },1600,running);
  useEffect(()=>{
    setChoice(null);
    const box=top.current?.closest('.overflow-y-auto');
    // 已有试跑结果时不要滚回顶部，否则返回建设页看不到验收状态
    if (box && !last) box.scrollTop=0;
    // 单条新建页一打开就要列出执行入口，不再等配资源步骤
    if (!plan?.single && phase!=='resources' && !(phase==='assemble' && plan?.single && !targets)) return;
    let ignore=false;
    setTargets(null);
    loopApi('targets').then(res=>{
      if (ignore) return;
      setTargets(res);
      const local=res.agents.filter(a=>!a.deviceId && !a.community && !a.offline);
      if ((phase==='resources'||plan?.single) && local.length===1) setState(b=>({...b,plan:{...b.plan,
        steps:b.plan.steps.map(s=>s.target?s:{...s,target:local[0].id})}}));
    }).catch(e=>{if (!ignore)setError(e.message);});
    return ()=>{ignore=true;};
  },[phase,plan?.single]);
  useEffect(()=>{
    if (!plan?.single && !['assemble','release'].includes(phase)) return;
    let ignore=false;
    setPreview(null);
    const timer=setTimeout(()=>loopApi('preview',{trigger:plan.trigger})
      .then(v=>{if(!ignore)setPreview(v);}).catch(e=>{if(!ignore)setPreview({error:e.message});}),220);
    return ()=>{ignore=true;clearTimeout(timer);};
  },[phase,plan?.single,plan?.trigger]);
  const packageName=plan?.single?plan.steps[0]?.name:'';
  useEffect(()=>{
    let stale=false;
    setAvailable(false);
    if (!packageName) return;
    const timer=setTimeout(()=>loopApi('programEntry',{name:packageName}).then(info=>{
      if (!stale) setAvailable(!!info.available);
    }).catch(()=>{}),150);
    return ()=>{stale=true;clearTimeout(timer);};
  },[packageName,fileRevision]);
  if (!state) return <p role="status">{error||t('loops.working')}</p>;
  const {steps,trigger,independent,single}=plan;
  const rows=groups.flatMap(g=>g.loops.map(l=>({...l,groupName:g.name})));
  const group=groups.find(g=>g.id===plan.groupId);
  const groupValid=!single||group||plan.groupId===DEFAULT_SCENE;
  const sourceValid=!trigger.loopId || rows.some(l=>l.id===trigger.loopId);
  const index=phases.indexOf(phase);
  const accepted=trials.filter(v=>v.accepted).length;
  const patch=values=>setState({...state,...(single?{phase:'split',trials:[]}:{}),plan:{...plan,...values}});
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
      else {setState(result);update(result);}
    } catch (e) {setError(e.message);update();}
    finally {lock.current=false;setBusy(false);}
  }
  const save=(to,close=false)=>run('buildSave',{phase:to,plan,requestId:state.requestId},close);
  if (!single && steps.length>1) return <div className="space-y-3 text-sm">
    <p className={muted}>{t('single.legacy')}</p>
    {steps.map((s,i)=><button key={i} className={card+' w-full text-left flex items-center justify-between gap-3'} disabled={busy||running}
      onClick={()=>{
        const next=buildSeed(s.prompt);
        Object.assign(next.plan.steps[0],{name:s.name,target:s.target,collaboration:s.collaboration,
          objective:s.objective||{business:'',technical:plan.criteria||'',eval:plan.criteria||''}});
        next.plan.trigger=i===0?trigger:!s.linked&&s.trigger?s.trigger:{kind:'manual'};
        next.plan.sample=plan.sample;
        setState(next);setError('');
      }}>
      <span>{s.name||'Loop '+(i+1)}</span><span className="text-blue-600 shrink-0">{t('single.copy')} ›</span>
    </button>)}
    {running?<><p>{t('build.ask.running')}</p>
      {last.status==='running' && <button className={action} disabled={busy} onClick={()=>run('buildCancel')}>{t('build.stop')}</button>}</>:<button className={action} disabled={busy} onClick={()=>window.confirm(t('build.discardConfirm'))&&run('buildDiscard')}>{t('build.discard')}</button>}
    {error && <p role="alert">{error}</p>}
  </div>;
  const ready=phase==='goal'?plan.name.trim()&&plan.goal.trim()&&(independent||plan.criteria.trim()):
    phase==='split'?steps.every(s=>s.name.trim()&&s.prompt.trim()&&(!independent||(goalText(s.objective).trim()&&evalText(s.objective).trim()))):
    phase==='resources'?steps.every(s=>[...(targets?.agents||[]),...(targets?.routes||[])].some(a=>a.id===s.target&&!a.offline)):
    preview&&!preview.error&&sourceValid;
  const ask=question({phase:phase==='debug' && accepted===steps.length?'release':phase,total:steps.length,accepted,tested:trials.length,status:last?.status},t);
  if (single) {
    const step0=steps[0]||{};
    const objective=step0.objective||{business:'',technical:'',eval:''};
    const goal=goalText(objective);
    // 验收只认已填写的 eval / 草稿 sample / 旧字段 technical。
    // 不能用 evalText：新草稿只填了目标时，它会把目标文案当成验收显示出来，保存时验收仍是空的。
    const ev=String(objective.eval||'').trim()||String(plan.sample||'').trim()||String(objective.technical||'').trim();
    const groupName=group?.name||t('board.default');
    const targetName=[...(targets?.agents||[]),...(targets?.routes||[])].find(a=>a.id===step0.target)?.name||step0.target;
    const script=step0.target==='run.py';
    const trialReady=!!(step0.name.trim()&&(script?available:step0.prompt.trim())&&!preview?.error&&step0.target&&goal.trim()&&ev.trim()&&groupValid&&sourceValid);
    // 同组已有同名 Loop 时，投产会更新那一条，而不是再新建一条
    const sameName=!!(group?.loops||[]).some(loop=>loop.name===step0.name.trim());
    const clearForm=()=>{
      patch({name:'',sample:'',steps:[{...step0,name:'',prompt:'',objective:{business:'',technical:'',eval:''}}]});
      setShowMd(false);setError('');
    };
    async function pickPython() {
      if (lock.current || !packageName.trim()) return;
      lock.current=true;setBusy(true);setError('');
      try {
        const result=await loopApi('pickProgram',{name:packageName.trim(),title:t('program.pick')});
        if (!result.canceled) {
          setFileRevision(n=>n+1);
          patch({});
        }
      } catch(e) {setError(e.message);}
      finally {lock.current=false;setBusy(false);}
    }
    async function trialEval() {
      if (lock.current) return;
      if (!trialReady) {setError(t('build.ask.split'));return;}
      if (!script && !window.confirm(t('single.risk'))) return;
      lock.current=true;setBusy(true);setError('');
      try {
        const saved=await loopApi('buildSave',{id:state.id,revision:state.revision,phase:'debug',plan,requestId:state.requestId});
        setState(saved);update(saved);
        const result=await loopApi('buildTrial',{id:saved.id,revision:saved.revision,index:0,confirm:true});
        setState(result);update(result);
        // 桌面到游乐场看这次草稿试跑；App 仍留在当前页
        if (!script && !isNativeApp()) navigate('/debug',{state:{loopTrial:{
          id:result.id, name:step0.name, agentId:step0.target,
          taskId:result.trials?.at(-1)?.taskId||'', build:true,
          workingDir:'',
        }}});
      } catch (e) {setError(e.message);update();}
      finally {lock.current=false;setBusy(false);}
    }
    return <fieldset disabled={busy} ref={top} className="lp-builder min-w-0 space-y-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-zinc-900 text-xs font-semibold text-white">{groupName.slice(0,1)}</span>
        <strong className="min-w-0 break-words">{groupName}</strong>
        <span className="rounded-full bg-blue-500/10 px-2 py-0.5 text-xs text-blue-700 dark:text-blue-300">{t('ia.create.draft',{n:state.revision||1})}</span>
        <div className="tb-glass-chip inline-flex rounded-lg p-0.5 gap-0.5 ml-auto">
          {[['form','ia.loop.formView'],['source','ia.loop.sourceView']].map(([key,label]) => (
            <button key={key} type="button" aria-pressed={showMd===(key==='source')}
              className={showMd===(key==='source')
                ? 'tb-press text-xs px-2.5 py-1 rounded-md bg-white/90 dark:bg-white/10 text-zinc-900 dark:text-zinc-100 shadow-sm font-medium'
                : 'tb-press text-xs px-2.5 py-1 rounded-md text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100'}
              onClick={()=>setShowMd(key==='source')}>{t(label)}</button>
          ))}
        </div>
      </div>
      <p className={muted}>{t('ia.create.hint')}</p>
      {!sourceValid && <p role="alert" className="text-red-600">{t('single.pick')}</p>}
      {!groupValid && <p role="alert" className="text-red-600">{t('single.missing')}</p>}
      {sameName && <p className={muted}>{t('single.replaceHint',{name:step0.name})}</p>}
      {showMd && <>
        {/* 草稿源码只保留包浏览器，技能文件从目录里打开 */}
        <LoopPackage key={step0.name} name={step0.name} markdown={draftMarkdown(plan,groupName,targetName,t)} t={t}/>
      </>}
      {!showMd && <fieldset className="lp-fields min-w-0 space-y-4" disabled={running}>
        <div className="flex items-center justify-between gap-2">
          <label className="block flex-1">{t('ia.create.name')}
            <input className={field} maxLength={50} value={step0.name} placeholder={t('ia.create.name')}
              onChange={e=>step(0,{name:e.target.value})}/>
          </label>
          <button type="button" className={action+' mt-6 shrink-0'} onClick={clearForm}>{t('ia.create.clear')}</button>
        </div>
      <section className="space-y-3">
        <h3 className="text-sm font-semibold">{t('ia.loop.goal')} <span className={muted}>{t('ia.loop.goalHint')}</span></h3>
        <label className="block">{t('objective.goal')}
          <textarea className={field} rows={3} maxLength={600} value={goal} placeholder={t('objective.goalHint')}
            onChange={e=>step(0,{objective:{business:e.target.value,technical:ev,eval:ev}})}/>
        </label>
      </section>
      <section className="space-y-3">
        <h3 className="text-sm font-semibold">{t('ia.loop.process')}</h3>
        <div className="grid gap-3 sm:grid-cols-2">
          <Schedule value={trigger} set={trigger=>patch({trigger})} t={t} rows={rows} agents={targets?.agents||[]} whenLabel={t('ia.create.trigger')}/>
          <label className="block">{t('ia.create.entry')}
            <select className={field} value={step0.target} onChange={e=>step(0,{target:e.target.value,collaboration:''})}>
              <option value="">{t('program.select')}</option>
              <optgroup label={t('program.group')}><option value="run.py">{t('program.python')}</option></optgroup>
              {!script && targets && !targets.agents.concat(targets.routes).some(a=>a.id===step0.target) && step0.target &&
                <option disabled value={step0.target}>{step0.target} · {t('loops.offline')}</option>}
              {['agents','routes'].map(k=><optgroup key={k} label={t('loops.'+k)}>
                {(targets?.[k]||[]).map(a=><option key={a.id} disabled={a.offline} value={a.id}>{[a.name,a.device,a.offline&&t('loops.offline')].filter(Boolean).join(' · ')}</option>)}
              </optgroup>)}
            </select>
          </label>
        </div>
        {['manual','daily','weekly','interval','cron'].includes(trigger.kind)&&<label className="flex items-center gap-2">
          <input type="checkbox" checked={!!trigger.webhook} onChange={e=>patch({trigger:{...trigger,webhook:e.target.checked}})}/>{t('program.webhook')}
        </label>}
        {(trigger.webhook||trigger.kind==='event')&&<p className={muted}>{t('program.api')}</p>}
        {!script && !targets && !error && <p className={muted}>{t('loops.working')}</p>}
        {!available && targets && !targets.agents.length && !targets.routes.length && <p className={muted}>{t('board.noTargets')}</p>}
        {targets?.routes.some(a=>a.id===step0.target) && <label className="block">{t('board.collaboration')}
          <select className={field} value={step0.collaboration} onChange={e=>step(0,{collaboration:e.target.value})}>
            {['','steps','parallel','mixed'].map(k=><option key={k} value={k}>{t('board.'+(k||'defaultMode'))}</option>)}
          </select>
        </label>}
        {script?<div className="space-y-1"><p>{t('ia.create.logic')}</p>
          <code className={field}>python3 run.py</code>
          <p className={muted}>{t('program.hint')}</p>
          {!available && <>
            <p className={muted}>{t(packageName.trim()?'program.missing':'program.nameFirst')}</p>
            <button type="button" className={action} disabled={!packageName.trim()} onClick={pickPython}>{t('program.pick')}</button>
          </>}
        </div>:<label className="block">{t('ia.create.logic')}
          <textarea className={field} rows={4} maxLength={20000} value={step0.prompt} placeholder={t('ia.create.logicHint')}
            onChange={e=>step(0,{prompt:e.target.value})}/>
        </label>}
        {preview && <p className={muted}>{preview.error || [preview.timezone,preview.next?t('board.next')+' '+date(preview.next):t('loops.'+trigger.kind+(['manual','event'].includes(trigger.kind)?'Ready':''))].join(' · ')}</p>}
      </section>
      <section className="space-y-3">
        <h3 className="text-sm font-semibold">{t('ia.loop.eval')} <span className={muted}>{t('ia.loop.evalHint')}</span></h3>
        <label className="block">{t('objective.eval')}
          <textarea className={field} rows={3} maxLength={600} value={ev} placeholder={t('objective.evalHint')}
            onChange={e=>{
              const next=e.target.value;
              patch({sample:next,steps:steps.map((s,j)=>j?s:{...s,objective:{business:goal,technical:next,eval:next}})});
            }}/>
        </label>
        {last && <div className={card} ref={evalBox}>
          <div className="flex items-start justify-between gap-2">
            <strong>{t('ia.loop.eval')}</strong>
            <span className="text-teal-700 dark:text-teal-300 shrink-0">{t(last.accepted?'build.pass':'loops.'+last.status)}</span>
          </div>
          {last.summary && <p className="select-text whitespace-pre-wrap">{last.summary}</p>}
          {last.issue && <p className="text-amber-700 dark:text-amber-300">{t(last.issue==='empty'?'build.empty':'board.fix.'+last.issue)}</p>}
          {!running && last.status==='completed' && !last.accepted &&
            <button className={primary} onClick={()=>run('buildAccept')}>{t('build.accept')}</button>}
        </div>}
      </section>
      </fieldset>}
      {error && <p role="alert" className="text-red-600 break-words">{error}</p>}
      <div className="lp-actions tb-soft-card sticky bottom-0 flex flex-wrap items-center justify-end gap-2 py-3">
        {last && <span className={'mr-auto text-xs '+(last.status==='failed'?'text-amber-700 dark:text-amber-300':'text-teal-700 dark:text-teal-300')}>{t(last.accepted?'build.pass':'loops.'+last.status)}</span>}
        {running ? last.status==='running' && <button className={action} onClick={()=>run('buildCancel')}>{t('build.stop')}</button> : <>
          {state.id && <button className={muted+' min-h-8'} onClick={()=>window.confirm(t('build.discardConfirm')) && run('buildDiscard')}>{t('build.discard')}</button>}
          <button className={action+' rounded-lg border border-zinc-200 dark:border-zinc-700 px-3 py-1.5'} disabled={!step0.name.trim()||!groupValid}
            onClick={()=>save(phase==='debug'||phase==='release'?'debug':'assemble',true)}>{t('ia.create.save')}</button>
          {last?.accepted || phase==='release'
            ? <>{script&&<button className={action} onClick={trialEval}>{t('build.retest')}</button>}<button className={primary} disabled={!trialReady} onClick={()=>window.confirm(t(sameName?'single.confirmReplace':'single.confirm',{name:step0.name})) && run('buildPublish',{confirm:true})}>{t('build.publish')}</button></>
            : <button className={primary} disabled={!trialReady} onClick={trialEval}>{t(last?'build.retest':'ia.create.trial')}</button>}
        </>}
      </div>
    </fieldset>;
  }
  return <fieldset disabled={busy} ref={top} className="min-w-0 space-y-3 text-sm">
    <PhaseBar phase={phase} t={t} single={single}/>
    {single && phase!=='split' && <p className={muted+' break-words'}>{group?.name||t('board.default')} · {steps[0].name}</p>}
    {!sourceValid && <p role="alert" className="text-red-600">{t('single.pick')}</p>}
    {!groupValid && <p role="alert" className="text-red-600">{t('single.missing')}</p>}
    <p className="text-teal-800 dark:text-teal-200 bg-teal-500/10 rounded-xl p-3 leading-5"><b>{t('board.guardian')} · </b>{ask}</p>
    {phase==='goal' && <>
      <label className="block">{t('build.name')}<input className={field} maxLength={60} value={plan.name} onChange={e=>patch({name:e.target.value})}/></label>
      {(independent?['goal','problem']:['goal','criteria','problem']).map(k=><label className="block" key={k}>{t(k==='goal'?'build.objective':'board.'+k)}
        <textarea className={field} rows={k==='problem'?1:2} value={plan[k]} maxLength={k==='problem'?500:300} placeholder={t('build.hint.'+k)} onChange={e=>patch({[k]:e.target.value})}/></label>)}
    </>}
    {phase==='split' && <>
      {single && <label className="block">{t('single.group')}
        <select className={field} value={plan.groupId} onChange={e=>patch({groupId:e.target.value})}>
          <option value={DEFAULT_SCENE}>{t('board.default')}</option>
          {!sourceValid && <p role="alert" className="text-red-600">{t('single.pick')}</p>}
    {!groupValid && <option value={plan.groupId} disabled>{t('board.changed')}</option>}
          {groups.filter(g=>g.id!==DEFAULT_SCENE).map(g=><option key={g.id} value={g.id}>{g.name}</option>)}
        </select>
      </label>}
      {steps.map((s,i)=><div key={i} className="space-y-3">
        <label className="block">{t('single.label')}
          <input className={field} maxLength={50} value={s.name} onChange={e=>step(i,{name:e.target.value})}/>
        </label>
        <label className="block">{t('single.prompt')}
          <textarea className={field} placeholder={t('loops.taskHint')} maxLength={20000} rows={3} value={s.prompt} onChange={e=>step(i,{prompt:e.target.value})}/>
        </label>
        {independent && <ObjectiveFields value={s.objective} onChange={objective=>step(i,{objective})} t={t}/>}

      </div>)}
    </>}
    {phase==='resources' && <>
      <p className={muted}>{t('build.inherit')}</p>
      {!targets ? !error && <p>{t('loops.working')}</p> : <>
        {!targets.agents.length&&!targets.routes.length && <p>{t('board.noTargets')}</p>}
        {steps.map((s,i)=><div key={i} className={card}>
          <label className="block">{single?t('loops.who'):s.name}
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
            <strong>{s.name}</strong>
            {trial && <span className="text-teal-700 dark:text-teal-300 shrink-0">{t(trial.accepted?'build.pass':'loops.'+trial.status)}</span>}
          </div>
          {independent && <>
            <p className={muted+' whitespace-pre-wrap'}>{goalText(s.objective)}</p>
            <p className={muted+' whitespace-pre-wrap'}>{t('objective.eval')} · {evalText(s.objective)}</p>
            {!s.linked && (phase==='assemble'?<Schedule rows={rows} agents={targets?.agents||[]} value={i?s.trigger:trigger} set={v=>i?step(i,{trigger:v}):patch({trigger:v})} t={t}/>:
              <p><TriggerText trigger={i?s.trigger:trigger} rows={rows} targets={targets||{agents:[]}} t={t}/></p>)}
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
            <p className="text-amber-800 dark:text-amber-300">{t(single?'single.risk':'build.risk')}</p>
            <button className={primary} onClick={()=>run('buildTrial',{index:i,confirm:true})}>{t('build.execute')}</button>
            <button className={action+' ml-4'} onClick={()=>setChoice(null)}>{t('loops.cancel')}</button>
          </div>}
        </div>;
      })}
      {phase==='assemble' && <label className="block">{t(trigger.loopId?'single.sample':'build.sample')}<textarea className={field} maxLength={3000} value={plan.sample} onChange={e=>patch({sample:e.target.value})}/></label>}
      {phase==='release' && <p className={muted}>{t('build.scope')}</p>}
    </>}
    {error && <p role="alert" className="text-red-600 break-words">{error}</p>}
    <div className="flex items-center flex-wrap gap-x-4 gap-y-1 pt-1 border-t border-zinc-200 dark:border-zinc-700">
      {running ? last.status==='running' && <button className={action} onClick={()=>run('buildCancel')}>{t('build.stop')}</button> : <>
        {index>(single?1:0) && <button className={action} onClick={()=>{setState({...state,phase:phases[index-1]});setError('');}}>{t('build.back')}</button>}
        {state.id && <button className={muted+' min-h-8'} onClick={()=>window.confirm(t('build.discardConfirm')) && run('buildDiscard')}>{t('build.discard')}</button>}
        {index<4 && <>
          <button className={action+' ml-auto'} onClick={()=>save(phase,true)}>{t('build.save')}</button>
          <button className={primary} disabled={!ready||!groupValid} onClick={()=>save(phases[index+1])}>{t('build.next')} · {t('build.'+phases[index+1])}</button>
        </>}
        {phase==='debug' && accepted===steps.length && choice==null && <button className={primary+' ml-auto'} onClick={()=>setState({...state,phase:'release'})}>{t('build.next')} · {t('build.release')}</button>}
        {phase==='release' && <button className={primary+' ml-auto'} disabled={!ready||!groupValid} onClick={()=>window.confirm(t(single?'single.confirm':'build.confirm',{n:steps.length,name:plan.name})) && run('buildPublish',{confirm:true})}>{t('build.publish')}</button>}
      </>}
    </div>
  </fieldset>;
}
