// client/src/pages/Contribute.jsx
import React, { useCallback, useEffect, useMemo, useState, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { getStats, getSettlements, getContributeSummary, listJoinedCircles, listMyCircles, listCommunityAgents, listPublicCommunityAgents, getNetwork } from '../api/client';
import { normalizeNetworkPayload, workerModelNames } from '../lib/networkModelStats';
import { getConfig, getGateway, getLocalConfig } from '../api/adapter';
import { deviceNameError } from '../api/deviceName';
import { requestAccountsHeartbeat } from '../hooks/useDeviceReporter';
import { resolveLocalGatewayBase, loadGatewayAvailableModels } from '../api/gatewayModels';
import { loadUserAccounts } from '../api/userAccounts';
import { collectPersonalAvailableModels, mergeAccountsForGateway } from '../lib/personalAvailableModels';
import {
  getAgentStatus, startAgent, stopAgent, getAgentLogs,
  subscribeAgentEvents, useAgentPolling,
} from '../api/agentControl';
import Circles from './Circles';
import { SessionTraceModal } from './Gateway';
import TruncTip from '../components/TruncTip';
import CommunityEarningsCard from '../components/CommunityEarningsCard';
import { useLang } from '../store/lang';
import { useAuth } from '../store/index';
import { fmtContribTokens, fmtCreditCny, creditsToCny } from '../lib/credit-pricing';
import { avatarColor } from '../components/UserAvatar';
import {
  LIB_LIST_CLS, libRowCls, LibraryRowTitle, LibraryInspector, InspectorSection, LibrarySectionHead, FilterMenu,
} from '../components/LibraryControls';
import ServiceIcon from '../components/ServiceIcon';
import { resolveBrandIcon } from '../lib/brandIcons';
import { getServerUrl } from '../config';
import { copyText } from '../lib/resource-enable';

// 交易页三栏：市场 / 出租 / 收支，桌面、网页（Docker）、iOS App 一样；iOS 没有游乐场，开始对话会转到「智能体」栏
const DEFAULT_TRADE_TAB = 'hire';
function multiplierToStars(m) {
  const n = m >= 1.3 ? 5 : m >= 1.1 ? 4 : m >= 0.9 ? 3 : m >= 0.7 ? 2 : 1;
  return '★'.repeat(n) + '☆'.repeat(5 - n);
}

/** 兼容 API 返回 list 或 JSON 字符串 */
function normalizeSettlementResources(raw) {
  if (Array.isArray(raw)) return raw.map((x) => String(x || '').trim()).filter(Boolean);
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const data = JSON.parse(raw);
      if (Array.isArray(data)) {
        return data.map((x) => String(x || '').trim()).filter(Boolean);
      }
    } catch { /* ignore */ }
  }
  return [];
}

/** 结算时间：去掉 ISO 的 T，显示为 YYYY-MM-DD HH:mm（period_end 为墙钟时间，不按 UTC 偏移） */
function formatSettlementTime(iso) {
  if (!iso) return '—';
  const m = String(iso).trim().match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/);
  if (m) return `${m[1]} ${m[2]}:${m[3]}`;
  return String(iso).slice(0, 16).replace('T', ' ');
}

/** 结算资源展示：模型名原样；agent → 智能体裸名（去掉「昵称的」前缀） */
function formatSettlementResource(name) {
  const s = String(name || '').trim();
  if (!s) return '';
  let raw = s.startsWith('agent:') ? s.slice(6).trim() : s;
  // 兼容 id 形态与「所有者的名称」历史展示名
  raw = raw.replace(/^res-assistant-/, '').replace(/-assistant$/, '');
  const m = raw.match(/^(.+?)的(.+)$/);
  if (m && m[2]) raw = m[2].trim();
  return raw || s;
}

/** 近 7 天每个资源被结算了几次、分到多少积分（一次结算的积分平分给它带的几个资源） */
function earningsByResource(settlements = [], now = Date.now()) {
  const out = new Map();
  for (const st of settlements || []) {
    const ts = Date.parse(String(st?.period_end || '').replace(' ', 'T'));
    if (!Number.isFinite(ts) || now - ts > 7 * 86400000) continue;
    const res = normalizeSettlementResources(st.resources);
    if (!res.length) continue;
    const share = (Number(st.credits_awarded) || 0) / res.length;
    for (const r of res) {
      const cur = out.get(r) || { n: 0, credits: 0 };
      cur.n += 1; cur.credits += share;
      out.set(r, cur);
    }
  }
  return out;
}

/** 逐项「给谁用」的指纹：只记已选项里标成圈内的，用来判断有没有没生效的改动 */
function scopeFingerprint(scope, modelNames, agentIds) {
  const keys = [...[...modelNames].map(n => `m:${n}`), ...[...agentIds].map(id => `a:${id}`)];
  return keys.filter(k => (scope[k] || []).length).sort().map(k => `${k}=${[...scope[k]].sort().join(',')}`).join('|');
}

/** 积分折人民币：不到 1 分钱写「<¥0.01」，不再写四位小数 */
function cnyApprox(credits) {
  const v = creditsToCny(credits);
  return v > 0 && v < 0.01 ? '<¥0.01' : `≈${fmtCreditCny(v)}`;
}

/** 按圈子 id 去重（统一为 number，避免 owned/joined 合并重复） */
function uniqueCircles(list) {
  const map = new Map();
  for (const c of list || []) {
    const id = Number(c.id);
    if (!id || map.has(id)) continue;
    map.set(id, { ...c, id });
  }
  return [...map.values()];
}

function uniqueCircleIds(ids) {
  return [...new Set((ids || []).map(id => Number(id)).filter(Boolean))];
}

/** 还在的圈子留下，已经退出的拿掉。空了就等于改回公开。 */
function keepMemberCircles(ids, memberIds) {
  return uniqueCircleIds(ids).filter((id) => memberIds.has(id));
}

function stripScopeMap(scope, memberIds) {
  let changed = false;
  const next = {};
  for (const [key, ids] of Object.entries(scope || {})) {
    const cur = uniqueCircleIds(ids);
    const kept = keepMemberCircles(cur, memberIds);
    if (kept.length !== cur.length) changed = true;
    if (kept.length) next[key] = kept;
  }
  return changed ? next : scope;
}

/** 退出圈子后，把配置里只给该圈子的项改回公开，并写回。没改到返回 false。 */
async function resetLeftCircleListings(memberIds) {
  const cfg = (await getConfig().read().catch(() => null)) || {};
  let changed = false;
  const rawMc = cfg.contribute_model_circles && typeof cfg.contribute_model_circles === 'object'
    ? cfg.contribute_model_circles : null;
  const modelCircles = {};
  if (rawMc) {
    for (const [name, ids] of Object.entries(rawMc)) {
      const cur = uniqueCircleIds(ids);
      const kept = keepMemberCircles(cur, memberIds);
      if (kept.length !== cur.length) changed = true;
      if (kept.length) modelCircles[name] = kept;
    }
  }
  const assistants = (cfg.contribute_assistants || []).map((item) => {
    if (!item || typeof item === 'string') return item;
    const cur = uniqueCircleIds(item.circle_ids);
    const kept = keepMemberCircles(cur, memberIds);
    if (kept.length === cur.length) return item;
    changed = true;
    // 圈子都没了就回到公开，不再标成圈内
    return { ...item, circle_ids: kept, visibility: kept.length ? 'circle' : 'public' };
  });
  const prevIds = uniqueCircleIds(
    cfg.contribute_circle_ids?.length ? cfg.contribute_circle_ids
      : (cfg.contribute_circle_id ? [cfg.contribute_circle_id] : []),
  );
  const fromItems = uniqueCircleIds([
    ...Object.values(modelCircles).flat(),
    ...assistants.flatMap((item) => (item && typeof item === 'object' ? item.circle_ids : [])),
  ]);
  const circleIds = uniqueCircleIds([...keepMemberCircles(prevIds, memberIds), ...fromItems]);
  if (keepMemberCircles(prevIds, memberIds).length !== prevIds.length) changed = true;
  if (!changed) return false;

  const names = [];
  for (const group of cfg.model_groups || []) {
    for (const model of group.models || []) {
      const name = typeof model === 'string' ? model : model?.name;
      if (name) names.push(name);
    }
  }
  for (const model of cfg.models || []) {
    const name = typeof model === 'string' ? model : model?.name;
    if (name) names.push(name);
  }
  await getConfig().write({
    ...cfg,
    contribute_assistants: assistants,
    contribute_model_circles: rawMc ? modelCircles : (cfg.contribute_model_circles || {}),
    contribute_public_models: rawMc
      ? [...new Set(names)].filter((name) => !modelCircles[name])
      : (cfg.contribute_public_models || []),
    contribute_circle_ids: circleIds,
    contribute_circle_id: circleIds[0] ?? null,
  });
  return true;
}

let listingResetQueue = Promise.resolve();
function enqueueListingReset(task) {
  const run = listingResetQueue.then(task, task);
  listingResetQueue = run.then(() => {}, () => {});
  return run;
}

