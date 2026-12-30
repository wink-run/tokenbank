import { AgentRelay } from './ProMembership';
// 网关页「智能体」「路由」两个标签里新加的部分：专业智能体、外部智能体、智能体路由，以及智能体接口的钥匙。
// 宽屏一行一条（像表格），窄屏每条一张卡片，按钮至少 44px 高。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router-dom';
import { AssetMoreMenu } from './ResourceAssetCard';
import ResultDraft from './ResultDraft';
import { agentExamples, callModes } from '../lib/agent-examples';
import { parseAssistantEditorContent } from '../lib/assistant-nl-create';
import { useLang } from '../store/lang';
import { getConfig, getLocalConfig, getApps, getGateway } from '../api/adapter';
import { loopApi } from '../api/loops';
import { loopHref } from '../lib/loop-board.mjs';
import { resolveBrandIcon } from '../lib/brandIcons';
import { buildInvokeText, copyText } from '../lib/resource-enable';
import { useMeshDevices, devicesHaving, remoteOnly } from '../api/meshDevices';
import { activeByAgent } from '../lib/service-runtime.mjs';
import DeviceChips from './DeviceChips';
import { getAgentStatus } from '../api/agentControl';
import { resolveLocalGatewayBase } from '../api/gatewayModels';
import { backendLocation } from '../platform/native';
import { listCommunityAgents, listPublicCommunityAgents } from '../api/client';
import { useDisplayPolling } from '../hooks/usePageActivity';

const agentApi = () => window.electronAPI?.agent || {};

// 样式和「通用智能体」的应用表一致：表格卡片 tb-table-shell、表头 tb-table-head、行 tb-table-row、小边框按钮
const BTN = 'max-md:min-h-[40px] text-xs px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-500 dark:text-zinc-400 hover:border-blue-400 hover:text-blue-500 transition-colors disabled:opacity-40';
const BTN_PRIMARY = 'max-md:min-h-[40px] text-xs px-2 py-1.5 rounded-lg border border-blue-500 bg-blue-500 hover:bg-blue-600 dark:bg-[#3f6699] dark:border-[#3f6699] text-white font-medium transition-colors disabled:opacity-40';
const BTN_DANGER = 'max-md:min-h-[40px] text-xs px-2 py-1.5 rounded-lg border border-red-200 dark:border-red-900/60 text-red-500 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors';
// 工具栏主按钮：同「新建应用」
const BTN_MAIN = 'max-md:min-h-[40px] text-xs px-3 py-1.5 rounded-xl bg-blue-500 hover:bg-blue-600 dark:bg-[#3f6699] dark:hover:bg-[#4a73a8] active:bg-blue-700 text-white transition-colors font-medium shadow-sm shadow-blue-500/20';
const SHELL = 'tb-table-shell rounded-xl overflow-hidden';
// 一行：窄屏上下排，宽屏按列排
const ROW = 'tb-table-row flex flex-col gap-1.5 px-3 py-3 md:grid md:items-center md:gap-x-2 md:px-2.5';
const HEAD = 'tb-table-head hidden md:grid md:items-center md:gap-x-2 px-2.5 py-2.5';
// 专业 / 外部同一套列：智能体 | 状态 | 今天 | 各自一列 | 操作。切换时表头不跳动
const AGENT_GRID = 'md:grid-cols-[minmax(0,1.4fr)_5rem_minmax(5rem,1fr)_7rem_11rem]';
// 我有多台设备时，「状态」后面多一列「所在设备」
const AGENT_GRID_DEV = 'md:grid-cols-[minmax(0,1.4fr)_4rem_minmax(4rem,.8fr)_minmax(4rem,.8fr)_8rem_11rem]';

// 和网关页应用列表同一套：一行应用对应到它能跑的命令行智能体，用来和别的设备对齐
const HARNESS_IDS = new Set(['claude-code', 'codex', 'cursor', 'kimi-code', 'pi']);
function harnessIdOf(app) {
  for (const raw of [app?.activity_agent_id, app?.trace_agent_id, app?.agent_id, app?.preset_id, app?.id]) {
    const id = String(raw || '').trim();
    if (!id) continue;
    if (HARNESS_IDS.has(id)) return id;
    const head = id.split(/[:@]/)[0];
    if (HARNESS_IDS.has(head)) return head;
  }
  return '';
}

/** 智能体路由条数。改完路由会发 tb:agent-routes-changed，标题跟着变。 */
export function useAgentRouteCount() {
  const [n, setN] = useState(0);
  useEffect(() => {
    let alive = true;
    const apply = (count) => { if (alive && Number.isFinite(count)) setN(count); };
    const pull = () => Promise.resolve(agentApi().routesList?.()).then(r => {
      if (r?.success) apply((r.routes || []).length);
    }).catch(() => {});
    pull();
    const on = (e) => apply(e.detail);
    window.addEventListener('tb:agent-routes-changed', on);
    return () => { alive = false; window.removeEventListener('tb:agent-routes-changed', on); };
  }, []);
  return n;
}

/** 本机的「所在设备」标签（外部智能体接在本机网关上） */
function useDeviceColumn() {
  const mesh = useMeshDevices();
  const showDev = mesh.enabled && mesh.devices.length > 1;
  return { mesh, showDev, GRID: showDev ? AGENT_GRID_DEV : AGENT_GRID };
}
const NAME = 'text-xs font-medium tracking-tight text-zinc-800 dark:text-zinc-100 truncate';
const META = 'tb-table-cell-meta';

/** 工具栏：主按钮 + 一句说明，同「通用智能体」的「新建应用」那一行 */
function Toolbar({ main, hint, right }) {
  return (
    <div className="flex items-center gap-2 mb-3 flex-wrap">
      {main}
      {hint ? <span className="text-xs text-zinc-400 dark:text-zinc-500">{hint}</span> : null}
      {right ? <span className="ml-auto">{right}</span> : null}
    </div>
  );
}

const AVATAR_TONES = ['bg-violet-500', 'bg-sky-500', 'bg-emerald-500', 'bg-amber-500', 'bg-rose-500', 'bg-indigo-500', 'bg-teal-500'];
/** 名字前的首字头像：和通用智能体每行的应用图标同一位置、同一大小 */
function Avatar({ name }) {
  const s = String(name || '?').trim() || '?';
  let h = 0;
  for (const ch of s) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return (
    <span className={`w-[18px] h-[18px] shrink-0 rounded-full ${AVATAR_TONES[h % AVATAR_TONES.length]} text-white text-[10px] font-semibold leading-none flex items-center justify-center`} aria-hidden>
      {[...s][0].toUpperCase()}
    </span>
  );
}

/** 状态：圆点 + 中粗字，和通用智能体的「已纳管」一样 */
const STATUS_TONE = {
  ok: ['bg-emerald-500', 'text-emerald-700 dark:text-emerald-400'],
  bad: ['bg-red-500', 'text-red-700 dark:text-red-300'],
  warn: ['bg-amber-500', 'text-amber-800 dark:text-amber-300'],
  off: ['bg-zinc-300 dark:bg-zinc-600', 'text-zinc-500 dark:text-zinc-400'],
};
function Status({ tone = 'off', children }) {
  const [dot, text] = STATUS_TONE[tone] || STATUS_TONE.off;
  return (
    <span className="flex items-center gap-1.5 min-w-0">
      <span className={`w-2 h-2 rounded-full shrink-0 ${dot}`} aria-hidden />
      <span className={`text-xs font-medium truncate ${text}`}>{children}</span>
    </span>
  );
}

/** 名字列：头像 + 名字 + 一行小字 */
function NameCell({ name, meta, children }) {
  return (
    <span className="min-w-0 flex items-start gap-2.5">
      <span className="mt-px"><Avatar name={name} /></span>
      <span className="min-w-0 flex-1">
        <span className={`block ${NAME}`} title={name}>{name}</span>
        {meta ? <span className={`block ${META}`}>{meta}</span> : null}
        {children}
      </span>
    </span>
  );
}

const BTN_SIDE = 'flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-lg border transition-colors bg-zinc-100 dark:bg-zinc-800 border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-700';

function Code({ children }) {
  return <code className="inline-block max-w-full overflow-x-auto whitespace-nowrap align-middle font-mono text-[11px] px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">{children}</code>;
}

function CopyText({ text, t, small = false }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className={small ? 'text-xs px-2 py-0.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-500 dark:text-zinc-400 hover:border-blue-400 hover:text-blue-500 transition-colors' : BTN} onClick={() => {
      navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1200); }).catch(() => {});
    }}>{done ? t('gw2.copied') : t('gw2.copy')}</button>
  );
}

function GroupHead({ title, hint, badge, badgeTone = 'red', right }) {
  const tone = badgeTone === 'amber'
    ? 'bg-amber-50 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300'
    : 'bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-300';
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-1 pt-2">
      <h3 className="m-0 text-sm font-semibold text-zinc-800 dark:text-zinc-100">{title}</h3>
      {badge ? <span className={`text-[11px] font-semibold px-2 py-0.5 rounded-full ${tone}`}>{badge}</span> : null}
      {hint ? <span className="text-xs text-zinc-500 dark:text-zinc-400 basis-full md:basis-auto">{hint}</span> : null}
      {right ? <span className="md:ml-auto flex gap-2 w-full md:w-auto [&>*]:flex-1 md:[&>*]:flex-none">{right}</span> : null}
    </div>
  );
}

/** 智能体接口的本机钥匙：外部系统调用 /v1/agent 时用 */
export function AgentApiKey({ inline = false, bare = false } = {}) {
  const { t } = useLang();
  const [key, setKey] = useState('');
  const [show, setShow] = useState(false);
  useEffect(() => {
    Promise.resolve(getLocalConfig().get()).then(c => setKey(String(c?.agent_api_key || ''))).catch(() => {});
  }, []);
  if (!key) return null;
  return (
    <div className={`${inline ? '' : 'mt-1.5 '}flex items-center gap-2 min-w-0 text-xs text-zinc-500 dark:text-zinc-400`}>
      {!bare && <span className="shrink-0">{t('gw2.agentKey')}</span>}
      <Code>{show ? key : `${key.slice(0, 12)}••••••••`}</Code>
      <button type="button" className="shrink-0 min-h-[32px] px-1.5 text-blue-600 dark:text-blue-400 hover:underline" onClick={() => setShow(v => !v)}>
        {show ? t('gw2.hide') : t('gw2.show')}
      </button>
      <CopyText text={key} t={t} small={bare} />
    </div>
  );
}

function useAgentData(refreshKey) {
  const [agents, setAgents] = useState([]);
  const [blocked, setBlocked] = useState({});
  const [stats, setStats] = useState({});
  const [activity, setActivity] = useState(null);
  useDisplayPolling(async () => {
    try {
      const data = await agentApi().taskStats?.();
      if (!data?.success || data.stats?.unavailable) { setActivity(null); return; }
      setStats(data.stats?.by_agent || {});
      setActivity(data.stats?.active_targets ? activeByAgent(data.stats.active_targets) : null);
    } catch { setActivity(null); }
  }, 15000);
  const [rentIds, setRentIds] = useState(new Set());
  const [accepting, setAccepting] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const api = agentApi();
    setError('');
    Promise.resolve(api.listAgents?.()).then(r => { if (r?.success) setAgents(r.agents || []); else if (r?.error) setError(r.error); }).catch(e => setError(e.message));
    getAgentStatus().then(s => setAccepting(typeof s?.running === 'boolean' ? s.running : null)).catch(() => setAccepting(null));
    Promise.resolve(api.listBlocked?.()).then(r => {
      if (r?.success) setBlocked(Object.fromEntries((r.agents || []).map(a => [a.id, a])));
    }).catch(() => {});
    Promise.resolve(getConfig().read()).then(cfg => {
      setRentIds(new Set((cfg?.contribute_assistants || []).map(x => (typeof x === 'string' ? x : x?.id)).filter(Boolean)));
    }).catch(() => {});
  }, [refreshKey]);
  return { agents, blocked, stats, activity, rentIds, accepting, error };
}

function gatewayBase(port) {
  try {
    const base = resolveLocalGatewayBase(port).replace(/\/v1\/?$/, '');
    return backendLocation()?.protocol === 'https:' ? base.replace(/^http:/, 'https:') : base;
  } catch { return `http://127.0.0.1:${port || 11430}`; }
}

export function AgentExamples({ origin, harnessId, kind, hint, t }) {
  const [mode, setMode] = useState(kind === 'external' ? 'async' : ['app', 'pro'].includes(kind) ? 'stream' : 'sync');
  const [relay, setRelay] = useState('');
  const [viaRelay, setViaRelay] = useState(false);
  const steps = agentExamples(viaRelay && relay ? relay : origin, harnessId, mode, t('gw2.example.input'), t('gw2.example.followup'));
  return <div className="space-y-2 min-w-0">
    <div className="flex flex-wrap items-center gap-1.5">
      <AgentRelay onOrigin={setRelay}/>
      {relay && <>
        <button type="button" className={BTN} aria-pressed={viaRelay} onClick={() => setViaRelay(!viaRelay)}>
          {viaRelay ? '✓ ' : ''}Pro · Relay
        </button>
        <CopyText text={relay + '/v1/agent'} t={t}/>
      </>}
      {callModes(kind).map(id => <button type="button" key={id} className={BTN + ' aria-pressed:!text-blue-500 aria-pressed:!border-blue-400'}
        aria-pressed={mode === id} onClick={() => setMode(id)}>{t('gw2.example.' + id)}</button>)}
    </div>
    <p className="text-xs text-zinc-500">{t('gw2.example.' + mode + 'Hint')}</p>
    <p className="text-xs break-all">{t('gw2.example.env', { key: 'TOKENBANK_KEY' })}</p>
    {steps.map((curl, i) => <div key={i} className="rounded-xl border border-zinc-200 dark:border-zinc-700 overflow-hidden">
      <div className="flex flex-wrap justify-between items-center gap-2 px-3 py-2 bg-zinc-100 dark:bg-zinc-800">
        <code>{i && mode === 'async' ? 'GET /v1/agent/responses/{id}' : 'POST /v1/agent/responses'}</code>
        <CopyText text={curl} t={t}/>
      </div>
      <pre className="px-3 py-2 whitespace-pre-wrap break-all text-xs leading-relaxed">{curl}</pre>
    </div>)}
    {hint && <details><summary className="cursor-pointer">{t('gw2.example.help')}</summary><p className="mt-2 leading-relaxed">{hint}</p></details>}
  </div>;
}

