import './loop-ui.css';
import LoopPackage from '../components/LoopPackage';
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import { useLang } from '../store/lang';
import { useDisplayPolling } from '../hooks/usePageActivity';
import { useMeshDevices } from '../api/meshDevices';
import {ObjectiveFields} from './LoopObjectives';
import { DEFAULT_SCENE, workspaceEnabled, loopParticipants, loopAgents, goalText, evalText } from '../lib/loop-board.mjs';
import { loopApi } from '../api/loops';
import { isNativeApp } from '../platform/native';
import { getGateway } from '../api/adapter';
import { resolveLocalGatewayBase } from '../api/gatewayModels';
import { copyText } from '../lib/resource-enable';
import { GatewayToolbar, MAIN_BUTTON_CLASS, ROW_BUTTON_CLASS } from '../components/GatewayAgents';
import { AssetMoreMenu } from '../components/ResourceAssetCard';
import ResultDraft from '../components/ResultDraft';
import ExecutionResult from '../components/ExecutionResult';

const button = 'tb-press min-h-8 px-3 py-1.5 rounded-lg text-xs font-medium border border-zinc-200 dark:border-zinc-700 bg-white/70 dark:bg-zinc-900/50 text-zinc-700 dark:text-zinc-200 hover:bg-white dark:hover:bg-zinc-800 disabled:opacity-40';
const primary = 'tb-press text-xs font-medium px-3.5 py-1.5 rounded-lg bg-blue-600 text-white hover:bg-blue-500 shadow-sm shadow-blue-600/20 disabled:opacity-50';
const field = 'tb-soft-field w-full min-h-9 rounded-lg px-3 py-1.5 text-sm outline-none';
const card = 'lp-panel tb-soft-card rounded-2xl';
const active = run => ['starting', 'running'].includes(run?.status);
const runLabel = (run,t) => t(run.stop_kind && active(run) ? 'loops.wait.cancel' :
  run.waiting ? 'loops.wait.' + run.waiting : 'loops.' + run.status);