/** 贡献可选模型：个人源 + agent providers + 已保存配置；类型取最高优先级（图文可覆盖 chat） */
function collectContributeAvailableModels(saved, accounts, localCfg) {
  const merged = mergeAccountsForGateway(localCfg || {}, accounts || {});
  const typeByName = {};
  const rank = (t) => {
    if (t === 'image' || t === 'embedding') return 3;
    if (t === 'vision') return 2;
    return 1;
  };
  const bump = (name, type = 'chat') => {
    const n = String(name || '').trim();
    if (!n) return;
    let t = String(type || 'chat').trim().toLowerCase();
    if (t === 'vl' || t === 'vlm' || t === 'multimodal') t = 'vision';
    else if (t === 'img' || t === 'imggen') t = 'image';
    else if (t === 'embed' || t === 'embeddings') t = 'embedding';
    else if (!['chat', 'vision', 'image', 'embedding'].includes(t)) t = 'chat';
    const cur = typeByName[n];
    // 非 chat 优先，避免个人源先写入 chat 盖住供给源上的图文
    if (!cur || rank(t) >= rank(cur)) typeByName[n] = t;
  };

  for (const { id } of collectPersonalAvailableModels(saved || {}, merged)) {
    bump(id, 'chat');
  }

  for (const p of (saved?.providers || [])) {
    if (p.type === 'p2p') continue;
    for (const m of (p.models || [])) {
      const name = typeof m === 'string' ? m : m.name;
      const type = typeof m === 'string' ? 'chat' : (m.type || 'chat');
      bump(name, type);
    }
  }

  for (const m of (saved?.models || [])) {
    const name = typeof m === 'string' ? m : m.name;
    const type = typeof m === 'string' ? 'chat' : (m.type || 'chat');
    bump(name, type);
  }

  for (const g of (saved?.model_groups || [])) {
    for (const m of (g.models || [])) {
      const name = typeof m === 'string' ? m : m.name;
      bump(name, typeof m === 'string' ? 'chat' : (m.type || 'chat'));
    }
  }

  return Object.entries(typeByName)
    .map(([name, type]) => ({ name, type }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function ContributionConfigCard({ onStart, onStop, running, agentError, onAgentsRefresh, onRefreshLive, circles: circlesProp = null, onManageCircles, liveStats = null, settlements = [] }) {
  const { t } = useLang();
  const location = useLocation();
  const pageActive = location.pathname === '/contribute';
  const [selectedNames,   setSelectedNames]   = useState(new Set()); // Set<string>
  const [availableModels, setAvailableModels] = useState([]);        // {name, type}[]
  const [availableAssistants, setAvailableAssistants] = useState([]);
  // 已安装、可按智能体同样上架的本机应用（Claude Code、Pi 等）
  const [availableApps, setAvailableApps] = useState([]);
  const [appsLoaded, setAppsLoaded] = useState(false);
  const navigate = useNavigate();
  const earned = useMemo(() => earningsByResource(settlements), [settlements]);
  const earnText = (hit) => (hit && hit.n ? ` · ${t('contribute.earned7d', { n: hit.n, credits: hit.credits.toFixed(1) })}` : '');
  const agentEarn = (keys) => {
    let hit = null;
    for (const [k, v] of earned) {
      if (!k.startsWith('agent:')) continue;
      const name = formatSettlementResource(k);
      if (keys.some(x => x && (x === name || k.includes(x)))) hit = { n: (hit?.n || 0) + v.n, credits: (hit?.credits || 0) + v.credits };
    }
    return hit;
  };
  // 智能体模板实际跑在哪：和网关页「默认在…跑」用同一份（agent 列表里的 runtimeAgentId）
  const [agentRuns, setAgentRuns] = useState({ byResource: {}, names: {} });
  useEffect(() => {
    if (!pageActive) return;
    Promise.resolve(window.electronAPI?.agent?.listAgents?.()).then((r) => {
      if (!r?.success) return;
      const byResource = {}; const names = {};
      for (const a of r.agents || []) {
        if (a.type === 'assistant' && a.resourceId) byResource[a.resourceId] = a.runtimeAgentId;
        else if (a.id) names[a.id] = a.name || a.id;
      }
      setAgentRuns({ byResource, names });
    }).catch(() => {});
  }, [pageActive, availableAssistants]);
  const [selectedAssistantIds, setSelectedAssistantIds] = useState(new Set());
  const [nodeName,        setNodeName]        = useState('');
  const [autoStart,       setAutoStart]       = useState(false);
  const [saving,          setSaving]          = useState(false);
  const [savedMsg,        setSavedMsg]        = useState('');
  const [savedSnap,       setSavedSnap]       = useState(null);   // 上次保存（或载入）时的上架内容
  const snapPending = useRef(false);
  const [localGw,         setLocalGw]         = useState(() => resolveLocalGatewayBase());
  const [circles,         setCircles]         = useState([]);         // 可分享的圈子
  // 交易页「圈子」页签里新建 / 加入后同步到这里
  useEffect(() => { if (circlesProp) setCircles(uniqueCircles(circlesProp)); }, [circlesProp]);
  const runningRef = useRef(running);
  runningRef.current = running;
  const seenMembers = useRef(null);
  // 每一项单独选给哪些圈子：[] = 对所有人公开（默认）。键：m:模型名 / a:智能体 id
  const [itemScope, setItemScope] = useState({});
  const [scopeOpen, setScopeOpenRaw] = useState('');   // 哪一行的圈子选择开着
  const [scopeAt, setScopeAt] = useState(null);         // 弹层贴着按钮放（fixed，不被列表外框裁掉）
  const setScopeOpen = (key, el) => {
    setScopeOpenRaw(key);
    if (!key || !el) { setScopeAt(null); return; }
    const r = el.getBoundingClientRect();
    const right = Math.max(8, window.innerWidth - r.right);
    setScopeAt(r.bottom + 320 > window.innerHeight
      ? { right, bottom: window.innerHeight - r.top + 4 }
      : { right, top: r.bottom + 4 });
  };
  const scopeOf = (key) => (Array.isArray(itemScope[key]) ? itemScope[key] : []);
  const setScope = (key, ids) => setItemScope(prev => ({ ...prev, [key]: ids }));
  const [selectedCircleIds, setSelectedCircleIds] = useState(new Set());
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [showAssistantPicker, setShowAssistantPicker] = useState(false);
  const [copiedAssistantId, setCopiedAssistantId] = useState('');
  const [assistantPickerBusy, setAssistantPickerBusy] = useState(false);
  // 首次加载时同步贡献配置里的已选智能体；之后刷新列表不覆盖用户勾选
  const assistantsHydratedRef = useRef(false);

  /** 可上架的非内置智能体（含投射状态，供选择器过滤） */
  const refreshAssistants = useCallback(async () => {
    if (typeof window === 'undefined' || !window.electronAPI?.resource?.listResources) {
      return [];
    }
    try {
      const asstRes = await window.electronAPI.resource.listResources({ type: 'assistant' });
      const assistants = asstRes?.success ? (asstRes.resources || []) : (asstRes?.resources || []);
      const contributable = (Array.isArray(assistants) ? assistants : []).filter((a) => {
        if (!a) return false;
        if (a.source === 'builtin' || a.metadata?.builtin) return false;
        if (String(a.source_url || '').startsWith('builtin:')) return false;
        return true;
      });
      setAvailableAssistants(contributable);
      // 已选里去掉库中已删除的项；不重置用户刚勾选的
      const allowedIds = new Set(contributable.map((a) => a.id));
      setSelectedAssistantIds((prev) => {
        if (!assistantsHydratedRef.current) return prev;
        let changed = false;
        const next = new Set();
        for (const id of prev) {
          // app: 是本机应用，不在智能体资源库里
          if (allowedIds.has(id) || String(id).startsWith('app:')) next.add(id);
          else changed = true;
        }
        return changed ? next : prev;
      });
      return contributable;
    } catch {
      return [];
    }
  }, []);

  useEffect(() => {
    Promise.all([listMyCircles(), listJoinedCircles()])
      .then(([ownedRes, joinedRes]) => {
        const owned = ownedRes.data?.circles || [];
        const joined = joinedRes.data?.circles || [];
        setCircles(uniqueCircles([...owned, ...joined]));
      })
      .catch(() => {});
    Promise.all([
      getConfig().read().catch(() => null),
      getGateway().status().catch(() => null),
      loadUserAccounts().catch(() => ({})),
      getLocalConfig().get().catch(() => ({})),
      (typeof window !== 'undefined' && window.electronAPI?.resource?.listResources)
        ? window.electronAPI.resource.listResources({ type: 'assistant' }).catch(() => null)
        : Promise.resolve(null),
    ]).then(([saved, gwStatus, accounts, localCfg, asstRes]) => {
      // Dynamic gateway URL from actual running port
      const port = gwStatus?.port || 11430;
      const gw   = resolveLocalGatewayBase(port);
      setLocalGw(gw);

      const cfg = saved || {};
      const avail = collectContributeAvailableModels(cfg, accounts, localCfg);
      const prevNames = new Set(
        (cfg.model_groups || [])
          .flatMap(g => g.models || [])
          .map(m => typeof m === 'string' ? m : m.name)
          .filter(Boolean)
      );
      setAvailableModels(avail);
      setSelectedNames(prevNames);
      setNodeName(cfg.name || '');
      setAutoStart(!!cfg.auto_start);
      const cfgCircles = cfg.contribute_circle_ids?.length ? cfg.contribute_circle_ids
        : (cfg.contribute_circle_id ? [cfg.contribute_circle_id] : []);
      if (cfgCircles.length) setSelectedCircleIds(new Set(uniqueCircleIds(cfgCircles)));
      // 新配置逐项记了圈子；旧配置只有节点级圈子：模型（没标公开的）和圈内智能体都算给这些圈子
      const legacyCircles = uniqueCircleIds(cfgCircles);
      const modelCircles = cfg.contribute_model_circles && typeof cfg.contribute_model_circles === 'object' ? cfg.contribute_model_circles : null;
      const publicModels = new Set(Array.isArray(cfg.contribute_public_models) ? cfg.contribute_public_models : []);
      const loadedScope = {};
      for (const n of prevNames) {
        const ids = modelCircles ? (modelCircles[n] || []) : (legacyCircles.length && !publicModels.has(n) ? legacyCircles : []);
        if (ids.length) loadedScope[`m:${n}`] = uniqueCircleIds(ids);
      }
      for (const x of cfg.contribute_assistants || []) {
        const aid = typeof x === 'string' ? x : x?.id;
        if (!aid) continue;
        const ids = Array.isArray(x?.circle_ids) ? x.circle_ids : (x?.visibility === 'circle' ? legacyCircles : []);
        if (ids.length) loadedScope[`a:${aid}`] = uniqueCircleIds(ids);
      }
      setItemScope(loadedScope);
      const assistants = asstRes?.success ? (asstRes.resources || []) : (asstRes?.resources || []);
      // 内置智能体不出现在贡献列表
      const contributable = (Array.isArray(assistants) ? assistants : []).filter((a) => {
        if (!a) return false;
        if (a.source === 'builtin' || a.metadata?.builtin) return false;
        if (String(a.source_url || '').startsWith('builtin:')) return false;
        return true;
      });
      setAvailableAssistants(contributable);
      const allowedIds = new Set(contributable.map((a) => a.id));
      const prevAsst = new Set(
        (cfg.contribute_assistants || [])
          .map((x) => (typeof x === 'string' ? x : x?.id))
          .filter((id) => id && (allowedIds.has(id) || String(id).startsWith('app:'))),
      );
      setSelectedAssistantIds(prevAsst);
      assistantsHydratedRef.current = true;
      // 生效中的上架内容按读到的配置记下，不等渲染后再取，免得把刚从别页带来的出租项也算成已生效
      const loadedCircles = cfg.contribute_circle_ids?.length ? cfg.contribute_circle_ids
        : (cfg.contribute_circle_id ? [cfg.contribute_circle_id] : []);
      setSavedSnap(JSON.stringify([
        [...prevNames].sort(), [...prevAsst].sort(), scopeFingerprint(loadedScope, prevNames, prevAsst),
        [...new Set(uniqueCircleIds(loadedCircles))].sort(), cfg.name || '', !!cfg.auto_start,
      ]));
      setHydrated(true);
    });
  }, []);

  // 网关页智能体行 / 模型页来源上点「出租」：把那一项加进上架清单，等用户确认生效
  const [hydrated, setHydrated] = useState(false);
  // 成员变了（退出、被移出、解散）：之前只给这些圈子的模型和智能体改回公开，接单用新配置重连
  const memberKey = circlesProp
    ? uniqueCircleIds(circlesProp.map((c) => c.id)).sort((a, b) => a - b).join(',')
    : null;
  useEffect(() => {
    if (!hydrated || memberKey == null || seenMembers.current === memberKey) return undefined;
    const first = seenMembers.current == null;
    seenMembers.current = memberKey;
    const memberIds = new Set(memberKey ? memberKey.split(',').map(Number) : []);
    let cancelled = false;
    enqueueListingReset(async () => {
      if (cancelled) return;
      const wrote = await resetLeftCircleListings(memberIds);
      if (cancelled) return;
      setItemScope((prev) => stripScopeMap(prev, memberIds));
      setSelectedCircleIds((prev) => {
        const next = new Set([...prev].map(Number).filter((id) => memberIds.has(id)));
        return next.size === prev.size ? prev : next;
      });
      if (wrote) {
        snapPending.current = true;
        if (runningRef.current) await onStart?.();
        onAgentsRefresh?.();
      }
      // 第一次只是对上已有名单；之后退出或解散才刷新接单中的数字和任务
      if (!first) onRefreshLive?.();
    }).catch(() => {});
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只跟成员名单走
  }, [hydrated, memberKey]);
  const [offerNote, setOfferNote] = useState('');
  useEffect(() => {
    if (!hydrated) return;
    const st = location.state || {};
    const names = Array.isArray(st.offerModels) ? st.offerModels.filter(Boolean) : [];
    const asst = st.offerAssistant || '';
    if (!names.length && !asst) return;
    if (names.length) {
      const avail = new Set(availableModels.map(m => m.name));
      const ok = names.filter(n => avail.has(n));
      if (ok.length) setSelectedNames(prev => new Set([...prev, ...ok]));
    }
    if (asst) setSelectedAssistantIds(prev => new Set([...prev, asst]));
    setOfferNote(t('contribute.offerAdded'));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 每次带着出租项进来处理一次
  }, [hydrated, location.key]);

  // 当前上架内容的指纹：和保存时一样就没有要生效的改动
  const snapNow = JSON.stringify([
    [...selectedNames].sort(), [...selectedAssistantIds].sort(), scopeFingerprint(itemScope, selectedNames, selectedAssistantIds),
    [...selectedCircleIds].sort(), nodeName, autoStart,
  ]);
  useEffect(() => {
    if (!snapPending.current) return;
    snapPending.current = false;
    setSavedSnap(snapNow);
  }, [snapNow]);
  const dirty = savedSnap != null && snapNow !== savedSnap;

  /** 已安装的本机应用，名片 id 用 app:<cli>，和智能体走同一份上架名单 */
  const refreshApps = useCallback(async () => {
    if (typeof window === 'undefined' || !window.electronAPI?.agent?.listAgents) return [];
    try {
      const res = await window.electronAPI.agent.listAgents();
      const list = Array.isArray(res?.agents) ? res.agents : [];
      const rentable = new Set(['claude-code', 'codex', 'cursor', 'kimi-code', 'pi']);
      const apps = list.filter((a) => a && a.type === 'cli' && a.installed && rentable.has(a.id));
      setAvailableApps(apps);
      setAppsLoaded(true);
      return apps;
    } catch {
      return [];
    }
  }, []);

  // 打开「上架智能体」选择器时重新拉取，避免资源页刚投射后此处仍是旧列表
  useEffect(() => {
    if (!showAssistantPicker) return undefined;
    let cancelled = false;
    setAssistantPickerBusy(true);
    Promise.all([refreshAssistants(), refreshApps()])
      .finally(() => {
        if (!cancelled) setAssistantPickerBusy(false);
      });
    return () => { cancelled = true; };
  }, [showAssistantPicker, refreshAssistants, refreshApps]);

  // KeepAlive：从资源页切回交易页时刷新投射状态和已安装应用
  useEffect(() => {
    if (!pageActive) return;
    refreshAssistants();
    refreshApps();
  }, [pageActive, refreshAssistants, refreshApps]);

  function toggleModel(name) {
    setSelectedNames(prev => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name); else next.add(name);
      return next;
    });
  }

  function toggleAssistant(id) {
    setSelectedAssistantIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  /** 复制已分享智能体的网页版链接（全球/圈子共用 /a/{id}） */
  async function copyAssistantWebLink(id) {
    const base = (getServerUrl() || '').replace(/\/$/, '');
    if (!base || !id) return;
    const url = `${base}/a/${encodeURIComponent(id)}`;
    const ok = await copyText(url);
    if (ok) {
      setCopiedAssistantId(id);
      setTimeout(() => setCopiedAssistantId((cur) => (cur === id ? '' : cur)), 1500);
    }
  }

  function listedAppRuntime(id) {
    const raw = String(id || '');
    return raw.startsWith('app:') ? raw.slice(4) : '';
  }

  function assistantDisabledReason(r) {
    // 内置智能体不可贡献（列表侧已过滤；此处兜底）
    if (r?.source === 'builtin' || r?.metadata?.builtin
      || String(r?.source_url || '').startsWith('builtin:')) {
      return t('contribute.assistantBuiltinBlocked');
    }
    const ENABLE = new Set(['claude-code', 'codex', 'cursor', 'kimi-code', 'workbuddy']);
    const ok = (r.projections || []).some((p) => ENABLE.has(p.agentId || p.agent_id));
    if (!ok) return t('contribute.assistantNeedProject');
    return '';
  }

  // 设备名称：派活时写 @名称，所以不能有空格、@、/，也不能叫「本机」（规则和设备网络里的一致）
  const nodeNameError = (() => {
    const n = String(nodeName || '').trim();
    if (!n) return '';
    if (deviceNameError(n)) return t('contribute.nodeNameBad');
    return '';
  })();

  async function save() {
    if (nodeNameError) { setSavedMsg(''); return; }
    setSaving(true);
    setSavedMsg('');
    try {
      const models = [...selectedNames].map(name =>
        availableModels.find(m => m.name === name) || { name, type: 'chat' }
      );
      const model_groups = [{ base_url: localGw, token: '', models }];
      const current      = (await getConfig().read().catch(() => null)) || {};
      const contribute_assistants = [...selectedAssistantIds]
        .filter((id) => {
          if (String(id).startsWith('app:')) {
            // 安装列表还没回来时保留已选项，避免保存把应用抹掉
            if (!appsLoaded) return true;
            const runtime = id.slice(4);
            return availableApps.some((a) => a.id === runtime);
          }
          const row = availableAssistants.find((a) => a.id === id);
          return row && !assistantDisabledReason(row);
        })
        .map((id) => { const ids = scopeOf(`a:${id}`); return { id, visibility: ids.length ? 'circle' : 'public', circle_ids: ids }; });
      const updated      = {
        ...current,
        model_groups,
        llm_base_url: localGw,
        llm_token: '',
        models,
        name: String(nodeName || '').trim(),
        auto_start: autoStart,
        contribute_assistants,
      };
      // 节点带上所有项用到的圈子；每个模型、每个智能体各自给哪些圈子另外写
      const contribute_model_circles = {};
      for (const m of models) { const ids = scopeOf(`m:${m.name}`); if (ids.length) contribute_model_circles[m.name] = ids; }
      const circleIds = uniqueCircleIds([...Object.values(contribute_model_circles).flat(), ...contribute_assistants.flatMap(a => a.circle_ids)]);
      await getConfig().write({
        ...updated,
        contribute_model_circles,
        contribute_public_models: models.map(m => m.name).filter(n => !contribute_model_circles[n]),
        contribute_circle_ids: circleIds,
        contribute_circle_id: circleIds[0] ?? null,
      });
      setSavedSnap(snapNow);
      // 保存后立即启动贡献节点
      const started = onStart ? await onStart() : true;
      // 设备名称改了，马上上报一次，盘点里尽快显示新名字
      requestAccountsHeartbeat();
      setSavedMsg(started ? t('contribute.savedAndStarted') : t('common.saved'));
      // 启动后触发社区列表刷新（含延迟补刷，等节点重连上报）
      onAgentsRefresh?.();
      setTimeout(() => setSavedMsg(''), 2000);
    } finally { setSaving(false); }
  }

  // 上次生效时的上架内容：新加的项标「还没生效」，可以确认或撤回
  const savedSets = (() => {
    try {
      const [m, a] = JSON.parse(savedSnap || '[]');
      return { models: new Set(m || []), agents: new Set(a || []) };
    } catch { return { models: new Set(), agents: new Set() }; }
  })();
  const empty = selectedNames.size === 0 && selectedAssistantIds.size === 0;
  const scopeCounts = (() => {
    const keys = [...[...selectedNames].map(n => `m:${n}`), ...[...selectedAssistantIds].map(id => `a:${id}`)];
    const circle = keys.filter(k => scopeOf(k).length).length;
    return { circle, pub: keys.length - circle };
  })();
  const anyCircle = scopeCounts.circle > 0;
  // 行内选给谁用：默认公开；点开直接勾圈子，勾了几个就只给这几个圈子
  const circleName = (id) => circles.find(c => c.id === id)?.name || `#${id}`;
  const scopePill = (key) => {
    const ids = scopeOf(key);
    const open = scopeOpen === key;
    const label = ids.length ? `${circleName(ids[0])}${ids.length > 1 ? ` +${ids.length - 1}` : ''}` : t('contribute.scopePublicShort');
    const toggleId = (id) => setScope(key, ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id]);
    return (
      <span className="relative shrink-0">
        <button type="button" onClick={(e) => setScopeOpen(open ? '' : key, e.currentTarget)} aria-expanded={open} aria-haspopup="true"
          title={ids.length ? ids.map(circleName).join('、') : t('contribute.scopePublicTip')}
          className={`inline-flex items-center gap-1 max-w-[9rem] text-[11px] px-2 py-1 rounded-full border transition-colors ${ids.length
            ? 'border-violet-300 dark:border-violet-700 bg-violet-50 dark:bg-violet-950/30 text-violet-700 dark:text-violet-300'
            : 'border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:border-zinc-300'}`}>
          <span aria-hidden>{ids.length ? '◎' : '🌐'}</span><span className="truncate">{label}</span><span aria-hidden className="opacity-60">▾</span>
        </button>
        {open && (
          <>
            <div className="fixed inset-0 z-40" onClick={() => setScopeOpen('')} aria-hidden />
            <div role="menu" style={{ position: 'fixed', ...(scopeAt || {}) }} className="z-50 w-56 max-h-[300px] overflow-y-auto rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-lg p-1.5 text-xs">
              <button type="button" role="menuitemradio" aria-checked={!ids.length} onClick={() => { setScope(key, []); setScopeOpen(''); }}
                className="w-full flex items-center gap-2 min-h-[36px] px-2 rounded-lg hover:bg-zinc-50 dark:hover:bg-zinc-800 text-left">
                <span className="w-4 text-center text-blue-600" aria-hidden>{ids.length ? '' : '✓'}</span>🌐 {t('contribute.scopePublicLong')}
              </button>
              <div className="my-1 border-t border-zinc-100 dark:border-white/[0.06]" />
              <p className="px-2 py-1 text-[11px] text-zinc-400">{t('contribute.scopeOnlyCircles')}</p>
              {circles.length === 0 ? (
                <p className="px-2 py-1.5 text-zinc-500">{t('contribute.noCircle')}</p>
              ) : circles.map(c => (
                <button key={c.id} type="button" role="menuitemcheckbox" aria-checked={ids.includes(c.id)} onClick={() => toggleId(c.id)}
                  className="w-full flex items-center gap-2 min-h-[36px] px-2 rounded-lg hover:bg-zinc-50 dark:hover:bg-zinc-800 text-left">
                  <span className={`w-4 h-4 rounded border flex items-center justify-center text-[10px] ${ids.includes(c.id) ? 'bg-blue-600 border-blue-600 text-white' : 'border-zinc-300 dark:border-zinc-600'}`} aria-hidden>{ids.includes(c.id) ? '✓' : ''}</span>
                  <span className="truncate">{c.name}</span>
                </button>
              ))}
              {onManageCircles && (
                <>
                  <div className="my-1 border-t border-zinc-100 dark:border-white/[0.06]" />
                  <button type="button" onClick={() => { setScopeOpen(''); onManageCircles(); }}
                    className="w-full min-h-[32px] px-2 rounded-lg text-left text-blue-600 dark:text-blue-400 hover:bg-zinc-50 dark:hover:bg-zinc-800">{t('contribute.manageCircles')}</button>
                </>
              )}
            </div>
          </>
        )}
      </span>
    );
  };
  const toggleRunning = () => {
    if (running) {
      if (typeof window !== 'undefined' && !window.confirm(t('contribute.stopConfirm'))) return;
      onStop?.();
    } else {
      save();
    }
  };
  // 撤回还没生效的改动：回到上次生效时的清单
  const discardNew = () => {
    setSelectedNames(new Set([...selectedNames].filter(n => savedSets.models.has(n))));
    setSelectedAssistantIds(new Set([...selectedAssistantIds].filter(id => savedSets.agents.has(id))));
    setOfferNote('');
  };
  const modelTypeText = (m) => (m.type === 'image' ? t('contribute.modelTypeImage') : m.type === 'vision' ? t('contribute.modelTypeVision') : t('contribute.modelTypeText'));
  const rowCls = (fresh) => `grid grid-cols-[minmax(0,1fr)_auto] md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_auto] gap-x-4 gap-y-1 items-center px-4 py-2.5 border-b last:border-b-0 border-zinc-100 dark:border-white/[0.05] ${fresh ? 'bg-blue-50/60 dark:bg-blue-950/20' : ''}`;
  const btnCls = 'text-[11px] px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800';
  const anyFresh = [...selectedNames].some(n => !savedSets.models.has(n)) || [...selectedAssistantIds].some(id => !savedSets.agents.has(id));
  const freshActions = (onRemove) => (
    <span className="flex items-center gap-1.5 justify-end">
      {running && (
        <button type="button" onClick={save} disabled={saving}
          className="text-[11px] font-medium px-2.5 py-1 rounded-lg bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-50">
          {saving ? t('contribute.applying') : t('contribute.confirmListing')}
        </button>
      )}
      <button type="button" onClick={onRemove} className={btnCls}>{t('contribute.dropNew')}</button>
    </span>
  );

  return (
    <div className="space-y-3">
      {/* 一条状态栏：接单开关 + 这会儿的情况 + 给谁用 */}
      <div className={`rounded-2xl border px-4 py-3 ${running
        ? 'border-green-200/80 dark:border-green-900/60 bg-green-50/60 dark:bg-green-950/20'
        : 'border-zinc-200/70 dark:border-white/[0.07] bg-white/60 dark:bg-zinc-900/40'}`}>
        <div className="flex flex-col md:flex-row md:items-center gap-x-4 gap-y-2">
          <div className="flex flex-nowrap items-center gap-3 min-w-0 md:flex-1">
          <label className={`shrink-0 inline-flex items-center gap-2 text-[13px] font-semibold ${(!running && empty) ? 'opacity-50' : ''}`}>
            <button type="button" role="switch" aria-checked={running} disabled={saving || (!running && empty)} onClick={toggleRunning}
              className={`relative shrink-0 w-10 h-6 rounded-full transition-colors duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${running ? 'bg-green-500' : 'bg-zinc-300 dark:bg-zinc-600'}`}>
              {/* 圆钮跟轨道同用 rem：根字号是 13px，写死像素会偏下探出轨道 */}
              <span className={`absolute top-1/2 left-[2px] h-[calc(100%-4px)] aspect-square -translate-y-1/2 bg-white rounded-full shadow transition-transform duration-200 ${running ? 'translate-x-[1rem]' : 'translate-x-0'}`} />
            </button>
            <span className="text-zinc-900 dark:text-zinc-50">{saving && !running ? t('contribute.savingAndStarting') : (running ? t('contribute.accepting') : t('contribute.notAccepting'))}</span>
          </label>
          <p className="min-w-0 flex-1 text-xs text-zinc-600 dark:text-zinc-300">
            {running
              ? (liveStats
                ? t('contribute.money.live', { rate: liveStats.contribute_req_per_min ?? 0, active: liveStats.active_requests ?? 0, nodes: liveStats.active_workers ?? 0 })
                : t('contribute.heroOnline'))
              : (empty ? t('contribute.barEmpty') : t('contribute.barOff', { models: selectedNames.size, agents: selectedAssistantIds.size }))}
          </p>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {savedMsg && <span className="text-xs text-green-600 dark:text-green-400">{savedMsg}</span>}
          {running && dirty && !anyFresh && (
            <button type="button" onClick={save} disabled={saving}
              className="tb-press text-xs font-medium px-3 py-1.5 rounded-lg bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-50">
              {saving ? t('contribute.applying') : t('contribute.applyChanges')}
            </button>
          )}
          <span className="text-xs text-zinc-500 dark:text-zinc-400">{anyCircle ? t('contribute.scopeMixed', { pub: scopeCounts.pub, circle: scopeCounts.circle }) : t('contribute.scopeAllPublic')}</span>
          {onManageCircles && (
            <button type="button" onClick={onManageCircles} className="text-xs text-blue-600 dark:text-blue-400 hover:underline">
              {t('contribute.manageCircles')}
            </button>
          )}
          </div>
        </div>
        {agentError && <p className="mt-2 text-xs text-red-600 dark:text-red-400">{agentError}</p>}
      </div>

      {offerNote && anyFresh && (
        <p className="text-xs text-blue-700 dark:text-blue-300 px-1">{offerNote}</p>
      )}

      {/* 上架的模型 */}
      <section className="space-y-2">
        <div className="flex items-center gap-2 px-1">
          <h3 className="text-[13px] font-semibold text-zinc-800 dark:text-zinc-100 m-0">{t('contribute.listedModels')}</h3>
          <span className="text-[11px] text-zinc-400">{t('contribute.listedModelsHint')}</span>
          {selectedNames.size > 0 && (
            <button type="button" onClick={() => setShowModelPicker(v => !v)} aria-expanded={showModelPicker}
              className={`ml-auto ${btnCls}`}>{t('contribute.addModelShort')}</button>
          )}
        </div>
        {showModelPicker && (
          <div className="tb-soft-card rounded-xl p-3 space-y-2 max-h-48 overflow-y-auto">
            <div className="flex items-center justify-between gap-2">
              <p className="text-[11px] text-zinc-500">{availableModels.length ? t('contribute.pickModelHint') : t('contribute.noModelsHint')}</p>
              <button type="button" onClick={() => setShowModelPicker(false)} className="text-[11px] text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-300">{t('contribute.closePicker')}</button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {availableModels.filter(m => !selectedNames.has(m.name)).map(m => (
                <button key={m.name} type="button" title={modelTypeText(m)} onClick={() => toggleModel(m.name)}
                  className="tb-tag tb-tag-muted px-2.5 py-1 text-xs font-mono cursor-pointer">{m.name}</button>
              ))}
              {availableModels.length > 0 && availableModels.every(m => selectedNames.has(m.name)) && (
                <p className="text-[11px] text-zinc-400">{t('contribute.allModelsAdded')}</p>
              )}
            </div>
          </div>
        )}
        <div className={LIB_LIST_CLS}>
          {selectedNames.size === 0 ? (
            <div className="px-4 py-4 flex flex-wrap items-center gap-3">
              <button type="button" onClick={() => setShowModelPicker(v => !v)} aria-expanded={showModelPicker}
                className="tb-press text-xs font-medium px-3 py-1.5 rounded-lg border border-blue-200 dark:border-blue-800 text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-950/30">{t('contribute.addModelShort')}</button>
              <span className="text-xs text-zinc-400">{t('contribute.addModelHint')}</span>
            </div>
          ) : (
            <ul className="list-none m-0 p-0">
              {[...selectedNames].map(name => {
                const m = availableModels.find(x => x.name === name) || { name, type: 'chat' };
                const fresh = !savedSets.models.has(name);
                return (
                  <li key={name} className={rowCls(fresh)}>
                    <span className="min-w-0">
                      <TruncTip as="span" title={name} className="block text-xs font-medium font-mono text-zinc-800 dark:text-zinc-100">{name}</TruncTip>
                      <span className="block text-[11px] text-zinc-400">{modelTypeText(m)}{earnText(earned.get(name))}</span>
                    </span>
                    <span className="hidden md:block text-[11px] text-zinc-500 dark:text-zinc-400">
                      {fresh ? t('contribute.notLiveYet') : (running ? t('contribute.listedLive') : t('contribute.listedOff'))}
                    </span>
                    <span className="flex items-center gap-1.5 justify-end">
                      {scopePill(`m:${name}`)}
                      {fresh ? freshActions(() => toggleModel(name)) : (
                        <button type="button" onClick={() => toggleModel(name)} className={btnCls}>{t('contribute.remove')}</button>
                      )}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>

      {/* 上架的智能体（含本机应用） */}
      <section className="space-y-2">
        <div className="flex items-center gap-2 px-1">
          <h3 className="text-[13px] font-semibold text-zinc-800 dark:text-zinc-100 m-0">{t('contribute.listedAgents')}</h3>
          <span className="text-[11px] text-zinc-400">{t('contribute.listedAgentsHint')}</span>
          {selectedAssistantIds.size > 0 && (
            <button type="button" onClick={() => setShowAssistantPicker(v => !v)} aria-expanded={showAssistantPicker}
              className={`ml-auto ${btnCls}`}>{t('contribute.addAssistantShort')}</button>
          )}
        </div>
        {showAssistantPicker && (
          <div className="tb-soft-card rounded-xl p-3 space-y-2 max-h-72 overflow-y-auto">
            <div className="flex items-center justify-between gap-2">
              <p className="text-[11px] text-zinc-500">{assistantPickerBusy ? t('contribute.pickAssistantRefreshing') : t('contribute.pickAssistantHint')}</p>
              <div className="flex items-center gap-2 shrink-0">
                <button type="button" disabled={assistantPickerBusy}
                  onClick={() => { setAssistantPickerBusy(true); Promise.all([refreshAssistants(), refreshApps()]).finally(() => setAssistantPickerBusy(false)); }}
                  className="text-[11px] text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-300 disabled:opacity-40">{t('contribute.refreshAssistants')}</button>
                <button type="button" onClick={() => setShowAssistantPicker(false)} className="text-[11px] text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-300">{t('contribute.closePicker')}</button>
              </div>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {availableAssistants.filter(a => !selectedAssistantIds.has(a.id)).map(a => {
                const reason = assistantDisabledReason(a);
                const label = a.display_name || a.name;
                if (reason) {
                  return (
                    <span key={a.id} title={reason} className="tb-tag tb-tag-muted px-2.5 py-1 text-xs opacity-55 cursor-not-allowed">
                      {label}<span className="ml-1 text-[10px] opacity-80">· {reason}</span>
                    </span>
                  );
                }
                return (
                  <button key={a.id} type="button" title={a.description || a.name} onClick={() => toggleAssistant(a.id)}
                    className="tb-tag tb-tag-muted px-2.5 py-1 text-xs cursor-pointer">{label}</button>
                );
              })}
              {availableAssistants.filter(a => !selectedAssistantIds.has(a.id) && !assistantDisabledReason(a)).length === 0 && (
                <p className="text-[11px] text-zinc-400 w-full">{t('contribute.noAddableAssistants')}</p>
              )}
            </div>
            <div className="pt-2 border-t border-zinc-100 dark:border-white/[0.06] space-y-1.5">
              <p className="text-[11px] text-zinc-500">{t('contribute.localAppsHint')}</p>
              <div className="flex flex-wrap gap-1.5">
                {availableApps.filter(a => !selectedAssistantIds.has(`app:${a.id}`)).map(a => (
                  <button key={a.id} type="button" title={a.name} onClick={() => toggleAssistant(`app:${a.id}`)}
                    className="tb-tag tb-tag-muted px-2.5 py-1 text-xs cursor-pointer">{a.name}</button>
                ))}
                {availableApps.filter(a => !selectedAssistantIds.has(`app:${a.id}`)).length === 0 && (
                  <p className="text-[11px] text-zinc-400 w-full">{t('contribute.noLocalApps')}</p>
                )}
              </div>
            </div>
          </div>
        )}
        <div className={LIB_LIST_CLS}>
          {selectedAssistantIds.size === 0 ? (
            <div className="px-4 py-4 flex flex-wrap items-center gap-3">
              <button type="button" onClick={() => setShowAssistantPicker(v => !v)} aria-expanded={showAssistantPicker}
                className="tb-press text-xs font-medium px-3 py-1.5 rounded-lg border border-blue-200 dark:border-blue-800 text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-950/30">{t('contribute.addAssistantShort')}</button>
              <span className="text-xs text-zinc-400">{availableAssistants.length || availableApps.length ? t('contribute.addAssistantHint') : t('contribute.noAssistantsHint')}</span>
            </div>
          ) : (
            <ul className="list-none m-0 p-0">
              {[...selectedAssistantIds].map(id => {
                const runtime = listedAppRuntime(id);
                const a = runtime ? null : availableAssistants.find(x => x.id === id);
                const app = runtime ? availableApps.find(x => x.id === runtime) : null;
                const label = app?.name || a?.display_name || a?.name || runtime || id;
                const reason = runtime ? (app ? '' : t('contribute.appMissing')) : (a ? assistantDisabledReason(a) : '');
                // 只写实际跑的那一个应用；网关页改了默认应用，这里跟着变
                const runsOn = a ? agentRuns.byResource[a.id] : '';
                const where = runtime ? t('contribute.agentIsApp')
                  : (runsOn ? t('contribute.agentRunsOn', { apps: agentRuns.names[runsOn] || runsOn }) : '');
                const fresh = !savedSets.agents.has(id);
                const earn = earnText(agentEarn([label, a?.id, runtime]));
                return (
                  <li key={id} className={rowCls(fresh)}>
                    {a ? (
                      // 智能体模板：点进资产页的「智能体模板」并选中它
                      <button type="button" onClick={() => navigate('/resources', { state: { resourceType: 'assistant', selectKey: `r-${a.id}` } })}
                        title={t('contribute.openTemplate')} className="min-w-0 text-left group/tpl">
                        <TruncTip as="span" title={label} className="block text-xs font-medium text-zinc-800 dark:text-zinc-100 group-hover/tpl:text-blue-600 dark:group-hover/tpl:text-blue-400">{label}</TruncTip>
                        <span className={`block text-[11px] ${reason ? 'text-rose-600 dark:text-rose-400' : 'text-zinc-400'}`}>{reason || `${where}${earn}`}</span>
                      </button>
                    ) : (
                      // 本机应用：点去网关页的「通用智能体」
                      <button type="button" onClick={() => navigate('/gateway', { state: { gatewayTab: 'apps' } })}
                        title={t('contribute.openApp')} className="min-w-0 text-left group/tpl">
                        <TruncTip as="span" title={label} className="block text-xs font-medium text-zinc-800 dark:text-zinc-100 group-hover/tpl:text-blue-600 dark:group-hover/tpl:text-blue-400">{label}</TruncTip>
                        <span className={`block text-[11px] ${reason ? 'text-rose-600 dark:text-rose-400' : 'text-zinc-400'}`}>{reason || `${where}${earn}`}</span>
                      </button>
                    )}
                    <span className="hidden md:block text-[11px] text-zinc-500 dark:text-zinc-400">
                      {fresh ? t('contribute.agentNewHint') : (running ? t('contribute.listedLive') : t('contribute.listedOff'))}
                    </span>
                    {fresh ? <span className="flex items-center gap-1.5 justify-end">{scopePill(`a:${id}`)}{freshActions(() => toggleAssistant(id))}</span> : (
                      <span className="flex items-center gap-1.5 justify-end">
                        {scopePill(`a:${id}`)}
                        <button type="button" onClick={() => copyAssistantWebLink(id)} className={btnCls}>
                          {copiedAssistantId === id ? t('contribute.webLinkCopied') : t('contribute.webLink')}
                        </button>
                        <button type="button" onClick={() => toggleAssistant(id)} className={btnCls}>{t('contribute.remove')}</button>
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        {anyFresh && !running && (
          <p className="text-[11px] text-zinc-500 px-1">
            {t('contribute.freshOffHint')}
            <button type="button" onClick={discardNew} className="ml-2 text-blue-600 dark:text-blue-400 hover:underline">{t('contribute.dropAllNew')}</button>
          </p>
        )}
      </section>

      {/* 高级：节点名称、转发地址、开机自动接单——默认收起 */}
      <details className="group px-1 [&[open]]:pb-2">
        <summary className="cursor-pointer select-none list-none min-h-[32px] flex items-center text-xs text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200">
          <span className="inline-block transition-transform group-open:rotate-90 mr-1" aria-hidden>›</span>{t('contribute.advanced')}
        </summary>
        <div className={`${LIB_LIST_CLS} px-5 py-4 mt-1 space-y-3`}>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <div>
            <label className="block text-[11px] font-medium text-zinc-500 dark:text-zinc-400 mb-1.5">{t('contribute.nodeName')}</label>
            <input value={nodeName} onChange={e => setNodeName(e.target.value)} placeholder={t('contribute.nodeNamePh')}
              aria-invalid={!!nodeNameError}
              className={`tb-soft-field w-full text-xs px-3 py-2 rounded-lg text-zinc-900 dark:text-zinc-100 ${nodeNameError ? 'ring-1 ring-red-300 dark:ring-red-700' : ''}`} />
            <p className={`mt-1 text-[11px] ${nodeNameError ? 'text-red-500' : 'text-zinc-400 dark:text-zinc-500'}`}>
              {nodeNameError || t('contribute.nodeNameHint')}
            </p>
          </div>
          <div>
            <label className="block text-[11px] font-medium text-zinc-500 dark:text-zinc-400 mb-1.5">{t('contribute.forwardUrl')}</label>
            <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-zinc-50 dark:bg-zinc-900/50 border border-zinc-100 dark:border-white/[0.06]">
              <TruncTip as="span" title={localGw} className="flex-1 min-w-0 text-xs font-mono text-zinc-600 dark:text-zinc-300">{localGw}</TruncTip>
            </div>
          </div>
        </div>
        <div className="flex items-center justify-between gap-3 pt-1">
          <div>
            <p className="text-xs text-zinc-700 dark:text-zinc-200">{t('contribute.autoStart')}</p>
            <p className="text-[11px] text-zinc-400 mt-0.5">{t('contribute.autoStartHint')}</p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={autoStart}
            aria-label={t('contribute.autoStart')}
            onClick={() => setAutoStart((v) => !v)}
            className={`relative shrink-0 w-9 h-5 rounded-full transition-colors duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
              autoStart ? 'bg-blue-600' : 'bg-zinc-300 dark:bg-zinc-600'
            }`}
          >
            <span className={`absolute top-1/2 left-[2px] h-[calc(100%-4px)] aspect-square -translate-y-1/2 bg-white rounded-full shadow transition-transform duration-200 ${
              autoStart ? 'translate-x-[1rem]' : 'translate-x-0'
            }`} />
          </button>
        </div>
        </div>
      </details>
    </div>
  );
}

/** 结算时间：今天 / 昨天 / 月-日 + 时:分 */
function settlementWhen(iso, t) {
  const full = formatSettlementTime(iso);
  const m = full.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}:\d{2})$/);
  if (!m) return { day: full, time: '' };
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = Math.round((today - d) / 86400000);
  const day = diff === 0 ? t('contribute.today') : diff === 1 ? t('contribute.yesterday') : `${m[2]}-${m[3]}`;
  return { day, time: m[4] };
}

/** 收益记录：概览 + 每次结算积分柱图 + 结算明细 + 运行日志 */
function EarningsView({ settlements, summary, balance = null }) {
  const { t } = useLang();
  const [hover, setHover] = useState(null);
  const [showAll, setShowAll] = useState(false);
  const rows = settlements || [];
  const chron = [...rows].reverse(); // 左旧右新
  const total = rows.reduce((n, r) => n + (Number(r.credits_awarded) || 0), 0);
  const avgMult = rows.length ? rows.reduce((n, r) => n + (Number(r.multiplier) || 1), 0) / rows.length : null;
  const last = rows[0];
  const max = Math.max(1, ...chron.map(r => Number(r.credits_awarded) || 0));
  const lastWhen = last ? settlementWhen(last.period_end, t) : null;

  const fmt1 = (x) => (Number(x) || 0).toLocaleString(undefined, { maximumFractionDigits: 1 });
  const nums = [
    { k: 'earn', label: t('contribute.money.earn'), value: summary ? `+${fmt1(summary.contrib_credits)}` : '—', tone: 'text-green-600 dark:text-green-400',
      sub: summary ? `${t('contribute.approxCny', { amount: fmtCreditCny(summary.contrib_cny) })} · ${t('contribute.totalTokens')} ${fmtContribTokens(summary.contrib_tokens)}` : '' },
    { k: 'spend', label: t('contribute.money.spend'), value: summary ? `${fmtContribTokens(summary.p2p_tokens ?? 0)}` : '—', unit: 'Token',
      sub: summary ? `${t('contribute.money.usedHint')} · ${t('contribute.savedMoney')} ${fmtCreditCny(summary.saved_cny)}` : '' },
    { k: 'bal', label: t('contribute.money.balance'), value: balance != null ? Math.floor(balance).toLocaleString() : '—', unit: t('contribute.creditsUnit'),
      sub: t('contribute.money.balanceHint') },
  ];

  return (
    <div className="space-y-4">
      {/* 一张总览：赚的、花的、余额；下面一行是近 7 天分享资产的收入 */}
      <section className={`${LIB_LIST_CLS} px-5 py-4`}>
        <div className="grid gap-4 sm:grid-cols-3">
          {nums.map(n => (
            <div key={n.k} className="min-w-0">
              <div className="text-xs text-zinc-500 dark:text-zinc-400">{n.label}</div>
              <div className="mt-1 flex items-baseline gap-1.5">
                <span className={`text-2xl font-semibold tabular-nums tracking-tight ${n.tone || 'text-zinc-900 dark:text-zinc-50'}`}>{n.value}</span>
                {n.unit && <span className="text-xs text-zinc-500 dark:text-zinc-400">{n.unit}</span>}
              </div>
              {n.sub && <p className="mt-1 text-[11px] text-zinc-400 leading-snug">{n.sub}</p>}
            </div>
          ))}
        </div>
        <div className="mt-3 pt-3 border-t border-zinc-100 dark:border-white/[0.06]">
          <CommunityEarningsCard compact />
        </div>
      </section>

      {/* 结算：有记录时上面一张小柱图（点柱子看明细），下面逐条列表；没有记录只一个空状态 */}
      <section>
        <LibrarySectionHead title={t('contribute.settlements')} count={rows.length || null} />
        {rows.length === 0 ? (
          <div className={`${LIB_LIST_CLS} px-6 py-10 text-center`}>
            <div className="text-2xl" aria-hidden>🪙</div>
            <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">{t('contribute.noSettlementsHint')}</p>
          </div>
        ) : (
          <div className={LIB_LIST_CLS}>
            <div className="px-4 pt-3.5 pb-3 border-b border-zinc-100/90 dark:border-white/[0.05]">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 mb-5">
                <span className="text-[11px] text-zinc-500 dark:text-zinc-400 flex flex-wrap items-baseline gap-x-2">
                  <span>{t('contribute.earnRecent', { n: rows.length })} <b className="font-semibold tabular-nums text-green-600 dark:text-green-400">+{total.toFixed(1)}</b></span>
                  <span className="text-zinc-300 dark:text-zinc-600">·</span>
                  <span>{t('contribute.earnLast')} <b className="font-semibold tabular-nums text-zinc-700 dark:text-zinc-200">+{(Number(last.credits_awarded) || 0).toFixed(1)}</b>{lastWhen ? ` · ${lastWhen.day} ${lastWhen.time}` : ''}</span>
                  <span className="text-zinc-300 dark:text-zinc-600">·</span>
                  <span>{t('contribute.earnQuality')} <b className="font-semibold tabular-nums text-zinc-700 dark:text-zinc-200">{avgMult.toFixed(2)}×</b> <span className="text-yellow-600 dark:text-yellow-400">{multiplierToStars(avgMult)}</span></span>
                </span>
                <span className="ml-auto text-[11px] text-zinc-400">{t('contribute.earnChartHint')}</span>
              </div>
              <div className="relative">
                <div className="absolute inset-x-0 top-0 border-t border-dashed border-zinc-200/80 dark:border-white/[0.06]" aria-hidden />
                <div className="absolute left-0 -top-2 text-[10px] text-zinc-400 tabular-nums bg-white/0">{max.toFixed(0)}</div>
                <div className="h-24 flex items-end gap-[2px] border-b border-zinc-200 dark:border-zinc-700" role="img" aria-label={t('contribute.earnChartTitle')}>
                  {chron.map((r, i) => {
                    const v = Number(r.credits_awarded) || 0;
                    const on = hover === i;
                    return (
                      <div key={r.id ?? r.period_end} className="relative flex-1 h-full flex items-end justify-center cursor-pointer"
                        onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} onClick={() => setHover(on ? null : i)}>
                        <div className={`w-full max-w-[28px] rounded-t-[4px] transition-colors ${on ? 'bg-green-600 dark:bg-green-400' : 'bg-green-500/80 dark:bg-green-500/70'}`}
                          style={{ height: `${Math.max(2, (v / max) * 100)}%` }} />
                        {on && (
                          <div className="absolute bottom-full mb-1.5 left-1/2 -translate-x-1/2 z-10 whitespace-nowrap rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 shadow-lg px-2.5 py-1.5 text-[11px] pointer-events-none">
                            <div className="text-zinc-500">{formatSettlementTime(r.period_end)}</div>
                            <div className="font-semibold text-zinc-900 dark:text-zinc-50 tabular-nums">+{v.toFixed(1)} {t('contribute.creditsUnit')}</div>
                            <div className="text-zinc-500 tabular-nums">{fmtContribTokens(r.output_tokens ?? 0)} tok · {(Number(r.multiplier) || 1).toFixed(2)}×</div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
                <div className="flex justify-between mt-1 text-[10px] text-zinc-400 tabular-nums">
                  <span>{formatSettlementTime(chron[0].period_end).slice(5)}</span>
                  <span>{formatSettlementTime(chron[chron.length - 1].period_end).slice(5)}</span>
                </div>
              </div>
            </div>
          <ul className="list-none m-0 p-0">
            {(showAll ? rows : rows.slice(0, 10)).map(st => {
              const resources = normalizeSettlementResources(st.resources);
              const mult = Number(st.multiplier) || 1;
              const w = settlementWhen(st.period_end, t);
              const qualityLabel = t('contribute.qualityMult', { n: mult.toFixed(2) });
              return (
                <li key={st.id ?? st.period_end}
                  className="grid grid-cols-[4.5rem_minmax(0,1fr)_auto] items-center gap-3 px-4 py-2.5 border-b last:border-b-0 border-zinc-100/90 dark:border-white/[0.05] hover:bg-zinc-50/70 dark:hover:bg-white/[0.02]">
                  <div className="leading-tight">
                    <div className="text-xs font-medium text-zinc-700 dark:text-zinc-200">{w.day}</div>
                    <div className="text-[11px] text-zinc-400 tabular-nums">{w.time}</div>
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 text-[11px] text-zinc-500 dark:text-zinc-400">
                      <span className="tabular-nums text-zinc-700 dark:text-zinc-300">{fmtContribTokens(st.output_tokens ?? 0)} tok</span>
                      <span className="text-yellow-600 dark:text-yellow-400" title={qualityLabel} aria-label={qualityLabel}>{multiplierToStars(mult)}</span>
                      <span className="tabular-nums">{mult.toFixed(2)}×</span>
                    </div>
                    {resources.length > 0 && (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {resources.map(r => {
                          const isAgent = String(r).startsWith('agent:');
                          return (
                            <span key={r} className={`text-[10px] px-1.5 py-px rounded ${isAgent
                              ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300'
                              : 'bg-blue-50 dark:bg-blue-950/40 text-blue-600 dark:text-blue-300 font-mono'}`}>
                              {isAgent ? '✦ ' : ''}{formatSettlementResource(r)}
                            </span>
                          );
                        })}
                      </div>
                    )}
                  </div>
                  <div className="text-right leading-tight">
                    <div className="text-[13px] font-semibold tabular-nums text-green-600 dark:text-green-400">+{(Number(st.credits_awarded) || 0).toFixed(1)}</div>
                    <div className="text-[11px] tabular-nums text-zinc-400">{cnyApprox(st.credits_awarded)}</div>
                  </div>
                </li>
              );
            })}
          </ul>
          {rows.length > 10 && (
            <button type="button" onClick={() => setShowAll(v => !v)}
              className="w-full px-4 py-2.5 text-xs text-blue-600 dark:text-blue-400 hover:bg-zinc-50/70 dark:hover:bg-white/[0.02] border-t border-zinc-100/90 dark:border-white/[0.05]">
              {showAll ? t('contribute.showLess') : t('contribute.showMore', { n: rows.length - 10 })}
            </button>
          )}
          </div>
        )}
      </section>

    </div>
  );
}

/** 上架表单分节标题：序号 + 标题 + 说明 */
function SupplySectionHead({ n, title, hint }) {
  return (
    <div className="flex items-start gap-2.5">
      {n && <span className="mt-px w-5 h-5 rounded-full bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-[10px] font-semibold flex items-center justify-center shrink-0">{n}</span>}
      <div className="min-w-0">
        <h3 className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-50">{title}</h3>
        {hint && <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">{hint}</p>}
      </div>
    </div>
  );
}

/** 买：社区里在供给的模型。用积分，不标价；选用就是在应用的路由里选它 */
function CommunityModelsCard() {
  const { t } = useLang();
  const navigate = useNavigate();
  const { user } = useAuth();
  const [models, setModels] = useState(null);
  const [onlineNodes, setOnlineNodes] = useState(0);
  useEffect(() => {
    let cancelled = false;
    // 两处合起来：本机网关拉到的社区模型（要登录），和公开网络里此刻在线的节点上的模型（不用登录也能看）
    const fromGateway = user
      ? loadGatewayAvailableModels({ includeCommunity: true, includeHidden: true }).then(list => (list || []).filter(m => m.tier === 'p2p').map(m => m.id)).catch(() => [])
      : Promise.resolve([]);
    const fromNetwork = getNetwork()
      .then(r => {
        const net = normalizeNetworkPayload(r.data);
        const count = {};
        for (const w of net?.workers || []) {
          if (w.status === 'offline') continue;
          for (const name of workerModelNames(w)) count[name] = (count[name] || 0) + 1;
        }
        setOnlineNodes((net?.workers || []).filter(w => w.status !== 'offline').length);
        return count;
      })
      .catch(() => ({}));
    Promise.all([fromGateway, fromNetwork]).then(([gw, count]) => {
      if (cancelled) return;
      const all = new Map();
      // 登录后以网关拿到的为准：那是你此刻真能租的（不含你自己上架的）；网关拿不到（或没登录）才看公开网络
      if (user && gw.length) {
        for (const id of gw) all.set(id, { id, suppliers: count[id] || 0 });
      } else {
        for (const [id, n] of Object.entries(count)) all.set(id, { id, suppliers: n });
      }
      setModels([...all.values()].sort((a, b) => (b.suppliers - a.suppliers) || a.id.localeCompare(b.id)));
    });
    return () => { cancelled = true; };
  }, [user]);
  if (!models) return null;
  // 模型在模型页的「社区」账户里管理和选用；这里只说一句有多少，点过去用
  const nodes = onlineNodes;
  return (
    <button type="button" onClick={() => navigate('/providers', { state: { focusCommunity: true } })}
      className={`${LIB_LIST_CLS} mt-4 w-full flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-3 text-left hover:bg-white/80 dark:hover:bg-zinc-900/60`}>
      <span className="text-[13px] font-semibold text-zinc-800 dark:text-zinc-100">{t('contribute.buyModels')}</span>
      <span className="text-xs text-zinc-500 dark:text-zinc-400">
        {models.length ? t('contribute.buyModelsLine', { n: models.length, nodes }) : t('contribute.buyModelsEmpty')}
      </span>
      <span className="ml-auto text-xs text-blue-600 dark:text-blue-400">{t('contribute.buyModelsGo')} ›</span>
    </button>
  );
}

/** 拆分智能体名与所有者（去掉「昵称的」前缀；展示为 owner/name 以区分同名） */
function parseCommunityAgent(a) {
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
  name = name || String(a?.name || '').trim() || a?.id || '智能体';
  return { name, owner };
}

/** 名片的出租人，写法和 community:<id>@<用户名> 里的一样 */
function cardOwner(a) {
  return String(parseCommunityAgent(a).owner || a?.owner_nickname || '').trim().replace(/@/g, '');
}

/** @deprecated 兼容旧调用：仅返回智能体名 */
function communityAgentTitle(a) {
  return parseCommunityAgent(a).name;
}

/** app:claude-code / community:app:claude-code@用户 → claude-code；自定义智能体返回空 */
function rentedAppRuntime(agent) {
  const id = String(agent?.id || agent?.assistantId || '');
  const m = id.match(/(?:^|:)app:([A-Za-z0-9._-]+)/);
  return m ? m[1].split('@')[0] : '';
}

/** 社区智能体卡片左侧图标。默认出租的应用用它自己的图标，其余仍是首字。 */
function CommunityAgentIcon({ agent, name, selected, small = false }) {
  const rt = rentedAppRuntime(agent);
  if (rt && resolveBrandIcon(rt)) {
    return (
      <ServiceIcon
        id={rt}
        name={name || rt}
        boxClass={small ? 'w-9 h-9' : 'w-11 h-11'}
        imgClass={small ? 'w-5 h-5' : 'w-6 h-6'}
        className={`!rounded-xl ring-1 ring-black/5 dark:ring-white/10 ${selected ? 'ring-2 ring-amber-400 dark:ring-amber-500' : ''}`}
      />
    );
  }
  const label = String(name || '?').trim() || '?';
  const initial = label[0].toUpperCase();
  return (
    <div
      className={`relative ${small ? 'w-9 h-9 rounded-xl text-sm' : 'w-11 h-11 rounded-2xl text-base'} shrink-0 flex items-center justify-center text-white font-semibold shadow-sm ring-1 ring-black/5 dark:ring-white/10 ${avatarColor(label)} ${
        selected ? 'ring-2 ring-amber-400 dark:ring-amber-500' : ''
      }`}
      aria-hidden
    >
      {/* 右下角小符号，区分「智能体」而非用户头像 */}
      <span className="absolute -bottom-0.5 -right-0.5 w-4 h-4 rounded-md bg-white dark:bg-zinc-900 flex items-center justify-center shadow-sm">
        <svg viewBox="0 0 16 16" className="w-2.5 h-2.5 text-zinc-600 dark:text-zinc-300" fill="currentColor">
          <path d="M8 1.5a1 1 0 0 1 1 1V4h1.5a2 2 0 0 1 2 2v1H14a1 1 0 1 1 0 2h-1.5v1a2 2 0 0 1-2 2H9v1.5a1 1 0 1 1-2 0V12H5.5a2 2 0 0 1-2-2v-1H2a1 1 0 1 1 0-2h1.5V6a2 2 0 0 1 2-2H7V2.5a1 1 0 0 1 1-1zM5.5 6v4h5V6h-5z" />
        </svg>
      </span>
      {initial}
    </div>
  );
}

/** 名片上的调用次数 */
function callCount(a) {
  return Number(a?.call_count) || 0;
}

/** 排序用：调用量 × 成功率（没有成功率按 0.9 算，新上架不至于垫底太多） */
function callScore(a) {
  const rate = Number(a?.success_rate);
  return Math.log10(1 + callCount(a)) * (Number.isFinite(rate) ? rate : 0.9);
}

/** 「成功 96%」：调用够多才有成功率，没有就空 */
function rateText(a, t) {
  const rate = Number(a?.success_rate);
  return a?.success_rate != null && Number.isFinite(rate) ? t('contribute.successRate', { n: Math.round(rate * 100) }) : '';
}

/** 社区智能体市场：浏览在线名片 → 点开就在游乐场里对话，按次扣积分。没有「雇佣」这一步 */
function CommunityAgentsCard({ refreshKey = 0, circles = [], scope = 'all', onScopeChange, focusAgent = null }) {
  const { t } = useLang();
  const location = useLocation();
  const navigate = useNavigate();
  const [agents, setAgents] = useState([]);
  // 最近用过的（本机记住的 + 任务记录里的）：assistant_id + 出租人。app:claude-code 这类 id 很多人共用，只认 id 会把别人的也算进来
  const [recentList, setRecentList] = useState([]);
  const [credits, setCredits] = useState(null);
  const [selected, setSelected] = useState(null); // { id, worker_id, display_name, runtime, description }
  const [noticeMsg, setNoticeMsg] = useState('');
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(''); // '' | 'open' | 'forget'
  const [query, setQuery] = useState('');
  const [onlyRecent, setOnlyRecent] = useState(false);
  const [sortBy, setSortBy] = useState('popular');
  // 本机设备号。和名片上的 device_id 相同就是自己这台，自己的智能体在「我的」里用。
  const [myDeviceId, setMyDeviceId] = useState('');
  // KeepAlive 下用 pathname 判断是否在交易页（再次进入需立刻刷新）
  const pageActive = location.pathname === '/contribute';
  const refreshRef = useRef(null);

  useEffect(() => {
    try {
      const id = window.electronAPI?.app?.getDeviceId?.();
      if (id) setMyDeviceId(String(id));
    } catch { /* 浏览器里没有设备号 */ }
  }, []);

  function isSelfMachine(a) {
    const mine = String(myDeviceId || '');
    const dev = String(a?.device_id || '');
    return !!(mine && dev && mine === dev);
  }

  /** 记录里没写出租人的（旧记录）只按 id 认 */
  function isRecent(a) {
    const who = cardOwner(a).toLowerCase();
    return recentList.some((h) => h.aid === a?.id && (!h.owner || h.owner === who));
  }

  function refreshRecent() {
    if (!window.electronAPI?.agent?.listRecentCommunity) return;
    window.electronAPI.agent.listRecentCommunity()
      .then((r) => {
        setRecentList((r?.agents || []).filter((h) => h.assistantId)
          .map((h) => ({ aid: h.assistantId, owner: String(h.owner || '').toLowerCase() })));
      })
      .catch(() => {});
  }

  /** @param {{ quiet?: boolean }} [opts] quiet=true 时不闪 skeleton（定时/事件刷新） */
  async function refresh(opts = {}) {
    const quiet = !!opts.quiet;
    if (!quiet) setLoading(true);
    try {
      let list = [];
      try {
        const r = await listCommunityAgents();
        list = r.data?.agents || [];
        if (r.data?.credits_per_task != null) setCredits(r.data.credits_per_task);
      } catch {
        list = [];
      }
      // 登录接口只含此刻在线的名片。库里还有上架时补上，避免市场空白。
      try {
        const pub = await listPublicCommunityAgents();
        const seen = new Set(list.map((a) => a && a.id).filter(Boolean));
        for (const a of pub.data?.agents || []) {
          if (!a?.id || seen.has(a.id)) continue;
          seen.add(a.id);
          list.push(a);
        }
      } catch { /* 公开列表失败时保留已拿到的在线名片 */ }
      setAgents(list);
    } finally {
      if (!quiet) setLoading(false);
    }
    refreshRecent();
  }
  refreshRef.current = refresh;

  // 进入交易页立即刷新（无定时轮询）
  useEffect(() => {
    if (!pageActive) return;
    refresh({ quiet: agents.length > 0 });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅随页面可见性触发
  }, [pageActive]);

  // 保存/停止：立刻刷一次，再于 0.8s、2s 补刷（等节点重连上报名片）
  useEffect(() => {
    if (!refreshKey) return undefined;
    let cancelled = false;
    (async () => {
      await refreshRef.current?.({ quiet: true });
      await new Promise((r) => setTimeout(r, 800));
      if (cancelled) return;
      await refreshRef.current?.({ quiet: true });
      await new Promise((r) => setTimeout(r, 1200));
      if (cancelled) return;
      await refreshRef.current?.({ quiet: true });
    })();
    return () => { cancelled = true; };
  }, [refreshKey]);

  /** 点开就用：记住名片（侧栏「最近用过」里有它），切到游乐场和它对话 */
  async function openAgent(a) {
    if (!a || busy) return;
    if (isSelfMachine(a)) {
      setErr(t('contribute.hireSelf'));
      return;
    }
    const { name: title } = parseCommunityAgent(a);
    const who = cardOwner(a);
    let agentId = who ? `community:${a.id}@${who}` : `community:${a.id}`;
    setErr('');
    setBusy('open');
    try {
      const r = await window.electronAPI?.agent?.openCommunity?.({
        assistant_id: a.id,
        owner_nickname: who,
        display_name: title || a.display_name,
        runtime: a.runtime,
        description: a.description,
      });
      if (r && r.success === false) throw new Error(r.error || 'open failed');
      if (r?.agent?.id) agentId = r.agent.id;
      navigate('/debug', { state: { agentId } });
    } catch (e) {
      setErr(e.message || String(e));
    } finally {
      setBusy('');
    }
  }

  /** 移出「最近用过」：之后再用会回来 */
  async function forgetSelected() {
    if (!selected || busy) return;
    const who = cardOwner(selected);
    setErr('');
    setNoticeMsg('');
    setBusy('forget');
    try {
      const r = await window.electronAPI?.agent?.forgetCommunity?.(who ? `community:${selected.id}@${who}` : `community:${selected.id}`);
      if (r && r.success === false) throw new Error(r.error || 'forget failed');
      setNoticeMsg(t('contribute.forgotOk', { name: selected.display_name || selected.id }));
      refreshRecent();
    } catch (e) {
      setErr(e.message || String(e));
    } finally {
      setBusy('');
    }
  }

  const selectedRecent = !!selected && isRecent(selected);

  // 从圈子详情 / 社区网络跳来：定位并展开该智能体
  useEffect(() => {
    if (focusAgent?.query) setQuery(focusAgent.query);
  }, [focusAgent]);

  useEffect(() => {
    if (!focusAgent?.id || !agents.length) return;
    const a = agents.find(x => x.id === focusAgent.id);
    if (!a) return;
    // 目标不在当前范围内时回到「全部」，避免选中了却看不到
    if (!inScope(a)) onScopeChange?.('all');
    selectAgent(a, { toggle: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅随跳转目标 / 列表就绪触发
  }, [focusAgent, agents]);

  const noticeBannerRef = useRef(null);

  // 操作结果横幅：数秒后自动收起
  useEffect(() => {
    if (!noticeMsg) return undefined;
    noticeBannerRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    const id = setTimeout(() => setNoticeMsg(''), 5000);
    return () => clearTimeout(id);
  }, [noticeMsg]);

  function selectAgent(a, { toggle = true } = {}) {
    const { name: title, owner } = parseCommunityAgent(a);
    const same = selected && selected.id === a.id && selected.worker_id === a.worker_id;
    setSelected(same && toggle ? null : {
      id: a.id,
      worker_id: a.worker_id,
      display_name: title,
      runtime: a.runtime,
      description: a.description,
      owner_nickname: owner || a.owner_nickname,
    });
  }

  const circleName = (cid) => circles.find(c => c.id === cid)?.name || '';
  const inScope = (a) => {
    if (scope === 'all') return true;
    const isCircle = (a.visibility || 'public') !== 'public';
    if (scope === 'public') return !isCircle;
    // 旧服务端未返回 circle_ids 时，圈内项一律归入任意圈子
    if (!Array.isArray(a.circle_ids)) return isCircle;
    return a.circle_ids.includes(scope);
  };
  const q = query.trim().toLowerCase();
  const scoped = agents.filter(inScope);
  const filtered = scoped.filter((a) => {
    if (onlyRecent && !isRecent(a)) return false;
    if (!q) return true;
    const { name, owner } = parseCommunityAgent(a);
    return [name, owner, a.runtime, a.description].some(v => String(v || '').toLowerCase().includes(q));
  });
  const shown = sortBy === 'name'
    ? [...filtered].sort((x, y) => parseCommunityAgent(x).name.localeCompare(parseCommunityAgent(y).name))
    : [...filtered].sort((x, y) => (Number(y.online !== false) - Number(x.online !== false)) || (callScore(y) - callScore(x)));
  const selectedFull = selected
    ? (selected.owner_nickname ? `${selected.owner_nickname}/${selected.display_name || selected.id}` : (selected.display_name || selected.id))
    : '';
  const selectedRow = selected ? agents.find(a => a.id === selected.id && a.worker_id === selected.worker_id) : null;
  const recentCount = agents.filter(isRecent).length;

  const scopeOptions = [
    { id: 'all', label: t('contribute.scope.all') },
    { id: 'public', label: t('contribute.scope.public') },
    ...circles.map(c => ({ id: c.id, label: c.name, circle: true })),
  ];
  const countIn = (id) => agents.filter(a => {
    if (id === 'all') return true;
    const isCircle = (a.visibility || 'public') !== 'public';
    if (id === 'public') return !isCircle;
    return Array.isArray(a.circle_ids) ? a.circle_ids.includes(id) : isCircle;
  }).length;

  const chip = (on) => `inline-flex items-center gap-1 whitespace-nowrap text-xs px-2.5 py-1 rounded-full border transition-colors ${
    on
      ? 'border-zinc-900 dark:border-zinc-100 bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900'
      : 'border-zinc-200 dark:border-zinc-700 bg-white/60 dark:bg-zinc-900/30 text-zinc-600 dark:text-zinc-300 hover:bg-white dark:hover:bg-zinc-800'
  }`;

  return (
    <div className="space-y-3">
      {/* 筛选：范围（圈子即交易范围）· 最近用过 · 排序；市场空的时候整行不显示，刷新放进空状态 */}
      <div className={agents.length > 0 || recentCount > 0 ? 'flex flex-wrap items-center gap-1.5' : 'hidden'}>
        {agents.length > 0 && (circles.length > 0 ? scopeOptions : scopeOptions.slice(0, 1)).map(o => (
          <button key={o.id} type="button" role="radio" aria-checked={scope === o.id && !onlyRecent}
            onClick={() => { setOnlyRecent(false); onScopeChange?.(o.id); }}
            className={chip(scope === o.id && !onlyRecent)}>
            {o.circle && <span className="opacity-60" aria-hidden>◎</span>}
            {o.label}
            <span className="tabular-nums opacity-60">{countIn(o.id)}</span>
          </button>
        ))}
        {recentCount > 0 && (<>
        <span className="mx-1 w-px h-4 bg-zinc-200 dark:bg-zinc-700" aria-hidden />
        <button type="button" aria-pressed={onlyRecent} onClick={() => setOnlyRecent(v => !v)} className={chip(onlyRecent)}>
          {t('contribute.filterHired')}<span className="tabular-nums opacity-60">{recentCount}</span>
        </button>
        </>)}
        <div className="ml-auto flex items-center gap-1 w-full sm:w-auto">
          {agents.length > 0 && <div className="relative flex-1 min-w-0 sm:flex-none sm:w-56">
            <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-400 pointer-events-none" aria-hidden>
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" className="w-3.5 h-3.5"><circle cx="9" cy="9" r="5.5" /><path d="M13.5 13.5 17 17" strokeLinecap="round" /></svg>
            </span>
            <input
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder={t('contribute.searchAgents')}
              className="w-full text-xs pl-8 pr-3 py-1.5 rounded-lg bg-white/90 dark:bg-zinc-900/70 border border-zinc-200/80 dark:border-zinc-700 text-zinc-900 dark:text-zinc-100 placeholder-zinc-400 focus:outline-none focus:border-violet-400 focus:ring-2 focus:ring-violet-500/15"
            />
          </div>}
          {agents.length > 0 && <FilterMenu
            label={t('contribute.sortLabel')}
            value={sortBy}
            onChange={v => setSortBy(v || 'popular')}
            clearable={false}
            neutral
            align="right"
            options={[
              { value: 'popular', label: t('contribute.sortPopular') },
              { value: 'name', label: t('contribute.sortName') },
            ]}
          />}
          <button type="button" onClick={() => refresh()} disabled={loading} title={t('contribute.refreshAgents')} aria-label={t('contribute.refreshAgents')}
            className="w-7 h-7 rounded-lg text-sm text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-white/70 dark:hover:bg-zinc-800 disabled:opacity-40">
            <span className={`inline-block ${loading ? 'animate-spin' : ''}`} aria-hidden>↻</span>
          </button>
        </div>
      </div>

      {noticeMsg && (
        <div ref={noticeBannerRef} role="status"
          className="flex items-start gap-2 rounded-xl border border-green-200 dark:border-green-800/60 bg-green-50 dark:bg-green-950/40 px-3 py-2">
          <span className="text-green-600" aria-hidden>✓</span>
          <p className="flex-1 text-xs text-green-800 dark:text-green-300 leading-snug">{noticeMsg}</p>
          <button type="button" onClick={() => setNoticeMsg('')}
            className="shrink-0 text-xs text-green-700/70 dark:text-green-400/70 hover:text-green-900 dark:hover:text-green-200"
            aria-label={t('contribute.hireFeedbackDismiss')}>×</button>
        </div>
      )}
      {err && <p className="text-xs text-red-600 dark:text-red-400 whitespace-pre-wrap" role="alert">{err}</p>}

      <div className="flex items-start gap-4">
        <div className="flex-1 min-w-0">
          {loading ? (
            <div className={`${LIB_LIST_CLS} divide-y divide-zinc-100/90 dark:divide-white/[0.05]`} aria-busy="true" aria-label={t('contribute.agentsLoading')}>
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="flex items-center gap-3 px-4 py-3 animate-pulse">
                  <div className="w-9 h-9 rounded-xl bg-zinc-200/80 dark:bg-zinc-700/80" />
                  <div className="flex-1 space-y-1.5">
                    <div className="h-3 w-40 rounded bg-zinc-200/80 dark:bg-zinc-700/80" />
                    <div className="h-2.5 w-72 rounded bg-zinc-200/60 dark:bg-zinc-700/60" />
                  </div>
                </div>
              ))}
            </div>
          ) : shown.length === 0 ? (
            <div className={`${LIB_LIST_CLS} px-6 py-12 text-center`}>
              <div className="text-2xl" aria-hidden>{q || onlyRecent ? '🔍' : '🌙'}</div>
              <p className="mt-2 text-[13px] font-medium text-zinc-700 dark:text-zinc-200">
                {q ? t('contribute.noAgentsMatch') : onlyRecent ? t('contribute.noHiredYet') : t('contribute.noCommunityAgents')}
              </p>
              {(q || onlyRecent || scope !== 'all') && (
                <button type="button" onClick={() => { setQuery(''); setOnlyRecent(false); onScopeChange?.('all'); }}
                  className="mt-3 text-xs text-blue-600 dark:text-blue-400 hover:underline">{t('contribute.clearFilters')}</button>
              )}
              {!q && !onlyRecent && agents.length === 0 && (
                <button type="button" onClick={() => refresh()} disabled={loading}
                  className="mt-3 text-xs text-blue-600 dark:text-blue-400 hover:underline disabled:opacity-50">
                  <span className={`inline-block mr-1 ${loading ? 'animate-spin' : ''}`} aria-hidden>↻</span>{t('contribute.refreshAgents')}
                </button>
              )}
            </div>
          ) : (
            <ul className={LIB_LIST_CLS} role="listbox" aria-label={t('contribute.communityAgents')}>
              <li className="hidden md:grid grid-cols-[minmax(0,1fr)_8rem_9.5rem_4.5rem_4rem] gap-3 px-4 py-2 text-[11px] text-zinc-400 border-b border-zinc-100/90 dark:border-white/[0.05]">
                <span>{t('contribute.col.agent')}</span>
                <span>{t('contribute.col.runtime')}</span>
                <span>{t('contribute.col.popularity')}</span>
                <span>{t('contribute.col.status')}</span>
                <span />
              </li>
              {shown.map((a) => {
                const key = `${a.worker_id}:${a.id}`;
                const sel = !!selected && selected.id === a.id && selected.worker_id === a.worker_id;
                const recent = isRecent(a);
                const offline = a.online === false;
                const self = isSelfMachine(a);
                const busyNow = Number(a.active_requests) > 0;
                const calls = callCount(a);
                const { name: title, owner } = parseCommunityAgent(a);
                const blurb = String(a.description || '').trim();
                return (
                  <li
                    key={key}
                    role="option"
                    aria-selected={sel}
                    tabIndex={0}
                    onClick={() => selectAgent(a)}
                    onDoubleClick={() => { if (!offline && !self) openAgent(a); }}
                    onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectAgent(a); } }}
                    className={`${libRowCls(sel)} grid-cols-[minmax(0,1fr)_auto] md:grid-cols-[minmax(0,1fr)_8rem_9.5rem_4.5rem_4rem]`}
                  >
                    <LibraryRowTitle
                      logo={<CommunityAgentIcon agent={a} name={title} small />}
                      name={owner ? (
                        <>
                          <span className="text-zinc-400 dark:text-zinc-500 font-normal">{owner}</span>
                          <span className="text-zinc-300 dark:text-zinc-600 mx-0.5">/</span>
                          {title}
                        </>
                      ) : title}
                      chips={(
                        <>
                          {(a.visibility || 'public') !== 'public' && (
                            <span className="shrink-0 text-[10px] px-1.5 py-px rounded font-medium bg-violet-50 dark:bg-violet-950/40 text-violet-700 dark:text-violet-300">
                              ◎ {(a.circle_ids || []).map(circleName).filter(Boolean)[0] || t('contribute.scope.circleTag')}
                              {(a.circle_ids || []).length > 1 ? ` +${a.circle_ids.length - 1}` : ''}
                            </span>
                          )}
                          {recent && (
                            <span className="shrink-0 text-[10px] px-1.5 py-px rounded font-medium bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300">
                              {t('contribute.hiredBadge')}
                            </span>
                          )}
                        </>
                      )}
                      sub={blurb || t('contribute.noAgentDesc')}
                      subClass={blurb ? undefined : 'text-zinc-400 dark:text-zinc-500 italic'}
                    />
                    <div className="hidden md:flex items-center gap-1.5 min-w-0 text-[11px] text-zinc-600 dark:text-zinc-300">
                      {a.runtime ? (
                        <>
                          <ServiceIcon id={a.runtime} name={a.runtime} boxClass="w-5 h-5" imgClass="w-3 h-3" className="!rounded-md shrink-0" />
                          <span className="truncate">{runtimeLabel(a.runtime)}</span>
                        </>
                      ) : '—'}
                    </div>
                    <div className="hidden md:block text-[11px] tabular-nums text-zinc-600 dark:text-zinc-300">
                      {calls > 0
                        ? (
                          <div className="leading-tight">
                            <div className="whitespace-nowrap">{t('contribute.hiresN', { n: calls })}</div>
                            {rateText(a, t) && <div className="whitespace-nowrap text-[10px] text-zinc-400">{rateText(a, t)}</div>}
                          </div>
                        )
                        : <span className="text-[10px] px-1.5 py-px rounded bg-blue-50 dark:bg-blue-950/40 text-blue-600 dark:text-blue-300">{t('contribute.newListing')}</span>}
                    </div>
                    <div className="hidden md:flex items-center gap-1.5 text-[11px] text-zinc-600 dark:text-zinc-300">
                      <span className={`w-1.5 h-1.5 rounded-full ${offline ? 'bg-zinc-300' : busyNow ? 'bg-amber-500' : 'bg-green-500'}`} aria-hidden />
                      {offline ? t('network.offline') : busyNow ? t('network.busy') : t('network.idle')}
                    </div>
                    <div className="flex justify-end md:opacity-0 md:group-hover:opacity-100 md:focus-within:opacity-100 transition-opacity" onClick={e => e.stopPropagation()}>
                      <button
                        type="button"
                        disabled={!!busy || self || offline}
                        title={self ? t('contribute.hireSelf') : undefined}
                        onClick={() => openAgent(a)}
                        className="tb-press whitespace-nowrap text-[11px] px-2.5 py-1 rounded-lg bg-blue-600 text-white hover:bg-blue-500 disabled:opacity-45"
                      >
                        {self ? t('contribute.hireSelf') : t('contribute.hireShort')}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        {selected && (
          <LibraryInspector
            logo={<CommunityAgentIcon agent={selected} name={selected.display_name || selected.id} />}
            title={selectedFull}
            chips={(
              <>
                {selectedRecent && (
                  <span className="text-[10px] px-1.5 py-px rounded font-medium bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300">{t('contribute.hiredBadge')}</span>
                )}
                {selectedRow && rateText(selectedRow, t) && (
                  <span className="text-[10px] px-1.5 py-px rounded font-medium bg-green-50 dark:bg-green-950/40 text-green-700 dark:text-green-300">{rateText(selectedRow, t)}</span>
                )}
                {selectedRow && (selectedRow.visibility || 'public') !== 'public' && (
                  <span className="text-[10px] px-1.5 py-px rounded font-medium bg-violet-50 dark:bg-violet-950/40 text-violet-700 dark:text-violet-300">
                    ◎ {(selectedRow.circle_ids || []).map(circleName).filter(Boolean).join('、') || t('contribute.scope.circleTag')}
                  </span>
                )}
              </>
            )}
            desc={String(selected.description || '').trim() || t('contribute.noAgentDesc')}
            stats={[
              [t('contribute.col.runtime'), selected.runtime ? runtimeLabel(selected.runtime) : '—'],
              [t('contribute.col.cost'), credits != null ? t('contribute.creditsN', { n: credits }) : '—'],
              [t('contribute.col.popularity'), selectedRow && callCount(selectedRow) > 0 ? t('contribute.hiresN', { n: callCount(selectedRow) }) : t('contribute.newListing')],
            ]}
            onClose={() => setSelected(null)}
            closeLabel={t('circles.inviteClose')}
            footer={(
              <>
                <button
                  type="button"
                  onClick={() => openAgent(selectedRow || selected)}
                  disabled={!!busy || isSelfMachine(selectedRow) || selectedRow?.online === false}
                  title={isSelfMachine(selectedRow) ? t('contribute.hireSelf') : undefined}
                  className="tb-press flex-1 text-xs font-medium px-3.5 py-2 rounded-lg bg-blue-600 text-white shadow-sm shadow-blue-600/25 hover:bg-blue-500 disabled:opacity-50"
                >
                  {isSelfMachine(selectedRow)
                    ? t('contribute.hireSelf')
                    : selectedRow?.online === false ? t('contribute.offlineNow')
                      : (busy === 'open' ? t('contribute.hiring') : t('contribute.hireBtn'))}
                </button>
                {selectedRecent && (
                  <button
                    type="button"
                    onClick={forgetSelected}
                    disabled={!!busy}
                    className="text-xs px-3.5 py-2 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-50"
                  >
                    {busy === 'forget' ? t('contribute.unhiring') : t('contribute.unhireBtn')}
                  </button>
                )}
              </>
            )}
          >
            <InspectorSection title={t('contribute.hireHowTitle')}>
              <ol className="space-y-2.5">
                {[t('contribute.step1'), t('contribute.step2'), t('contribute.step3')].map((txt, i) => (
                  <li key={i} className="flex gap-2.5">
                    <span className="w-5 h-5 rounded-full bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-300 text-[10px] font-semibold flex items-center justify-center shrink-0">{i + 1}</span>
                    <span className="text-[11px] leading-relaxed text-zinc-600 dark:text-zinc-300 pt-0.5">{txt}</span>
                  </li>
                ))}
              </ol>
            </InspectorSection>
            <CommunityApiExample
              assistantId={selected.id}
              owner={selected.owner_nickname}
              t={t}
            />
            <InspectorSection title={t('contribute.safetyTitle')}>
              <p className="text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">🔒 {t('contribute.hireHint')}</p>
            </InspectorSection>
          </LibraryInspector>
        )}
      </div>
    </div>
  );
}

/** 社区智能体的调用示例。harness 用 community:<id>@<用户名>，云端自动选设备；不用先做什么，直接调 */
function CommunityApiExample({ assistantId, owner, t }) {
  const [copied, setCopied] = useState(false);
  // 本机网关的调用钥匙，不是网关应用的 Key
  const [apiKey, setApiKey] = useState('');
  useEffect(() => {
    let cancelled = false;
    window.electronAPI?.agent?.httpKey?.()
      .then((r) => { if (!cancelled && r?.api_key) setApiKey(r.api_key); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);
  const aid = String(assistantId || '').trim();
  if (!aid) return null;
  const who = String(owner || '').trim().replace(/@/g, '');
  const harnessId = who ? `community:${aid}@${who}` : `community:${aid}`;
  const origin = resolveLocalGatewayBase().replace(/\/v1\/?$/, '');
  const body = JSON.stringify({
    input: '请按你的职责完成这个任务',
    stream: true,
    metadata: { harness_id: harnessId },
  });
  const bearer = apiKey || '<API Key>';
  const curl = `curl ${origin}/v1/agent/responses \\\n  -H "Authorization: Bearer ${bearer}" \\\n  -H "content-type: application/json" \\\n  -d '${body.replace(/'/g, `'\\''`)}'`;
  return (
    <InspectorSection title={t('contribute.apiExampleTitle')}>
      <p className="text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400 mb-2">
        {t('contribute.apiExampleHint')}
      </p>
      <div className="border border-zinc-200 dark:border-zinc-700 rounded-lg overflow-hidden">
        <div className="flex items-center bg-zinc-50 dark:bg-zinc-800/60 border-b border-zinc-200 dark:border-zinc-700 px-2.5 py-1.5">
          <span className="text-[10px] font-medium text-zinc-500 truncate">POST /v1/agent/responses</span>
          <div className="flex-1" />
          <button
            type="button"
            onClick={() => { copyText(curl); setCopied(true); setTimeout(() => setCopied(false), 1500); }}
            className="text-[10px] px-2 py-0.5 rounded border border-zinc-200 dark:border-zinc-600 text-zinc-500 shrink-0"
          >
            {copied ? t('gateway.common.copied') : t('gateway.common.copy')}
          </button>
        </div>
        <pre className="px-2.5 py-2 text-[10px] font-mono leading-relaxed text-zinc-700 dark:text-zinc-300 overflow-x-auto whitespace-pre-wrap break-all">{curl}</pre>
      </div>
    </InspectorSection>
  );
}

/** 已进行时长：m:ss，超过一小时再带上小时。 */
function fmtTaskElapsed(ms) {
  const sec = Math.max(0, Math.floor(Number(ms) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  const h = Math.floor(m / 60);
  if (h > 0) return `${h}:${String(m % 60).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** 上架页：本机正在为调用方执行的智能体任务。浏览器里没有这份列表。 */
function LiveRentals({ pageActive, onCount, refreshKey = 0 }) {
  const { t } = useLang();
  const [tasks, setTasks] = useState([]);
  const [now, setNow] = useState(() => Date.now());
  const [trace, setTrace] = useState(null);
  const [traceMiss, setTraceMiss] = useState('');
  const supported = typeof window !== 'undefined' && !!window.electronAPI?.agent?.listContributeTasks;

  async function openTaskTrace(task) {
    setTraceMiss('');
    let sessionId = task.cliSessionId || '';
    let agentId = task.runtime || '';
    try {
      const found = await window.electronAPI?.agent?.resolveContributeTrace?.(task.id);
      if (found?.sessionId && found?.agentId) {
        sessionId = found.sessionId;
        agentId = found.agentId;
      }
    } catch { /* 主进程还没这条接口时，用任务上已经有的会话号 */ }
    if (!sessionId || !agentId) {
      setTraceMiss(task.id);
      return;
    }
    setTrace({ sessionId, agentId });
  }

  useEffect(() => {
    onCount?.(tasks.length);
  }, [tasks.length, onCount]);

  useEffect(() => {
    if (!supported) return undefined;
    let cancelled = false;
    window.electronAPI.agent.listContributeTasks()
      .then((r) => { if (!cancelled) setTasks(Array.isArray(r?.tasks) ? r.tasks : []); })
      .catch(() => {});
    const off = window.electronAPI.agent.onContributeTasks?.((list) => {
      if (!cancelled) setTasks(Array.isArray(list) ? list : []);
    });
    return () => { cancelled = true; off?.(); };
  }, [supported, refreshKey]);

  useEffect(() => {
    if (!pageActive || tasks.length === 0) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [pageActive, tasks.length]);

  // 没有正在执行的任务时整块不显示
  if (!supported || tasks.length === 0) return null;

  return (
    <section className={`${LIB_LIST_CLS} p-4 space-y-2`}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-zinc-700 dark:text-zinc-200">{t('contribute.liveTasks')}</span>
        {tasks.length > 0 && (
          <span className="text-[11px] tabular-nums text-zinc-400">{tasks.length}</span>
        )}
      </div>
      <p className="text-[11px] text-zinc-400 dark:text-zinc-500">{t('contribute.liveTasksHint')}</p>
      {tasks.length === 0 ? (
        <p className="text-xs text-zinc-400 dark:text-zinc-500">{t('contribute.liveTasksEmpty')}</p>
      ) : (
        <ul className="space-y-1.5">
          {tasks.map((task) => (
              <li key={task.id}>
                <button
                  type="button"
                  title={t('contribute.liveTaskTrace')}
                  onClick={() => openTaskTrace(task)}
                  className="w-full text-left rounded-lg border border-zinc-200/80 dark:border-white/[0.08] bg-white/60 dark:bg-zinc-900/40 px-3 py-2 cursor-pointer hover:border-zinc-300 dark:hover:border-zinc-600"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-xs font-medium text-zinc-800 dark:text-zinc-100 truncate">{task.name || task.assistantId}</span>
                    <span className="shrink-0 text-[10px] text-green-600 dark:text-green-400">{t('contribute.liveTaskRunning')}</span>
                    <span className="ml-auto shrink-0 text-[10px] tabular-nums text-zinc-400">
                      {fmtTaskElapsed(now - Number(task.startedAt || now))}
                    </span>
                  </div>
                  {task.prompt && (
                    <p className="mt-0.5 text-[11px] text-zinc-500 dark:text-zinc-400 truncate">{task.prompt}</p>
                  )}
                  {traceMiss === task.id && (
                    <p className="mt-0.5 text-[11px] text-amber-600 dark:text-amber-400">{t('contribute.liveTaskTraceWait')}</p>
                  )}
                </button>
              </li>
          ))}
        </ul>
      )}
      {trace && (
        <SessionTraceModal
          app={null}
          sessionId={trace.sessionId}
          traceAgentId={trace.agentId}
          onClose={() => setTrace(null)}
        />
      )}
    </section>
  );
}

/** 运行时展示名 */
function runtimeLabel(rt) {
  const map = { 'claude-code': 'Claude Code', codex: 'Codex', cursor: 'Cursor', 'kimi-code': 'Kimi Code', workbuddy: 'WorkBuddy', gemini: 'Gemini CLI' };
  return map[String(rt || '').toLowerCase()] || rt;
}

export default function Contribute() {
  const { t, lang } = useLang();
  const { user } = useAuth();
  const [running,     setRunning]     = useState(false);
  const [stats,       setStats]       = useState(null);
  const [settlements, setSettlements] = useState([]);
  // 「收支」标签上的数字：上次看过之后新来的结算；第一次打开不算新
  const [earnSeen, setEarnSeen] = useState(() => { try { return localStorage.getItem('tb.trade.earnSeen') || ''; } catch { return ''; } });
  const latestSettlement = settlements[0]?.period_end ? String(settlements[0].period_end) : '';
  const newSettlements = earnSeen ? settlements.filter(st => String(st.period_end || '') > earnSeen).length : 0;
  const markEarnSeen = useCallback((v) => { setEarnSeen(v); try { localStorage.setItem('tb.trade.earnSeen', v); } catch { /* 只影响标签数字 */ } }, []);
  const [summary,     setSummary]     = useState(null);
  const [logs,        setLogs]        = useState([]);
  const [agentError,  setAgentError]  = useState('');
  const [agentsRefreshKey, setAgentsRefreshKey] = useState(0);
  const logRef = useRef(null);
  const location = useLocation();
  const pageActive = location.pathname === '/contribute';
  const [tab, setTab] = useState(() => {
    try {
      const v = localStorage.getItem('tokenbank.trade.tab') || DEFAULT_TRADE_TAB;
      const ok = ['hire', 'supply', 'earnings'];
      return ok.includes(v) ? v : DEFAULT_TRADE_TAB;
    } catch { return DEFAULT_TRADE_TAB; }
  });
  // 圈子 = 交易范围：共享给市场筛选、上架范围、圈子管理
  const [myCircles, setMyCircles] = useState(null);
  const [scope, setScope] = useState('all');
  const [focusAgent, setFocusAgent] = useState(null);
  const [circlesView, setCirclesView] = useState('mine');
  const [circleResult, setCircleResult] = useState(null);
  const [liveTaskCount, setLiveTaskCount] = useState(0);
  const [tasksRefreshKey, setTasksRefreshKey] = useState(0);
  const refreshLive = useCallback(() => {
    getStats().then((r) => setStats(r.data)).catch(() => {});
    setTasksRefreshKey((k) => k + 1);
  }, []);
  const [circlesOpen, setCirclesOpen] = useState(false);   // 圈子不再是标签：从「管理圈子」打开
  const [circlesChanged, setCirclesChanged] = useState(0); // 加入/退出后让管理页重拉列表
  useEffect(() => {
    if (!circlesOpen) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') setCirclesOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [circlesOpen]);
  useEffect(() => {
    Promise.all([listMyCircles(), listJoinedCircles()])
      .then(([o, j]) => setMyCircles(uniqueCircles([...(o.data?.circles || []), ...(j.data?.circles || [])])))
      .catch(() => setMyCircles([]));
  }, []);

  // 跨页跳转（圈子详情 / 社区网络 / 邀请链接 / 旧 /circles 路由）带来的定位
  useEffect(() => {
    if (location.pathname !== '/contribute') return;
    const st = location.state || {};
    if (st.tradeTab === 'circles') setCirclesOpen(true);
    else if (st.tradeTab === 'network') changeTab('hire');   // 共享网络已并入「买」
    else if (st.tradeTab) changeTab(st.tradeTab);
    if (st.scope != null) setScope(st.scope);
    if (st.focusAgent) setFocusAgent({ id: st.focusAgent, at: Date.now() });
    if (st.agentQuery) setFocusAgent({ query: st.agentQuery, at: Date.now() });
    if (st.circlesView) setCirclesView(st.circlesView);
    if (st.circleResult) setCircleResult({ ...st.circleResult, at: Date.now() });
    if (st.circlesChanged) setCirclesChanged(st.circlesChanged);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 每次导航触发一次
  }, [location.key]);
  function changeTab(id) {
    setTab(id);
    try { localStorage.setItem('tokenbank.trade.tab', id); } catch { /* ignore */ }
  }

  /** 触发社区智能体列表刷新（保存/停止后） */
  function bumpAgentsRefresh() {
    setAgentsRefreshKey((k) => k + 1);
  }

  useEffect(() => {
    const unsub = subscribeAgentEvents({
      onStatus: ({ running: r, error }) => {
        setRunning(r);
        if (error) setLogs(prev => [...prev.slice(-199), `[error] ${error}`]);
      },
      onLog: (line) => setLogs(prev => [...prev.slice(-199), line.trimEnd()]),
    });
    if (unsub) {
      getAgentStatus().then(({ running: r }) => setRunning(r));
      getAgentLogs().then(lines => {
        if (lines?.length) setLogs(lines.map(l => String(l).trimEnd()));
      });
      return unsub;
    }

    // Docker / CLI：只在交易页轮询 admin-api
    if (!pageActive || !useAgentPolling()) return undefined;
    let cancelled = false;
    async function poll() {
      try {
        const st = await getAgentStatus();
        if (cancelled) return;
        setRunning(!!st.running);
        const lines = await getAgentLogs();
        if (!cancelled && lines.length) setLogs(lines.map(l => String(l).trimEnd()));
      } catch {}
    }
    poll();
    const id = setInterval(poll, 2000);
    return () => { cancelled = true; clearInterval(id); };
  }, [pageActive]);

  useEffect(() => { if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight; }, [logs]);

  useEffect(() => {
    if (!pageActive) return undefined;
    function poll() {
      getStats().then(r => {
        setStats(r.data);
      }).catch(() => {});
    }
    poll();
    const id = setInterval(poll, 60000);
    return () => clearInterval(id);
  }, [lang, pageActive]);

  useEffect(() => {
    if (!pageActive) return undefined;
    function loadSummary() {
      getContributeSummary().then(r => setSummary(r.data)).catch(() => {});
    }
    loadSummary();
    const id = setInterval(loadSummary, 60000);
    return () => clearInterval(id);
  }, [pageActive]);

  // KeepAlive 下只挂载一次：登录就绪后拉取，并定时刷新，避免首次失败后一直「暂无」
  useEffect(() => {
    if (!pageActive || !user?.id) return undefined;
    let cancelled = false;
    function loadSettlements() {
      getSettlements()
        .then((r) => {
          if (cancelled) return;
          setSettlements((r.data?.settlements || []).slice(0, 30));
        })
        .catch((e) => {
          console.warn('[contribute] settlements load failed', e?.message || e);
        });
    }
    loadSettlements();
    const id = setInterval(loadSettlements, 60000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [pageActive, user?.id]);

  async function handleStart() {
    setAgentError('');
    try {
      await startAgent();
      const st = await getAgentStatus();
      setRunning(!!st.running);
      const lines = await getAgentLogs();
      if (lines.length) setLogs(lines.map(l => String(l).trimEnd()));
      return true;
    } catch (e) {
      setAgentError(e.message || String(e));
      return false;
    }
  }

  async function handleStop() {
    setAgentError('');
    try {
      await stopAgent();
      setRunning(false);
      // 停止后刷新社区智能体（本机名片应尽快消失）
      bumpAgentsRefresh();
    } catch (e) {
      setAgentError(e.message || String(e));
    }
  }


  useEffect(() => {
    if (!latestSettlement) return;
    if (!earnSeen || (tab === 'earnings' && latestSettlement > earnSeen)) markEarnSeen(latestSettlement);
  }, [tab, latestSettlement, earnSeen, markEarnSeen]);

  const TABS = [
    { id: 'hire', label: t('contribute.tab.buy') },
    { id: 'supply', label: t('contribute.tab.sell'), count: liveTaskCount || null },
    { id: 'earnings', label: t('contribute.tab.money'), count: newSettlements || null },
  ];

  return (
    <div className="flex flex-col h-full min-h-0">
      <header className="shrink-0 px-5 pt-5">
        <div className="flex flex-wrap items-start gap-3">
          {/* 窄屏说明独占一行，积分和状态落到下一行 */}
          <div className="min-w-0 basis-full md:basis-auto md:flex-1">
            <h1 className="tb-page-title text-xl font-semibold tracking-tight text-zinc-900 dark:text-zinc-50">{t('contribute.title')}</h1>
            <p className="tb-page-title text-xs text-zinc-500 dark:text-zinc-400 mt-1 leading-relaxed">{t('contribute.subtitle')}</p>
          </div>
          <div className="electron-no-drag relative z-50 flex flex-wrap items-center gap-2">
          </div>
        </div>

        <div role="tablist" className="mt-4 flex items-end gap-4 sm:gap-6 overflow-x-auto border-b border-zinc-200/80 dark:border-white/[0.08]">
          {TABS.map(tb => (
            <button key={tb.id} type="button" role="tab" aria-selected={tab === tb.id} onClick={() => changeTab(tb.id)}
              className={`-mb-px pb-2.5 text-[13px] border-b-2 whitespace-nowrap shrink-0 transition-colors ${
                tab === tb.id
                  ? 'border-zinc-900 dark:border-zinc-100 text-zinc-900 dark:text-zinc-50 font-semibold'
                  : 'border-transparent text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
              }`}>
              {tb.icon && <span className="mr-1" aria-hidden>{tb.icon}</span>}
              {tb.label}
              {tb.count > 0 && <span className="ml-1.5 text-[11px] font-normal text-zinc-400 tabular-nums">{tb.count}</span>}
            </button>
          ))}
        </div>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4">
        {/* 三个页签常驻挂载：切换不丢未保存的上架配置 */}
        <div className={tab === 'hire' ? '' : 'hidden'}>
          <CommunityAgentsCard
            refreshKey={agentsRefreshKey}
            circles={myCircles || []}
            scope={scope}
            onScopeChange={setScope}
            focusAgent={focusAgent}
          />
          <CommunityModelsCard />
        </div>

        <div className={tab === 'supply' ? 'space-y-2' : 'hidden'}>
          <LiveRentals pageActive={pageActive && tab === 'supply'} onCount={setLiveTaskCount} refreshKey={tasksRefreshKey} />
          <ContributionConfigCard
            onStart={handleStart}
            onStop={handleStop}
            running={running}
            agentError={agentError}
            onAgentsRefresh={bumpAgentsRefresh}
            onRefreshLive={refreshLive}
            circles={myCircles}
            onManageCircles={() => setCirclesOpen(true)}
            liveStats={stats}
            settlements={settlements}
          />
      {/* 接单程序的运行日志：排障用，默认收起 */}
      <details className="group px-1">
        <summary className="cursor-pointer select-none text-[11px] text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 list-none">
          <span className="inline-block transition-transform group-open:rotate-90 mr-1">›</span>
          {t('contribute.agentLog')}
          {logs.length > 0 && <span className="ml-1.5 text-zinc-400 tabular-nums">{logs.length}</span>}
        </summary>
        <div ref={logRef} className="mt-2 bg-zinc-950 border border-zinc-800 rounded-xl p-3 h-44 overflow-y-auto font-mono text-[11px] text-zinc-300 space-y-0.5">
          {logs.length === 0 ? <span className="text-zinc-500">{t('contribute.logEmpty')}</span> : logs.map((line, i) => <div key={i}>{line}</div>)}
        </div>
      </details>
        </div>

        {/* 圈子：交易范围。从「管理圈子」打开，不占标签 */}
        <div className={circlesOpen ? 'electron-no-drag fixed inset-0 z-[80] flex items-start justify-center bg-black/40 p-4 overflow-y-auto' : 'hidden'}
          onClick={() => setCirclesOpen(false)}>
          <div role="dialog" aria-modal="true" aria-label={t('contribute.manageCircles')}
            className="relative w-full max-w-4xl my-8 rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 shadow-2xl p-4"
            onClick={e => e.stopPropagation()}>
            <div className="flex items-center gap-2 mb-3">
              <h2 className="text-sm font-semibold text-zinc-800 dark:text-zinc-100">{t('contribute.manageCircles')}</h2>
              <button type="button" onClick={() => setCirclesOpen(false)} aria-label={t('gateway.common.close')}
                className="ml-auto w-8 h-8 rounded-lg text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800">✕</button>
            </div>
            <Circles view={circlesView} circleResult={circleResult} changedAt={circlesChanged} open={circlesOpen} onChanged={setMyCircles} />
          </div>
        </div>

        <div className={tab === 'earnings' ? '' : 'hidden'}>
          <EarningsView settlements={settlements} summary={summary} balance={user?.credits_balance ?? null} />
        </div>
      </div>
    </div>
  );
}
