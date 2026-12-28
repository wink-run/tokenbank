import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import { useLang } from '../store/lang';
import { useDisplayPolling } from '../hooks/usePageActivity';
import { useMeshDevices } from '../api/meshDevices';
import {ObjectiveFields} from './LoopObjectives';
import { DEFAULT_SCENE, reviewedSteps } from '../lib/loop-board.mjs';
import { loopApi } from '../api/loops';
import { getGateway } from '../api/adapter';
import { resolveLocalGatewayBase } from '../api/gatewayModels';
import { copyText } from '../lib/resource-enable';
import { GatewayToolbar, MAIN_BUTTON_CLASS, ROW_BUTTON_CLASS } from '../components/GatewayAgents';
import { AssetMoreMenu } from '../components/ResourceAssetCard';
import ResultDraft from '../components/ResultDraft';
import ExecutionResult from '../components/ExecutionResult';

const button = 'tb-press min-h-[40px] px-3 py-2 rounded-xl text-sm font-medium border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40';
const primary = `${button} bg-blue-600 border-blue-600 text-white hover:bg-blue-700 dark:hover:bg-blue-700`;
const field = 'w-full min-h-[44px] rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-blue-500';
const card = 'rounded-2xl border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-zinc-900';
const active = run => ['starting', 'running'].includes(run?.status);
const runLabel = (run,t) => t(run.stop_kind && active(run) ? 'loops.wait.cancel' :
  run.waiting ? 'loops.wait.' + run.waiting : 'loops.' + run.status);
const blank = { name: '', prompt: '', target: '', working_dir: '', trigger: { kind: 'interval', minutes: 60, time: '09:00', day: 5, expr: '0 9 * * 1-5' } };
const logTime = new Intl.DateTimeFormat(undefined, {
  month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23',
});

function RunRow({run, open, onToggle, children, t}) {
  const item = useRef(null);
  useEffect(() => {
    if (!open || !item.current) return;
    const list = item.current.closest('[data-run-list]');
    if (list && item.current.getBoundingClientRect().bottom > list.getBoundingClientRect().bottom) {
      list.scrollTop += item.current.getBoundingClientRect().top - list.getBoundingClientRect().top;
    }
  },[open]);
  const color = run.waiting || (run.stop_kind && active(run)) ? 'bg-amber-500'
    : run.status === 'completed' ? 'bg-green-500' : run.status === 'failed' ? 'bg-red-500'
    : active(run) ? 'bg-blue-500' : 'bg-zinc-400';
  const elapsed = run.finished_at == null ? null : Math.max(0,run.finished_at-run.created_at);
  const label = runLabel(run,t);
  return (
    <li ref={item}>
      <button type="button" aria-expanded={open} onClick={onToggle}
        className={`tb-soft-tile flex w-full min-w-0 items-center gap-2 px-2 sm:px-3 py-2 min-h-[44px] md:min-h-[34px] text-xs rounded-lg text-left transition-colors hover:bg-zinc-100 dark:hover:bg-zinc-700/60 ${open ? 'bg-blue-50 dark:bg-blue-950' : ''}`}>
        <span aria-hidden className={`w-1.5 h-1.5 rounded-full shrink-0 ${color}`} />
        <time title={new Date(run.created_at).toLocaleString()} dateTime={new Date(run.created_at).toISOString()}
          className="shrink-0 font-mono text-zinc-500 dark:text-zinc-400">{logTime.format(run.created_at)}</time>
        <span className="shrink-0 max-w-[36%] truncate" title={label}>{label}</span>
        <span className="min-w-0 flex-1 truncate text-zinc-600 dark:text-zinc-300">{run.error || run.summary || '—'}</span>
        {elapsed != null && <span className="hidden sm:inline shrink-0 tabular-nums text-zinc-500">
          {elapsed < 1000 ? elapsed + ' ms' : (elapsed/1000).toFixed(1) + ' s'}
        </span>}
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"
          className={`w-3.5 h-3.5 shrink-0 text-zinc-400 ${open ? 'rotate-90' : ''}`}>
          <path d="m6 3 5 5-5 5" strokeWidth="1.5"/>
        </svg>
      </button>
      {open && <div className="px-2 py-3 min-w-0">{children}</div>}
    </li>
  );
}