const blank = { name: '', prompt: '', target: '', working_dir: '', skills: [], trigger: { kind: 'interval', minutes: 60, time: '09:00', day: 5, expr: '0 9 * * 1-5' } };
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
  if (trigger.kind === 'loopCompleted' || trigger.kind === 'loopFailed' || trigger.kind === 'loopApproved') {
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

/** 把过程说明里的 @智能体 标出来，没有就不加标记 */
function PromptText({text}) {
  const parts=String(text||'').split(/(@[^\s@]+)/g);
  return <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{parts.map((part,i)=>
    part.startsWith('@') ? <span key={i} className="text-blue-600 dark:text-blue-400">{part}</span> : part)}</p>;
}

/** Goal 用一段自然语言展示。没有目标时提示去设定。 */
function GoalRows({objective,t}) {
  if (!objective) return <p className="text-sm text-zinc-500">{t('objective.add')}</p>;
  return <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{goalText(objective)}</p>;
}

/** 打开编辑时带上当前 Goal/Eval；旧的业务/技术目标合成一段自然语言 */
function editLoop(row, objective) {
  if (!workspaceEnabled || !row) return row;
  const o = objective || row.objective;
  return {
    ...row,
    loopObjectives: true,
    objective: {
      version: o?.version || 0,
      business: goalText(o),
      technical: evalText(o),
      eval: evalText(o),
    },
  };
}

function programDraft(row) {
  return {id:row.id,sceneId:row.sceneId,name:row.name,target:'run.py',prompt:row.prompt,
    trigger:row.trigger,skills:row.skills,goal:goalText(row.objective)||row.sceneGoal||'',eval:evalText(row.objective)};
}

/** 详情页内编辑：沿用 Goal / 过程 / Eval 卡片，不弹窗 */
function LoopPageEditor({ onProgram, rows, draft, setDraft, targets, busy, error, onSave, onCancel, t }) {
  const value = draft;
  const trigger = value.trigger || blank.trigger;
  const { kind, agentId, loopId } = trigger;
  const linked = kind === 'loopCompleted' || kind === 'loopApproved';
  const taskEvent = kind === 'taskCompleted' || kind === 'taskFailed';
  const sources = rows.filter(row => !row.archived && row.id !== value.id);
  const entries = [...(targets.agents || []), ...(targets.routes || [])];
  const goal = value.objective?.business ?? goalText(value.objective);
  const ev = value.objective?.eval ?? evalText(value.objective);
  const [keepHistory, setKeepHistory] = useState(false);
  const [preview, setPreview] = useState(null);
  const set = (key, val) => setDraft(prev => ({ ...prev, [key]: val }));
  const setObjective = next => setDraft(prev => ({ ...prev, objective: { ...prev.objective, ...next } }));
  const setTrigger = next => setDraft(prev => ({ ...prev, trigger: { ...prev.trigger, ...next } }));
  useEffect(() => { setKeepHistory(false); }, [value.target, value.working_dir, kind, agentId, loopId]);
  useEffect(() => {
    setPreview(null);
    if (!['daily', 'weekly', 'interval', 'cron'].includes(kind)) return;
    if (kind === 'interval' && trigger.minutes === '') return;
    if (kind === 'cron') {
      const expr = String(trigger.expr || '').trim();
      if (!expr.startsWith('@') && expr.split(/\s+/).length < 5) return;
    }
    let current = true;
    const timer = setTimeout(() => {
      loopApi('preview', { trigger, id: value.id })
        .then(data => { if (current) setPreview(data); })
        .catch(() => { if (current) setPreview({ error: true }); });
    }, 250);
    return () => { current = false; clearTimeout(timer); };
  }, [trigger, value.id, kind]);
  const scopeChanged = value._scope && (
    value._scope.target !== value.target
    || value._scope.working_dir !== String(value.working_dir || '').trim()
    || value._scope.agentId !== (taskEvent ? agentId : undefined)
    || value._scope.loopId !== (linked ? loopId : undefined)
  );
  return <form className="space-y-4" onSubmit={e => {
    e.preventDefault();
    onSave({ ...value, working_dir: String(value.working_dir || '').trim(), keepHistory: !!scopeChanged && keepHistory });
  }}>
    {/* 名称与建设页一样直接列出，不再收进折叠项 */}
    <label className="block text-sm">{t('ia.create.name')}
      <input className={`${field} mt-1`} maxLength={50} required value={value.name || ''} placeholder={t('ia.create.name')}
        onChange={e => set('name', e.target.value)} />
    </label>
    <div className={`${card} p-4 space-y-3`}>
      <div className="flex items-center gap-2">
        <h2 className="text-sm font-semibold">{t('ia.loop.goal')}</h2>
        <span className="text-xs text-zinc-500">{t('ia.loop.goalHint')}</span>
      </div>
      <label className="block text-sm">{t('objective.goal')}
        <textarea className={`${field} mt-1 min-h-24`} maxLength={600} required rows={3}
          value={goal} placeholder={t('objective.goalHint')}
          onChange={e => setObjective({ business: e.target.value, technical: ev, eval: ev })} />
      </label>
    </div>
    <div className={`${card} p-4 space-y-3`}>
      <h2 className="text-sm font-semibold">{t('ia.loop.process')}</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block text-sm">{t('ia.create.trigger')}
          <select className={`${field} mt-1`} value={kind} onChange={e => setTrigger({ kind: e.target.value })}>
            {['interval', 'daily', 'weekly', 'cron', 'event', 'taskCompleted', 'taskFailed', 'loopCompleted', 'loopApproved', 'manual'].map(item =>
              <option key={item} value={item}>{t('loops.' + item)}</option>)}
          </select>
        </label>
        <label className="block text-sm">{t('ia.create.entry')}
          <select className={`${field} mt-1`} required value={value.target} onChange={e => {
            const target=e.target.value;
            if (target==='run.py') return onProgram(value);
            setDraft(prev=>({...prev,target,collaboration:''}));
          }}>
            <option value="">{t(workspaceEnabled?'program.select':'loops.chooseAgent')}</option>
            {workspaceEnabled && <optgroup label={t('program.group')}><option value="run.py">{t('program.python')}</option></optgroup>}
            {value.target && !(workspaceEnabled && value.target==='run.py') && !entries.some(a => a.id === value.target) && <option value={value.target}>{value.target}</option>}
            <optgroup label={t('loops.agents')}>{(targets.agents || []).map(a =>
              <option key={a.id} value={a.id}>{a.name} · {a.community ? t('loops.community') : a.device}{a.offline ? ` · ${t('loops.offline')}` : ''}</option>)}</optgroup>
            <optgroup label={t('loops.routes')}>{(targets.routes || []).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</optgroup>
          </select>
        </label>
      </div>
      {['manual','daily','weekly','interval','cron'].includes(kind)&&<label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={!!trigger.webhook} onChange={e=>setTrigger({webhook:e.target.checked})}/>{t('program.webhook')}</label>}
      {targets.routes?.some(r => r.id === value.target) && <label className="block text-sm">{t('board.collaboration')}
        <select className={`${field} mt-1`} value={value.collaboration || ''} onChange={e => set('collaboration', e.target.value)}>
          {['', 'steps', 'parallel', 'mixed'].map(mode => <option key={mode} value={mode}>{t('board.' + (mode || 'defaultMode'))}</option>)}
        </select>
      </label>}
      {taskEvent && <label className="block text-sm">{t('loops.sourceAgent')}
        <select className={`${field} mt-1`} required value={agentId || ''} onChange={e => setTrigger({ agentId: e.target.value })}>
          <option value="">{t('loops.selectSource')}</option>
          <option value="*">{t('loops.anyAgent')}</option>
          {agentId && agentId !== '*' && !(targets.agents || []).some(a => a.id === agentId) && <option value={agentId}>{agentId}</option>}
          {(targets.agents || []).map(a => <option key={a.id} value={a.id}>{a.name} · {a.device}</option>)}
        </select>
      </label>}
      {linked && <label className="block text-sm">{t('loops.upstream')}
        <select className={`${field} mt-1`} required value={loopId || ''} onChange={e => setTrigger({ loopId: e.target.value })}>
          <option value="">{t(sources.length ? 'loops.selectSource' : 'loops.noSource')}</option>
          {sources.map(r => <option key={r.id} value={r.id}>{r.name}{!r.enabled && ' · ' + t('loops.paused')}</option>)}
        </select>
      </label>}
      {kind === 'interval' && <label className="flex items-center gap-3 text-sm">{t('loops.every')}
        <input aria-label={t('loops.interval')} className={`${field} !w-28`} type="number" min="1" max="525600" required
          value={trigger.minutes} onChange={e => setTrigger({ minutes: e.target.value })} />{t('loops.minutes')}
      </label>}
      {kind === 'cron' && <label className="block text-sm">{t('loops.cronExpr')}
        <input aria-label={t('loops.cronExpr')} className={`${field} mt-1 font-mono`} required maxLength={200}
          placeholder="0 9 * * 1-5" value={trigger.expr || ''} onChange={e => setTrigger({ expr: e.target.value })} />
      </label>}
      {kind === 'weekly' && <label className="block text-sm">{t('loops.weekday')}
        <select className={`${field} mt-1`} value={trigger.day} onChange={e => setTrigger({ day: Number(e.target.value) })}>
          {[1, 2, 3, 4, 5, 6, 0].map(day => <option key={day} value={day}>{t(`loops.day${day}`)}</option>)}
        </select>
      </label>}
      {['daily', 'weekly'].includes(kind) && <label className="block text-sm">{t('loops.time')}
        <input className={`${field} mt-1`} type="time" required value={trigger.time || ''} onChange={e => setTrigger({ time: e.target.value })} />
      </label>}
      {preview && <p className="text-xs text-zinc-500" aria-live="polite">
        {preview.error ? (preview.error === true ? t('loops.noPreview') : preview.error) : preview.next
          ? t('loops.next') + ' · ' + new Date(preview.next).toLocaleString(undefined, { timeZone: preview.timezone }) + ' · ' + preview.timezone
          : t('loops.paused')}
      </p>}
      <label className="block text-sm">{t('ia.create.logic')}
        <textarea className={`${field} mt-1 min-h-28`} maxLength={20000} required value={value.prompt || ''}
          placeholder={t('ia.create.logicHint')} onChange={e => set('prompt', e.target.value)} />
      </label>
      {scopeChanged && <div className="rounded-xl bg-amber-50 dark:bg-amber-950 p-3 text-sm">
        <p>{t('loops.scope')}</p>
        <label className="flex gap-2 mt-2"><input type="checkbox" checked={keepHistory} onChange={e => setKeepHistory(e.target.checked)} />{t('loops.keepHistory')}</label>
      </div>}
    </div>
    <div className={`${card} p-4 space-y-3`}>
      <div className="flex items-center gap-2">
        <h2 className="text-sm font-semibold">{t('ia.loop.eval')}</h2>
        <span className="text-xs text-zinc-500">{t('ia.loop.evalHint')}</span>
      </div>
      <label className="block text-sm">{t('objective.eval')}
        <textarea className={`${field} mt-1 min-h-24`} maxLength={600} required rows={3}
          value={ev} placeholder={t('objective.evalHint')}
          onChange={e => setObjective({ business: goal, technical: e.target.value, eval: e.target.value })} />
      </label>
    </div>
    {error && <p role="alert" className="text-sm text-red-600 break-words">{error}</p>}
    {/* 保存栏钉在底部，长表单不用滚到底才能提交 */}
    <div className="lp-actions tb-soft-card sticky bottom-0 flex flex-wrap justify-end gap-2">
      <button type="button" className={button} disabled={busy} onClick={onCancel}>{t('loops.cancel')}</button>
      <button className={primary} disabled={busy}>{t(busy ? 'loops.working' : 'loops.save')}</button>
    </div>
  </form>;
}

/** 展开近 24 小时实际参与的智能体。没有运行记录时不编造名单。 */
function AgentFold({agents,count,targets,t}) {
  const [open,setOpen]=useState(false);
  const name=id=>[...(targets?.agents||[]),...(targets?.routes||[])].find(a=>a.id===id)?.name || id;
  const n=agents.length || count || 0;
  return <div className="rounded-xl bg-zinc-50 dark:bg-zinc-800/70">
    <button type="button" className="w-full text-left px-3 py-2 text-sm text-blue-600 dark:text-blue-400" onClick={()=>setOpen(v=>!v)}>
      {open ? '▾' : '▸'} {t('ia.loop.inspectAgents',{n})}
    </button>
    {open && <div className="px-3 pb-3 space-y-2">
      {!agents.length && <p className="text-xs text-zinc-500">{n ? t('ia.loop.agentCount',{n}) : t('ia.loop.noAgents')}</p>}
      {agents.map(id=>{
        const agent=[...(targets?.agents||[]),...(targets?.routes||[])].find(a=>a.id===id);
        return <div key={id} className="flex items-start gap-2 text-sm">
          <span className="mt-0.5 w-6 h-6 rounded-full bg-white dark:bg-zinc-900 text-[11px] font-medium flex items-center justify-center">{name(id).slice(0,1)}</span>
          <span className="min-w-0">
            <strong className="block truncate">{name(id)}</strong>
            <span className="block text-xs text-zinc-500 truncate">{[id, agent?.device].filter(Boolean).join(' · ')}</span>
          </span>
        </div>;
      })}
    </div>}
  </div>;
}

/** 用当前配置生成只读 LOOP.md，不编造未保存的内容 */
function loopMarkdown(detail, boardRow, t) {
  const objective = boardRow?.objective;
  const trigger = detail.trigger || {};
  const when = trigger.kind === 'interval' ? `${t('loops.every')} ${trigger.minutes} ${t('loops.minutes')}`
    : trigger.kind === 'weekly' ? `${t('loops.weekly')} ${t('loops.day'+trigger.day)} ${trigger.time}`
    : trigger.kind === 'daily' ? `${t('loops.daily')} ${trigger.time}`
    : trigger.kind === 'cron' ? trigger.expr
    : t('loops.'+trigger.kind);
  const agents = loopAgents(boardRow);
  const lines = [
    '---',
    `name: ${JSON.stringify(detail.name || '')}`,
    `trigger: ${JSON.stringify(when || '')}`,
    `target: ${JSON.stringify(detail.target || '')}`,
    ...(trigger.webhook?['webhook: true']:[]),
    '---',
    '',
    '## Goal',
    objective ? goalText(objective) : t('objective.add'),
  ];
  lines.push('', '## '+t('ia.loop.process'), `${t('ia.create.entry')}  ${detail.target || ''}`, '', detail.prompt || '');
  if (agents.length) lines.push('', '| '+t('ia.metric.agents')+' |', '| --- |', ...agents.map(id=>`| ${id} |`));
  lines.push('', '## Eval', objective ? evalText(objective) : t('objective.add'));
  return lines.join('\n');
}

export function LoopForm({ rows, initial, targets, busy, error, onSave, onClose, t, workspace = false }) {
  const [value, setValue] = useState(() => ({ ...blank, ...initial, skills: initial?.skills || [], trigger: { ...blank.trigger, ...initial?.trigger } }));
  const {kind,agentId,loopId} = value.trigger;
  const navigate=useNavigate();
  const newGoal = workspace && !value.sceneId;
  const [separateTask,setSeparateTask] = useState(() => !!initial?.loopObjectives || (initial?.prompt?.length || 0) > 300);
  const sharedGoal = newGoal && !separateTask;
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
        const prompt = sharedGoal ? value.sceneGoal : value.prompt;
        const name = value.name === initial.name ? prompt.trim().split('\n')[0].slice(0,50) : value.name;
        onSave({...value,name,prompt,enabled:submit === 'enable'});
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
          </>}
          {!initial.loopObjectives && <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={separateTask} onChange={e=>setSeparateTask(e.target.checked)}/>
            {t('board.separateTask')}
          </label>}
        </>}
        {!newGoal && <p className="text-xs text-zinc-500">{t('board.review')}</p>}
      </section>}
      {/* 工作台新建，或详情里编辑已有 Loop 时，目标和验收都是一段自然语言 */}
      {((workspace && initial.loopObjectives) || (workspaceEnabled && initial?.id && initial.objective)) && <>
        <p className="text-sm font-medium">{t('objective.title')}</p>
        <ObjectiveFields t={t} value={value.objective} onChange={v=>set('objective',v)}/>
      </>}
      {workspace && !entries.length && <p role="alert" className="text-amber-700 text-sm">{t('board.noTargets')}</p>}
      <label className="block text-sm font-medium space-y-2"><span>{t('loops.who')}</span><select className={field} value={value.target} required onChange={e => {
        if (e.target.value==='run.py') {
          onClose();
          navigate('/home',{state:{programDraft:programDraft(value)}});
        } else setValue({...value,target:e.target.value,collaboration:''});
      }}>
        <option value="">{t(workspaceEnabled?'program.select':'loops.chooseAgent')}</option>
            {workspaceEnabled && <optgroup label={t('program.group')}><option value="run.py">{t('program.python')}</option></optgroup>}
        {value.target && !(workspaceEnabled && value.target==='run.py') && !entries.some(a => a.id === value.target) && <option value={value.target}>{value.target}</option>}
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
      {!sharedGoal && <label className="block text-sm font-medium space-y-2"><span>{t(newGoal?'board.goalTask':'loops.what')}</span><textarea autoFocus={!workspace} className={`${field} min-h-28 resize-y`} maxLength={20000} required value={value.prompt} placeholder={t('loops.taskHint')} onChange={e => set('prompt',e.target.value)} /></label>}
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
          <button type="submit" className={button} value="paused" disabled={busy || !entries.length}>{t('board.savePaused')}</button>
          <button type="submit" className={primary} value="enable" disabled={busy || !entries.length || !!preview?.error || entries.find(a=>a.id===value.target)?.offline}>{t('board.enable')}</button>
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
            {loopParticipants(row)!=null ? t('ia.loop.agentCount',{n:loopParticipants(row)}) : t('loops.noRuns')} · {summary}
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
          (row.trigger.kind==='event'||row.trigger.webhook) && {key:'api', label:t('loops.eventSetup'), onClick:()=>onToggle('api')},
          !row.archived && {key:'edit', label:t('gateway.common.edit'), disabled:busy, onClick:onEdit},
        ]}/>
      </div>
      <div className="hidden sm:flex gap-1.5 shrink-0">
        {(row.trigger.kind==='event'||row.trigger.webhook) && <button type="button" title={t('loops.eventSetup')}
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

export default function Loops({ embedded = false, routePath, routeParams, onClose } = {}) {
  const detailId = routeParams?.loopId ? decodeURIComponent(routeParams.loopId) : '';
  const detailOnly = !!detailId;
  // KeepAlive 传入稳定路径，避免缓存页跟着当前 URL 漂移
  const path = routePath || (embedded ? '/gateway' : '/loops');
  const { t } = useLang(), location = useLocation(), navigate = useNavigate();
  const [backTo,setBackTo] = useState('/home'), [backLabel,setBackLabel] = useState('');
  const [boardRow,setBoardRow] = useState(null), [deskTab,setDeskTab] = useState('define');
  // 定义页两种预览：表单看字段，源码看 LOOP.md 和配套文件
  const [defineView,setDefineView] = useState('form'), [packInfo,setPackInfo] = useState(null);
  // 定义页编辑草稿；有值时名称、运行方式、触发方式可改
  const [defineDraft,setDefineDraft] = useState(null);
  const [rows,setRows] = useState([]), [targets,setTargets] = useState({ agents: [],routes: [] });
  const [sourceError,setSourceError] = useState('');
  const [loaded,setLoaded] = useState(false), [error,setError] = useState(''), [busy,setBusy] = useState(false);
  const [filter,setFilter] = useState('all'), [query,setQuery] = useState(''), [selected,setSelected] = useState(null), [detail,setDetail] = useState(null);
  const [form,setForm] = useState(null), [formError,setFormError] = useState(''), [feedback,setFeedback] = useState(''), [notice,setNotice] = useState('');
  // 详情页编辑草稿；有值时本页切到可改字段，不弹窗
  const [draft,setDraft] = useState(null);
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
  const loadBoard = async () => {
    try {
      const board = await loopApi('board');
      const scene = (board.scenes || []).find(item => (item.loops || []).some(loop => loop.id === detailId));
      const loop = scene?.loops.find(item => item.id === detailId) || null;
      setBoardRow(loop);
      if (!scene) {
        // 归档后看板不再带这条 Loop，用列表行展示 Goal/Eval，并用组 id 回到原组
        const listed = await loopApi('list');
        const row = (listed.loops || []).find(item => item.id === detailId) || null;
        setBoardRow(row);
        const groupId = row?.sceneId || DEFAULT_SCENE;
        const group = (board.scenes || []).find(item => item.id === groupId);
        setBackTo('/groups/' + encodeURIComponent(groupId));
        setBackLabel(group?.version ? group.name : t('board.default'));
        return;
      }
      const groupId = scene.version ? scene.id : DEFAULT_SCENE;
      setBackTo('/groups/' + encodeURIComponent(groupId));
      setBackLabel(scene.version ? scene.name : t('board.default'));
    } catch {
      setBackTo('/home'); setBackLabel(t('board.home'));
    }
  };
  const load = async () => {
    try {
      const result = await loopApi('list');
      // 列表行带上近 24 小时参与智能体数，避免把调度目标当成唯一执行者
      let loops = result.loops;
      if (workspaceEnabled) {
        try {
          const board = await loopApi('board');
          const byId = new Map((board.scenes || []).flatMap(scene => scene.loops || []).map(loop => [loop.id, loop]));
          loops = loops.map(row => {
            const extra = byId.get(row.id);
            return extra ? { ...row, accounting: extra.accounting, day: extra.day, objective: extra.objective } : row;
          });
        } catch { /* 看板失败时仍展示例程列表 */ }
      }
      setRows(loops); setError(''); setLoaded(true);
      window.dispatchEvent(new CustomEvent('tb:loops-count', { detail: (result.loops || []).filter(r => !r.archived).length }));
      const id = selectedRef.current;
      if (id) { const rev = ++request.current; const next = await loopApi('get',{id}); if (id === selectedRef.current && rev === request.current) updateDetail(next); }
      if (detailOnly) await loadBoard();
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
  useEffect(() => {
    setDefineView('form');
    setDefineDraft(null);
    setPackInfo(null);
    if (!detail?.id) return;
    let ignore = false;
    loopApi('packageFiles', { id: detail.id }).then(info => { if (!ignore) setPackInfo(info); }).catch(() => { if (!ignore) setPackInfo({ files: [], markdown: '' }); });
    return () => { ignore = true; };
  },[detail?.id, detail?.updated_at]);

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
    if (!detailOnly) return;
    setSelected(detailId); setMode('detail'); setForm(null); setDraft(null); setViewRun(null);
  },[detailOnly,detailId]);
  useEffect(() => {
    if (!detailOnly) return;
    setDeskTab('define'); setBoardRow(null);
    loadBoard();
  },[detailOnly,detailId,t]);
  useEffect(() => {
    if (detailOnly || location.pathname !== path) return;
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
  // 桌面试跑：先启动这一次执行，再到游乐场看过程。App 没有游乐场，仍在本页跑。
  const openProgramDraft = () => navigate(backTo,{state:{programDraft:{
    id:detail.id,name:detail.name,target:detail.target,prompt:detail.prompt,trigger:detail.trigger,
    skills:detail.skills,goal:goalText(boardRow?.objective),eval:evalText(boardRow?.objective),
  }}});
  const trialInPlayground = async () => {
    if (detail?.target==='run.py') return openProgramDraft();
    if (isNativeApp()) return act('run');
    if (busy || !detail) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const run = await loopApi('run',{id:detail.id});
      navigate('/debug',{state:{loopTrial:{
        id:detail.id, name:detail.name, agentId:detail.target,
        runId:run.id, taskId:run.task_id||'', build:false,
        workingDir:detail.working_dir||'',
      }}});
    } catch(e) { setError(e.message); }
    finally { setBusy(false); }
  };
  const act = async (action,data={}) => {
    if(busy) return;
    if (action==='retry' && !window.confirm(t('loops.retryConfirm'))) return;
    if (action==='pause' && data.enabled && !window.confirm(t('loops.resumeConfirm'))) return;
    if (action==='archive' && data.archived && !window.confirm(t('board.retireConfirm',{name:detail?.name || ''}))) return;
    if (action==='remove' && !window.confirm(t('loops.deleteConfirm'))) return;
    setBusy(true);setError('');setNotice('');
    try {await loopApi(action,{id:selected,...data});
      if (action==='retry'||action==='run') { setViewRun(null); setFilter('all'); setMode('detail'); }
      // 详情页归档后留在本页，方便马上恢复或删除
      if (action==='archive') {
        if (detailOnly) setNotice(t(data.archived ? 'board.archived' : 'loops.restore'));
        else { setSelected(null); setFilter(data.archived?'archived':'all'); }
      }
      if (action==='remove') { selectedRef.current = null; setSelected(null); setDetail(null); if (detailOnly) { if (onClose) onClose(); else navigate(backTo); } }
      await load();}
    catch(e){setError(e.message);}finally{setBusy(false);}
  };
  const save = async (value,trial) => {
    setBusy(true);setFormError('');setNotice('');
    try {
      const payload = { ...value };
      delete payload._scope;
      const result=await loopApi('save',payload);
      // 详情编辑会改 Goal/Eval，保存后单独写入目标版本
      if (workspaceEnabled && value.id && value.objective) {
        const goal = goalText(value.objective).trim();
        const ev = evalText(value.objective).trim();
        if (goal && ev) await loopApi('objectiveSave',{id:result.id,version:value.objective.version||0,business:goal,technical:ev,eval:ev});
      }
      fromAgent.current=false;reveal.current=result.id;setForm(null);setDraft(null);setMode('detail');setSelected(result.id);updateDetail(result);
      setFilter('all');setQuery('');
      if (workspaceEnabled && !embedded && !detailOnly) navigate('/loops/' + encodeURIComponent(result.id));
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
  const beginEdit = () => {
    if (!detail) return;
    if (detail.target==='run.py'||packInfo?.files?.includes('run.py')) return openProgramDraft();
    const next = editLoop(detail, boardRow?.objective);
    // 记下打开时的执行范围，保存时才能提示是否保留历史
    setDraft({ ...next, _scope: { target: detail.target, working_dir: detail.working_dir || '', agentId: detail.trigger?.agentId, loopId: detail.trigger?.loopId } });
    setDeskTab('define'); setDefineView('form'); setFormError('');
  };
  const targetEntry = detail && targets.agents.find(a=>a.id===detail.target);
  const latest = detail?.lastRun;
  const retryable = run => run && !detail.archived && !active(latest) &&
    ['failed','cancelled'].includes(run.status) && run.history_epoch===detail.history_epoch;
  const panel = selected && (
    <section className="min-w-0 mt-2">
        {!detail || detail.id!==selected?<p className="text-sm text-zinc-500">{t('common.loading')}</p>:<div className="space-y-4">
          {mode==='detail' && <>
          <div className={`${card} p-4`}><div className="flex flex-wrap items-start justify-between gap-3"><h2 className="text-sm font-semibold break-words">{detail.name}</h2><button className={button} disabled={detail.archived||active(detail.lastRun)} onClick={()=>{setForm(editLoop(detail, boardRow?.objective));setFormError('');}}>{t('loops.edit')}</button></div>
            <p className="text-sm text-zinc-500 mt-2 break-words"><TriggerText rows={rows} targets={targets} trigger={detail.trigger} t={t}/>{loopParticipants(boardRow)!=null ? ' · '+t('ia.loop.agentCount',{n:loopParticipants(boardRow)}) : ''}</p>
            <p className="whitespace-pre-wrap break-words text-sm leading-relaxed mt-4">{detail.prompt}</p>
            <p className="text-xs text-zinc-500 mt-4">{t(['taskCompleted','taskFailed','loopCompleted','loopApproved','event'].includes(detail.trigger.kind)?'loops.eventHost':'loops.hostNote',{host:detail.host})}</p><p className="text-xs text-zinc-400 mt-1">{t('loops.timezone',{zone:detail.timezone})}{detail.next_run?` · ${t('loops.next')} ${date(detail.next_run)}`:''}{detail.working_dir?` · ${detail.working_dir}`:''}</p>
            {latest && <div role="status" className="mt-3 p-3 rounded-xl bg-zinc-50 dark:bg-zinc-800 text-xs space-y-2">
              <b>{t('loops.latest')} · {runLabel(latest,t)}</b>
              <p className="whitespace-pre-wrap break-words line-clamp-4">{latest.error || latest.summary}</p>
              <button className={ROW_BUTTON_CLASS} onClick={()=>{setMode('history');setViewRun(latest.id);}}>{t('loops.history')}</button>
              {retryable(latest) && <button className={ROW_BUTTON_CLASS+' ml-2'} disabled={busy} onClick={()=>act('retry',{runId:latest.id})}>{t('loops.retry')}</button>}
            </div>}
            {peerOffline(targetEntry) && <button type="button" className="text-sm text-amber-600 underline"
              onClick={() => navigate('/account',{state:{focus:'devices',deviceId:targetEntry.deviceId}})}>
              {t('mesh.statusOffline')} · {t('runtime.chain')} ›
            </button>}
            <div className="flex flex-wrap gap-2 mt-4">{detail.trigger.kind==='loopApproved' ? <span className="text-xs">{t('board.waitForReview')}</span> : <button className={primary} disabled={busy||detail.archived||active(detail.lastRun)} onClick={()=>act('run')}>{t('loops.run')}</button>}<button className={button} disabled={busy||detail.archived} onClick={()=>act('pause',{enabled:!detail.enabled})}>{t(detail.enabled?'loops.pause':'loops.resume')}</button>{active(detail.lastRun)&&<button className={button} disabled={busy||!detail.lastRun.task_id||!!detail.lastRun.stop_kind} onClick={()=>act('cancel')}>{t('loops.stop')}</button>}<button className={button} disabled={busy} onClick={()=>act('archive',{archived:!detail.archived})}>{t(detail.archived?'loops.restore':'loops.archive')}</button>{detail.archived&&<button className={button} disabled={busy||active(detail.lastRun)} onClick={()=>act('remove')}>{t('loops.delete')}</button>}{(detail.trigger.kind==='event'||detail.trigger.webhook)&&<button className={button} onClick={()=>setMode('api')}>{t('loops.eventSetup')}</button>}</div>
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
  const mdText = packInfo?.markdown || (detail ? loopMarkdown(detail, boardRow, t) : '');
  const agents = loopAgents(boardRow);
  const entryName = detail ? agentName(detail.target) : '';
  // 打开包浏览器时重新读当前路径，保证看到的是磁盘上的最新包
  const openPack = () => {
    setDefineView('source');
    if (!detail?.id) return;
    loopApi('packageFiles', { id: detail.id }).then(setPackInfo).catch(() => setPackInfo({ files: [], markdown: '' }));
  };
  // 下载当前路径上的最新 Loop 包，不带界面里可能过期的稿
  const downloadPack = async () => {
    if (!detail) return;
    setBusy(true); setError('');
    try {
      const res = await loopApi('exportPackage', { id: detail.id, title: t('ia.loop.downloadPack') });
      if (res?.canceled) return;
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  };
  // 发布：未启用时打开触发
  const publishLoop = () => {
    if (!detail || detail.archived || detail.enabled) return;
    if (!window.confirm(t('ia.loop.publishConfirm'))) return;
    act('pause', { enabled: true });
  };
  // 下线：停掉触发，之后才能删除
  const offlineLoop = () => {
    if (!detail?.enabled) return;
    if (!window.confirm(t('ia.loop.offlineConfirm'))) return;
    act('pause', { enabled: false });
  };
  const startDefineEdit = () => {
    if (!detail || detail.archived) return;
    setDefineDraft({
      name: detail.name || '',
      target: detail.target || '',
      trigger: { ...(detail.trigger || { kind: 'manual' }) },
    });
  };
  // 保存定义后刷新详情和包目录，LOOP.md 由后端同步
  const saveDefine = async () => {
    if (!detail || !defineDraft || busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await loopApi('save', {
        id: detail.id,
        name: defineDraft.name,
        target: defineDraft.target,
        trigger: defineDraft.trigger,
        prompt: detail.prompt,
        skills: detail.skills,
        working_dir: detail.working_dir,
        enabled: detail.enabled,
        history_epoch: detail.history_epoch,
      });
      updateDetail(result);
      setDefineDraft(null);
      const info = await loopApi('packageFiles', { id: result.id }).catch(() => ({ files: [], markdown: '' }));
      setPackInfo(info);
      await load();
      // 改名后立刻刷新工作台卡片，避免还显示旧名称
      window.dispatchEvent(new Event('tb:loops-changed'));
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  };
  const desk = selected && (
    <section className="min-w-0">
      {!detail || detail.id!==selected ? <p className="text-sm text-zinc-500">{t('common.loading')}</p> : <div className="space-y-4">
        <div className="lp-tabs flex flex-wrap items-center gap-2">
          <div className="lp-nav">
            {[
              ['define','ia.loop.define'],
              ['runtime','ia.loop.runtime'],
              // 事件型例程才有对外 Webhook，API 单独成页
              ...((detail.trigger.kind==='event'||detail.trigger.webhook) ? [['api','ia.loop.api']] : []),
            ].map(([key,label]) => (
              <button key={key} type="button" aria-pressed={deskTab===key}
                className="px-3"
                onClick={()=>{
                  setDeskTab(key);
                  // 包浏览器里再点 Loop 定义，回到元信息页
                  if (key==='define') setDefineView('form');
                }}>{t(label)}</button>
            ))}
          </div>
        </div>
        {deskTab==='define' && <>
          {detail.archived && <p role="status" className="text-sm text-amber-700 dark:text-amber-200">{t('ia.loop.archivedHint')}</p>}
          {defineView==='form' ? <div className={`${card} p-4 space-y-3`}>
            {/* 定义页可改名称、运行方式和触发方式，Goal / 过程 / Eval 仍在 Loop 包里 */}
            <dl className="space-y-2 text-sm">
              <div className="flex gap-3 min-w-0 items-center">
                <dt className="w-20 shrink-0 text-zinc-500">{t('loops.name')}</dt>
                <dd className="min-w-0 flex-1">{defineDraft
                  ? <input className={field} maxLength={50} value={defineDraft.name} onChange={e=>setDefineDraft(prev=>({...prev,name:e.target.value}))}/>
                  : <span className="break-words">{detail.name}</span>}</dd>
              </div>
              <div className="flex gap-3 min-w-0 items-center">
                <dt className="w-20 shrink-0 text-zinc-500">{t('ia.loop.runMode')}</dt>
                <dd className="min-w-0 flex-1">{defineDraft
                  ? <select className={field} value={defineDraft.target} onChange={e=>setDefineDraft(prev=>({...prev,target:e.target.value}))}>
                      {workspaceEnabled && <optgroup label={t('program.group')}><option value="run.py">{t('program.python')}</option></optgroup>}
                      {defineDraft.target && defineDraft.target!=='run.py' && ![...(targets.agents||[]),...(targets.routes||[])].some(a=>a.id===defineDraft.target) && <option value={defineDraft.target}>{defineDraft.target}</option>}
                      <optgroup label={t('loops.agents')}>{(targets.agents||[]).map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</optgroup>
                      <optgroup label={t('loops.routes')}>{(targets.routes||[]).map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</optgroup>
                    </select>
                  : <span className="break-words">{detail.target==='run.py' ? t('program.python') : (entryName || detail.target || '—')}</span>}</dd>
              </div>
              {/* 选了 run.py 但包里没有脚本时，只提示，不跳到建设页 */}
              {(defineDraft?.target || detail.target)==='run.py' && !(packInfo?.files || []).includes('run.py') &&
                <p role="status" className="text-xs text-amber-700 dark:text-amber-200">{t('program.absent')}</p>}
              <div className="flex gap-3 min-w-0 items-start">
                <dt className="w-20 shrink-0 text-zinc-500 pt-2">{t('ia.create.trigger')}</dt>
                <dd className="min-w-0 flex-1">{defineDraft ? <div className="space-y-2">
                  <select className={field} value={defineDraft.trigger.kind} onChange={e=>setDefineDraft(prev=>({...prev,trigger:{
                    ...blank.trigger, ...prev.trigger, kind: e.target.value,
                    minutes: prev.trigger.minutes || blank.trigger.minutes,
                    time: prev.trigger.time || blank.trigger.time,
                    day: prev.trigger.day ?? blank.trigger.day,
                    expr: prev.trigger.expr || blank.trigger.expr,
                  }}))}>
                    {['interval','daily','weekly','cron','event','taskCompleted','taskFailed','loopCompleted','loopFailed','manual']
                      .concat(defineDraft.trigger.kind==='loopApproved' ? ['loopApproved'] : [])
                      .map(kind => <option key={kind} value={kind}>{t('loops.'+kind)}</option>)}
                  </select>
                  {defineDraft.trigger.kind==='interval' && <label className="flex items-center gap-2">{t('loops.every')}
                    <input className={`${field} !w-28`} type="number" min="1" max="525600" value={defineDraft.trigger.minutes || ''}
                      onChange={e=>setDefineDraft(prev=>({...prev,trigger:{...prev.trigger,minutes:e.target.value}}))}/>{t('loops.minutes')}</label>}
                  {defineDraft.trigger.kind==='cron' && <input className={`${field} font-mono`} maxLength={200} placeholder="0 9 * * 1-5"
                    value={defineDraft.trigger.expr || ''} onChange={e=>setDefineDraft(prev=>({...prev,trigger:{...prev.trigger,expr:e.target.value}}))}/>}
                  {defineDraft.trigger.kind==='weekly' && <select className={field} value={defineDraft.trigger.day}
                    onChange={e=>setDefineDraft(prev=>({...prev,trigger:{...prev.trigger,day:Number(e.target.value)}}))}>
                    {[1,2,3,4,5,6,0].map(day=><option key={day} value={day}>{t('loops.day'+day)}</option>)}
                  </select>}
                  {['daily','weekly'].includes(defineDraft.trigger.kind) && <input className={field} type="time" value={defineDraft.trigger.time || ''}
                    onChange={e=>setDefineDraft(prev=>({...prev,trigger:{...prev.trigger,time:e.target.value}}))}/>}
                  {(defineDraft.trigger.kind==='taskCompleted'||defineDraft.trigger.kind==='taskFailed') && <select className={field} value={defineDraft.trigger.agentId || ''}
                    onChange={e=>setDefineDraft(prev=>({...prev,trigger:{...prev.trigger,agentId:e.target.value}}))}>
                    <option value="">{t('loops.selectSource')}</option>
                    <option value="*">{t('loops.anyAgent')}</option>
                    {(targets.agents||[]).map(a=><option key={a.id} value={a.id}>{a.name}</option>)}
                  </select>}
                  {(defineDraft.trigger.kind==='loopCompleted'||defineDraft.trigger.kind==='loopFailed'||defineDraft.trigger.kind==='loopApproved') && <select className={field} value={defineDraft.trigger.loopId || ''}
                    onChange={e=>setDefineDraft(prev=>({...prev,trigger:{...prev.trigger,loopId:e.target.value}}))}>
                    <option value="">{t('loops.selectSource')}</option>
                    {rows.filter(row=>!row.archived && row.id!==detail.id).map(row=><option key={row.id} value={row.id}>{row.name}</option>)}
                  </select>}
                </div> : <span className="break-words"><TriggerText rows={rows} targets={targets} trigger={detail.trigger} t={t}/></span>}</dd>
              </div>
              <div className="flex gap-3 min-w-0">
                <dt className="w-20 shrink-0 text-zinc-500">{t('ia.loop.col.status')}</dt>
                <dd className="min-w-0 break-words">{t(detail.archived ? 'loops.archived' : detail.enabled ? 'loops.enabled' : 'loops.paused')}</dd>
              </div>
              {detail.working_dir && <div className="flex gap-3 min-w-0">
                <dt className="w-20 shrink-0 text-zinc-500">{t('loops.directory')}</dt>
                <dd className="min-w-0 break-all">{detail.working_dir}</dd>
              </div>}
              <div className="flex gap-3 min-w-0 items-center">
                <dt className="w-20 shrink-0 text-zinc-500">{t('ia.loop.packDir')}</dt>
                <dd className="min-w-0 flex-1 flex items-center gap-2">
                  <span className="min-w-0 flex-1 break-all">{packInfo?.dir || '—'}</span>
                  {/* 查看打开包浏览器，下载导出完整 Loop 包 */}
                  <button type="button" className={button} onClick={openPack}>{t('ia.loop.view')}</button>
                  <button type="button" className={button} disabled={busy || !detail} onClick={downloadPack}>{t('ia.loop.download')}</button>
                </dd>
              </div>
            </dl>
            <p className="text-xs text-zinc-500">{t('ia.loop.packHint')}</p>
          </div> : <div className="space-y-3">
            {/* 技能文件在包浏览器的 skills 目录里看，不再单独铺一块技能列表 */}
            <LoopPackage key={detail.id} id={detail.id} name={detail.name} markdown={mdText} files={packInfo?.files} t={t}/>
          </div>}
          <div className="flex flex-wrap justify-end gap-2">
            {defineDraft ? <>
              <button className={button} disabled={busy} onClick={()=>setDefineDraft(null)}>{t('loops.cancel')}</button>
              <button className={primary} disabled={busy || !defineDraft.name.trim() || !defineDraft.target} onClick={saveDefine}>{t(busy ? 'loops.working' : 'loops.save')}</button>
            </> : <>
            {detail.archived && <button className={button} disabled={busy} onClick={()=>act('archive',{archived:false})}>{t('loops.restore')}</button>}
            {!detail.archived && defineView==='form' && <button className={button} disabled={busy||active(detail.lastRun)} onClick={startDefineEdit}>{t('loops.edit')}</button>}
            {detail.trigger.kind!=='loopApproved' && !detail.archived && <button className={button} disabled={busy||active(detail.lastRun)} onClick={trialInPlayground}>{t('ia.create.trial')}</button>}
            {/* 未发布才能删；已发布先下线 */}
            {!detail.enabled && <button className={button} disabled={busy||active(detail.lastRun)} onClick={()=>act('remove')}>{t('loops.delete')}</button>}
            {detail.enabled
              ? <button className={primary} disabled={busy||active(detail.lastRun)} onClick={offlineLoop}>{t('ia.loop.offline')}</button>
              : !detail.archived && <button className={primary} disabled={busy||active(detail.lastRun)} onClick={publishLoop}>{t('ia.loop.publish')}</button>}
            </>}
          </div>
        </>}
        {deskTab==='runtime' && <>
          {/* 运行概况只保留历史和下次建议 */}
          <section className={`${card} min-w-0 p-3 sm:p-4`}>
            <h3 className="text-sm font-semibold mb-3">{t('ia.loop.runHistory')}</h3>
            {!allRuns.length ? <p className="text-sm text-zinc-500">{t('loops.noRuns')}</p> : (
              <div key={detail.id} data-run-list className="max-h-80 overflow-y-auto pr-1">
                <ul className="space-y-1.5">
                  {allRuns.map(run => (
                    <RunRow key={run.id} run={run} t={t} open={viewRun===run.id}
                      onToggle={()=>setViewRun(prev=>prev===run.id ? null : run.id)}>
                      <h4 className="text-sm font-medium mb-2">{t('loops.result')}</h4>
                      {run.collaboration && <p className="text-xs text-zinc-500 mb-2">{t('board.collaboration')} · {t('board.'+run.collaboration)}</p>}
                      {run.source_id && <p className="text-xs text-zinc-500 mb-2 break-all">{t('loops.'+run.source_kind)} · {run.source_id}</p>}
                      {!!run.sent_feedback && <p className="text-xs text-zinc-500 mb-2">{t('loops.sentFeedback')}</p>}
                      {run.retry_of && <p className="text-xs text-zinc-500 mb-2">{t('loops.retried')}</p>}
                      {retryable(run) && <button className={button+' mb-2'} disabled={busy} onClick={()=>act('retry',{runId:run.id})}>{t('loops.retry')}</button>}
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
          <div className={`${card} p-4`}>
            <h3 className="font-semibold mb-2">{t('ia.loop.nextAdvice')}</h3>
            <textarea className={`${field} min-h-24`} aria-label={t('ia.loop.nextAdvice')} maxLength={6000}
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
        {deskTab==='api' && (detail.trigger.kind==='event'||detail.trigger.webhook) && <WebhookPanel key={detail.id} row={detail} t={t}/>}
      </div>}
    </section>
  );
  // 抽屉里关掉详情；独立页仍返回所属例程组
  if (detailOnly) return <div className="lp-detail h-full overflow-y-auto text-zinc-900 dark:text-zinc-100">
    <div className="lp-page w-full px-4 py-4">
      <header className="flex flex-wrap items-center justify-between gap-2 mb-4">
        <h1 className="tb-page-title text-xl font-semibold tracking-tight text-zinc-900 dark:text-zinc-50">{detail?.name || t('loops.title')}</h1>
        {onClose
          ? <button type="button" className={button} onClick={onClose}>{t('loops.close')}</button>
          : <button type="button" className={button} onClick={()=>navigate(backTo)}>‹ {backLabel || t('board.home')}</button>}
      </header>
      {(error || sourceError) && <div role="alert" className="mb-4 p-3 rounded-xl bg-amber-50 dark:bg-amber-950 text-amber-800 dark:text-amber-200 text-sm flex flex-wrap gap-2 items-center"><span className="flex-1 break-words">{error || sourceError}</span><button className={button} onClick={()=>{load();loadTargets();}}>{t('loops.refresh')}</button></div>}
      {notice && <p role="status" className="text-sm text-blue-600 mb-3">{notice}</p>}
      {loaded && !rows.some(r=>r.id===detailId) && !detail ? <p>{t('runtime.missing')}</p> : desk}
    </div>
  </div>;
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
            onEdit={()=>{setForm(editLoop(row));setFormError('');}} />
          {selected===row.id && (mode==='api' && (row.trigger.kind==='event'||row.trigger.webhook)
            ? <WebhookPanel key={row.id} row={row} t={t}/> : panel)}
        </div>
      ))}
    </div>
    {form && (location.pathname === path || path === '/loops') && createPortal(<LoopForm rows={rows} key={form.id||'new'} initial={form} targets={targets} busy={busy} error={formError} onSave={save} onClose={()=>{ if (returnTab && fromAgent.current) goBack(); else setForm(null); }} t={t}/>, document.body)}
  </div>;
}