export function AgentApiInline({ harnessId, note, hint, kind = 'pro', t }) {
  const [gw, setGw] = useState(() => gatewayBase());
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => getGateway().status()).then(status => {
      if (live && status?.port) setGw(gatewayBase(status.port));
    }).catch(() => {});
    return () => { live = false; };
  }, []);
  const [key, setKey] = useState('');
  useEffect(() => {
    Promise.resolve(getLocalConfig().get()).then(c => setKey(String(c?.agent_api_key || ''))).catch(() => {});
  }, []);
  const chip = 'min-w-0 truncate font-mono text-[11px] px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300';
  return (
    <div className="tb-table-row px-3 md:px-2.5 py-3 bg-zinc-50/60 dark:bg-white/[0.02] space-y-2 text-xs text-zinc-600 dark:text-zinc-300">
      <div className="flex items-center justify-between gap-3 min-w-0">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <span className="text-zinc-500 w-16 shrink-0">{t('gw2.agentKey')}</span>
          <code title={key} className={`flex-1 ${chip}`}>{key || '…'}</code>
          {key && <CopyText text={key} t={t} small />}
          {key && (
            <button type="button" className="text-xs px-2 py-0.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-500 dark:text-zinc-400 hover:border-amber-400 hover:text-amber-600 transition-colors shrink-0" onClick={async () => {
              if (!window.confirm(t('gw2.api.regenConfirm'))) return;
              const r = await getLocalConfig().regenAgentKey().catch(() => null);
              if (r?.ok && r.api_key) setKey(String(r.api_key));
            }}>{t('gateway.common.reset')}</button>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0 max-w-[46%]">
          <span className="text-zinc-500 shrink-0">harness_id</span>
          <code title={harnessId} className={`max-w-[14rem] ${chip}`}>{harnessId}</code>
          <CopyText text={harnessId} t={t} small />
        </div>
      </div>
      {note ? <p className="m-0 text-zinc-400 dark:text-zinc-500">{note}</p> : null}
      <AgentExamples origin={gw} harnessId={harnessId} kind={kind} hint={hint} t={t}/>
    </div>
  );
}

const TASK_PILL = {
  completed: 'bg-green-50 text-green-600 dark:bg-green-900/25 dark:text-green-400',
  running: 'bg-blue-50 text-blue-600 dark:bg-blue-900/25 dark:text-blue-400',
  pending: 'bg-amber-50 text-amber-700 dark:bg-amber-900/25 dark:text-amber-300',
  failed: 'bg-red-50 text-red-600 dark:bg-red-900/20 dark:text-red-400',
  cancelled: 'bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400',
};

/** 「今天」那一列：有任务才能点，点开弹窗（同通用智能体点用量） */
function TodayCell({ st, onOpen, t }) {
  const text = st.tasks
    ? `${t('gw2.tasks', { n: st.tasks, ok: st.ok || 0 })}${st.remote ? t('gw2.tasksRemote', { n: st.remote }) : ''}`
    : t('gw2.noTasks');
  const cls = 'block max-w-full truncate text-xs tabular-nums';
  if (!st.tasks) return <span className={`${cls} text-zinc-600 dark:text-zinc-300`} title={text}>{text}</span>;
  return (
    <button type="button" title={t('gw2.tasksOpen')}
      className={`${cls} text-left text-zinc-600 dark:text-zinc-300 rounded px-1 -mx-1 hover:bg-zinc-500/[0.06] dark:hover:bg-white/[0.06] cursor-pointer`}
      onClick={(e) => { e.stopPropagation(); onOpen(); }}>
      {text}
    </button>
  );
}

/** 跑在其他设备上的任务的产出文件：小的已经拉回本机，大的点了再拉 */
function TaskFiles({ taskId, files, device, t }) {
  const [state, setState] = useState({});   // token → { busy, path, error }
  const mb = (n) => `${(Number(n || 0) / 1048576).toFixed(1)}MB`;
  const pull = async (f) => {
    setState((m) => ({ ...m, [f.token]: { busy: true } }));
    const r = await agentApi().pullMeshFile?.({ taskId, token: f.token }).catch((e) => ({ success: false, error: e.message }));
    setState((m) => ({ ...m, [f.token]: r?.success ? { path: r.path } : { error: r?.error || t('gw2.files.failed') } }));
  };
  return (
    <div>
      <div className="text-zinc-400 mb-1">{t('gw2.files.title', { device: device || '' })}</div>
      <ul className="m-0 p-0 list-none space-y-1">
        {files.map((f) => {
          const st = state[f.token] || {};
          const local = st.path || f.path;
          return (
            <li key={f.token} className="flex items-center gap-2 min-w-0">
              <span className="truncate text-zinc-700 dark:text-zinc-200" title={local || f.name}>{f.name}</span>
              <span className="shrink-0 text-zinc-400 tabular-nums">{mb(f.size)}</span>
              {local ? (
                <span className="truncate text-emerald-700 dark:text-emerald-400 font-mono text-[10px]" title={local}>{local}</span>
              ) : f.pending ? (
                st.busy ? (
                  <span className="shrink-0 text-zinc-400">{t('gw2.files.pulling')}</span>
                ) : (
                  <>
                    <button type="button" className={BTN} onClick={() => pull(f)}>{t('gw2.files.pull')}</button>
                    {(st.error || f.error) && <span className="truncate text-red-500" title={st.error || f.error}>{st.error || f.error}</span>}
                  </>
                )
              ) : (
                (st.error || f.error) && <span className="truncate text-zinc-500" title={st.error || f.error}>{st.error || f.error}</span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** 社区智能体的任务：对方报的进度摘要（做了哪些步骤），不是对方的完整执行记录 */
function TaskProgress({ items, t }) {
  return (
    <div>
      <div className="text-zinc-400 mb-1">{t('gw2.progress.title')}</div>
      <ol className="m-0 pl-4 space-y-0.5">
        {items.map((p, i) => (
          <li key={i} className={p.error ? 'text-red-500' : 'text-zinc-600 dark:text-zinc-300'}>
            <span className="font-mono">{p.tool}</span>
            {p.detail && p.detail !== p.tool && <span className="text-zinc-400"> · {p.detail}</span>}
            {p.error ? <span> · {t('gw2.progress.failed')}</span> : !p.done ? <span className="text-zinc-400"> · {t('gw2.progress.unfinished')}</span> : null}
          </li>
        ))}
      </ol>
    </div>
  );
}

/** 和用量明细一样的小节标题 */
function TaskSection({ n, title, hint, children }) {
  return (
    <section>
      <div className="flex items-baseline gap-2 mb-2">
        <span className="w-4 h-4 rounded-full bg-zinc-100 dark:bg-zinc-800 text-xs font-bold text-zinc-500 dark:text-zinc-400 flex items-center justify-center shrink-0">{n}</span>
        <h4 className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">{title}</h4>
        {hint ? <span className="text-xs text-zinc-400 font-normal">{hint}</span> : null}
      </div>
      {children}
    </section>
  );
}

/** 今天的任务弹窗：先概览和列表，点明细再看输入输出。initialDays 用来打开更长的时间范围。 */
function TodayTaskList({ activeOnly = false, agentId, target = agentId, returnTab, name, onClose, t, initialDays }) {
  const navigate = useNavigate();
  const [tasks, setTasks] = useState(null);
  const [err, setErr] = useState('');
  const [openId, setOpenId] = useState('');
  const [days, setDays] = useState(initialDays ?? (activeOnly ? 0 : 1));
  useEffect(() => {
    let live = true;
    setOpenId('');
    setTasks(null);
    setErr('');
    Promise.resolve(agentApi().listTodayTasks?.({ agentId, days }))
      .then((r) => {
        if (!live) return;
        if (r?.success) setTasks(r.tasks || []);
        else setErr(r?.error || t('gw2.task.failedLoad'));
      })
      .catch(() => { if (live) setErr(t('gw2.task.failedLoad')); });
    return () => { live = false; };
  }, [agentId, days, t]);
  const when = (ms) => {
    if (!ms) return '—';
    try { return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); } catch { return '—'; }
  };
  // 执行时间：完成减开始；还在跑就用到现在为止
  const durationOf = (task) => {
    const start = task.started_at || task.created_at;
    const end = task.completed_at || ((task.status === 'running' || task.status === 'pending') ? Date.now() : null);
    if (!start || !end || end < start) return '—';
    const ms = end - start;
    if (ms < 1000) return `${ms}ms`;
    if (ms < 60000) return `${(ms / 1000).toFixed(ms >= 10000 ? 0 : 1)}s`;
    const m = Math.floor(ms / 60000);
    const s = Math.round((ms % 60000) / 1000);
    return `${m}m${String(s).padStart(2, '0')}s`;
  };
  const statusText = (status) => {
    const key = `gw2.task.${status}`;
    const text = t(key);
    return text === key ? (status || '—') : text;
  };
  const list = tasks || [];
  const ok = list.filter((task) => task.status === 'completed').length;
  const running = list.filter((task) => task.status === 'running' || task.status === 'pending').length;
  const failed = list.filter((task) => task.status === 'failed' || task.status === 'cancelled').length;
  const GRID = 'grid grid-cols-[minmax(0,1fr)_auto_auto] sm:grid-cols-[minmax(0,1fr)_4.5rem_3.5rem_3.5rem_4rem_3.5rem] gap-2 max-sm:[&>*:nth-child(3)]:hidden max-sm:[&>*:nth-child(4)]:hidden max-sm:[&>*:nth-child(5)]:hidden';
  return createPortal(
    <div className="electron-no-drag fixed inset-0 z-[80] flex items-center justify-center bg-black/40" onClick={onClose}>
      <div className="bg-white dark:bg-zinc-800 rounded-2xl shadow-2xl border border-zinc-200 dark:border-zinc-700 w-full max-w-3xl mx-4 max-h-[92vh] overflow-y-auto flex flex-col"
        onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-3 px-5 py-4 border-b border-zinc-200 dark:border-zinc-800 sticky top-0 bg-white dark:bg-zinc-800 z-10">
          <h3 className="text-sm font-semibold text-zinc-800 dark:text-zinc-100 flex-1 min-w-0 truncate">{t('gw2.task.title', { name: name || agentId })}</h3>
          <select value={days} onChange={(e) => setDays(+e.target.value)}
            className="text-xs bg-zinc-50 dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded px-2 py-1 outline-none text-zinc-600 dark:text-zinc-300">
            <option value={0}>{t('runtime.active')}</option>
            <option value={1}>{t('gateway.detail.days1')}</option>
            <option value={7}>{t('gateway.detail.days7')}</option>
            <option value={30}>{t('gateway.detail.days30')}</option>
            <option value={90}>{t('gateway.detail.days90')}</option>
          </select>
          <button type="button" onClick={onClose} className="text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-300 text-lg">✕</button>
        </div>
        {err ? (
          <div className="py-16 text-center text-xs text-red-600 dark:text-red-400">{err}</div>
        ) : tasks == null ? (
          <div className="py-16 flex flex-col items-center gap-2 text-xs text-zinc-400">
            <div className="w-5 h-5 border-2 border-zinc-300 dark:border-zinc-600 border-t-blue-500 rounded-full animate-spin" />{t('gw2.task.loading')}
          </div>
        ) : tasks.length === 0 ? (
          <div className="py-16 text-center text-xs text-zinc-400">{t('gw2.task.empty')}</div>
        ) : (
          <div className="p-5 space-y-6">
            <TaskSection n="1" title={t('gw2.task.overview')}>
              <div className="grid grid-cols-4 gap-2">
                {[
                  [t('gw2.task.total'), list.length],
                  [t('gw2.task.completed'), ok],
                  [t('gw2.task.running'), running],
                  [t('gw2.task.failed'), failed],
                ].map(([label, value]) => (
                  <div key={label} className="bg-zinc-50 dark:bg-zinc-800/50 rounded-xl p-3">
                    <div className="text-xs text-zinc-400 dark:text-zinc-500">{label}</div>
                    <div className="text-lg font-bold text-zinc-800 dark:text-zinc-100 mt-0.5">{value}</div>
                  </div>
                ))}
              </div>
            </TaskSection>
            <TaskSection n="2" title={t('gw2.task.list')} hint={t('gw2.task.detailHint')}>
              <div className="tb-table-shell rounded-lg overflow-x-auto">
                <div className={`tb-table-head ${GRID} px-3 py-1.5`}>
                  <span>{t('gw2.task.colContent')}</span>
                  <span>{t('gw2.col.state')}</span>
                  <span>{t('gw2.task.start')}</span>
                  <span>{t('gw2.task.end')}</span>
                  <span>{t('gw2.task.duration')}</span>
                  <span className="text-right">{t('gw2.task.detail')}</span>
                </div>
                <div className="divide-y divide-zinc-100 dark:divide-zinc-800 max-h-80 overflow-y-auto">
                  {list.map((task) => {
                    const open = openId === task.id;
                    const result = task.output || task.error || t('gw2.task.noResultYet');
                    return (
                      <div key={task.id || task.created_at}>
                        <div className={`${GRID} px-3 py-2 text-xs items-center ${open ? 'bg-blue-50/50 dark:bg-blue-900/10' : ''}`}>
                          <span className="font-medium text-zinc-700 dark:text-zinc-300 truncate min-w-0" title={task.prompt}>
                            {task.source && <span className="mr-1 text-[10px] text-blue-600 dark:text-blue-400">{t('runtime.'+task.source)}</span>}
                            {task.device && <span className="mr-1 text-[10px] px-1 rounded bg-violet-50 text-violet-700 dark:bg-violet-950/40 dark:text-violet-300">@{task.device}</span>}
                            {task.prompt || '—'}
                          </span>
                          <span className={`px-1 rounded w-fit ${TASK_PILL[task.status] || TASK_PILL.cancelled}`}>{statusText(task.status)}</span>
                          <span className="text-zinc-400 tabular-nums">{when(task.started_at || task.created_at)}</span>
                          <span className="text-zinc-400 tabular-nums">{when(task.completed_at)}</span>
                          <span className="text-zinc-600 dark:text-zinc-300 tabular-nums">{durationOf(task)}</span>
                          <span className="text-right">
                            <button type="button" onClick={() => setOpenId(open ? '' : task.id)}
                              className="text-xs px-1.5 py-0.5 rounded bg-zinc-100 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300">
                              {t('gw2.task.detail')}
                            </button>
                          </span>
                        </div>
                        {open && (
                          <div className="bg-zinc-50 dark:bg-zinc-800/30 px-4 py-3 space-y-3 text-xs">
                            <div>
                              <div className="sm:hidden text-zinc-500">{when(task.started_at || task.created_at)} · {durationOf(task)}</div>
                              {task.loopId && <button type="button" className="mb-2 text-blue-500"
                                onClick={() => { onClose(); const href=loopHref(task.loopId); navigate(href.to, href.state ? {state:href.state} : undefined); }}>
                                {t('loops.history')} · {t('runtime.loop')} ›</button>}
                              {task.parentTaskId && <p className="break-all">{t('runtime.parent')} · {task.parentTaskId}</p>}
                              <div className="text-zinc-400 mb-1">{t('gw2.task.input')}</div>
                              <div className="whitespace-pre-wrap break-words text-zinc-700 dark:text-zinc-200">{task.prompt || '—'}</div>
                            </div>
                            <div>
                              <div className="text-zinc-400 mb-1">{t('gw2.task.output')}</div>
                              <div className="whitespace-pre-wrap break-words max-h-48 overflow-y-auto text-zinc-700 dark:text-zinc-200">{result}</div>
                            </div>
                            {task.status === 'completed' && <div className="flex flex-wrap gap-2">
                              {task.prompt && <button type="button" className={BTN} onClick={() => {
                                onClose();
                                navigate('/loops', { state: { createLoop: { target, prompt: task.prompt }, returnTab } });
                              }}>{t('loops.createFromAgent')}</button>}
                              <ResultDraft target={target} output={task.output} onLeave={onClose} t={t}/>
                            </div>}
                            {Array.isArray(task.progress) && task.progress.length > 0 && <TaskProgress items={task.progress} t={t} />}
                            {Array.isArray(task.files) && task.files.length > 0 && <TaskFiles taskId={task.id} files={task.files} device={task.device} t={t} />}
                            <div className="text-zinc-400 break-all">
                              {t('gw2.task.start')} {when(task.started_at || task.created_at)}
                              <span className="mx-1.5">·</span>
                              {t('gw2.task.end')} {when(task.completed_at)}
                              <span className="mx-1.5">·</span>
                              {t('gw2.task.duration')} {durationOf(task)}
                              {task.id ? <><span className="mx-1.5">·</span><span className="font-mono">{t('gw2.task.id')} {task.id}</span></> : null}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </TaskSection>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

/** 从资产页「去网关运行」跳过来：切到专业智能体后直接打开新建弹窗，选好这个模板 */
let pendingNewPro = null;
export function requestNewPro(resourceId) {
  pendingNewPro = resourceId || '';
  // 已经在专业智能体页上：直接通知它打开
  try { window.dispatchEvent(new CustomEvent('tb:new-pro')); } catch { /* 没有 window */ }
}

/** 能跑专业智能体的通用智能体（和后端 ASSISTANT_RUNTIME_IDS 一致） */
const PRO_RUNTIME_IDS = ['claude-code', 'codex', 'cursor', 'kimi-code', 'pi'];

/**
 * 新建专业智能体：就在网关页选「哪个智能体模板」+「在哪个通用智能体上跑」，不跳资产页。
 * 做的事：把模板放进那个应用（投射），没在别处跑过的就把它设成默认在那儿跑。
 */
function NewProDialog({ onClose, onDone, t, preselect = '' }) {
  const navigate = useNavigate();
  const [templates, setTemplates] = useState(null);
  const [runtimes, setRuntimes] = useState([]);
  const [pick, setPick] = useState(preselect);
  const [runtime, setRuntime] = useState('');
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [risk, setRisk] = useState(null);
  useEffect(() => {
    const res = window.electronAPI?.resource || {};
    Promise.all([
      Promise.resolve(res.listResources?.({ type: 'assistant' })).catch(() => null),
      Promise.resolve(res.listAgentTargets?.()).catch(() => null),
    ]).then(([r, tg]) => {
      const list = (r?.resources || []).filter((x) => x && x.type === 'assistant' && x.name !== 'tb-guardian' && !x.metadata?.guardian);
      setTemplates(list);
      const targets = (tg?.assistantAgents || tg?.agents || []).filter((a) => PRO_RUNTIME_IDS.includes(a.id));
      setRuntimes(targets);
      // 默认选一个它还没在上面跑的应用
      const tpl = list.find((x) => x.id === preselect);
      const used = tpl ? (tpl.projections || []).map((p) => p.agentId || p.agent_id) : [];
      const first = targets.find((a) => !used.includes(a.id)) || targets[0];
      if (first) setRuntime((cur) => cur || first.id);
    });
  }, []);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  const runsOn = (tpl) => (tpl.projections || []).map((p) => p.agentId || p.agent_id).filter((id) => PRO_RUNTIME_IDS.includes(id));
  const labelOf = (id) => runtimes.find((r) => r.id === id)?.label || id;
  const shown = (templates || []).filter((x) => {
    const k = q.trim().toLowerCase();
    return !k || `${x.display_name || ''} ${x.name || ''} ${x.description || ''}`.toLowerCase().includes(k);
  });
  const chosen = (templates || []).find((x) => x.id === pick);
  const preview = chosen && parseAssistantEditorContent(chosen.content);
  const already = chosen && runtime && runsOn(chosen).includes(runtime);

  async function create(allowRisky = false) {
    if (!chosen || !runtime) return;
    setBusy(true); setErr('');
    try {
      const before = runsOn(chosen);
      if (!before.includes(runtime)) {
        const r = await window.electronAPI.resource.project({ resourceId: chosen.id, agentIds: [runtime], allowRisky });
        if (r?.error === 'security-risk') { setRisk(r.securityFindings || []); return; }
        if (r && r.success === false) throw new Error(r.error || t('gw2.proNew.failed'));
      }
      // 第一次跑：默认就在选的这个应用上跑；已经在别处跑的只是多一个能跑的应用，默认不动
      if (!before.length) {
        const r2 = await window.electronAPI.agent?.setAssistantRuntime?.(chosen.id, runtime);
        if (r2 && r2.success === false) throw new Error(r2.error || t('gw2.proNew.failed'));
      }
      onDone();
    } catch (e) {
      setErr(e.message || String(e));
    } finally {
      setBusy(false);
    }
  }

  return createPortal(
    <div className="electron-no-drag fixed inset-0 z-[80] flex items-center justify-center bg-black/40" onClick={onClose}>
      <div className="bg-white dark:bg-zinc-800 rounded-2xl shadow-2xl border border-zinc-200 dark:border-zinc-700 w-full max-w-xl mx-4 max-h-[88vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-3 px-5 py-4 border-b border-zinc-200 dark:border-zinc-700">
          <h3 className="m-0 text-sm font-semibold text-zinc-800 dark:text-zinc-100 flex-1">{t('gw2.pro.new')}</h3>
          <button type="button" onClick={onClose} className="text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-200 text-lg leading-none" aria-label={t('gw2.proNew.cancel')}>×</button>
        </div>
        <div className="px-5 py-4 space-y-4 overflow-y-auto min-h-0">
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <p className="m-0 text-xs font-medium text-zinc-700 dark:text-zinc-200 flex-1">{t('gw2.proNew.step1')}</p>
              {(templates || []).length > 6 && (
                <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('gw2.proNew.search')}
                  className="w-40 text-xs px-2 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 outline-none focus:border-blue-400" />
              )}
            </div>
            {templates === null ? (
              <p className="m-0 text-xs text-zinc-400">{t('gw2.proNew.loading')}</p>
            ) : templates.length === 0 ? (
              <div className="rounded-xl border border-dashed border-zinc-200 dark:border-zinc-700 px-3 py-4 text-center space-y-2">
                <p className="m-0 text-xs text-zinc-500 dark:text-zinc-400">{t('gw2.proNew.noTemplates')}</p>
                <button type="button" className={BTN} onClick={() => { onClose(); navigate('/resources', { state: { resourceType: 'assistant', create: 'assistant' } }); }}>{t('gw2.proNew.createFirst')}</button>
              </div>
            ) : (
              <ul className="m-0 p-0 list-none max-h-72 overflow-y-auto rounded-xl border border-zinc-200 dark:border-zinc-700 divide-y divide-zinc-100 dark:divide-zinc-700/60">
                {shown.map((x) => {
                  const sel = pick === x.id;
                  return (
                    <li key={x.id}>
                      <button type="button" onClick={() => setPick(x.id)}
                        className={`w-full text-left px-3 py-2 flex items-start gap-2 ${sel ? 'bg-blue-50 dark:bg-blue-950/30' : 'hover:bg-zinc-50 dark:hover:bg-zinc-700/40'}`}>
                        <span className={`mt-1 w-3 h-3 shrink-0 rounded-full border ${sel ? 'border-blue-500 bg-blue-500' : 'border-zinc-300 dark:border-zinc-600'}`} aria-hidden />
                        <span className="min-w-0 flex-1">
                          <span className="block text-xs font-medium text-zinc-800 dark:text-zinc-100 truncate">{x.display_name || x.name}</span>
                          {x.description && <span className="block text-[11px] text-zinc-500 dark:text-zinc-400 truncate">{x.description}</span>}
                        </span>
                      </button>
                    </li>
                  );
                })}
                {shown.length === 0 && <li className="px-3 py-3 text-xs text-zinc-400">{t('gw2.proNew.noMatch')}</li>}
              </ul>
            )}
            {preview && <div className="space-y-1 rounded-lg bg-zinc-50 dark:bg-zinc-800 p-3 text-xs break-words">
              <b>{chosen.display_name || chosen.name}</b>
              <p className="max-h-28 overflow-y-auto whitespace-pre-wrap">{preview.soul}</p>
              {['skills','prompts','mcp'].map((key, i) => preview[key].length > 0 &&
                <p key={key}>{t(['resources.assistantSkills','resources.assistantPrompts','resources.assistantTools'][i])} · {preview[key].join('、')}</p>)}
            </div>}
          </div>
          <div className="space-y-2">
            <p className="m-0 text-xs font-medium text-zinc-700 dark:text-zinc-200">{t('gw2.proNew.step2')}</p>
            {runtimes.length === 0 ? (
              <p className="m-0 text-xs text-zinc-400">{t('gw2.proNew.noRuntime')}</p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {runtimes.map((r) => {
                  const icon = resolveBrandIcon(`${r.id} ${r.label || ''}`);
                  const sel = runtime === r.id;
                  return (
                    <button key={r.id} type="button" onClick={() => setRuntime(r.id)}
                      className={`inline-flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-lg border ${sel ? 'border-blue-500 bg-blue-50 text-blue-700 dark:bg-blue-950/30 dark:text-blue-300' : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:border-blue-400'}`}>
                      {icon && <img src={icon} alt="" className="w-3.5 h-3.5" />}
                      {r.label || r.id}
                    </button>
                  );
                })}
              </div>
            )}
            {already && <p className="m-0 text-[11px] text-zinc-500 dark:text-zinc-400">{t('gw2.proNew.already', { app: labelOf(runtime) })}</p>}
          </div>
          {risk && (
            <div className="rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/20 px-3 py-2 space-y-1.5">
              <p className="m-0 text-[11px] text-amber-800 dark:text-amber-200">{t('gw2.proNew.risk')}</p>
              <ul className="m-0 pl-4 text-[11px] text-amber-800 dark:text-amber-200">{risk.slice(0, 4).map((f, i) => <li key={i}>{f.title || f.message || String(f)}</li>)}</ul>
              <button type="button" className={BTN} disabled={busy} onClick={() => { setRisk(null); create(true); }}>{t('gw2.proNew.riskGo')}</button>
            </div>
          )}
          {err && <p className="m-0 text-xs text-red-600 dark:text-red-400">{err}</p>}
        </div>
        <div className="flex gap-2 px-5 py-3 border-t border-zinc-200 dark:border-zinc-700">
          <button type="button" onClick={onClose} className={`${BTN} flex-1 !py-1.5`}>{t('gw2.proNew.cancel')}</button>
          <button type="button" disabled={busy || !chosen || !runtime || already} onClick={() => create(false)} className={`${BTN_PRIMARY} flex-1 !py-1.5`}>
            {busy ? t('gw2.proNew.creating') : t('gw2.proNew.create')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** 专业智能体：资产里配好、投射到某个应用上跑的；按它跑在哪个应用上分组 */
export function ProfessionalAgents() {
  const { t, lang } = useLang();
  const navigate = useNavigate();
  const location = useLocation();
  const [reload, setReload] = useState(0);
  const { agents, blocked, stats, activity, rentIds, accepting, error: loadError } = useAgentData(reload);
  const onGateway = location.pathname === '/gateway';
  const wasOnGateway = useRef(onGateway);
  // 去资产里改完技能清单再回来：重拉「跑不起来」，不用重启
  useEffect(() => {
    const cameBack = onGateway && !wasOnGateway.current;
    wasOnGateway.current = onGateway;
    if (cameBack) setReload((v) => v + 1);
  }, [onGateway]);
  const [apiFor, setApiFor] = useState('');   // 哪一行展开了「接口示例」
  const [tasksFor, setTasksFor] = useState(null);   // 弹窗里看哪个智能体今天的任务
  const taskState = (a, target = a.id) => {
    const n = activity?.get(a.id) || 0;
    return <button type="button" className="min-w-0 hover:underline" onClick={e => {
      e.stopPropagation();
      setTasksFor({ id:a.id, name:a.name, target, activeOnly:n > 0 });
    }}><Status tone={activity ? 'ok' : 'off'}>{!activity ? t('reliability.statusUnknown')
      : n ? t('runtime.busy',{n}) : t('runtime.idle')}</Status></button>;
  };
  const [runtimeErr, setRuntimeErr] = useState('');
  const [newOpen, setNewOpen] = useState(() => {
    if (pendingNewPro === null) return false;
    const id = pendingNewPro;
    pendingNewPro = null;
    return { preselect: id };
  });
  useEffect(() => {
    const open = () => {
      if (pendingNewPro === null) return;
      setNewOpen({ preselect: pendingNewPro });
      pendingNewPro = null;
    };
    window.addEventListener('tb:new-pro', open);
    return () => window.removeEventListener('tb:new-pro', open);
  }, []);
  // 试一下：游乐场，或复制口令贴到投射的应用
  const [tryMenu, setTryMenu] = useState(null);
  const [tryNote, setTryNote] = useState('');
  useEffect(() => {
    if (!tryMenu) return undefined;
    const close = (e) => {
      if (e.target?.closest?.('[data-try-menu]')) return;
      setTryMenu(null);
    };
    const onKey = (e) => { if (e.key === 'Escape') setTryMenu(null); };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', onKey);
    };
  }, [tryMenu]);
  const openTryMenu = (e, a) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const ids = (a.projectedRuntimes && a.projectedRuntimes.length)
      ? a.projectedRuntimes
      : (a.runtimeAgentId ? [a.runtimeAgentId] : []);
    setTryMenu((prev) => (prev?.id === a.id ? null : {
      id: a.id,
      name: a.name,
      resourceId: a.resourceId,
      apps: ids.map((id) => ({ id, name: appName(id) })),
      top: Math.min(rect.bottom + 4, Math.max(8, window.innerHeight - 240)),
      right: Math.max(8, window.innerWidth - rect.right),
    }));
  };
  // 只在其他设备上的专业智能体：使用菜单里放 API 接入和去游乐场
  const openRemoteTryMenu = (e, meshKey, playId, online) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setTryMenu((prev) => (prev?.id === meshKey ? null : {
      id: meshKey,
      playId,
      remote: true,
      online,
      top: Math.min(rect.bottom + 4, Math.max(8, window.innerHeight - 120)),
      right: Math.max(8, window.innerWidth - rect.right),
    }));
  };
  const pasteOnApp = async (menu, app) => {
    const text = buildInvokeText(
      { type: 'assistant', name: menu.name, display_name: menu.name },
      lang === 'en' ? 'en' : 'zh',
    );
    setTryMenu(null);
    const ok = await copyText(text);
    setTryNote(ok
      ? t('gw2.pro.tryCopied', { app: app || t('gw2.pro.tryApp') })
      : t('gw2.pro.tryCopyFailed'));
  };
  useEffect(() => {
    if (!tryNote) return undefined;
    const id = setTimeout(() => setTryNote(''), 2800);
    return () => clearTimeout(id);
  }, [tryNote]);
  const setDefaultApp = async (a, runtimeAgentId) => {
    setRuntimeErr('');
    const r = await agentApi().setAssistantRuntime?.(a.resourceId, runtimeAgentId);
    if (!r?.success) setRuntimeErr(r?.error || t('gw2.pro.runtimeFailed'));
    setReload(v => v + 1);
  };
  // 从专业智能体列表拿掉：撤掉投射，模板仍留在资产里
  const removePro = async (a) => {
    if (!a.resourceId) return;
    if (!window.confirm(t('gw2.pro.removeConfirm', { name: a.name }))) return;
    setRuntimeErr('');
    try {
      const listed = await window.electronAPI.resource.listResources({ type: 'assistant' });
      const resource = (listed?.resources || []).find((r) => r.id === a.resourceId);
      const projs = resource?.projections || [];
      if (!projs.length) {
        setRuntimeErr(t('gw2.pro.removeFailed'));
        return;
      }
      for (const p of projs) {
        const res = await window.electronAPI.resource.unproject({
          resourceId: a.resourceId,
          agentId: p.agentId,
          ...(p.id ? { projectionId: p.id } : {}),
        });
        if (!res?.success) {
          setRuntimeErr(res?.error || t('gw2.pro.removeFailed'));
          return;
        }
      }
      if (apiFor === a.id) setApiFor('');
      setReload((v) => v + 1);
      window.dispatchEvent(new Event('tb:agent-list-changed'));
    } catch (e) {
      setRuntimeErr(e?.message || t('gw2.pro.removeFailed'));
    }
  };
  const rows = useMemo(() => {
    const list = agents.filter(a => a.type === 'assistant' && !a.guardian && a.id !== 'assistant:tb-guardian');
    const seen = new Set(list.map(a => a.id));
    // 跑不起来的不在可用列表里，单独补上
    for (const b of Object.values(blocked)) if (!seen.has(b.id)) list.push({ id: b.id, name: b.name, resourceId: b.resourceId, runtimeAgentId: b.runtimeAgentId, type: 'assistant' });
    return list.sort((a, b) => (!!blocked[b.id] - !!blocked[a.id]) || String(a.name).localeCompare(String(b.name)));
  }, [agents, blocked]);
  const { mesh, showDev, GRID } = useDeviceColumn();
  // 只在别的设备上的，归进它跑的那个应用，不单独成「其他设备」一组。设备列已经标了在哪台
  const remoteAssistants = showDev ? remoteOnly(mesh.devices, 'assistants', rows.map(a => a.id)) : [];
  const appOf = (id) => agents.find(a => a.id === id);
  const appName = (id) => {
    const local = appOf(id)?.name;
    if (local) return local;
    for (const d of mesh.devices || []) {
      const hit = (d.apps || []).find(a => a.id === id);
      if (hit?.name) return hit.name;
    }
    return id || '—';
  };
  const groups = useMemo(() => {
    const m = new Map();
    const bucket = (k) => {
      if (!m.has(k)) m.set(k, []);
      return m.get(k);
    };
    for (const r of rows) bucket(r.runtimeAgentId || '').push({ kind: 'local', a: r });
    for (const ra of remoteAssistants) bucket(ra.app || '').push({ kind: 'remote', ra });
    // 有跑不起来的组排前面，其余按数量。还不知道跑在哪个应用上的放最后
    return [...m.entries()].sort((a, b) => {
      if (!a[0] !== !b[0]) return a[0] ? -1 : 1;
      const broken = (items) => items.some(x => x.kind === 'local' && blocked[x.a.id]);
      return (broken(b[1]) - broken(a[1])) || b[1].length - a[1].length;
    });
  }, [rows, blocked, remoteAssistants]);
  return (
    <section className="px-2.5 py-3 min-w-0">
      <Toolbar main={<button type="button" className={BTN_MAIN} onClick={() => setNewOpen(true)}>{t('gw2.pro.newPlus')}</button>}
        hint={t('gw2.pro.hint')}
        right={<button type="button" className={BTN_SIDE} onClick={() => navigate('/resources', { state: { resourceType: 'assistant' } })}>{t('gw2.pro.templates')}</button>} />
      {rows.length === 0 && remoteAssistants.length === 0 ? (
        <div className="py-6 text-center text-xs text-zinc-400">{t('gw2.pro.empty')}</div>
      ) : (
        <div className="space-y-3">
          {loadError && <div role="alert" className="text-sm text-amber-700 dark:text-amber-300 mb-3">{t('reliability.partialFailure')}: {loadError} <button onClick={() => setReload(v => v + 1)}>{t('reliability.retry')}</button></div>}
      {runtimeErr && <p className="m-0 px-1 text-xs text-red-600 dark:text-red-400">{runtimeErr}</p>}
          <div className={SHELL}>
          <div className={`${HEAD} ${GRID}`}>
            <span>{t('gw2.col.agent')}</span><span>{t('gw2.col.state')}</span>{showDev && <span>{t('mesh.colDevice')}</span>}<span>{t('gw2.col.today')}</span><span>{t('gw2.col.rent')}</span><span className="text-right">{t('gw2.col.actions')}</span>
          </div>
          {groups.map(([appId, list]) => {
            const locals = list.filter(x => x.kind === 'local');
            const remotes = list.filter(x => x.kind === 'remote');
            const app = appOf(appId);
            const appOk = !!app && app.installed !== false;
            const icon = resolveBrandIcon(`${appId} ${app?.name || appName(appId)}`);
            // 知道跑在哪个应用上才出组头。只有本机行时，组头状态说的是本机这个应用能不能用
            const showHead = locals.length > 0 || !!appId;
            return (
              <React.Fragment key={appId || 'none'}>
                {showHead && (
                <div className="tb-table-row flex flex-wrap items-center gap-x-2 gap-y-1 px-3 md:px-2.5 py-2.5 bg-zinc-50/60 dark:bg-white/[0.02]">
                  {icon ? <img src={icon} alt="" className="w-4 h-4 shrink-0" /> : <span className="w-4 h-4 shrink-0 rounded bg-zinc-200 dark:bg-zinc-700" />}
                  <span className="text-xs font-semibold text-zinc-800 dark:text-zinc-100">{t('gw2.pro.onApp', { app: appName(appId) })}</span>
                  <span className="text-[11px] text-zinc-500 dark:text-zinc-400">{t('gw2.pro.groupN', { n: list.length })}</span>
                  {locals.length > 0 && <span className={`text-[11px] ${appOk ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}>● {appOk ? t('gw2.pro.appOk') : t('gw2.pro.appMissing')}</span>}
                  <span className="basis-full md:basis-auto md:ml-auto text-[11px] text-zinc-500 dark:text-zinc-400">{locals.length > 0 ? t('gw2.pro.groupHint', { app: appName(appId) }) : t('mesh.otherDevicesHint')}</span>
                </div>
                )}
                {locals.map(({ a }) => {
                  const b = blocked[a.id];
                  const st = stats[a.id] || {};
                  const renting = a.resourceId && rentIds.has(a.resourceId);
                  return (
                    <React.Fragment key={a.id}>
                    <div
                      className={`${ROW} ${GRID} cursor-pointer ${b ? 'bg-red-50/50 dark:bg-red-950/10' : ''}`}
                      onClick={() => setApiFor(apiFor === a.id ? '' : a.id)}
                    >
                      {/* 投射到多个应用时，名称下面只留「默认在哪跑」 */}
                      <NameCell name={a.name} meta={(a.projectedRuntimes || []).length > 1 ? (
                        <span className="flex flex-nowrap items-center gap-1 min-w-0">
                          <label className="flex flex-nowrap items-center gap-0.5 min-w-0" title={t('gw2.pro.defaultHint')} onClick={e => e.stopPropagation()}>
                            <span className="shrink-0 whitespace-nowrap">{t('gw2.pro.defaultOn')}</span>
                            {/* 去掉原生外观：选中的应用名后面直接跟一个小箭头 */}
                            <span className="relative inline-flex items-center min-w-0 text-blue-600 dark:text-blue-400">
                              <span className="truncate text-[11px] font-medium">{appName(a.runtimeAgentId)}</span>
                              <span aria-hidden className="ml-0.5 text-[9px]">▾</span>
                              <select value={a.runtimeAgentId} onChange={e => setDefaultApp(a, e.target.value)}
                                aria-label={t('gw2.pro.defaultOn')}
                                className="absolute inset-0 w-full h-full opacity-0 cursor-pointer appearance-none">
                                {a.projectedRuntimes.map(id => <option key={id} value={id}>{appName(id)}</option>)}
                              </select>
                            </span>
                          </label>
                        </span>
                      ) : null} />
                      <span className="min-w-0">
                        {b ? (
                          <>
                            <Status tone="bad">{t('gw2.pro.cantRun')}</Status>
                            <span className={`block pl-3.5 ${META}`}>{b.reason === 'skills' ? t('gw2.pro.missing', { s: b.missing.join('、') }) : t('gw2.pro.noApp')}</span>
                          </>
                        ) : taskState(a)}
                      </span>
                      {showDev && <span className="min-w-0"><DeviceChips inspect devices={devicesHaving(mesh.devices, 'assistants', a.id)} /></span>}
                      <span className="min-w-0" onClick={e => e.stopPropagation()}>
                        <TodayCell st={st} onOpen={() => setTasksFor({ id: a.id, name: a.name })} t={t} />
                      </span>
                      <span className={`text-xs ${renting && accepting === true ? 'text-emerald-700 dark:text-emerald-400 font-medium' : 'text-zinc-500 dark:text-zinc-400'}`}>
                        {renting ? t(accepting === true ? 'gw2.pro.renting' : accepting === false ? 'reliability.rentPaused' : 'reliability.rentUnknown') : t('gw2.pro.selfOnly')}
                      </span>
                      <span className="flex flex-wrap gap-2 md:justify-end [&>*]:flex-1 md:[&>*]:flex-none" onClick={e => e.stopPropagation()}>
                        {b ? (
                          <button type="button" className={BTN_PRIMARY}
                            // 缺技能也进这条智能体模板去改，不跳到技能列表
                            onClick={() => navigate('/resources', { state: { resourceType: 'assistant', selectKey: a.resourceId ? `r-${a.resourceId}` : undefined } })}>
                            {t('gw2.pro.fix')}
                          </button>
                        ) : (
                          <button type="button" data-try-menu className={BTN} aria-expanded={tryMenu?.id === a.id} onClick={(e) => openTryMenu(e, a)}>{t('gw2.pro.try')}</button>
                        )}
                        <>
                          <span className="md:hidden"><AssetMoreMenu label={t('resources.moreActions')} items={[
                            { key:'delete', label:t('gateway.common.delete'), danger:true, onClick:()=>removePro(a) },
                          ]}/></span>
                          <button type="button" className={`${BTN_DANGER} hidden md:inline-flex`} onClick={() => removePro(a)}>{t('gateway.common.delete')}</button>
                        </>
                      </span>
                    </div>
                    {apiFor === a.id && <AgentApiInline harnessId={a.id} note={t('gw2.proApi.runsOn', { name: a.name, app: appName(a.runtimeAgentId) })} hint={t('gw2.api.hintPro')} t={t} />}
                    </React.Fragment>
                  );
                })}
                {remotes.map(({ ra }) => {
                  const anyOnline = ra.devices.some(d => d.online);
                  const target = ra.devices.length === 1 ? `${ra.id}@mine/${ra.devices[0].label}` : `${ra.id}@mine`;
                  const meshKey = `mesh:${ra.id}`;
                  return (
                    <React.Fragment key={'mesh-' + ra.id}>
                    <div className={`${ROW} ${GRID} cursor-pointer`} onClick={() => setApiFor(apiFor === meshKey ? '' : meshKey)}>
                      <NameCell name={ra.name} />
                      <span className="min-w-0">{anyOnline ? taskState(ra,target) : <Status tone="off">{t('mesh.statusOffline')}</Status>}</span>
                      <span className="min-w-0"><DeviceChips inspect devices={ra.devices} /></span>
                      <span className="min-w-0" onClick={e => e.stopPropagation()}><TodayCell st={stats[ra.id] || {}} onOpen={() => setTasksFor({ id: ra.id, name: ra.name, target })} t={t} /></span>
                      <span className={META}>{t('mesh.routeOnDevice')}</span>
                      <span className="flex flex-wrap gap-2 md:justify-end [&>*]:flex-1 md:[&>*]:flex-none" onClick={e => e.stopPropagation()}>
                        <button type="button" data-try-menu className={BTN} aria-expanded={tryMenu?.id === meshKey}
                          onClick={(e) => openRemoteTryMenu(e, meshKey, target, anyOnline)}>{t('gw2.pro.try')}</button>
                      </span>
                    </div>
                    {apiFor === meshKey && <AgentApiInline harnessId={target} note={t('gw2.proApi.runsOn', { name: ra.name, app: appName(ra.app) })} hint={t('gw2.api.hintPro')} t={t} />}
                    </React.Fragment>
                  );
                })}
              </React.Fragment>
            );
          })}
          </div>
        </div>
      )}
      {newOpen && <NewProDialog t={t} preselect={newOpen.preselect || ''} onClose={() => setNewOpen(false)} onDone={() => { setNewOpen(false); setReload((v) => v + 1); }} />}
      {tryMenu && (
        <div
          data-try-menu
          className="fixed z-50 min-w-[11rem] max-w-[16rem] rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 shadow-lg py-1 text-xs"
          style={{ top: tryMenu.top, right: tryMenu.right, maxHeight: Math.max(80, window.innerHeight - tryMenu.top - 8), overflowY: 'auto' }}
        >
          {/* API 接入合进使用菜单，行上不再单独放按钮 */}
          <button type="button" className="block w-full text-left px-3 py-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-700"
            onClick={() => { const id = tryMenu.id; setTryMenu(null); setApiFor(apiFor === id ? '' : id); }}>
            {t(apiFor === tryMenu.id ? 'gw2.pro.apiClose' : 'gw2.pro.api')}
          </button>
          {tryMenu.remote ? (
            <button type="button" disabled={!tryMenu.online} className="block w-full text-left px-3 py-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-700 disabled:opacity-40"
              onClick={() => { const playId = tryMenu.playId; setTryMenu(null); navigate('/debug', { state: { agentId: playId } }); }}>
              {t('gw2.pro.tryPlay')}
            </button>
          ) : (
            <>
              {/* 新任务、继续上次会话都进游乐场，菜单里只留一个入口 */}
              <button type="button" className="block w-full text-left px-3 py-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-700"
                onClick={() => { setTryMenu(null); navigate('/debug', { state: { agentId: tryMenu.id } }); }}>
                {t('gw2.pro.tryPlay')}
              </button>
              <button type="button" className="block w-full text-left px-3 py-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-700"
                onClick={() => { setTryMenu(null); navigate('/resources', { state: { resourceType: 'assistant', selectKey: 'r-' + tryMenu.resourceId } }); }}>
                {t('gw2.pro.edit')}
              </button>
              {(tryMenu.apps && tryMenu.apps.length ? tryMenu.apps : [{ id: '', name: '' }]).map((app) => (
                <button key={app.id || 'app'} type="button" className="block w-full text-left px-3 py-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-700 truncate"
                  onClick={() => pasteOnApp(tryMenu, app.name)}>
                  {t('gw2.pro.tryPaste', { app: app.name || t('gw2.pro.tryApp') })}
                </button>
              ))}
            </>
          )}
        </div>
      )}
      {tasksFor && <TodayTaskList activeOnly={tasksFor.activeOnly} returnTab="pro" target={tasksFor.target} agentId={tasksFor.id} name={tasksFor.name} onClose={() => setTasksFor(null)} t={t} />}
      {tryNote && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-[60] max-w-[min(24rem,calc(100vw-2rem))] px-3 py-2 rounded-lg bg-zinc-900 text-white text-xs shadow-lg text-center">
          {tryNote}
        </div>
      )}
    </section>
  );
}

/** 下划线式标签栏：智能体页和模型页共用 */
export function SubTabBar({ items, value, onChange }) {
  return (
    <div role="tablist" className="flex gap-1 px-2.5 pt-2.5 border-b border-zinc-100 dark:border-white/[0.06] overflow-x-auto overflow-y-hidden">
      {items.map(it => (
        <button key={it.id} type="button" role="tab" aria-selected={value === it.id} onClick={() => onChange(it.id)}
          className={`${it.right ? 'ml-auto ' : ''}shrink-0 inline-flex items-center gap-1.5 min-h-[44px] md:min-h-[36px] px-3 border-b-2 text-xs font-medium ${value === it.id
            ? 'border-blue-500 text-zinc-900 dark:text-white'
            : 'border-transparent text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-200'}`}>
          {it.label}
          {it.badge ? <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-full ${it.tone === 'amber' ? 'bg-amber-50 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300' : 'bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-300'}`}>{it.badge}</span> : null}
        </button>
      ))}
    </div>
  );
}

/** 工具栏主按钮样式（同「新建应用」），给网关页其它地方复用 */
export const MAIN_BUTTON_CLASS = BTN_MAIN;
export { Toolbar as GatewayToolbar, BTN as ROW_BUTTON_CLASS };

/** 「智能体」标签里的分组：一次只看一组，页面不会太长 */
export function AgentsSubTabs({ tab, onTab, renderApps, renderRoutes, renderLoops, routeLog }) {
  const { t } = useLang();
  const location = useLocation();
  const setTab = onTab;
  // null：本机名单还没回来。先别用空名单去算「只在别的设备上」的，否则本机那几条会被重复计入。
  const [local, setLocal] = useState(null);
  // 通用智能体的行 id、未归档例程数。null 表示还没拉到。
  const [appsIds, setAppsIds] = useState(null);
  const [loopsN, setLoopsN] = useState(null);
  const [communityN, setCommunityN] = useState(0);
  const { mesh, showDev } = useDeviceColumn();
  const agentRoutes = useAgentRouteCount();
  const onGateway = location.pathname === '/gateway';
  useEffect(() => {
    if (!onGateway) return undefined;
    const api = agentApi();
    const pull = () => Promise.all([
      Promise.resolve(api.listAgents?.()).catch(() => null),
      Promise.resolve(api.listBlocked?.()).catch(() => null),
      Promise.resolve(api.externalList?.()).catch(() => null),
    ]).then(([l, bl, ex]) => {
      const blockedIds = new Set((bl?.agents || []).map(a => a.id));
      const pros = new Set((l?.agents || []).filter(a => a.type === 'assistant' && !a.guardian && a.id !== 'assistant:tb-guardian').map(a => a.id));
      for (const id of blockedIds) pros.add(id);
      const ext = ex?.agents || [];
      setLocal({ pro: [...pros], broken: blockedIds.size, ext: ext.map(a => a.id), pending: ext.filter(a => a.status === 'pending').length });
    });
    pull();
    window.addEventListener('tb:agent-list-changed', pull);
    return () => window.removeEventListener('tb:agent-list-changed', pull);
  }, [tab, onGateway]);
  useEffect(() => {
    if (!onGateway) return undefined;
    let alive = true;
    // 标签上的数字跟默认列表一致：最近用过的，不是整个市场
    const pull = () => Promise.resolve(agentApi().listRecentCommunity?.()).then((r) => {
      if (!alive) return;
      setCommunityN((r?.agents || []).length);
    }).catch(() => {});
    pull();
    window.addEventListener('tb:community-focus', pull);
    return () => { alive = false; window.removeEventListener('tb:community-focus', pull); };
  }, [tab, onGateway]);
  useEffect(() => {
    if (!onGateway) return undefined;
    let alive = true;
    const pullApps = () => Promise.resolve(getApps().list?.()).then(list => {
      if (!alive) return;
      const rows = (Array.isArray(list) ? list : []).filter(a => !a.draft);
      setAppsIds(rows.map(a => harnessIdOf(a) || a.id));
    }).catch(() => { if (alive) setAppsIds(prev => prev || []); });
    const pullLoops = () => loopApi('list').then(r => {
      if (!alive) return;
      setLoopsN((r?.loops || []).filter(x => !x.archived).length);
    }).catch(() => { if (alive) setLoopsN(prev => prev ?? 0); });
    pullApps();
    pullLoops();
    const off = getApps().onChanged?.(() => pullApps());
    const onLoops = (e) => { if (Number.isFinite(e.detail)) setLoopsN(e.detail); };
    window.addEventListener('tb:loops-count', onLoops);
    return () => {
      alive = false;
      if (typeof off === 'function') off();
      window.removeEventListener('tb:loops-count', onLoops);
    };
  }, [onGateway]);
  // 标题个数和下面列表一致：本机的，加上只在其他设备上的
  const remotePro = local && showDev ? remoteOnly(mesh.devices, 'assistants', local.pro) : [];
  const remoteExt = local && showDev ? remoteOnly(mesh.devices, 'externals', local.ext) : [];
  const remoteApps = appsIds && showDev ? remoteOnly(mesh.devices, 'apps', appsIds) : [];
  const proN = (local?.pro.length || 0) + remotePro.length;
  const extN = (local?.ext.length || 0) + remoteExt.length;
  const appsN = (appsIds?.length || 0) + remoteApps.length;

  const items = [
    { id: 'apps', label: t('gw2.generic.count', { n: appsN }), hint: t('gw2.generic.hint') },
    { id: 'pro', label: t('gw2.sub.pro', { n: proN }), badge: local?.broken ? t('gw2.pro.broken', { n: local.broken }) : '', tone: 'red' },
    { id: 'ext', label: t('gw2.sub.ext', { n: extN }), badge: local?.pending ? t('gw2.ext.pendingN', { n: local.pending }) : '', tone: 'amber' },
    { id: 'community', label: t('gw2.sub.community', { n: communityN }) },
    // 桌面端的路由与例程并排靠右，手机从工作台进入例程。例程不含已归档。
    ...(renderLoops ? [{ id: 'loops', label: t('loops.titleCount', { n: loopsN || 0 }), right: true }] : []),
    { id: 'routes', label: t('gw2.route.count', { n: agentRoutes }), right: !renderLoops },
    { id: 'gateway', label: t('gateway.log.title') },
  ];
  return (
    <div>
      <SubTabBar items={items} value={tab} onChange={setTab} />
      {tab === 'gateway' && routeLog}
      {tab === 'apps' && (
        <div>
          {renderApps()}
        </div>
      )}
      {tab === 'pro' && <div className="pt-1"><ProfessionalAgents /></div>}
      {tab === 'ext' && <div className="pt-1"><ExternalAgents /></div>}
      {tab === 'community' && <div className="pt-1"><CommunityAgents /></div>}
      {tab === 'routes' && renderRoutes && renderRoutes()}
      {tab === 'loops' && renderLoops?.()}
    </div>
  );
}

/** 让外部智能体通过 MCP 操作 Token Bank：默认关闭，用户按需给权限 */
function McpInline({ agent, gateway, t, onSaved }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const level = agent.mcpLevel || 'off';
  const url = `${gateway}/mcp`;
  const setLevel = async (lv) => {
    setBusy(true); setErr('');
    try {
      const r = await agentApi().externalSet?.(agent.id, 'mcp', { level: lv });
      if (!r?.success) throw new Error(r?.error || 'failed');
      onSaved?.();
    } catch (e) { setErr(e.message || String(e)); } finally { setBusy(false); }
  };
  // 发给它的话：MCP 地址、用注册时的 token 登录
  const prompt = t('gw2.ext.mcpPrompt', { url });
  const id = `mcp-${agent.id.replace(/[^a-z0-9-]/gi, '')}`;
  return (
    <div className="px-3 py-2.5 border-t border-zinc-100 dark:border-white/[0.06] text-xs space-y-2" onClick={e => e.stopPropagation()}>
      <p className="m-0 font-semibold text-zinc-700 dark:text-zinc-200">{t('gw2.ext.mcpTitle')}</p>
      <p className="m-0 text-zinc-500 dark:text-zinc-400">{t('gw2.ext.mcpHint', { name: agent.name })}</p>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={id} className="text-zinc-600 dark:text-zinc-300">{t('gw2.ext.mcpLevel')}</label>
        <select id={id} value={level} disabled={busy} onChange={(e) => setLevel(e.target.value)}
          className="tb-soft-field text-xs px-2 py-1 rounded-md">
          {['off', 'read', 'operate', 'full'].map(lv => <option key={lv} value={lv}>{t(`gw2.ext.mcpLv.${lv}`)}</option>)}
        </select>
        {level !== 'off' && agent.mcpCalls > 0 && <span className="text-zinc-500 dark:text-zinc-400">{t('gw2.ext.mcpUsed', { n: agent.mcpCalls, when: agoText(t, agent.lastMcpAt) })}</span>}
        {err && <span className="text-red-600 dark:text-red-400">{err}</span>}
      </div>
      <p className="m-0 text-zinc-500 dark:text-zinc-400">{t(`gw2.ext.mcpLvHint.${level}`)}</p>
      {level !== 'off' && (
        <div className="space-y-1">
          <span className="block text-zinc-600 dark:text-zinc-300">{t('gw2.ext.mcpSend')}</span>
          <span className="flex items-start gap-2 min-w-0">
            <pre className="m-0 flex-1 min-w-0 whitespace-pre-wrap break-all font-mono text-[11px] px-2 py-1.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">{prompt}</pre>
            <CopyText text={prompt} t={t} />
          </span>
        </div>
      )}
    </div>
  );
}

/** 外部智能体的 Webhook 唤醒：有新任务时网关主动通知它来取，不用等下一次轮询 */
function WebhookInline({ agent, gateway, t, onSaved }) {
  const wh = agent.webhook || null;
  const [url, setUrl] = useState(wh?.url || '');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState(null);   // { ok, text }
  // 手动改了 Webhook 后要告诉它：不然它要等下一次轮询才知道，这期间可能还按老办法收任务
  const [notify, setNotify] = useState('');
  // 手动设置：只给拿不到自己 Webhook 地址的智能体兜底；它说了要你来填时直接展开
  const [manual, setManual] = useState(!!agent.webhookWanted);
  const boxRef = useRef(null);
  // 等你填的时候，展开后直接滚到这里（上面是一大段接口说明）
  useEffect(() => { if (agent.webhookWanted) boxRef.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' }); }, [agent.webhookWanted]);
  const call = async (action, extra) => {
    setBusy(action); setMsg(null);
    try {
      const r = await agentApi().externalSet?.(agent.id, action, extra);
      if (!r?.success) throw new Error(r?.error || 'failed');
      return r;
    } catch (e) { setMsg({ ok: false, text: e.message || String(e) }); return null; } finally { setBusy(''); }
  };
  const save = async () => {
    const r = await call('webhook', { url: url.trim(), secret });
    if (r) {
      setSecret('');
      // 保存时网关已经往这个 Webhook 发了 tokenbank.webhook_configured：它马上就知道、切到 Webhook，不用你手动转告。
      // 发没发通就是这次的结果；没发通时不能告诉它「通了」
      setMsg(r.notice?.ok ? { ok: true, text: t('gw2.ext.whSavedOk', { name: agent.name }) } : { ok: false, text: t('gw2.ext.whSavedBad', { msg: r.notice?.message || '' }) });
      setNotify('');
      onSaved?.();
    }
  };
  const clear = async () => {
    const r = await call('webhook', { clear: true });
    if (r) {
      setUrl(''); setSecret(''); setMsg({ ok: true, text: t('gw2.ext.whCleared') });
      setNotify(t('gw2.ext.whNotifyOff', { gw: gateway || '', min: Math.round((agent.pollBaseSec || 300) / 60) || 5 }));
      onSaved?.();
    }
  };
  const test = async () => {
    const r = await call('webhookTest');
    if (r) { setMsg(r.result?.ok ? { ok: true, text: t('gw2.ext.whTestOk', { status: r.result.status || 200 }) } : { ok: false, text: r.result?.message || 'failed' }); onSaved?.(); }
  };
  const id = `wh-${agent.id.replace(/[^a-z0-9-]/gi, '')}`;
  const min = Math.round((agent.pollIntervalSec || agent.pollBaseSec || 300) / 60);
  const mode = !wh ? (agent.webhookWanted ? t('gw2.ext.modeWanted') : t('gw2.ext.modePoll', { min }))
    : wh.healthy ? t(wh.by === 'user' ? 'gw2.ext.modeWebhookUser' : 'gw2.ext.modeWebhookAgent')
      : t('gw2.ext.modeWebhookDown');
  return (
    <div ref={boxRef} className="px-3 py-2.5 border-t border-zinc-100 dark:border-white/[0.06] text-xs space-y-2" onClick={e => e.stopPropagation()}>
      <p className="m-0 font-semibold text-zinc-700 dark:text-zinc-200">{t('gw2.ext.whTitle')}</p>
      <p className={`m-0 ${wh && !wh.healthy ? 'text-red-600 dark:text-red-400' : agent.webhookWanted ? 'text-amber-700 dark:text-amber-300' : 'text-zinc-700 dark:text-zinc-200'}`}>{mode}</p>
      {wh && (
        <p className="m-0 text-zinc-500 dark:text-zinc-400 flex flex-wrap items-center gap-2 min-w-0">
          <span className="font-mono truncate min-w-0" title={wh.url}>{wh.url}</span>
          <span>
            {wh.lastError ? <span className="text-red-600 dark:text-red-400">{t('gw2.ext.whLastError', { msg: wh.lastError.message, when: agoText(t, wh.lastError.at) })}</span>
              : wh.lastOkAt ? t('gw2.ext.whLastOk', { n: wh.sent, when: agoText(t, wh.lastOkAt) }) : t('gw2.ext.whNever')}
          </span>
          <button type="button" className={BTN} disabled={!!busy} onClick={test}>{busy === 'webhookTest' ? t('gw2.ext.whTesting') : t('gw2.ext.whTest')}</button>
        </p>
      )}
      <p className="m-0 text-zinc-500 dark:text-zinc-400">{t('gw2.ext.whHint')}</p>
      {msg && !manual && <p className={`m-0 ${msg.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}>{msg.text}</p>}
      {notify && (
        <div className="rounded-lg px-3 py-2.5 bg-sky-500/10 space-y-1.5" role="status">
          <p className="m-0 font-medium text-sky-800 dark:text-sky-200">{t('gw2.ext.whNotifyTitle', { name: agent.name })}</p>
          <span className="flex items-start gap-2 min-w-0">
            <pre className="m-0 flex-1 min-w-0 whitespace-pre-wrap break-all font-mono text-[11px] px-2 py-1.5 rounded bg-white/70 dark:bg-zinc-900/60 text-zinc-600 dark:text-zinc-300">{notify}</pre>
            <CopyText text={notify} t={t} />
          </span>
          <button type="button" className="text-sky-700 dark:text-sky-300 hover:underline" onClick={() => setNotify('')}>{t('gw2.ext.whNotifyDone')}</button>
        </div>
      )}
      <button type="button" className="text-blue-600 dark:text-blue-400 hover:underline" aria-expanded={manual} onClick={() => setManual(v => !v)}>
        {manual ? t('gw2.ext.whManualHide') : t('gw2.ext.whManual')}
      </button>
      {manual && (
      <div className={`space-y-2 ${agent.webhookWanted ? 'rounded-lg px-3 py-2.5 bg-amber-500/10' : ''}`}>
      {/* 引导：去它所在的平台复制地址和密钥，填进来，发一条测试 */}
      <ol className="m-0 pl-4 list-decimal space-y-1 text-zinc-600 dark:text-zinc-300">
        <li>{t('gw2.ext.whGuide1', { name: agent.name })}</li>
        <li>{t('gw2.ext.whGuide2')}</li>
        <li>{t('gw2.ext.whGuide3')}</li>
      </ol>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={`${id}-url`} className="shrink-0 w-14 text-zinc-500 dark:text-zinc-400">{t('gw2.ext.whUrl')}</label>
        <input id={`${id}-url`} value={url} onChange={e => setUrl(e.target.value)} placeholder="https://…"
          className="tb-soft-field flex-1 min-w-[14rem] text-xs px-3 py-1.5 rounded-lg font-mono" />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={`${id}-secret`} className="shrink-0 w-14 text-zinc-500 dark:text-zinc-400">{t('gw2.ext.whSecret')}</label>
        <input id={`${id}-secret`} type="password" autoComplete="off" value={secret} onChange={e => setSecret(e.target.value)}
          placeholder={wh?.hasSecret ? t('gw2.ext.whSecretKeep', { tail: wh.secretTail }) : t('gw2.ext.whSecretPh')}
          className="tb-soft-field flex-1 min-w-[14rem] text-xs px-3 py-1.5 rounded-lg font-mono" />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={BTN_PRIMARY} disabled={!!busy || !url.trim()} onClick={save}>{t('common.save')}</button>
        {wh && <button type="button" className={BTN} disabled={!!busy} onClick={clear}>{t('gw2.ext.whClear')}</button>}
        {msg && <span className={msg.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}>{msg.text}</span>}
      </div>
      </div>
      )}
    </div>
  );
}

function agoText(t, ts) {
  if (!ts) return t('gw2.ext.never');
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return t('gw2.ext.secAgo', { n: s });
  if (s < 3600) return t('gw2.ext.minAgo', { n: Math.floor(s / 60) });
  return t('gw2.ext.hourAgo', { n: Math.floor(s / 3600) });
}

/** 外部智能体：自己注册进来、来网关取任务 */
export function ExternalAgents() {
  const { t } = useLang();
  const navigate = useNavigate();
  const [list, setList] = useState([]);
  const [pairing, setPairing] = useState(null);
  const [open, setOpen] = useState(false);
  const [stats, setStats] = useState({});
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [apiFor, setApiFor] = useState('');
  const [tasksFor, setTasksFor] = useState(null);
  const [tryMenu, setTryMenu] = useState(null);
  const [intervalMin, setIntervalMin] = useState(5);   // 轮询频率，默认 5 分钟
  useEffect(() => {
    if (!tryMenu) return undefined;
    const close = (e) => {
      if (e.target?.closest?.('[data-try-menu]')) return;
      setTryMenu(null);
    };
    const onKey = (e) => { if (e.key === 'Escape') setTryMenu(null); };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', onKey);
    };
  }, [tryMenu]);
  const openTryMenu = (e, a) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setTryMenu((prev) => (prev?.id === a.id ? null : {
      id: a.id,
      active: a.status === 'active',
      top: Math.min(rect.bottom + 4, Math.max(8, window.innerHeight - 180)),
      right: Math.max(8, window.innerWidth - rect.right),
    }));
  };
  // 只在其他设备上的外部智能体：使用菜单里放 API 接入和去游乐场
  const openRemoteTryMenu = (e, meshKey, playId, online) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setTryMenu((prev) => (prev?.id === meshKey ? null : {
      id: meshKey,
      playId,
      remote: true,
      online,
      top: Math.min(rect.bottom + 4, Math.max(8, window.innerHeight - 120)),
      right: Math.max(8, window.innerWidth - rect.right),
    }));
  };
  const load = useCallback(() => {
    Promise.resolve(agentApi().externalList?.()).then(r => {
      if (r?.success) {
        setList(r.agents || []);
        setPairing(r.pairing || null);
        if (r.pullIntervalSec) setIntervalMin(Math.max(1, Math.round(r.pullIntervalSec / 60)));
      }
    }).catch(() => {});
    Promise.resolve(agentApi().taskStats?.()).then(r => { if (r?.success) setStats(r.stats?.by_agent || {}); }).catch(() => {});
  }, []);
  useEffect(() => {
    load();
    const id = setInterval(load, 10000);   // 在线状态会变，过一会儿刷新一次
    return () => clearInterval(id);
  }, [load]);
  const act = async (id, action) => {
    if (action === 'remove' && !window.confirm(t('gw2.ext.removeConfirm'))) return;
    setBusy(id + action);
    try { await agentApi().externalSet?.(id, action); } finally { setBusy(''); load(); }
  };
  // 接在其他设备上的：到那台设备上移除，名单等设备描述更新后再刷
  const removeRemote = async (ra) => {
    if (!window.confirm(t('gw2.ext.removeConfirm'))) return;
    setBusy(ra.id + 'remove');
    setErr('');
    try {
      const r = await agentApi().externalRemoveRemote?.({ id: ra.id, deviceIds: ra.devices.map((d) => d.device_id) });
      if (r && r.success === false) {
        const raw = String(r.error || '');
        // 对端还是旧版本时，隧道会拒掉新路径
        if (/path not allowed over device mesh/i.test(raw)) {
          const device = ra.devices.map((d) => d.label).filter(Boolean).join('、') || t('mesh.otherDevices');
          throw new Error(t('gw2.ext.removeNeedUpdate', { device }));
        }
        throw new Error(raw || t('gw2.ext.removeFailed'));
      }
      await mesh.refresh?.();
      // 对端描述大约几秒才报到本机，再拉一次
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await mesh.refresh?.();
      window.dispatchEvent(new Event('tb:agent-list-changed'));
    } catch (e) {
      setErr(e?.message || t('gw2.ext.removeFailed'));
    } finally {
      setBusy('');
    }
  };
  const newCode = async () => {
    const r = await agentApi().externalPair?.();
    if (r?.success) setPairing(r.pairing);
    setOpen(true);
  };
  const saveInterval = async (raw) => {
    const min = Math.max(1, Math.min(360, Math.round(Number(raw) || 5)));
    setIntervalMin(min);
    const r = await agentApi().externalSet?.('', 'interval', { seconds: min * 60 });
    if (r?.pullIntervalSec) setIntervalMin(Math.max(1, Math.round(r.pullIntervalSec / 60)));
  };
  const pendingN = list.filter(a => a.status === 'pending').length;
  const rows = [...list].sort((a, b) => (b.status === 'pending') - (a.status === 'pending'));
  const gateway = (() => { try { const loc = backendLocation(); return `${loc.protocol}//${loc.hostname}:11430`; } catch { return 'http://127.0.0.1:11430'; } })();
  const skillUrl = `${gateway}/v1/agent/external/skill`;
  // 发给外部智能体的话：装技能、按技能接入；它自己判断用 Webhook 还是轮询
  const installPrompt = t('gw2.ext.installPrompt', { skill: skillUrl, gw: gateway, code: pairing?.code || t('gw2.ext.codePending') });
  const { mesh, showDev, GRID } = useDeviceColumn();
  const remoteExternals = showDev ? remoteOnly(mesh.devices, 'externals', list.map(a => a.id)) : [];
  return (
    <section className="px-2.5 py-3 min-w-0">
      <Toolbar main={<button type="button" className={BTN_MAIN} aria-expanded={open} onClick={() => (open ? setOpen(false) : newCode())}>{t('gw2.ext.connectPlus')}</button>}
        hint={t('gw2.ext.hint')} />

      {open && (
        <div className="mb-3 rounded-xl border border-sky-200/80 dark:border-sky-900/50 bg-sky-50/70 dark:bg-sky-950/20 px-3 py-2.5 space-y-2 text-xs text-zinc-700 dark:text-zinc-200">
          <ol className="m-0 pl-4 list-decimal space-y-2 leading-relaxed">
            <li>{t('gw2.ext.step1')}
              {/* 复制的是一段可以直接发给它的话：装技能、网关地址、配对码 */}
              <span className="flex items-start gap-2 mt-1 min-w-0">
                <pre className="m-0 flex-1 min-w-0 whitespace-pre-wrap break-all font-mono text-[11px] px-2 py-1.5 rounded bg-white/70 dark:bg-zinc-900/60 text-zinc-600 dark:text-zinc-300">{installPrompt}</pre>
                <CopyText text={installPrompt} t={t} />
              </span>
            </li>
            <li>{t('gw2.ext.step2')}
              <span className="flex flex-wrap items-center gap-2 mt-1">
                <strong className="text-base tracking-wider">{pairing?.code || '—'}</strong>
                {pairing?.code && <CopyText text={pairing.code} t={t} />}
                <button type="button" className={BTN} onClick={newCode}>{t('gw2.ext.newCode')}</button>
                <span className="text-zinc-500">{t('gw2.ext.codeTtl')}</span>
              </span>
            </li>
            <li>{t('gw2.ext.step3')}</li>
          </ol>
          <div className="space-y-1">
            <p className="m-0 font-semibold">{t('gw2.ext.modesTitle')}</p>
            <ul className="m-0 pl-4 list-disc space-y-1">
              <li>{t('gw2.ext.modeWebhookDesc')}</li>
              <li>
                {t('gw2.ext.modePollDesc')}
                <label className="inline-flex flex-wrap items-center gap-2 ml-1 text-zinc-600 dark:text-zinc-300">
                  <span>{t('gw2.ext.interval')}</span>
                  <input
                    type="number"
                    min="1"
                    max="360"
                    value={intervalMin}
                    onChange={(e) => setIntervalMin(e.target.value)}
                    onBlur={(e) => saveInterval(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                    className="w-16 text-right font-mono text-sm px-2 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-800 dark:text-zinc-100"
                  />
                  <span>{t('gw2.ext.intervalUnit')}</span>
                  <span className="text-zinc-400">{t('gw2.ext.intervalHint')}</span>
                </label>
              </li>
            </ul>
          </div>
          <p className="m-0 text-zinc-500 dark:text-zinc-400">{t('gw2.ext.network', { gw: gateway })}</p>
        </div>
      )}

      {/* 要用 Webhook、但地址和密钥得用户来填的：顶上提醒，点「去填」展开它那一行 */}
      {list.filter(a => a.status === 'active' && a.webhookWanted).map(a => (
        <div key={'want-' + a.id} className="mb-2 flex flex-wrap items-center gap-2 rounded-lg px-3 py-2 text-xs bg-amber-500/10 text-amber-800 dark:text-amber-200">
          <span>{t('gw2.ext.whWantedBanner', { name: a.name })}</span>
          <button type="button" className={BTN_PRIMARY} onClick={() => setApiFor(a.id)}>{t('gw2.ext.whWantedGo')}</button>
        </div>
      ))}
      {err && <p className="m-0 mb-2 text-xs text-red-600 dark:text-red-400" role="alert">{err}</p>}
      {rows.length === 0 && remoteExternals.length === 0 ? (
        <div className="py-6 text-center text-xs text-zinc-400">{t('gw2.ext.empty')}</div>
      ) : (
        <div className={SHELL} style={{ overflowX: 'auto' }}>
          <div className={`${HEAD} ${GRID}`}>
            <span>{t('gw2.col.agent')}</span><span>{t('gw2.col.state')}</span>{showDev && <span>{t('mesh.colDevice')}</span>}<span>{t('gw2.col.today')}</span>
            <span>{t('gw2.col.can')}</span><span className="text-right">{t('gw2.col.actions')}</span>
          </div>
          {rows.map(a => {
            const st = stats[a.id] || {};
            const pending = a.status === 'pending';
            return (
              <React.Fragment key={a.id}>
              <div
                className={`${ROW} ${GRID} cursor-pointer ${pending ? 'bg-amber-50/50 dark:bg-amber-950/10' : ''}`}
                onClick={() => setApiFor(apiFor === a.id ? '' : a.id)}
              >
                <NameCell name={a.name} meta={pending ? t('gw2.ext.applied', { code: a.pairingCode || '' }) : t('gw2.ext.since', { when: new Date(a.createdAt).toLocaleDateString() })} />
                <span className="min-w-0 text-xs">
                  {pending ? <Status tone="warn">{t('gw2.ext.pending')}</Status>
                    : a.status === 'disabled' ? <Status tone="off">{t('gw2.ext.disabled')}</Status>
                    : a.online ? <Status tone="ok">{t('gw2.ext.online')}</Status>
                    : <Status tone="off">{t('gw2.ext.offline')}</Status>}
                  {!pending && <span className={`block pl-3.5 ${META}`}>{t('gw2.ext.lastPull', { when: agoText(t, a.lastSeenAt) })}</span>}
                  {!pending && (a.pushOk > 0 || a.lastPushError) && (
                    <span className={`block pl-3.5 ${META}`}>{a.pushOk > 0 ? t('gw2.ext.pushes', { n: a.pushOk, when: agoText(t, a.lastPushAt) }) : ''}</span>
                  )}
                  {a.lastPushError && (
                    <span className="block text-red-600 dark:text-red-400" title={a.lastPushError.taskId}>{t('gw2.ext.pushRejected', { msg: a.lastPushError.message, when: agoText(t, a.lastPushError.at) })}</span>
                  )}
                  {a.skillOutdated && <span className="block text-amber-700 dark:text-amber-400" title={t('gw2.ext.skillOldHint')}>{t('gw2.ext.skillOld')}</span>}
                  {!pending && (() => {
                    // 接收方式单独一个标签：Webhook（叫醒它）还是轮询（它定时来取）
                    const tone = a.webhook && !a.webhook.healthy ? 'border-red-300 text-red-700 dark:border-red-800 dark:text-red-300'
                      : a.webhookWanted ? 'border-amber-300 text-amber-800 dark:border-amber-800 dark:text-amber-200'
                        : a.webhook ? 'border-blue-300 text-blue-700 dark:border-blue-800 dark:text-blue-300'
                          : 'border-zinc-300 text-zinc-600 dark:border-zinc-600 dark:text-zinc-300';
                    const text = a.webhookWanted ? t('gw2.ext.whBadge.wanted') : !a.webhook ? t('gw2.ext.whBadge.poll')
                      : a.webhook.healthy ? t('gw2.ext.whBadge.on') : t('gw2.ext.whBadge.err');
                    const title = a.webhook?.healthy ? t('gw2.ext.whBadge.onTitle')
                      : !a.webhook && !a.webhookWanted ? t('gw2.ext.whBadge.pollTitle', { min: Math.round((a.pollIntervalSec || 300) / 60) }) : (a.webhook?.lastError?.message || '');
                    return <span className={`inline-block mt-1 ml-3.5 px-1.5 rounded border text-[11px] leading-[18px] whitespace-nowrap ${tone}`} title={title}>{text}</span>;
                  })()}
                  {!pending && a.mcpLevel && a.mcpLevel !== 'off' && (
                    <span className="inline-block mt-1 ml-3.5 px-1.5 rounded border border-violet-300 text-violet-700 dark:border-violet-800 dark:text-violet-300 text-[11px] leading-[18px] whitespace-nowrap" title={t(`gw2.ext.mcpLvHint.${a.mcpLevel}`)}>
                      {t('gw2.ext.mcpBadge', { level: t(`gw2.ext.mcpLv.${a.mcpLevel}`) })}
                    </span>
                  )}
                </span>
                {showDev && <span className="min-w-0"><DeviceChips inspect devices={devicesHaving(mesh.devices, 'externals', a.id)} /></span>}
                <span className="min-w-0" onClick={e => e.stopPropagation()}>
                  <TodayCell st={st} onOpen={() => setTasksFor({ id: a.id, name: a.name })} t={t} />
                </span>
                <span className="text-xs text-zinc-600 dark:text-zinc-300 min-w-0">{a.description ? t('gw2.ext.says', { d: a.description }) : '—'}</span>
                <span className="flex flex-wrap gap-2 md:justify-end [&>*]:flex-1 md:[&>*]:flex-none" onClick={e => e.stopPropagation()}>
                  {pending ? (
                    <>
                      <button type="button" className={BTN_PRIMARY} disabled={!!busy} onClick={() => act(a.id, 'approve')}>{t('gw2.ext.allow')}</button>
                      <button type="button" className={BTN} disabled={!!busy} onClick={() => act(a.id, 'remove')}>{t('gw2.ext.deny')}</button>
                    </>
                  ) : (
                    <>
                      <button type="button" data-try-menu className={BTN} aria-expanded={tryMenu?.id === a.id} onClick={(e) => openTryMenu(e, a)}>{t('gw2.pro.try')}</button>
                      <span className="md:hidden"><AssetMoreMenu label={t('resources.moreActions')} items={[
                        {key:'toggle', label:t(a.status==='disabled'?'gw2.ext.enable':'gw2.ext.disable'), disabled:!!busy, onClick:()=>act(a.id,a.status==='disabled'?'enable':'disable')},
                        {key:'remove', label:t('gw2.ext.remove'), danger:true, disabled:!!busy, onClick:()=>act(a.id,'remove')},
                      ]}/></span>
                      <span className="hidden md:contents">
                      {a.status === 'disabled'
                        ? <button type="button" className={BTN} disabled={!!busy} onClick={() => act(a.id, 'enable')}>{t('gw2.ext.enable')}</button>
                        : <button type="button" className={BTN} disabled={!!busy} onClick={() => act(a.id, 'disable')}>{t('gw2.ext.disable')}</button>}
                      <button type="button" className={BTN_DANGER} disabled={!!busy} onClick={() => act(a.id, 'remove')}>{t('gw2.ext.remove')}</button>
                      </span>
                    </>
                  )}
                </span>
              </div>
              {apiFor === a.id && <AgentApiInline harnessId={a.id} note={t('gw2.api.extNote', { name: a.name })} kind="external" hint={t('gw2.api.hintExt')} t={t} />}
              {apiFor === a.id && !pending && <WebhookInline agent={a} gateway={gateway} t={t} onSaved={load} />}
              {apiFor === a.id && !pending && <McpInline agent={a} gateway={gateway} t={t} onSaved={load} />}
              </React.Fragment>
            );
          })}
          {/* 接在我其他设备上的外部智能体：在那台设备上管理，这里能直接派活 */}
          {remoteExternals.map(ra => {
            const anyOnline = ra.devices.some(d => d.online);
            const target = ra.devices.length === 1 ? `${ra.id}@mine/${ra.devices[0].label}` : `${ra.id}@mine`;
            const meshKey = `mesh:${ra.id}`;
            return (
              <React.Fragment key={'mesh-' + ra.id}>
              <div className={`${ROW} ${GRID} cursor-pointer`} onClick={() => setApiFor(apiFor === meshKey ? '' : meshKey)}>
                <NameCell name={ra.name} meta={t('mesh.otherDevices')} />
                <span className="min-w-0">{anyOnline ? <Status tone="ok">{t('mesh.statusRemote')}</Status> : <Status tone="off">{t('mesh.statusOffline')}</Status>}</span>
                <span className="min-w-0"><DeviceChips inspect devices={ra.devices} /></span>
                {/* 任务在那台设备上跑，点开后用明细看输入和输出 */}
                <span className="min-w-0 overflow-hidden" onClick={e => e.stopPropagation()}>
                  {stats[ra.id]?.tasks ? (
                    <TodayCell st={stats[ra.id]} onOpen={() => setTasksFor({ id: ra.id, name: ra.name, target })} t={t} />
                  ) : (
                    <button type="button" title={t('mesh.remoteTasksTitle')}
                      className="text-xs text-zinc-600 dark:text-zinc-300 rounded px-1 -mx-1 hover:bg-zinc-500/[0.06] dark:hover:bg-white/[0.06]"
                      onClick={() => setTasksFor({ id: ra.id, name: ra.name, target, days: 30 })}>
                      {t('mesh.remoteTasks')}
                    </button>
                  )}
                </span>
                <span className={META}>{t('mesh.routeOnDevice')}</span>
                <span className="flex flex-wrap gap-2 md:justify-end [&>*]:flex-1 md:[&>*]:flex-none" onClick={e => e.stopPropagation()}>
                  <button type="button" data-try-menu className={BTN} aria-expanded={tryMenu?.id === meshKey}
                    onClick={(e) => openRemoteTryMenu(e, meshKey, target, anyOnline)}>{t('gw2.pro.try')}</button>
                  <button type="button" className={BTN_DANGER} disabled={!!busy || !anyOnline} onClick={() => removeRemote(ra)}>{t('gw2.ext.remove')}</button>
                </span>
              </div>
              {apiFor === meshKey && <AgentApiInline harnessId={target} note={t('gw2.api.extNote', { name: ra.name })} kind="external" hint={t('gw2.api.hintExt')} t={t} />}
              </React.Fragment>
            );
          })}
        </div>
      )}
      {tryMenu && (
        <div
          data-try-menu
          className="fixed z-50 min-w-[11rem] rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 shadow-lg py-1 text-xs"
          style={{ top: tryMenu.top, right: tryMenu.right, maxHeight: Math.max(80, window.innerHeight - tryMenu.top - 8), overflowY: 'auto' }}
        >
          {/* API 接入合进使用菜单，行上不再单独放按钮 */}
          <button type="button" className="block w-full text-left px-3 py-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-700"
            onClick={() => { const id = tryMenu.id; setTryMenu(null); setApiFor(apiFor === id ? '' : id); }}>
            {t(apiFor === tryMenu.id ? 'gw2.pro.apiClose' : 'gw2.pro.api')}
          </button>
          <button type="button" disabled={(tryMenu.remote && !tryMenu.online) || tryMenu.active === false} className="block w-full text-left px-3 py-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-700 disabled:opacity-40"
            onClick={() => { const playId = tryMenu.playId || tryMenu.id; setTryMenu(null); navigate('/debug', { state: { agentId: playId } }); }}>
            {t('gw2.pro.tryPlay')}
          </button>
        </div>
      )}
      {tasksFor && <TodayTaskList activeOnly={tasksFor.activeOnly} returnTab="ext" target={tasksFor.target} agentId={tasksFor.id} name={tasksFor.name} initialDays={tasksFor.days} onClose={() => setTasksFor(null)} t={t} />}
    </section>
  );
}

/** 名片上的名字和出租人。展示名里的「昵称的」前缀拆开，和 community:<id>@用户名 同一套。 */
function communityOwnerName(a) {
  let owner = String(a?.owner_nickname || '').trim();
  const raw = String(a?.display_name || a?.name || '').trim();
  let name = raw;
  if (owner) {
    const prefix = `${owner}的`;
    if (name.startsWith(prefix)) name = name.slice(prefix.length).trim();
  } else {
    const m = raw.match(/^(.+?)的(.+)$/);
    if (m && m[2]) {
      owner = m[1].trim();
      name = m[2].trim();
    }
  }
  name = name || String(a?.name || '').trim() || a?.id || '';
  return { name, owner: owner.replace(/@/g, '') };
}

function communityHarness(a) {
  const { owner } = communityOwnerName(a);
  return owner ? `community:${a.id}@${owner}` : `community:${a.id}`;
}

// 从圈子等页面跳来时，先记下要展开的那一条（或搜索词）。这类跳转直接打开市场，否则默认只看最近用过的
let pendingCommunityId = '';
let pendingCommunityQuery = '';
let pendingCommunityMarket = false;
export function focusCommunityAgent(id, query, market) {
  pendingCommunityId = String(id || '');
  if (query) pendingCommunityQuery = String(query);
  if (market || query || id) pendingCommunityMarket = true;
  window.dispatchEvent(new Event('tb:community-focus'));
}

/** 自己这台机器上的名片不算社区智能体，本机的在专业智能体里用 */
function isOwnCommunityCard(a) {
  let mine = '';
  try { mine = String(window.electronAPI?.app?.getDeviceId?.() || ''); } catch { mine = ''; }
  const dev = String(a?.device_id || '');
  return !!(mine && dev && mine === dev);
}

/** 在线名片和公开库合并，同一 id 只留一条。在线的盖过库里那份离线名片。 */
async function loadCommunityCards() {
  let live = [];
  let credits = null;
  try {
    const r = await listCommunityAgents();
    // 这个接口只返回当前连着的节点，响应里往往不带 online。
    live = (r.data?.agents || []).filter((a) => a?.id).map((a) => ({ ...a, online: a.online !== false }));
    if (r.data?.credits_per_task != null) credits = r.data.credits_per_task;
  } catch { live = []; }
  const byId = new Map(live.map((a) => [a.id, a]));
  try {
    const pub = await listPublicCommunityAgents();
    for (const a of pub.data?.agents || []) {
      if (!a?.id || byId.has(a.id)) continue;
      byId.set(a.id, a);
    }
  } catch { /* 公开库失败时保留已经拿到的在线名片 */ }
  return { list: [...byId.values()], credits };
}

/** 社区智能体：和专业、外部同一张表。点一行展开 harness_id，使用则去游乐场。 */
export function CommunityAgents() {
  const { t } = useLang();
  const navigate = useNavigate();
  const [agents, setAgents] = useState([]);
  const [credits, setCredits] = useState(null);
  const [stats, setStats] = useState({});
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [query, setQuery] = useState('');
  // 默认只看最近用过的；点「市场」才拉出全部名片
  const [market, setMarket] = useState(false);
  const [recent, setRecent] = useState([]);
  const [apiFor, setApiFor] = useState('');
  const [tasksFor, setTasksFor] = useState(null);
  const [tryMenu, setTryMenu] = useState(null);
  const { showDev, GRID } = useDeviceColumn();

  const load = useCallback(() => {
    setErr('');
    if (pendingCommunityQuery) {
      setQuery(pendingCommunityQuery);
      pendingCommunityQuery = '';
    }
    if (pendingCommunityMarket) {
      setMarket(true);
      pendingCommunityMarket = false;
    }
    const recentJob = Promise.resolve(agentApi().listRecentCommunity?.()).then((r) => {
      setRecent(r?.agents || []);
    }).catch(() => setRecent([]));
    const cardsJob = loadCommunityCards().then(({ list, credits: cost }) => {
      setAgents(list);
      setCredits(cost);
      const want = pendingCommunityId;
      if (want) {
        const hit = list.find((a) => a.id === want || communityHarness(a) === want);
        if (hit) {
          setApiFor(communityHarness(hit));
          pendingCommunityId = '';
        }
      }
    }).catch((e) => setErr(e?.message || String(e))).finally(() => setLoading(false));
    const statsJob = Promise.resolve(agentApi().taskStats?.()).then((r) => {
      if (r?.success) setStats(r.stats?.by_agent || {});
    }).catch(() => {});
    return Promise.all([recentJob, cardsJob, statsJob]);
  }, []);

  // 对方上下线不会推过来，页面停在这里时隔一会儿重新拉。离开页面就停。
  useDisplayPolling(load, 10000);
  useEffect(() => {
    const onFocus = () => load();
    window.addEventListener('tb:community-focus', onFocus);
    return () => window.removeEventListener('tb:community-focus', onFocus);
  }, [load]);

  useEffect(() => {
    if (!tryMenu) return undefined;
    const close = (e) => {
      if (e.target?.closest?.('[data-try-menu]')) return;
      setTryMenu(null);
    };
    const onKey = (e) => { if (e.key === 'Escape') setTryMenu(null); };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', onKey);
    };
  }, [tryMenu]);

  const openTryMenu = (e, harness, name, offline) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setTryMenu((prev) => (prev?.id === harness ? null : {
      id: harness,
      name,
      offline: !!offline,
      top: Math.min(rect.bottom + 4, Math.max(8, window.innerHeight - 190)),
      right: Math.max(8, window.innerWidth - rect.right),
    }));
  };

  const openPlayground = async (a) => {
    const { name, owner } = communityOwnerName(a);
    let agentId = communityHarness(a);
    setTryMenu(null);
    try {
      const r = await window.electronAPI?.agent?.openCommunity?.({
        assistant_id: a.id,
        owner_nickname: owner,
        display_name: name,
        runtime: a.runtime,
        description: a.description,
      });
      if (r && r.success === false) throw new Error(r.error || t('contribute.hireSelf'));
      if (r?.agent?.id) agentId = r.agent.id;
    } catch (e) {
      setErr(e?.message || String(e));
      return;
    }
    navigate('/debug', { state: { agentId } });
  };

  // 从最近用过里拿掉；之后再用会重新出现
  const removeRecent = async (a, name) => {
    if (!window.confirm(t('gw2.community.removeConfirm', { name }))) return;
    setErr('');
    try {
      const r = await agentApi().forgetCommunity?.(a.id);
      if (r && r.success === false) throw new Error(r.error || t('gateway.common.deleteFailed'));
      if (apiFor === communityHarness(a)) setApiFor('');
      await load();
      window.dispatchEvent(new Event('tb:community-focus'));
    } catch (e) {
      setErr(e?.message || t('gateway.common.deleteFailed'));
    }
  };

  const q = query.trim().toLowerCase();
  const marketRows = agents.filter((a) => {
    if (isOwnCommunityCard(a)) return false;
    if (!q) return true;
    const { name, owner } = communityOwnerName(a);
    return [name, owner, a.runtime, a.description].some((v) => String(v || '').toLowerCase().includes(q));
  }).sort((x, y) => (Number(y.online !== false) - Number(x.online !== false)) || (Number(y.call_count) || 0) - (Number(x.call_count) || 0));
  // 最近用过的顺序保持接口返回的先后。名片还在就补上在线和调用次数，不在就按离线显示
  const recentRows = recent.map((h) => {
    const aid = h.assistantId || h.assistant_id;
    const owner = String(h.owner || h.owner_nickname || '').trim().toLowerCase();
    const card = agents.find((a) => {
      if (!aid || a.id !== aid) return false;
      if (!owner) return true;
      return communityOwnerName(a).owner.toLowerCase() === owner;
    });
    if (card) return isOwnCommunityCard(card) ? null : card;
    return {
      id: aid,
      owner_nickname: h.owner || h.owner_nickname || '',
      display_name: h.name || h.display_name || aid,
      description: h.description || '',
      runtime: h.runtimeAgentId || h.runtime || '',
      online: false,
    };
  }).filter((a) => a && a.id);
  const rows = market ? marketRows : recentRows;

  const hint = market
    ? (credits != null ? t('gw2.community.hintCost', { n: credits }) : t('gw2.community.hint'))
    : t('gw2.community.recentHint');

  return (
    <section className="px-2.5 py-3 min-w-0">
      <Toolbar
        hint={hint}
        main={market ? (
          <button type="button" className={BTN} onClick={() => { setMarket(false); setQuery(''); }}>{t('gw2.community.recent')}</button>
        ) : (
          <button type="button" className={BTN_MAIN} onClick={() => setMarket(true)}>{t('gw2.community.market')}</button>
        )}
        right={market ? (
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('gw2.community.search')}
            className="w-44 max-w-full text-xs px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-800 dark:text-zinc-100"
          />
        ) : null}
      />
      {err && <p className="m-0 mb-2 text-xs text-red-600 dark:text-red-400" role="alert">{err}</p>}
      {loading && rows.length === 0 ? (
        <div className="py-6 text-center text-xs text-zinc-400">{t('gw2.community.loading')}</div>
      ) : rows.length === 0 ? (
        <div className="py-6 text-center text-xs text-zinc-400">{!market ? t('gw2.community.recentEmpty') : (q ? t('gw2.community.none') : t('gw2.community.empty'))}</div>
      ) : (
        <div className={SHELL}>
          <div className={`${HEAD} ${GRID}`}>
            <span>{t('gw2.col.agent')}</span>
            <span>{t('gw2.col.state')}</span>
            {showDev && <span>{t('mesh.colDevice')}</span>}
            <span>{t('gw2.col.today')}</span>
            <span>{t('gw2.col.calls')}</span>
            <span className="text-right">{t('gw2.col.actions')}</span>
          </div>
          {rows.map((a) => {
            const { name, owner } = communityOwnerName(a);
            const harness = communityHarness(a);
            const offline = a.online === false;
            const statKey = [harness, a.id, `community:${a.id}`].find((k) => stats[k]?.tasks) || harness;
            const calls = Number(a.call_count) || 0;
            const rate = Number(a.success_rate);
            const rateLabel = a.success_rate != null && Number.isFinite(rate) ? t('contribute.successRate', { n: Math.round(rate * 100) }) : '';
            return (
              <React.Fragment key={`${a.worker_id || ''}:${communityHarness(a)}`}>
                <div
                  className={`${ROW} ${GRID} cursor-pointer`}
                  onClick={() => setApiFor(apiFor === harness ? '' : harness)}
                >
                  <NameCell name={owner ? `${owner}/${name}` : name} meta={a.description || a.runtime || ''} />
                  <span className="min-w-0">
                    {offline ? <Status tone="off">{t('gw2.community.offline')}</Status> : <Status tone="ok">{t('gw2.community.online')}</Status>}
                  </span>
                  {showDev && <span className={`min-w-0 ${META}`}>{t('gw2.community.theirDevice')}</span>}
                  <span className="min-w-0" onClick={(e) => e.stopPropagation()}>
                    <TodayCell st={stats[statKey] || {}} onOpen={() => setTasksFor({ id: statKey, target: harness, name })} t={t} />
                  </span>
                  <span className={`text-xs text-zinc-600 dark:text-zinc-300 min-w-0 truncate ${META}`}>
                    {calls ? t('gw2.community.calls', { n: calls }) : '—'}
                    {rateLabel ? ` · ${rateLabel}` : ''}
                  </span>
                  <span className="flex flex-wrap gap-2 md:justify-end [&>*]:flex-1 md:[&>*]:flex-none" onClick={(e) => e.stopPropagation()}>
                    <button type="button" data-try-menu className={BTN} aria-expanded={tryMenu?.id === harness} onClick={(e) => openTryMenu(e, harness, name, offline)}>
                      {t('gw2.pro.try')}
                    </button>
                    {/* 最近用过的可以移出名单；市场里的名片不是自己的，不放删除 */}
                    {!market && (
                      <>
                          <span className="md:hidden"><AssetMoreMenu label={t('resources.moreActions')} items={[
                            { key:'delete', label:t('gateway.common.delete'), danger:true, onClick:()=>removeRecent(a, name) },
                          ]}/></span>
                          <button type="button" className={`${BTN_DANGER} hidden md:inline-flex`} onClick={() => removeRecent(a, name)}>{t('gateway.common.delete')}</button>
                        </>
                    )}
                  </span>
                </div>
                {apiFor === harness && (
                  <AgentApiInline
                    harnessId={harness}
                    note={t('gw2.community.note', { name, owner: owner || t('gw2.community.ownerUnknown') })}
                    kind="community" hint={t('gw2.api.hintCommunity')}
                    t={t}
                  />
                )}
              </React.Fragment>
            );
          })}
        </div>
      )}
      {tryMenu && (
        <div
          data-try-menu
          className="fixed z-50 min-w-[11rem] rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 shadow-lg py-1 text-xs"
          style={{ top: tryMenu.top, right: tryMenu.right }}
        >
          {/* API 接入合进使用菜单，行上不再单独放按钮 */}
          <button type="button" className="block w-full text-left px-3 py-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-700"
            onClick={() => { const id = tryMenu.id; setTryMenu(null); setApiFor(apiFor === id ? '' : id); }}>
            {t(apiFor === tryMenu.id ? 'gw2.pro.apiClose' : 'gw2.pro.api')}
          </button>
          <button type="button" disabled={!!tryMenu.offline} className="block w-full text-left px-3 py-1.5 hover:bg-zinc-50 dark:hover:bg-zinc-700 disabled:opacity-40"
            onClick={() => {
              const a = rows.find((x) => communityHarness(x) === tryMenu.id);
              if (a) openPlayground(a);
            }}>
            {t('gw2.pro.tryPlay')}
          </button>
        </div>
      )}
      {tasksFor && <TodayTaskList returnTab="community" target={tasksFor.target} agentId={tasksFor.id} name={tasksFor.name} onClose={() => setTasksFor(null)} t={t} />}
    </section>
  );
}

const MAIN_CHOICES = ['', 'claude-code', 'codex', 'cursor', 'pi'];

function RouteEditor({ route, agents, onSave, onCancel, t }) {
  const [name, setName] = useState(route.name || '');
  const [mainAgentId, setMain] = useState(route.mainAgentId || '');
  const [rules, setRules] = useState(route.rules?.length ? route.rules : []);
  const [draft, setDraft] = useState('');
  const [all, setAll] = useState(!Array.isArray(route.candidates));
  const [picked, setPicked] = useState(new Set(route.candidates || []));
  // 社区智能体（按次扣积分）：mine 不派 / recent 最近用过的（默认）/ market 再加市场检索
  const [scope, setScope] = useState(route.communityScope || (route.allowHired === false ? 'mine' : 'recent'));
  const [exclude, setExclude] = useState(new Set(route.communityExclude || []));
  const [recent, setRecent] = useState([]);
  const [minRate, setMinRate] = useState(route.market?.minSuccessRate ?? 90);
  const [circlesOnly, setCirclesOnly] = useState(!!route.market?.circlesOnly);
  const [maxResults, setMaxResults] = useState(route.market?.maxResults || 3);
  const [excludeOwners, setExcludeOwners] = useState((route.market?.excludeOwners || []).map(o => `@${o}`).join(', '));
  useEffect(() => {
    let alive = true;
    agentApi().routesRecentCommunity?.().then((r) => { if (alive && r?.success) setRecent(r.agents || []); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  const [whenNone, setWhenNone] = useState(route.whenNone || 'self');
  // 验收：命令 或 审查智能体（二选一），不过最多返工几次；预算：最多派几次、调用几次社区智能体（0 = 不限）
  const [verifyKind, setVerifyKind] = useState(route.verify?.command ? 'command' : (route.verify?.reviewer ? 'reviewer' : 'none'));
  const [verifyCmd, setVerifyCmd] = useState(route.verify?.command || '');
  const [reviewer, setReviewer] = useState(route.verify?.reviewer || '');
  const [maxRework, setMaxRework] = useState(route.verify?.maxRework ?? 1);
  const [maxDispatches, setMaxDispatches] = useState(route.budget?.maxDispatches || 0);
  const [maxCommunity, setMaxCommunity] = useState(route.budget?.maxCommunityCalls ?? route.budget?.maxHires ?? 5);
  const [onLimit, setOnLimit] = useState(route.budget?.onCommunityLimit || 'ask');
  const [saving, setSaving] = useState(false);
  const pickable = agents.filter(a => a && !a.guardian && a.id !== 'assistant:tb-guardian' && a.type !== 'community' && !(a.type === 'cli' && a.installed === false));
  const kindOf = (a) => (a.type === 'assistant' ? t('gw2.kind.pro') : a.type === 'external' ? t('gw2.kind.ext') : t('gw2.kind.app'));
  const addRule = () => { const r = draft.trim(); if (r) { setRules([...rules, r]); setDraft(''); } };
  const save = async () => {
    setSaving(true);
    try {
      await onSave({
        ...route, name: name.trim() || route.name, mainAgentId, rules, candidates: all ? null : [...picked], whenNone,
        communityScope: scope,
        communityExclude: [...exclude],
        market: { minSuccessRate: Number(minRate) || 0, circlesOnly, maxResults: Number(maxResults) || 3, excludeOwners },
        verify: {
          command: verifyKind === 'command' ? verifyCmd.trim() : '',
          reviewer: verifyKind === 'reviewer' ? reviewer : '',
          maxRework: Number(maxRework) || 0,
        },
        budget: { maxDispatches: Number(maxDispatches) || 0, maxCommunityCalls: Number(maxCommunity) || 0, onCommunityLimit: onLimit },
      });
    } finally { setSaving(false); }
  };
  const label = 'block text-xs font-semibold text-zinc-700 dark:text-zinc-200';
  return (
    <div className="mt-2 md:mt-0 md:mx-3 md:mb-3 p-3 rounded-xl border border-blue-200 dark:border-blue-900/50 bg-white/80 dark:bg-zinc-900/60 space-y-3 text-xs">
      <div className="flex flex-col md:flex-row md:flex-wrap md:items-center gap-3">
        <label className="flex flex-col md:flex-row md:items-center gap-1.5 text-zinc-500">{t('gw2.route.name')}
          <input value={name} onChange={e => setName(e.target.value)} disabled={route.builtin}
            className="min-h-[44px] md:min-h-[32px] md:w-44 px-2.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-sm md:text-xs text-zinc-900 dark:text-zinc-100 disabled:opacity-60" />
        </label>
        {route.id && <span className="flex items-center gap-2 text-zinc-500 min-w-0">harness_id <Code>{route.id}</Code><CopyText text={route.id} t={t} /></span>}
        <label className="flex flex-col md:flex-row md:items-center gap-1.5 text-zinc-500">{t('gw2.route.main')}
          <select value={mainAgentId} onChange={e => setMain(e.target.value)}
            className="min-h-[44px] md:min-h-[32px] px-2 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-sm md:text-xs text-zinc-900 dark:text-zinc-100">
            {MAIN_CHOICES.map(id => <option key={id || 'auto'} value={id}>{id ? (agents.find(a => a.id === id)?.name || id) : t('gw2.route.mainAuto')}</option>)}
          </select>
        </label>
      </div>

      <div className="space-y-1.5">
        <span className={label}>{t('gw2.route.rules')} <span className="font-normal text-zinc-500">{t('gw2.route.rulesHint')}</span></span>
        <ol className="m-0 pl-4 space-y-1.5">
          {rules.map((r, i) => (
            <li key={i} className="flex items-center gap-2">
              <span className="flex-1 min-w-0 px-2.5 py-2 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-800 dark:text-zinc-100">{r}</span>
              <button type="button" aria-label={t('gw2.route.delRule')} className="min-h-[44px] md:min-h-[30px] px-2 text-zinc-500 hover:text-red-600" onClick={() => setRules(rules.filter((_, j) => j !== i))}>{t('gw2.route.del')}</button>
            </li>
          ))}
          <li className="flex items-center gap-2 text-zinc-500 dark:text-zinc-400">
            <span className="flex-1 px-2.5 py-2 rounded-lg border border-dashed border-zinc-200 dark:border-zinc-700 bg-zinc-50/70 dark:bg-zinc-800/40">{t('gw2.route.builtinRule')}</span>
            <span className="text-[11px] whitespace-nowrap">{t('gw2.route.builtin')}</span>
          </li>
        </ol>
        <div className="flex flex-col md:flex-row gap-2">
          <input value={draft} onChange={e => setDraft(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addRule(); } }}
            placeholder={t('gw2.route.rulePh')}
            className="flex-1 min-h-[44px] md:min-h-[32px] px-2.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-sm md:text-xs text-zinc-900 dark:text-zinc-100" />
          <button type="button" className={BTN} onClick={addRule} disabled={!draft.trim()}>{t('gw2.route.addRule')}</button>
        </div>
      </div>

      <div className="space-y-1.5">
        <span className={label}>{t('gw2.route.can')} <span className="font-normal text-zinc-500">{t('gw2.route.canHint')}</span></span>
        <label className="flex items-center gap-2 min-h-[44px] md:min-h-[28px]"><input type="checkbox" className="w-[18px] h-[18px] md:w-4 md:h-4" checked={all} onChange={e => setAll(e.target.checked)} />{t('gw2.route.all')}</label>
        {!all && (
          <div className="flex flex-wrap gap-1.5">
            {pickable.map(a => {
              const on = picked.has(a.id);
              return (
                <label key={a.id} className={`inline-flex items-center gap-1.5 min-h-[44px] md:min-h-[32px] px-2.5 rounded-lg border ${on ? 'border-blue-300 bg-blue-50 dark:border-blue-800 dark:bg-blue-950/30' : 'border-zinc-200 dark:border-zinc-700'}`}>
                  <input type="checkbox" className="w-[18px] h-[18px] md:w-4 md:h-4" checked={on} onChange={() => {
                    const n = new Set(picked); if (on) n.delete(a.id); else n.add(a.id); setPicked(n);
                  }} />
                  {a.name}<span className="text-zinc-400">{kindOf(a)}</span>
                </label>
              );
            })}
          </div>
        )}
        <div className="space-y-1.5 pt-1">
          <span className="text-zinc-500">{t('gw2.route.community')} <span className="text-amber-700 dark:text-amber-400">{t('gw2.route.hiredCost')}</span></span>
          {['mine', 'recent', 'market'].map(k => (
            <label key={k} className={`flex items-start gap-2 min-h-[44px] md:min-h-[28px] px-2.5 py-2 rounded-lg border ${scope === k ? 'border-blue-300 bg-blue-50 dark:border-blue-800 dark:bg-blue-950/30' : 'border-zinc-200 dark:border-zinc-700'}`}>
              <input type="radio" className="mt-0.5 w-[18px] h-[18px] md:w-4 md:h-4" checked={scope === k} onChange={() => setScope(k)} />
              <span className="flex flex-col gap-0.5">
                <span className="text-zinc-800 dark:text-zinc-100">{t(`gw2.route.scope_${k}`)}</span>
                <span className="text-zinc-500">{t(`gw2.route.scope_${k}Hint`)}</span>
              </span>
            </label>
          ))}
          {scope !== 'mine' && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-zinc-500">{t('gw2.route.recentList')}</span>
              {recent.length ? recent.map(a => {
                const off = exclude.has(a.id);
                return (
                  <button key={a.id} type="button" title={a.id}
                    aria-pressed={!off}
                    onClick={() => { const n = new Set(exclude); if (off) n.delete(a.id); else n.add(a.id); setExclude(n); }}
                    className={`inline-flex items-center gap-1 min-h-[44px] md:min-h-[28px] px-2.5 rounded-full border ${off ? 'border-zinc-200 dark:border-zinc-700 text-zinc-400 line-through' : 'border-blue-200 bg-blue-50 text-blue-800 dark:border-blue-900 dark:bg-blue-950/30 dark:text-blue-200'}`}>
                    {a.name}{a.owner ? ` @${a.owner}` : ''}
                  </button>
                );
              }) : <span className="text-zinc-400">{t('gw2.route.recentNone')}</span>}
            </div>
          )}
          {scope === 'market' && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2 p-2.5 rounded-lg border border-blue-100 dark:border-blue-900/40">
              <label className="flex flex-col gap-1 text-zinc-500">{t('gw2.route.minRate')}
                <select value={minRate} onChange={e => setMinRate(Number(e.target.value))} className="min-h-[44px] md:min-h-[32px] px-2.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-sm md:text-xs text-zinc-900 dark:text-zinc-100">
                  {[90, 80, 0].map(v => <option key={v} value={v}>{v ? `${v}%` : t('gw2.route.noLimit')}</option>)}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-zinc-500">{t('gw2.route.searchIn')}
                <select value={circlesOnly ? 'circles' : 'all'} onChange={e => setCirclesOnly(e.target.value === 'circles')} className="min-h-[44px] md:min-h-[32px] px-2.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-sm md:text-xs text-zinc-900 dark:text-zinc-100">
                  <option value="all">{t('gw2.route.searchAll')}</option>
                  <option value="circles">{t('gw2.route.searchCircles')}</option>
                </select>
              </label>
              <label className="flex flex-col gap-1 text-zinc-500">{t('gw2.route.maxResults')}
                <input type="number" min={1} max={5} value={maxResults} onChange={e => setMaxResults(e.target.value)} className="w-24 min-h-[44px] md:min-h-[32px] px-2.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-sm md:text-xs text-zinc-900 dark:text-zinc-100" />
              </label>
              <label className="flex flex-col gap-1 text-zinc-500">{t('gw2.route.excludeOwners')}
                <input value={excludeOwners} onChange={e => setExcludeOwners(e.target.value)} placeholder="@ada, @leo" className="min-h-[44px] md:min-h-[32px] px-2.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-sm md:text-xs text-zinc-900 dark:text-zinc-100" />
              </label>
            </div>
          )}
        </div>
      </div>

      <div className="flex flex-col md:flex-row md:items-center gap-1 md:gap-3 text-zinc-700 dark:text-zinc-200">
        <span className="text-zinc-500">{t('gw2.route.none')}</span>
        <label className="flex items-center gap-2 min-h-[44px] md:min-h-[28px]"><input type="radio" className="w-[18px] h-[18px] md:w-4 md:h-4" checked={whenNone === 'self'} onChange={() => setWhenNone('self')} />{t('gw2.route.noneSelf')}</label>
        <label className="flex items-center gap-2 min-h-[44px] md:min-h-[28px]"><input type="radio" className="w-[18px] h-[18px] md:w-4 md:h-4" checked={whenNone === 'error'} onChange={() => setWhenNone('error')} />{t('gw2.route.noneError')}</label>
      </div>

      <div className="space-y-1.5">
        <span className={label}>{t('gw2.route.verify')} <span className="font-normal text-zinc-500">{t('gw2.route.verifyHint')}</span></span>
        <div className="flex flex-col md:flex-row md:flex-wrap md:items-center gap-1 md:gap-3 text-zinc-700 dark:text-zinc-200">
          {['none', 'command', 'reviewer'].map(k => (
            <label key={k} className="flex items-center gap-2 min-h-[44px] md:min-h-[28px]">
              <input type="radio" className="w-[18px] h-[18px] md:w-4 md:h-4" checked={verifyKind === k} onChange={() => setVerifyKind(k)} />{t(`gw2.route.verify_${k}`)}
            </label>
          ))}
        </div>
        {verifyKind === 'command' && (
          <input value={verifyCmd} onChange={e => setVerifyCmd(e.target.value)} placeholder={t('gw2.route.verifyCmdPh')}
            className="w-full font-mono min-h-[44px] md:min-h-[32px] px-2.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-sm md:text-xs text-zinc-900 dark:text-zinc-100" />
        )}
        {verifyKind === 'reviewer' && (
          <select value={reviewer} onChange={e => setReviewer(e.target.value)} className="min-h-[44px] md:min-h-[32px] px-2.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-sm md:text-xs text-zinc-900 dark:text-zinc-100">
            <option value="">{t('gw2.route.reviewerPick')}</option>
            {pickable.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        )}
        {verifyKind !== 'none' && (
          <label className="flex items-center gap-2 text-zinc-500">{t('gw2.route.maxRework')}
            <input type="number" min={0} max={5} value={maxRework} onChange={e => setMaxRework(e.target.value)} className="w-20 min-h-[44px] md:min-h-[32px] px-2.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-sm md:text-xs text-zinc-900 dark:text-zinc-100" />
          </label>
        )}
      </div>

      <div className="space-y-1.5">
        <span className={label}>{t('gw2.route.budget')} <span className="font-normal text-zinc-500">{t('gw2.route.budgetHint')}</span></span>
        <div className="flex flex-col md:flex-row md:items-center gap-2 md:gap-4 text-zinc-500">
          <label className="flex items-center gap-2">{t('gw2.route.maxDispatches')}
            <input type="number" min={0} max={500} value={maxDispatches} onChange={e => setMaxDispatches(e.target.value)} className="w-20 min-h-[44px] md:min-h-[32px] px-2.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-sm md:text-xs text-zinc-900 dark:text-zinc-100" />
          </label>
          <label className="flex items-center gap-2">{t('gw2.route.maxCommunity')}
            <input type="number" min={0} max={500} value={maxCommunity} onChange={e => setMaxCommunity(e.target.value)} className="w-20 min-h-[44px] md:min-h-[32px] px-2.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-sm md:text-xs text-zinc-900 dark:text-zinc-100" />
          </label>
          <label className="flex items-center gap-2">{t('gw2.route.onLimit')}
            <select value={onLimit} onChange={e => setOnLimit(e.target.value)} className="min-h-[44px] md:min-h-[32px] px-2.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-sm md:text-xs text-zinc-900 dark:text-zinc-100">
              <option value="ask">{t('gw2.route.onLimitAsk')}</option>
              <option value="self">{t('gw2.route.onLimitSelf')}</option>
            </select>
          </label>
        </div>
      </div>

      <div className="flex flex-col md:flex-row md:items-center gap-2 pt-2 border-t border-zinc-100 dark:border-white/[0.06]">
        <span className="text-zinc-500 dark:text-zinc-400 md:flex-1">{t('gw2.route.seeInPlay')}</span>
        <div className="flex gap-2 [&>*]:flex-1 md:[&>*]:flex-none">
          <button type="button" className={BTN} onClick={onCancel}>{t('gw2.cancel')}</button>
          <button type="button" className={BTN_PRIMARY} onClick={save} disabled={saving}>{saving ? '…' : t('gw2.save')}</button>
        </div>
      </div>
    </div>
  );
}

const TEAM_STATUS_CLS = {
  running: 'text-blue-600 dark:text-blue-400',
  delivered: 'text-emerald-600 dark:text-emerald-400',
  failed: 'text-red-600 dark:text-red-400',
  cancelled: 'text-zinc-500',
};
const fmtTime = (ts) => (ts ? new Date(ts).toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');
const fmtClock = (ts) => (ts ? new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '');

/** 一条智能体路由最近派过的几批任务 */
function RouteTeams({ routeId, onOpen, t }) {
  const [teams, setTeams] = useState(null);
  useEffect(() => {
    Promise.resolve(agentApi().teamsList?.({ routeId, limit: 8 }))
      .then(r => setTeams(r?.success ? r.teams : []))
      .catch(() => setTeams([]));
  }, [routeId]);
  if (teams == null) return <div className="px-4 py-2 text-[11px] text-zinc-400">{t('gw2.task.loading')}</div>;
  if (!teams.length) return <div className="px-4 py-2 text-[11px] text-zinc-400">{t('gw2.team.empty')}</div>;
  return (
    <ul className="m-0 px-2 py-1 list-none space-y-1">
      {teams.map(tm => (
        <li key={tm.id}>
          <button type="button" onClick={() => onOpen(tm.id)}
            className="w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-left text-xs hover:bg-black/[0.04] dark:hover:bg-white/[0.05]">
            <span className={`shrink-0 font-medium ${TEAM_STATUS_CLS[tm.status] || ''}`}>{t(`gw2.team.status_${tm.status}`)}</span>
            <span className="flex-1 min-w-0 truncate text-zinc-700 dark:text-zinc-200">{tm.prompt}</span>
            {tm.verified != null && <span className={`shrink-0 ${tm.verified ? 'text-emerald-600' : 'text-red-500'}`}>{tm.verified ? t('gw2.team.verifyOk') : t('gw2.team.verifyNo')}</span>}
            <span className="shrink-0 text-zinc-400 tabular-nums">{t('gw2.team.dispatches', { n: tm.counts?.dispatch || 0 })}</span>
            <span className="shrink-0 text-zinc-400 tabular-nums">{fmtTime(tm.createdAt)}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/** 一批任务的协作过程：任务树、计划、协作区留言、时间线（可回放） */
function TeamView({ teamId, onClose, t }) {
  const [team, setTeam] = useState(null);
  const [err, setErr] = useState('');
  const [cursor, setCursor] = useState(-1);   // 回放到第几条；-1 = 全部显示
  const timer = useRef(null);
  useEffect(() => {
    Promise.resolve(agentApi().teamView?.(teamId))
      .then(r => { if (r?.success) setTeam(r.team); else setErr(r?.error || 'error'); })
      .catch(e => setErr(e.message));
    return () => clearInterval(timer.current);
  }, [teamId]);
  const timeline = team?.timeline || [];
  const replay = () => {
    clearInterval(timer.current);
    setCursor(0);
    timer.current = setInterval(() => {
      setCursor(c => {
        if (c + 1 >= timeline.length) { clearInterval(timer.current); return -1; }
        return c + 1;
      });
    }, 700);
  };
  const until = cursor >= 0 ? (timeline[cursor]?.at || 0) : Infinity;
  const nodeShown = (n) => n.depth === 0 || (n.created_at || 0) <= until;
  const nodeStatus = (n) => (cursor >= 0 && (!n.completed_at || n.completed_at > until) ? 'running' : n.status);
  const head = 'text-xs font-semibold text-zinc-700 dark:text-zinc-200 mb-1.5';
  return createPortal(
    <div className="electron-no-drag fixed inset-0 z-[80] flex items-center justify-center bg-black/40" onClick={onClose}>
      <div className="bg-white dark:bg-zinc-800 rounded-2xl shadow-2xl border border-zinc-200 dark:border-zinc-700 w-full max-w-4xl mx-4 max-h-[92vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-3 px-5 py-4 border-b border-zinc-200 dark:border-zinc-700 sticky top-0 bg-white dark:bg-zinc-800 z-10">
          <h3 className="text-sm font-semibold text-zinc-800 dark:text-zinc-100 flex-1 min-w-0 truncate">{t('gw2.team.title')}</h3>
          {timeline.length > 1 && <button type="button" className={BTN} onClick={replay}>{cursor >= 0 ? t('gw2.team.replaying', { i: cursor + 1, n: timeline.length }) : t('gw2.team.replay')}</button>}
          <button type="button" onClick={onClose} className="text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-300 text-lg">✕</button>
        </div>
        {err ? <div className="py-16 text-center text-xs text-red-600">{err}</div> : !team ? (
          <div className="py-16 text-center text-xs text-zinc-400">{t('gw2.task.loading')}</div>
        ) : (
          <div className="p-5 space-y-5 text-xs">
            <div className="space-y-1">
              <p className="m-0 text-zinc-800 dark:text-zinc-100 whitespace-pre-wrap">{team.prompt}</p>
              <p className="m-0 text-zinc-500 flex flex-wrap gap-x-3">
                <span className={TEAM_STATUS_CLS[team.status] || ''}>{t(`gw2.team.status_${team.status}`)}</span>
                <span>{t('gw2.team.dispatches', { n: team.counts?.dispatch || 0 })}{team.counts?.hire ? ` · ${t('gw2.team.hires', { n: team.counts.hire })}` : ''}</span>
                {team.tokens > 0 && <span>{t('gw2.team.tokens', { n: team.tokens.toLocaleString() })}</span>}
                <span>{t('gw2.team.rounds', { n: team.attempts?.length || 0 })}</span>
              </p>
              {(team.attempts || []).filter(a => a.verify).map((a, i) => (
                <p key={i} className={`m-0 ${a.verify.ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}>
                  {t('gw2.team.roundVerify', { i: i + 1, how: a.verify.how, ok: a.verify.ok ? t('gw2.team.verifyOk') : t('gw2.team.verifyNo') })}
                  {!a.verify.ok && a.verify.detail ? <span className="text-zinc-500">：{String(a.verify.detail).slice(0, 200)}</span> : null}
                </p>
              ))}
            </div>

            <section>
              <div className={head}>{t('gw2.team.tree')}</div>
              <ul className="m-0 p-0 list-none space-y-1">
                {team.nodes.filter(nodeShown).map(n => (
                  <li key={n.id} className="flex items-center gap-2 min-w-0" style={{ paddingLeft: `${n.depth * 20}px` }}>
                    <span className={`shrink-0 w-2 h-2 rounded-full ${nodeStatus(n) === 'completed' ? 'bg-emerald-500' : nodeStatus(n) === 'running' || nodeStatus(n) === 'pending' ? 'bg-blue-500 animate-pulse' : 'bg-red-400'}`} />
                    <span className="shrink-0 font-mono text-zinc-700 dark:text-zinc-200">{n.agent_id}</span>
                    {n.device && <span className="shrink-0 text-violet-600 dark:text-violet-400">@{n.device}</span>}
                    {n.reviewer && <span className="shrink-0 text-amber-600">{t('gw2.team.reviewer')}</span>}
                    <span className="flex-1 min-w-0 truncate text-zinc-500" title={n.prompt}>{n.prompt}</span>
                    <span className="shrink-0 text-zinc-400 tabular-nums">{t('gw2.team.steps', { n: n.steps })}</span>
                    {n.tokens > 0 && <span className="shrink-0 text-zinc-400 tabular-nums">{n.tokens.toLocaleString()} tok</span>}
                  </li>
                ))}
              </ul>
            </section>

            {team.plan.length > 0 && (
              <section>
                <div className={head}>{t('gw2.team.plan')}</div>
                <ol className="m-0 pl-4 space-y-0.5">
                  {team.plan.map(s => (
                    <li key={s.id} className="text-zinc-700 dark:text-zinc-200">
                      <span className="font-mono text-zinc-400">{s.id}</span> {s.title}
                      {s.agent && <span className="text-zinc-500"> · {s.agent}</span>}
                      {s.depends_on?.length > 0 && <span className="text-zinc-400"> · {t('gw2.team.dependsOn', { ids: s.depends_on.join('、') })}</span>}
                      <span className="text-zinc-400"> · {t(`gw2.team.step_${s.status}`)}</span>
                    </li>
                  ))}
                </ol>
              </section>
            )}

            <section>
              <div className={head}>{t('gw2.team.notes')}</div>
              {team.notes.length === 0 ? <p className="m-0 text-zinc-400">{t('gw2.team.noNotes')}</p> : (
                <ul className="m-0 p-0 list-none space-y-1">
                  {team.notes.filter(n => n.at <= until).map((n, i) => (
                    <li key={i}><span className="text-zinc-400 tabular-nums">{fmtClock(n.at)}</span> <span className="font-medium text-zinc-700 dark:text-zinc-200">{n.from}</span>{n.to ? <span className="text-zinc-500"> → {n.to}</span> : null}：{n.text}</li>
                  ))}
                </ul>
              )}
            </section>

            <section>
              <div className={head}>{t('gw2.team.timeline')}</div>
              <ol className="m-0 p-0 list-none space-y-0.5">
                {timeline.map((e, i) => (
                  <li key={i} className={`flex gap-2 ${cursor >= 0 && i > cursor ? 'opacity-25' : ''} ${cursor === i ? 'font-semibold text-blue-600 dark:text-blue-400' : 'text-zinc-600 dark:text-zinc-300'}`}>
                    <span className="shrink-0 text-zinc-400 tabular-nums">{fmtClock(e.at)}</span>
                    <span className="min-w-0">{e.text}</span>
                  </li>
                ))}
              </ol>
            </section>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

/** 智能体路由：和游乐场「聚合入口」同一套派发 */
export function AgentRoutesPanel() {
  const { t } = useLang();
  const navigate = useNavigate();
  const [routes, setRoutes] = useState([]);
  const [agents, setAgents] = useState([]);
  const [editing, setEditing] = useState(null);   // 路由 id，或 'new'
  const [err, setErr] = useState('');
  const [apiFor, setApiFor] = useState('');
  const [teamsFor, setTeamsFor] = useState('');   // 展开看哪条路由最近的几批任务
  const [teamOpen, setTeamOpen] = useState('');   // 打开哪批任务的协作过程
  const load = useCallback(() => {
    Promise.resolve(agentApi().routesList?.()).then(r => {
      if (!r?.success) return;
      const list = r.routes || [];
      setRoutes(list);
      window.dispatchEvent(new CustomEvent('tb:agent-routes-changed', { detail: list.length }));
    }).catch(() => {});
    Promise.resolve(agentApi().listAgents?.()).then(r => { if (r?.success) setAgents(r.agents || []); }).catch(() => {});
  }, []);
  useEffect(() => { load(); }, [load]);
  const playRoute = (() => { try { return localStorage.getItem('tb.play.hubRoute') || 'agent-router-default'; } catch { return 'agent-router-default'; } })();
  const nameOf = (id) => agents.find(a => a.id === id)?.name || id;
  const save = async (route) => {
    setErr('');
    const r = await agentApi().routesSave?.(route);
    if (!r?.success) { setErr(r?.error || t('gw2.route.saveFailed')); return; }
    setEditing(null);
    load();
  };
  const remove = async (route) => {
    if (!window.confirm(t('gw2.route.removeConfirm', { name: route.name }))) return;
    const r = await agentApi().routesRemove?.(route.id);
    if (!r?.success) setErr(r?.error || '');
    load();
  };
  const describe = (r) => {
    const main = r.mainAgentId ? nameOf(r.mainAgentId) : t('gw2.route.mainAutoShort');
    const can = Array.isArray(r.candidates) ? (r.candidates.length ? r.candidates.map(nameOf).join('、') : t('gw2.route.nobody')) : t('gw2.route.allShort');
    const scope = r.communityScope || (r.allowHired ? 'recent' : 'mine');
    return t('gw2.route.desc', { main, n: r.rules.length, can }) + (scope === 'mine' ? '' : t(`gw2.route.desc_${scope}`));
  };
  return (
    <section className="px-2.5 py-3 min-w-0 space-y-3">
      <Toolbar main={<button type="button" className={BTN_MAIN} onClick={() => setEditing(editing === 'new' ? null : 'new')}>{t('gw2.route.newPlus')}</button>}
        hint={t('gw2.route.hint')} />
      {err && <p className="px-1 text-xs text-red-600 dark:text-red-400">{err}</p>}
      {editing === 'new' && (
        <RouteEditor route={{ id: '', name: '', rules: [], candidates: null, communityScope: 'recent', whenNone: 'self', mainAgentId: '' }}
          agents={agents} t={t} onSave={save} onCancel={() => setEditing(null)} />
      )}
      {/* 和模型路由同一种卡片：箭头 · 图标 · 状态点 · 名字 · 路由 id + 复制 ……… 右侧操作；点整行展开编辑 */}
      <div className="space-y-2">
        {routes.map(r => {
          const open = editing === r.id;
          const inPlay = r.id === playRoute;
          return (
            <div key={r.id}>
              <div className="tb-soft-tile flex items-center gap-3 px-4 py-3 rounded-xl cursor-pointer"
                onClick={() => setEditing(open ? null : r.id)} title={t('gw2.route.edit')}>
                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"
                  className={`w-3.5 h-3.5 shrink-0 text-zinc-400 transition-transform ${open ? 'rotate-90' : ''}`} aria-hidden>
                  <path d="m8.25 4.5 7.5 7.5-7.5 7.5" />
                </svg>
                {/* 分派图标：一分为三 */}
                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"
                  className="w-5 h-5 shrink-0 text-violet-500" aria-hidden>
                  <circle cx="5" cy="12" r="2" /><circle cx="19" cy="5" r="2" /><circle cx="19" cy="12" r="2" /><circle cx="19" cy="19" r="2" />
                  <path d="M7 12h10M7 11l10-5M7 13l10 5" />
                </svg>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className={`w-2 h-2 rounded-full shrink-0 ${inPlay ? 'bg-emerald-500' : 'bg-zinc-300 dark:bg-zinc-600'}`}
                      title={inPlay ? t('gw2.route.playUses') : ''} />
                    <span className="text-xs font-medium text-zinc-800 dark:text-zinc-200">{r.name}</span>
                    {inPlay && (
                      <span className="text-xs px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-800/40 text-emerald-600 dark:text-emerald-400 shrink-0">
                        {t('gw2.route.playUses')}
                      </span>
                    )}
                    <span className="text-xs font-mono px-1.5 py-0.5 rounded bg-zinc-100/70 dark:bg-zinc-800/60 text-zinc-400 dark:text-zinc-500 shrink-0">{r.id}</span>
                    <span onClick={e => { e.stopPropagation(); navigator.clipboard?.writeText(r.id); }}
                      className="text-xs text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-300 cursor-pointer transition-colors shrink-0">{t('gateway.common.copy')}</span>
                    {r.rules.length > 0 && (
                      <span className="text-xs px-1 py-0.5 rounded bg-indigo-50 dark:bg-indigo-900/20 border border-indigo-200 dark:border-indigo-800/40 text-indigo-600 dark:text-indigo-400 shrink-0">
                        {t('gateway.route.rulesCount', { n: r.rules.length })}
                      </span>
                    )}
                  </div>
                  <p className="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400 truncate" title={describe(r)}>{describe(r)}</p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0" onClick={e => e.stopPropagation()}>
                  <button type="button" className={`${BTN} ${teamsFor === r.id ? '!border-blue-400 !text-blue-500' : ''}`} aria-expanded={teamsFor === r.id}
                    onClick={() => setTeamsFor(teamsFor === r.id ? '' : r.id)}>{t('gw2.team.recent')}</button>
                  <button type="button" className={`${BTN} hidden sm:inline-flex`} onClick={() => navigate('/debug', { state: { hubRoute: r.id } })}>{t('gw2.route.try')}</button>
                  <button type="button" className={`${BTN} ${apiFor === r.id ? '!border-blue-400 !text-blue-500' : ''}`} aria-expanded={apiFor === r.id}
                    onClick={() => setApiFor(apiFor === r.id ? '' : r.id)}>{apiFor === r.id ? t('gw2.pro.apiClose') : t('gw2.pro.api')}</button>
                  {!r.builtin && (
                    <button type="button" onClick={() => remove(r)}
                      className="text-xs px-2 py-1 rounded-lg border border-red-200 dark:border-red-800/60 text-red-400 hover:text-red-600 dark:hover:text-red-300 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors">
                      {t('gateway.common.delete')}
                    </button>
                  )}
                </div>
              </div>
              {teamsFor === r.id && <div className="mt-1 rounded-xl border border-zinc-200 dark:border-zinc-700"><RouteTeams routeId={r.id} onOpen={setTeamOpen} t={t} /></div>}
              {apiFor === r.id && <div className="mt-2"><AgentApiInline harnessId={r.id} note={t('gw2.api.routeNote', { name: r.name })} kind="route" hint={t('gw2.api.hintRoute')} t={t} /></div>}
              {open && <div className="mt-2"><button type="button" className={`${BTN} mb-3`} onClick={() => navigate('/loops', { state: { createLoop: { target: r.id }, returnTab: 'agentRoutes' } })}>{t('loops.createFromAgent')}</button><RouteEditor route={r} agents={agents} t={t} onSave={save} onCancel={() => setEditing(null)} /></div>}
            </div>
          );
        })}
        {routes.length === 0 && <div className="px-5 py-8 text-xs text-zinc-400 text-center">{t('gateway.route.empty')}</div>}
      </div>
      {teamOpen && <TeamView teamId={teamOpen} onClose={() => setTeamOpen('')} t={t} />}
    </section>
  );
}