export function TriggerText({ trigger, t, rows, targets }) {
  if (trigger.kind === 'loopCompleted' || trigger.kind === 'loopApproved') {
    const source = rows.find(r=>r.id===trigger.loopId);
    return <>{t('loops.'+trigger.kind)} · {source?.name || trigger.loopId}{source?.archived && ' · '+t('loops.archived')}</>;
  }
  if (trigger.agentId) return <>{t('loops.'+trigger.kind)} · {trigger.agentId==='*' ? t('loops.anyAgent') :
    targets.agents.find(a=>a.id===trigger.agentId)?.name || trigger.agentId}</>;
  if (trigger.kind === 'interval') return <>{t('loops.every')} {trigger.minutes} {t('loops.minutes')}</>;
  if (trigger.kind === 'weekly') return <>{t('loops.weekly')} {t(`loops.day${trigger.day}`)} {trigger.time}</>;
  if (trigger.kind === 'daily') return <>{t('loops.daily')} {trigger.time}</>;
  if (trigger.kind === 'cron') return <span className="font-mono" title={trigger.expr}>{trigger.expr}</span>;
  return <>{t(`loops.${trigger.kind}`)}</>;
}
export function LoopForm({ rows, initial, targets, busy, error, onSave, onClose, t, workspace = false }) {
  const [value, setValue] = useState(() => ({ ...blank, ...initial, trigger: { ...blank.trigger, ...initial?.trigger } }));
  const {kind,agentId,loopId} = value.trigger;
  const newGoal = workspace && !value.sceneId;
  const [separateTask,setSeparateTask] = useState(() => !!initial?.loopObjectives || (initial?.prompt?.length || 0) > 300);
  const [steps] = useState(()=>initial?.canPlan && newGoal ? reviewedSteps(value.prompt) : null);
  const [checkpoint,setCheckpoint] = useState(!!steps);
  const [after,setAfter] = useState(()=>({name:steps?.after.slice(0,50) || '',prompt:steps?.after || '',target:''}));
  const [draft,setDraft] = useState(steps?.before || '');
  const gated = newGoal && checkpoint;
  const sharedGoal = newGoal && !separateTask && !gated;
  const linked = kind==='loopCompleted' || kind==='loopApproved';
  const taskEvent = kind==='taskCompleted' || kind==='taskFailed';
  const sources = rows.filter(row=>!row.archived && row.id!==initial?.id);
  const prompts = {taskCompleted:t('loops.reviewPrompt'),taskFailed:t('loops.analyzePrompt')};
  function chooseTrigger(next) {
    setValue(prev=>({...prev,trigger:{...prev.trigger,kind:next},
      prompt:!prev.prompt || (!initial?.id && prev.prompt===prompts[prev.trigger.kind])
        ? prompts[next] || '' : prev.prompt}));
  }
  const formRef = useRef(null);
  const [preview,setPreview] = useState(null);
  const sourceChanged = initial?.trigger?.agentId !== (taskEvent ? agentId : undefined) ||
    initial?.trigger?.loopId !== (linked ? loopId : undefined);
  const changedScope = initial?.id && (sourceChanged || initial.target !== value.target || initial.working_dir !== value.working_dir.trim());
  const [keepHistory,setKeepHistory] = useState(false);
  useEffect(() => setKeepHistory(false),[value.target,value.working_dir,kind,agentId,loopId]);
  useEffect(() => {
    setPreview(null);
    if (!['daily','weekly','interval','cron'].includes(value.trigger.kind)) return;
    if (value.trigger.kind === 'interval' && value.trigger.minutes === '') return;
    if (value.trigger.kind === 'cron') {
      const expr = String(value.trigger.expr || '').trim();
      if (!expr.startsWith('@') && expr.split(/\s+/).length < 5) return;
    }
    let current = true;
    const timer = setTimeout(() => {
      loopApi('preview',{trigger:value.trigger,id:initial?.id})
        .then(data => { if (current) setPreview(data); })
        .catch(() => { if (current) setPreview({error:true}); });
    },250);
    return () => { current = false; clearTimeout(timer); };
  },[value.trigger,initial?.id]);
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
    }} role="dialog" aria-modal="true" aria-labelledby="loop-form-title" onSubmit={e => { e.preventDefault(); const submit = e.nativeEvent.submitter?.value;
      if (workspace) {
        const prompt = gated ? draft.trim() : sharedGoal ? value.sceneGoal : value.prompt;
        const name = value.name === initial.name ? prompt.trim().split('\n')[0].slice(0,50) : value.name;
        if (gated && (!after.name.trim() || !after.prompt.trim() || !prompt)) return;
        onSave({...value,name,prompt,enabled:submit === 'enable',
          ...(gated ? {afterReview:after} : {})});
      }
      else onSave({...value,keepHistory:!!changedScope && keepHistory},submit === 'trial'); }} className={`${card} w-full max-w-lg max-h-[90dvh] overflow-y-auto p-5 ${workspace?'space-y-3':'space-y-5'} shadow-xl`}>
      <div className="flex items-center justify-between gap-2"><h2 id="loop-form-title" className="text-lg font-semibold">{t(initial?.id ? 'loops.edit' : newGoal ? 'board.goalPlan' : 'loops.new')}</h2><button type="button" autoFocus={workspace} aria-label={t('loops.close')} disabled={busy} className={button} onClick={onClose}>×</button></div>
      {workspace && <section className="space-y-2">
        {initial.sceneId===DEFAULT_SCENE
          ? <label className="block text-sm">{t('board.destination')}
            <select className={field} value={value.sceneId} onChange={e=>{
              if (!e.target.value) {
                setSeparateTask(value.prompt.length > 300);
                setValue({...value,sceneId:'',sceneGoal:value.prompt.slice(0,300)});
              } else setValue({...value,sceneId:DEFAULT_SCENE,prompt:sharedGoal ? value.sceneGoal : value.prompt});
            }}>
              <option value={DEFAULT_SCENE}>{t('board.default')}</option>
              <option value="">{t('board.newGroup')}</option>
            </select>
          </label>
          : initial.sceneId && <p className="text-sm font-medium">{t('board.into',{name:value.sceneName})}</p>}
        {!value.sceneId && <>
          <label className="block text-sm">{t('board.name')}<input className={field} maxLength={60} required value={value.sceneName} onChange={e=>set('sceneName',e.target.value)}/></label>
          <label className="block text-sm">{t('board.goalLabel')}
            <textarea className={field} rows={2} maxLength={300} required value={value.sceneGoal}
              onChange={e=>set('sceneGoal',e.target.value)}/>
          </label>
          {initial.canPlan && <>
            <details className="text-sm">
              <summary className="cursor-pointer text-blue-600">{t('board.brief')}</summary>
              <label className="block my-2">{t('board.problem')}<textarea className={field} maxLength={500} value={value.problem || ''} onChange={e=>set('problem',e.target.value)} /></label>
              <p className="text-xs text-zinc-500">{t('board.scopeHint')}</p>
            </details>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={checkpoint} onChange={e=>setCheckpoint(e.target.checked)}/>{t('board.checkpoint')}
            </label>
          </>}
          {!gated && !initial.loopObjectives && <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={separateTask} onChange={e=>setSeparateTask(e.target.checked)}/>
            {t('board.separateTask')}
          </label>}
        </>}
        {!newGoal && <p className="text-xs text-zinc-500">{t('board.review')}</p>}
      </section>}
      {workspace && initial.loopObjectives && <>
        <p className="text-sm font-medium">{gated?draft.slice(0,50):t('objective.title')}</p>
        <ObjectiveFields t={t} value={value.objective} onChange={v=>set('objective',v)}/>
        {gated && <><p className="text-sm font-medium">{after.name||'Loop 2'}</p>
          <ObjectiveFields t={t} value={after.objective} onChange={v=>setAfter({...after,objective:v})}/></>}
      </>}
      {workspace && !entries.length && <p role="alert" className="text-amber-700 text-sm">{t('board.noTargets')}</p>}
      <label className="block text-sm font-medium space-y-2"><span>{t('loops.who')}</span><select className={field} value={value.target} required onChange={e => setValue({...value,target:e.target.value,collaboration:''})}>
        <option value="">{t('loops.chooseAgent')}</option>
        {value.target && !entries.some(a => a.id === value.target) && <option value={value.target}>{value.target}</option>}
        <optgroup label={t('loops.agents')}>{(targets.agents || []).map(a => <option key={a.id} value={a.id}>{a.name} · {a.community?t('loops.community'):a.device}{a.offline ? ` · ${t('loops.offline')}` : ''}</option>)}</optgroup>
        <optgroup label={t('loops.routes')}>{(targets.routes || []).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</optgroup>
      </select></label>
      {targets.routes?.some(r=>r.id===value.target) && <label className="block text-sm space-y-2">
        <span>{t('board.collaboration')}</span>
        <select className={field} value={value.collaboration || ''} onChange={e=>set('collaboration',e.target.value)}>
          {['','steps','parallel','mixed'].map(mode=><option key={mode} value={mode}>{t('board.'+(mode||'defaultMode'))}</option>)}
        </select>
        {value.collaboration && <span className="block text-xs text-zinc-500">{t('board.modeHint')}</span>}
      </label>}
      <div className={workspace && (kind==='daily' || kind==='weekly') ? 'grid grid-cols-1 sm:grid-cols-2 gap-3' : 'space-y-5'}>
      <label className="block text-sm font-medium space-y-2"><span>{t('loops.when')}</span><select className={field} value={value.trigger.kind} onChange={e => chooseTrigger(e.target.value)}>{['interval','daily','weekly','cron','event','taskCompleted','taskFailed','loopCompleted','loopApproved','manual'].map(kind => <option key={kind} value={kind}>{t(`loops.${kind}`)}</option>)}</select></label>
      {taskEvent && <>
        <label className="block text-sm font-medium space-y-2"><span>{t('loops.sourceAgent')}</span>
          <select className={field} required value={agentId||''} onChange={e=>set('trigger',{...value.trigger,agentId:e.target.value})}>
            <option value="">{t('loops.selectSource')}</option>
            <option value="*">{t('loops.anyAgent')}</option>
            {agentId && agentId!=='*' && !targets.agents.some(a=>a.id===agentId) && <option value={agentId}>{agentId}</option>}
            {targets.agents.map(a=><option key={a.id} value={a.id}>{a.name} · {a.device}</option>)}
          </select>
        </label>
        <p className="text-xs text-zinc-500">{t('loops.taskGuide')}</p>
      </>}
      {linked && <>
        <label className="block text-sm font-medium space-y-2"><span>{t('loops.upstream')}</span>
          <select className={field} required value={loopId||''} onChange={e=>set('trigger',{...value.trigger,loopId:e.target.value})}>
            <option value="">{t(sources.length ? 'loops.selectSource':'loops.noSource')}</option>
            {sources.map(r=><option key={r.id} value={r.id}>{r.name}{!r.enabled && ' · '+t('loops.paused')}</option>)}
          </select>
        </label>
        <p className="text-xs text-zinc-500">{t(kind==='loopApproved'?'board.gateGuide':'loops.chainGuide')}</p>
      </>}
      {value.trigger.kind === 'event' && <p className="text-sm text-blue-600 dark:text-blue-400">{t('loops.eventGuide')}</p>}
      {value.trigger.kind === 'interval' && <label className="flex items-center gap-3 text-sm">{t('loops.every')}<input aria-label={t('loops.interval')} className={`${field} !w-28`} type="number" min="1" max="525600" required value={value.trigger.minutes} onChange={e => set('trigger',{ ...value.trigger, minutes: e.target.value })} />{t('loops.minutes')}</label>}
      {value.trigger.kind === 'cron' && <label className="block text-sm space-y-2"><span>{t('loops.cronExpr')}</span><input aria-label={t('loops.cronExpr')} className={`${field} font-mono`} required maxLength={200} placeholder="0 9 * * 1-5" value={value.trigger.expr || ''} onChange={e => set('trigger',{ ...value.trigger, expr: e.target.value })} /><span className="block text-xs font-normal text-zinc-500">{t('loops.cronHint')}</span></label>}
      {value.trigger.kind === 'weekly' && <label className="block text-sm space-y-2"><span>{t('loops.weekday')}</span><select className={field} value={value.trigger.day} onChange={e=>set('trigger',{...value.trigger,day:Number(e.target.value)})}>{[1,2,3,4,5,6,0].map(day=><option key={day} value={day}>{t(`loops.day${day}`)}</option>)}</select></label>}
      {['daily','weekly'].includes(value.trigger.kind) && <label className="block text-sm space-y-2"><span>{t('loops.time')}</span><input className={field} type="time" required value={value.trigger.time} onChange={e => set('trigger',{...value.trigger,time:e.target.value})} /></label>}
      </div>
      {preview && <p className="text-xs text-zinc-500" aria-live="polite">
        {preview.error ? (preview.error === true ? t('loops.noPreview') : preview.error) : preview.next
          ? t('loops.next') + ' · ' + new Date(preview.next).toLocaleString(undefined,{timeZone:preview.timezone}) + ' · ' + preview.timezone
          : t('loops.paused')}
      </p>}
      {gated && <section className="text-sm space-y-3">
        <label className="block">{t('board.prepare')}<textarea required className={field} maxLength={20000} value={draft} placeholder={t('board.prepareHint')} onChange={e=>setDraft(e.target.value)}/></label>
        <p className="rounded-xl bg-amber-500/10 text-amber-800 dark:text-amber-300 p-3">{t('board.gateGuide')}</p>
        <label className="block">{t('board.followName')}<input required className={field} maxLength={50} value={after.name} onChange={e=>setAfter({...after,name:e.target.value})}/></label>
        <label className="block">{t('board.followWho')}<select required className={field} value={after.target} onChange={e=>setAfter({...after,target:e.target.value})}>
          <option value="">{t('loops.chooseAgent')}</option>
          {entries.map(a=><option key={a.id} value={a.id} disabled={a.offline}>{[a.name,a.device].filter(Boolean).join(' · ')}</option>)}
        </select></label>
        <label className="block">{t('board.followWhat')}<textarea required className={field} maxLength={20000} value={after.prompt} onChange={e=>setAfter({...after,prompt:e.target.value})}/></label>
      </section>}
      {!sharedGoal && !gated && <label className="block text-sm font-medium space-y-2"><span>{t(newGoal?'board.goalTask':'loops.what')}</span><textarea autoFocus={!workspace} className={`${field} min-h-28 resize-y`} maxLength={20000} required value={value.prompt} placeholder={t('loops.taskHint')} onChange={e => set('prompt',e.target.value)} /></label>}
      {!workspace && <p className="text-xs leading-relaxed text-zinc-500">{t('loops.memory')}</p>}
      <details className="text-sm"><summary className="cursor-pointer text-zinc-500">{t('loops.advanced')}</summary><div className="mt-3 space-y-3"><label className="block space-y-1"><span>{t('loops.name')}</span><input className={field} maxLength={50} value={value.name} placeholder={t('loops.autoName')} onChange={e => set('name',e.target.value)} /></label><label className="block space-y-1"><span>{t('loops.directory')}</span><input className={field} value={value.working_dir} placeholder={t('loops.defaultDir')} onChange={e => set('working_dir',e.target.value)} /></label></div></details>
      {changedScope && <div className="rounded-xl bg-amber-50 dark:bg-amber-950 p-3 text-sm">
        <p>{t('loops.scope')}</p>
        <label className="flex gap-2 mt-2"><input type="checkbox" checked={keepHistory} onChange={e=>setKeepHistory(e.target.checked)}/>{t('loops.keepHistory')}</label>
      </div>}
      <p className="text-xs text-zinc-500 leading-relaxed">{t(workspace?'board.executionHint':'loops.scheduleHint')}</p>
      {error && <p role="alert" className="text-sm text-red-600 break-words">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={button} disabled={busy} onClick={onClose}>{t('loops.cancel')}</button>
        {workspace ? <>
          <button type="submit" className={button} value="paused" disabled={busy || !entries.length || (gated && (!after.name.trim() || !after.prompt.trim() || !draft.trim()))}>{t('board.savePaused')}</button>
          <button type="submit" className={primary} value="enable" disabled={busy || !entries.length || (gated && (!after.name.trim() || !after.prompt.trim() || !draft.trim())) || !!preview?.error || entries.find(a=>a.id===value.target)?.offline}>{t('board.enable')}</button>
        </> : <>
        <button className={initial?.id ? primary : button} disabled={busy}>{t(busy ? 'loops.working' : initial?.id ? 'loops.save' : 'loops.create')}</button>
        {!initial?.id && kind!=='loopApproved' && <button type="submit" value="trial" className={primary} disabled={busy}>{t('loops.trial')}</button>}
        </>}
      </div>
    </form>
  </div>;
}
export function WebhookPanel({row, t}) {
  const [info, setInfo] = useState(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  useEffect(() => {
    let current = true;
    async function load() {
      try {
        const [value, status] = await Promise.all([
          loopApi('eventInfo', {id: row.id}), getGateway().status(),
        ]);
        const base = resolveLocalGatewayBase(status?.port).replace(/\/v1\/?$/, '');
        if (current) setInfo({url: base + value.path, token: value.token});
      } catch (e) {
        if (current) setError(e.message || t('loops.eventAddressError'));
      }
    }
    load();
    return () => { current = false; };
  }, [row.id]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(''), 2500);
    return () => clearTimeout(timer);
  }, [copied]);
  const example = info && [
    "curl -X POST '" + info.url + "'",
    "  -H 'Authorization: Bearer <WEBHOOK_KEY>'",
    "  -H 'Content-Type: application/json'",
    '  -d \'{"event_id":"update-001","payload":{"message":"new update"}}\'',
  ].join(' ' + '\\' + '\n');
  async function copy(key) {
    try {
      setCopied(await copyText(key==='example' ? example : info[key]) ? key : 'failed');
    } catch {
      setCopied('failed');
    }
  }
  return (
    <section className={card + ' mt-2 p-4 space-y-3 min-w-0'}>
      <h3 className="font-medium text-blue-600 dark:text-blue-400">{t('loops.eventSetup')}</h3>
      {(row.archived || !row.enabled) && <p className="text-sm text-amber-600">{t('loops.eventInactive')}</p>}
      {error ? <p role="alert" className="text-sm text-red-500">{error}</p> : !info ?
        <p className="text-sm text-zinc-500">{t('common.loading')}</p> : <>
        <div className="flex items-start gap-2 text-sm">
          <strong className="text-emerald-600 dark:text-emerald-400">POST</strong>
          <code className="break-all">{info.url}</code>
        </div>
        <div className="flex flex-wrap gap-2" aria-live="polite">
          <button className={primary} onClick={()=>copy('url')}>{t(copied==='url'?'loops.copied':'loops.copyAddress')}</button>
          <button className={button} onClick={()=>copy('token')}>{t(copied==='token'?'loops.copied':'loops.copyToken')}</button>
        </div>
        {copied==='failed' && <p role="alert" className="text-sm text-red-500">{t('loops.copyFailed')}</p>}
        <p className="text-xs text-zinc-500">{t('loops.eventSecretHint')}</p>
        <p className="text-sm">{t('loops.eventHint')}</p>
        <pre className="text-xs p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 whitespace-pre-wrap break-all">{example}</pre>
        <button className={button} onClick={()=>copy('example')}>{t(copied==='example'?'loops.copied':'loops.copyExample')}</button>
        <p className="text-xs text-zinc-500">{t('loops.webhookResult')}</p>
      </>}
    </section>
  );
}

function LoopRow({rows, targets, row, executor, open, mode, onToggle, onEdit, t}) {
  const run = row.lastRun;
  const busy = active(run);
  const attention = row.needs_attention || !!run?.waiting;
  const color = row.archived ? 'bg-zinc-400' : attention ? 'bg-amber-500'
    : busy ? 'bg-blue-500' : row.enabled ? 'bg-emerald-500' : 'bg-zinc-300 dark:bg-zinc-600';
  const status = busy ? runLabel(run,t) : t(row.archived ? 'loops.archived' :
    attention ? 'loops.attention' : row.enabled ? 'loops.enabled' : 'loops.paused');
  const summary = run?.error || run?.summary || (run ? runLabel(run,t) : t('loops.noRuns'));
  return (
    <div className="tb-soft-tile flex items-center gap-2 sm:gap-3 px-3 sm:px-4 py-3 rounded-xl">
      <button type="button" className="flex items-center gap-2 sm:gap-3 min-w-0 flex-1 text-left"
        aria-expanded={open && mode==='detail'} onClick={()=>onToggle('detail')}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden
          className={`w-3.5 h-3.5 shrink-0 text-zinc-400 transition-transform ${open && mode==='detail' ? 'rotate-90' : ''}`}>
          <path d="m8.25 4.5 7.5 7.5-7.5 7.5" />
        </svg>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"
          strokeLinejoin="round" aria-hidden className="hidden sm:block w-5 h-5 shrink-0 text-cyan-600 dark:text-cyan-400">
          <path d="M20 7h-9a6 6 0 1 0 5.5 8.5M20 7l-4-4m4 4-4 4" />
        </svg>
        <span className="flex-1 min-w-0">
          <span className="flex items-center gap-2 text-xs">
            <span aria-hidden className={`w-2 h-2 rounded-full shrink-0 ${color}`} />
            <span className="font-medium truncate text-zinc-800 dark:text-zinc-200" title={row.name}>{row.name}</span>
            <span className="shrink-0 text-[11px] text-zinc-500 dark:text-zinc-400">{status}</span>
            <span className="hidden sm:inline truncate px-1.5 py-0.5 rounded bg-zinc-100/70 dark:bg-zinc-800/60 text-zinc-500 dark:text-zinc-400">
              <TriggerText rows={rows} targets={targets} trigger={row.trigger} t={t}/>
            </span>
            {row.next_run && <span className="hidden md:inline shrink-0 text-[11px] text-zinc-500">
              {t('loops.next')} · {logTime.format(row.next_run)}
            </span>}
          </span>
          <span className="block mt-1 text-[11px] text-zinc-500 dark:text-zinc-400 truncate" title={summary}>
            {row.queued>0 && <span className="text-blue-600">{t('loops.queued',{count:row.queued})} · </span>}
            {executor} · {summary}
          </span>
          <span className="block md:hidden mt-1 text-[11px] text-zinc-500 dark:text-zinc-400 truncate">
            <span className="sm:hidden"><TriggerText rows={rows} targets={targets} trigger={row.trigger} t={t}/>{row.next_run ? ' · ' : ''}</span>
            {row.next_run && <>{t('loops.next')} · {logTime.format(row.next_run)}</>}
          </span>
        </span>
      </button>
      <div className="sm:hidden shrink-0">
        <AssetMoreMenu label={t('resources.moreActions')} items={[
          {key:'history', label:t('loops.history'), onClick:()=>onToggle('history')},
          row.trigger.kind==='event' && {key:'api', label:t('loops.eventSetup'), onClick:()=>onToggle('api')},
          !row.archived && {key:'edit', label:t('gateway.common.edit'), disabled:busy, onClick:onEdit},
        ]}/>
      </div>
      <div className="hidden sm:flex gap-1.5 shrink-0">
        {row.trigger.kind==='event' && <button type="button" title={t('loops.eventSetup')}
          className={`${ROW_BUTTON_CLASS} !border-blue-400 !text-blue-600 dark:!text-blue-400 aria-expanded:!bg-blue-100 dark:aria-expanded:!bg-blue-950`}
          aria-expanded={open && mode==='api'} onClick={()=>onToggle('api')}>
          <span className="hidden sm:inline">Webhook </span>API
        </button>}
        <button type="button" className={`${ROW_BUTTON_CLASS} ${open && mode==='history' ? '!border-blue-400 !text-blue-500' : ''}`}
          aria-expanded={open && mode==='history'} onClick={()=>onToggle('history')}>{t('loops.history')}</button>
        {!row.archived && <button type="button" className={`${ROW_BUTTON_CLASS} hidden sm:inline-flex`}
          disabled={busy} onClick={onEdit}>{t('gateway.common.edit')}</button>}
      </div>
    </div>
  );
}

export default function Loops({ embedded = false }) {
  const path = embedded ? '/gateway' : '/loops';
  const { t } = useLang(), location = useLocation(), navigate = useNavigate();
  const [rows,setRows] = useState([]), [targets,setTargets] = useState({ agents: [],routes: [] });
  const [sourceError,setSourceError] = useState('');
  const [loaded,setLoaded] = useState(false), [error,setError] = useState(''), [busy,setBusy] = useState(false);
  const [filter,setFilter] = useState('all'), [query,setQuery] = useState(''), [selected,setSelected] = useState(null), [detail,setDetail] = useState(null);
  const [form,setForm] = useState(null), [formError,setFormError] = useState(''), [feedback,setFeedback] = useState(''), [notice,setNotice] = useState('');
  const [mode,setMode] = useState('detail');
  const fromAgent = useRef(false);
  const refreshedLink = useRef(null);
  const [returnTab, setReturnTab] = useState('');
  const goBack = () => {
    fromAgent.current = false;
    setForm(null);
    setReturnTab('');
    if (returnTab === 'debug') navigate('/debug');
    else navigate('/gateway', {state:{gatewayTab:returnTab}});
  };
  const reveal = useRef(null), selectedElement = useRef(null);
  useEffect(() => {
    if (reveal.current && reveal.current === selected && rows.some(r=>r.id===selected)) {
      const el = selectedElement.current;
      if (el) { el.scrollIntoView({block:'nearest'}); reveal.current = null; }
    }
  },[selected,rows]);
  const [olderRuns,setOlderRuns] = useState([]), [olderHasMore,setOlderHasMore] = useState(null);
  const [viewRun,setViewRun] = useState(null), [taskResult,setTask] = useState(null);
  const task = taskResult?.runId === viewRun ? taskResult?.value : null;
  const selectedRef = useRef(selected); selectedRef.current = selected;
  const lastPage = useRef(null);
  const updateDetail = next => {
    const previous = lastPage.current;
    // 刷新时，已展开或已翻页的记录可能刚好被挤出首页。
    if (previous?.id === next.id && next.hasMore && previous.runs.some(r => r.id === next.runs.at(-1)?.id)) {
      const displaced = previous.runs.filter(r => !next.runs.some(n => n.id === r.id));
      if (displaced.length) setOlderRuns(rows => rows.length || viewRun ? [...displaced, ...rows] : rows);
    } else {
      setOlderRuns(rows => rows.length ? [] : rows);
      setOlderHasMore(null);
    }
    lastPage.current = next;
    setDetail(next);
  };
  const request = useRef(0), taskRequest = useRef(0);
  const date = value => value ? new Date(value).toLocaleString() : '—';
  const load = async () => {
    try {
      const result = await loopApi('list'); setRows(result.loops); setError(''); setLoaded(true);
      window.dispatchEvent(new CustomEvent('tb:loops-count', { detail: (result.loops || []).filter(r => !r.archived).length }));
      const id = selectedRef.current;
      if (id) { const rev = ++request.current; const next = await loopApi('get',{id}); if (id === selectedRef.current && rev === request.current) updateDetail(next); }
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
  const [feedbackStatus,setFeedbackStatus] = useState('');
  const [feedbackError,setFeedbackError] = useState('');
  const feedbackRequest = useRef(0);
  useEffect(() => {
    feedbackRequest.current++;
    setFeedback(detail?.feedback || '');
    setFeedbackStatus('');
    setFeedbackError('');
  },[detail?.id,detail?.history_epoch]);

  const saveFeedback = async () => {
    if (busy || !detail) return;
    const rev = ++feedbackRequest.current;
    setBusy(true);
    setFeedbackError('');
    setFeedbackStatus('saving');
    try {
      const saved = await loopApi('feedback',{id:detail.id,feedback,history_epoch:detail.history_epoch});
      if (rev !== feedbackRequest.current) return;
      setFeedback(saved.feedback);
      setFeedbackStatus(saved.feedback ? 'saved' : 'cleared');
    } catch (e) {
      if (rev !== feedbackRequest.current) return;
      setFeedbackStatus('');
      setFeedbackError(e.message || t('loops.feedbackFailed'));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (location.pathname !== path) return;
    if (!embedded && ['all','attention'].includes(location.state?.workFilter)) {
      setQuery(''); setFilter(location.state.workFilter); setSelected(null);
      setMode('detail'); setForm(null); setNotice(''); setViewRun(null);
      navigate(path,{replace:true,state:null});
      return;
    }
    if (location.state?.openLoop) {
      const id = location.state.openLoop;
      if (!loaded) return;
      const row = rows.find(r => r.id === id);
      // A cached panel can predate a loop just created on the workspace.
      if (!row && refreshedLink.current !== location.key) {
        refreshedLink.current = location.key;
        load();
        return;
      }
      if (row) {
        setNotice('');
        reveal.current = id;
        setForm(null); setQuery(''); setFilter(row.archived ? 'archived' : 'all');
        setSelected(id); setMode('detail'); setViewRun(null);
      } else setNotice(t('runtime.missing'));
      navigate(path,{replace:true,state:null});
      return;
    }
    if (!location.state?.createLoop) return;
    fromAgent.current = true;
    setReturnTab(location.state.returnTab || '');
    setForm(location.state.createLoop); setFormError('');
    navigate(path,{replace:true,state:null});
  },[location.pathname,location.state,path,loaded,rows]);
  useEffect(() => {
    lastPage.current=null;setOlderRuns([]);setOlderHasMore(null);
    setDetail(null); setViewRun(null); setTask(null);
    const rev = ++request.current;
    if (!selected) return;
    loopApi('get',{id:selected}).then(v => { if (selectedRef.current===selected && rev===request.current) {updateDetail(v);} }).catch(e=>setError(e.message));
  },[selected]);
  const allRuns = [...(detail?.runs || []), ...olderRuns.filter(run=>!detail?.runs?.some(r=>r.id===run.id))];
  const chosenRun = allRuns.find(r=>r.id===viewRun);
  const loadMore = async () => {
    if(!allRuns.length) return;setBusy(true);const id=selected;
    try{const result=await loopApi('get',{id,before:allRuns.at(-1).id});if(id===selectedRef.current){setOlderRuns(prev=>[...new Map([...prev,...result.runs].map(run=>[run.id,run])).values()]);setOlderHasMore(result.hasMore);}}
    catch(e){setError(e.message);}finally{setBusy(false);}
  };
  useEffect(() => {
    setTask(null);
    const rev=++taskRequest.current;
    if (!chosenRun?.task_id) return;
    loopApi('task',{id:selected,runId:chosenRun.id}).then(v=>{if(taskRequest.current===rev) setTask({runId:chosenRun.id,value:v});}).catch(e=>{
      if(taskRequest.current===rev) setError(e.message);
    });
  },[chosenRun?.id,chosenRun?.status,chosenRun?.task_id]);
  const act = async (action,data={}) => {
    if(busy) return;
    if (action==='retry' && !window.confirm(t('loops.retryConfirm'))) return;
    if (action==='pause' && data.enabled && !window.confirm(t('loops.resumeConfirm'))) return;
    if (action==='remove' && !window.confirm(t('loops.deleteConfirm'))) return;
    setBusy(true);setError('');setNotice('');
    try {await loopApi(action,{id:selected,...data});
      if (action==='retry'||action==='run') { setViewRun(null); setFilter('all'); setMode('detail'); }
      if (action==='archive') { setSelected(null); setFilter(data.archived?'archived':'all'); }
      if (action==='remove') { selectedRef.current = null; setSelected(null); setDetail(null); }
      await load();}
    catch(e){setError(e.message);}finally{setBusy(false);}
  };
  const save = async (value,trial) => {
    setBusy(true);setFormError('');setNotice('');
    try {const result=await loopApi('save',value);fromAgent.current=false;reveal.current=result.id;setForm(null);setMode(value.trigger.kind==='event' && !trial ? 'api' : 'detail');setSelected(result.id);updateDetail(result);
      setFilter('all');setQuery('');
      if (trial) {
        try { await loopApi('run',{id:result.id}); }
        catch(e) { setNotice(t('loops.trialFailed') + ' ' + e.message); }
      }
      await load();}
    catch(e){setFormError(e.message);}finally{setBusy(false);}
  };
  const needsReview = r => r.needs_attention || !!r.lastRun?.waiting;
  const attention = rows.filter(r=>!r.archived&&needsReview(r)).length;
  const visible = rows.filter(r=>(filter==='archived'?r.archived:!r.archived)&&(filter!=='attention'||needsReview(r))&&`${r.name} ${r.prompt} ${r.target}`.toLowerCase().includes(query.toLowerCase()));
  const emptyTitle = !query && filter==='attention' ? 'loops.noAttention' : !query && filter==='archived' ? 'loops.noArchived' : !query && !rows.some(r=>!r.archived) ? 'loops.empty' : 'loops.noMatches';
  const emptyDescription = { 'loops.noAttention':'loops.noAttentionDesc','loops.noArchived':'loops.noArchivedDesc','loops.empty':'loops.emptyDesc','loops.noMatches':'loops.noMatchesDesc' }[emptyTitle];
  const mesh = useMeshDevices();
  const peerOffline = a => {
    if (!a?.deviceId) return a?.offline;
    if (mesh.stale || mesh.error || mesh.loading) return false;
    const peer = mesh.devices.find(d => d.device_id === a.deviceId);
    return !mesh.enabled || !peer?.online;
  };
  const agentName = id => [...targets.agents,...targets.routes].find(a=>a.id===id)?.name || id;
  const executorLabel = id => {
    const agent = targets.agents.find(a => a.id === id);
    return [agentName(id), agent?.community ? t('loops.community') : agent?.device,
      peerOffline(agent) && t('mesh.statusOffline')].filter(Boolean).join(' · ');
  };
  const targetEntry = detail && targets.agents.find(a=>a.id===detail.target);
  const latest = detail?.lastRun;
  const retryable = run => run && !detail.archived && !active(latest) &&
    ['failed','cancelled'].includes(run.status) && run.history_epoch===detail.history_epoch;
  const panel = selected && (
    <section className="min-w-0 mt-2">
        {!detail || detail.id!==selected?<p className="text-sm text-zinc-500">{t('common.loading')}</p>:<div className="space-y-4">
          {mode==='detail' && <>
          <div className={`${card} p-4`}><div className="flex flex-wrap items-start justify-between gap-3"><h2 className="text-sm font-semibold break-words">{detail.name}</h2><button className={button} disabled={detail.archived||active(detail.lastRun)} onClick={()=>{setForm(detail);setFormError('');}}>{t('loops.edit')}</button></div>
            <p className="text-sm text-zinc-500 mt-2 break-words">{agentName(detail.target)}{targetEntry?.device?` · ${targetEntry.community?t('loops.community'):targetEntry.device}`:''} · <TriggerText rows={rows} targets={targets} trigger={detail.trigger} t={t}/></p>
            <p className="whitespace-pre-wrap break-words text-sm leading-relaxed mt-4">{detail.prompt}</p>
            <p className="text-xs text-zinc-500 mt-4">{t(['taskCompleted','taskFailed','loopCompleted','loopApproved','event'].includes(detail.trigger.kind)?'loops.eventHost':'loops.hostNote',{host:detail.host})}</p><p className="text-xs text-zinc-400 mt-1">{t('loops.timezone',{zone:detail.timezone})}{detail.next_run?` · ${t('loops.next')} ${date(detail.next_run)}`:''}{detail.working_dir?` · ${detail.working_dir}`:''}</p>
            {latest && <div role="status" className="mt-3 p-3 rounded-xl bg-zinc-50 dark:bg-zinc-800 text-xs space-y-2">
              <b>{t('loops.latest')} · {runLabel(latest,t)}</b>
              <p className="whitespace-pre-wrap break-words line-clamp-4">{latest.error || latest.summary}</p>
              <button className={ROW_BUTTON_CLASS} onClick={()=>{setMode('history');setViewRun(latest.id);}}>{t('loops.history')}</button>
              {retryable(latest) && <button className={ROW_BUTTON_CLASS+' ml-2'} disabled={busy} onClick={()=>act('retry',{runId:latest.id})}>{t('loops.retry')}</button>}
            </div>}
            {peerOffline(targetEntry) && <button type="button" className="text-sm text-amber-600 underline"
              onClick={() => navigate('/gateway',{state:{focus:'devices',deviceId:targetEntry.deviceId}})}>
              {t('mesh.statusOffline')} · {t('runtime.chain')} ›
            </button>}
            <div className="flex flex-wrap gap-2 mt-4">{detail.trigger.kind==='loopApproved' ? <span className="text-xs">{t('board.waitForReview')}</span> : <button className={primary} disabled={busy||detail.archived||active(detail.lastRun)} onClick={()=>act('run')}>{t('loops.run')}</button>}<button className={button} disabled={busy||detail.archived} onClick={()=>act('pause',{enabled:!detail.enabled})}>{t(detail.enabled?'loops.pause':'loops.resume')}</button>{active(detail.lastRun)&&<button className={button} disabled={busy||!detail.lastRun.task_id||!!detail.lastRun.stop_kind} onClick={()=>act('cancel')}>{t('loops.stop')}</button>}<button className={button} disabled={busy} onClick={()=>act('archive',{archived:!detail.archived})}>{t(detail.archived?'loops.restore':'loops.archive')}</button>{detail.archived&&<button className={button} disabled={busy||active(detail.lastRun)} onClick={()=>act('remove')}>{t('loops.delete')}</button>}{detail.trigger.kind==='event'&&<button className={button} onClick={()=>setMode('api')}>{t('loops.eventSetup')}</button>}</div>
          </div>
          {active(detail.lastRun) && <p role="status" className="text-sm">{runLabel(detail.lastRun,t)} · {t('loops.pauseHint')}</p>}
          {!detail.archived && !detail.enabled && !detail.needs_attention &&
            <p role="status" className="text-sm text-amber-700 dark:text-amber-200">{t(detail.lastRun?.status==='completed' && detail.lastRun.retry_of ? 'loops.retryPaused' : 'loops.stillPaused')}</p>}
          {detail.needs_attention&&!active(detail.lastRun)&&<div role="status" className="rounded-xl p-4 bg-amber-50 dark:bg-amber-950 text-amber-800 dark:text-amber-200 text-sm"><p>{t(detail.enabled?'loops.reviewHint':'loops.failureHint')}</p><button className={`${button} mt-3`} disabled={busy} onClick={()=>act('acknowledge')}>{t('loops.reviewed')}</button></div>}
          </>}
          <section className={`${card} min-w-0 p-3 sm:p-4`}>
            <h3 className="text-sm font-semibold mb-3">{t('loops.history')}</h3>
            {!allRuns.length ? <p className="text-sm text-zinc-500">{t('loops.noRuns')}</p> : (
              <div key={detail.id} data-run-list className="max-h-80 overflow-y-auto pr-1">
                <ul className="space-y-1.5">
                  {allRuns.map(run => (
                    <RunRow key={run.id} run={run} t={t} open={viewRun===run.id}
                      onToggle={()=>setViewRun(prev=>prev===run.id ? null : run.id)}>
                      <h4 className="text-sm font-medium mb-2">{t('loops.result')}</h4>
                      {run.collaboration && <p className="text-xs text-zinc-500 mb-2">{t('board.collaboration')} · {t('board.'+run.collaboration)}</p>}
                      {run.source_id && <p className="text-xs text-zinc-500 mb-2 break-all">
                        {t('loops.'+run.source_kind)} · {run.source_id}
                      </p>}
                      {!!run.sent_feedback && <p className="text-xs text-zinc-500 mb-2">{t('loops.sentFeedback')}</p>}
                      {run.retry_of && <p className="text-xs text-zinc-500 mb-2">{t('loops.retried')}</p>}
                      {retryable(run) &&
                        <button className={button+' mb-2'} disabled={busy} onClick={()=>act('retry',{runId:run.id})}>{t('loops.retry')}</button>}
                      {run.error && <p className="text-sm text-amber-700 dark:text-amber-300 whitespace-pre-wrap break-words mb-3">{run.error}</p>}
                      <div className="text-sm whitespace-pre-wrap break-words leading-relaxed">
                        {String(task?.result?.summary || task?.result?.output || run.summary || '') || (active(run) ? runLabel(run,t) : '—')}
                      </div>
                      {(task?.result?.files?.length || task?.result?.artifacts?.length) ?
                        <div className="mt-4"><ExecutionResult result={{...task.result,success:run.status==='completed'}} task={task}/></div> : null}
                      {run.status==='completed' && <ResultDraft target={detail.target} output={task?.result?.output || task?.result?.summary || run.summary} t={t}/>}
                      {run.task_id && <p className="text-xs text-zinc-400 mt-4 break-all">{t('loops.taskId')} · {run.task_id}</p>}
                    </RunRow>
                  ))}
                </ul>
                {(olderHasMore ?? detail.hasMore) && <button className={`${button} mt-2 w-full`} disabled={busy} onClick={loadMore}>{t('loops.moreHistory')}</button>}
              </div>
            )}
          </section>
          {mode==='detail' && <>
          <p className="text-xs text-zinc-500">{t('loops.retention')}</p>
          <div className={`${card} p-4`}>
            <h3 className="font-semibold mb-2">{t('loops.feedback')}</h3>
            <p className="text-xs text-zinc-500 mb-3">{t('loops.memory')}</p>
            <textarea className={`${field} min-h-24`} aria-label={t('loops.feedback')} maxLength={6000}
              value={feedback} placeholder={t('loops.feedbackHint')} readOnly={feedbackStatus==='saving'}
              onChange={e=>{setFeedback(e.target.value);setFeedbackStatus('');setFeedbackError('');}} />
            <div className="flex items-center gap-3 mt-3">
              <button type="button" className={`${button} shrink-0`} disabled={busy} onClick={saveFeedback}>
                {t(feedbackStatus==='saving' ? 'loops.feedbackSaving' : 'loops.saveFeedback')}
              </button>
              <span role="status" className="text-xs leading-relaxed text-emerald-700 dark:text-emerald-400">
                {feedbackStatus==='saved' && t('loops.feedbackSaved')}
                {feedbackStatus==='cleared' && t('loops.feedbackCleared')}
              </span>
              {feedbackError && <span role="alert" className="min-w-0 break-words text-xs text-red-600 dark:text-red-400">{feedbackError}</span>}
            </div>
          </div>
          </>}
        </div>}
    </section>
  );
  return <div className={`${embedded ? 'px-2.5 py-3 min-w-0' : 'h-full overflow-y-auto p-4'} text-zinc-900 dark:text-zinc-100`}>
    {returnTab && <button type="button" className={ROW_BUTTON_CLASS+' mb-3'} onClick={goBack}>← {t(returnTab === 'debug' ? 'loops.backDebug' : 'loops.backAgents')}</button>}
    <GatewayToolbar
      main={<button type="button" className={MAIN_BUTTON_CLASS} onClick={()=>{setForm({});setFormError('');}}>+ {t('loops.new')}</button>}
      hint={embedded ? t('loops.intro') : null}
      right={<input type="search" aria-label={t('loops.search')} className={`${field} !min-h-0 !w-36 !text-xs !py-1.5`}
        value={query} placeholder={t('loops.search')} onChange={e=>setQuery(e.target.value)} />}
    />
    {(error || sourceError) && <div role="alert" className="mb-4 p-3 rounded-xl bg-amber-50 dark:bg-amber-950 text-amber-800 dark:text-amber-200 text-sm flex flex-wrap gap-2 items-center"><span className="flex-1 break-words">{error || sourceError}</span><button className={button} onClick={()=>{load();loadTargets();}}>{t('loops.refresh')}</button></div>}
    {notice && <p role="status" className="text-sm text-blue-600 mb-3">{notice}</p>}
    <div className="flex flex-wrap gap-1.5 mb-3">
      {['all','attention','archived'].map(key=>(
        <button type="button" key={key} aria-pressed={filter===key}
          className={`${ROW_BUTTON_CLASS} ${filter===key?'!border-blue-400 !text-blue-500':''}`}
          onClick={()=>{setFilter(key);setSelected(null);}}>
          {t('loops.'+key)}{key==='all' ? ' · '+rows.filter(r=>!r.archived).length : key==='attention' ? ' · '+attention : ''}
        </button>
      ))}
    </div>
        {!loaded&&!error&&<p className="text-sm text-zinc-500 p-5">{t('common.loading')}</p>}
        {loaded&&!visible.length&&<div className={`${card} p-8 text-center`}><h2 className="font-medium">{t(emptyTitle)}</h2><p className="text-sm text-zinc-500 mt-2">{t(emptyDescription)}</p></div>}
    <div className="space-y-2">
      {visible.map(row=>(
        <div key={row.id} ref={selected===row.id ? selectedElement : null}>
          <LoopRow rows={rows} targets={targets} row={row} executor={executorLabel(row.target)} open={selected===row.id} mode={mode} t={t}
            onToggle={nextMode=>{
              setNotice('');
              setSelected(selected===row.id && mode===nextMode ? null : row.id);
              setMode(nextMode);
            }}
            onEdit={()=>{setForm(row);setFormError('');}} />
          {selected===row.id && (mode==='api' && row.trigger.kind==='event'
            ? <WebhookPanel key={row.id} row={row} t={t}/> : panel)}
        </div>
      ))}
    </div>
    {form && location.pathname === path && createPortal(<LoopForm rows={rows} key={form.id||'new'} initial={form} targets={targets} busy={busy} error={formError} onSave={save} onClose={()=>{ if (returnTab && fromAgent.current) goBack(); else setForm(null); }} t={t}/>, document.body)}
  </div>;
}
