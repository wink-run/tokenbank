// New client UI only. Disabling it leaves legacy routes, data and timers intact.
export const workspaceEnabled = import.meta.env?.VITE_LOOP_WORKSPACE !== '0';

/** 工作台开启后，例程详情走独立页；关闭时仍进原来的例程列表。 */
export function loopHref(id) {
  if (!workspaceEnabled) return { to: '/loops', state: id ? { openLoop: id } : { workFilter: 'all' } };
  return id ? { to: '/loops/' + encodeURIComponent(id) } : { to: '/home' };
}

function isExecuting(run) {
  return !run?.waiting && !run?.stopping && (run?.status === 'starting' || run?.status === 'running');
}

// Handoffs are individual decisions. An execution waiting for a receipt is not an approval.
export function workSummary(loops) {
  const counts = { approvals: 0, reviews: 0, issues: 0, waiting: 0 };
  const items = [];
  for (const row of loops) {
    const run = row.lastRun;
    const add = (kind, count = 1) => {
      counts[kind] += count;
      items.push({ kind, row, count });
    };
    if (row.pendingCount > 0) add('approvals', row.pendingCount);
    if (row.objective?.ready && !row.objective.accepted) add('reviews');
    if (run?.waiting) add('waiting');
    else if (row.needs_attention || run?.status === 'failed') add('issues');
  }
  return { ...counts, decisions: counts.approvals + counts.reviews, items };
}

export function matchesWorkspaceFilter(loops, filter) {
  if (filter === 'pending') return workSummary(loops).items.length > 0;
  if (filter === 'running') return loops.some(row => isExecuting(row.lastRun));
  if (filter === 'paused') return loops.length > 0 && loops.every(row => !row.enabled &&
    !['starting', 'running'].includes(row.lastRun?.status));
  if (filter === 'building') return loops.length === 0;
  return true;
}

export function sceneHealth(loops) {
  let latest = null, next = null, enabled = 0, attention = 0, running = 0;
  for (const loop of loops) {
    const run = loop.lastRun;
    if (run && (!latest || run.created_at > latest.lastRun.created_at)) latest = loop;
    if (isExecuting(run)) running++;
    if (loop.needs_attention || run?.waiting) attention++;
    if (!loop.enabled) continue;
    enabled++;
    if (loop.next_run != null && (!next || loop.next_run < next.next_run)) next = loop;
  }
  return { latest, next, enabled, attention, running };
}

// Conservative suggestions only. Unrecognized schedules require explicit selection.
export function suggestTrigger(prompt) {
  const daily = /每天|每日|\bdaily\b/i.test(prompt);
  const weekly = prompt.match(/每(?:周|星期)([一二三四五六日天])|every (Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)\b/i);
  const manual = { kind:'manual' };
  if (daily === Boolean(weekly) || (prompt.match(/\d+[:：]\d+/g)||[]).length!==1) return manual;
  if (weekly && (prompt.match(/(?:周|星期)[一二三四五六日天]|\b(?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)\b/gi)||[]).length!==1) return manual;
  if (/每(?:周|星期)[一二三四五六日天]\s*[至到和、,，-]\s*[一二三四五六日天]|\d[:：]\d{2}[:：]\d/.test(prompt)) return manual;
  const time = prompt.match(/(?:^|[^\d])([01]?\d|2[0-3])[:：]([0-5]\d)(?!\d)/);
  if (!time || /下午|晚上|中午|凌晨|[ap]m\b/i.test(prompt)) return manual;
  const clock = time[1].padStart(2,'0') + ':' + time[2];
  const day = weekly?.[2] ? ['sun','mon','tue','wed','thu','fri','sat'].indexOf(weekly[2].slice(0,3).toLowerCase())
    : weekly ? '日一二三四五六'.indexOf(weekly[1].replace('天','日')) : 0;
  return daily ? { kind:'daily',time:clock }
    : { kind:'weekly',time:clock,day };
}

export const DEFAULT_SCENE = '@default';

// Suggest an editable title only. Keep the full instructions and goal intact.
function groupTitle(name) {
  const subject=name.replace(/^(?:请帮我|请|帮我)?\s*(?:每天|每日|每(?:周|星期)[一二三四五六日天]|daily|every (?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday))\s*(?:at\s+)?\d{1,2}[:：]\d{2}\s*/i,'')
    .split(/[，,。]/)[0].trim();
  return subject.replace(/^(?:(?:交付|生成|编写|整理)(?:一份)?|prepare (?:a )?)/i,'').trim() || subject || name;
}

export function draftFor(prompt, scene, targets) {
  const local = targets.agents.filter(a=>!a.deviceId && !a.offline && !a.community);
  const name = prompt.split('\n')[0].trim().slice(0,50);
  return {
    requestId: Array.from(crypto.getRandomValues(new Uint8Array(16)),v=>v.toString(16).padStart(2,'0')).join(''),
    sceneId:scene?.id || DEFAULT_SCENE, sceneVersion:scene?.version,
    sceneName:scene && scene.id!==DEFAULT_SCENE ? scene.name : groupTitle(name),
    sceneGoal:scene?.goal || prompt.slice(0,300), name, prompt,
    target:local.length === 1 ? local[0].id : '', trigger:suggestTrigger(prompt),
  };
}

// An explicit selection or a scheduled instruction opens a draft. Questions
// never write a definition, even when the user mentions a time.
export function shouldDraft(text) {
  const input=text.trim();
  if (/[?？]|(?:什么|如何|为什么|怎么|何时|吗|是否|哪[个天里])|^(?:what|why|when|where|how|is|can|do)\b/i.test(input)) return false;
  return /^(?:(?:请|帮我|请帮我)\s*)?(?:每天|每日|每周|每星期|每隔|(?:新建|创建|添加)(?:一[条个])?例程|daily\b|every\b|create (?:a )?loop\b)/i.test(input);
}

// Older backends return one version-zero entry per unassigned loop.
// Keep those clients' views consistent without grouping by user-facing names.
export function partitionScenes(scenes, defaultName) {
  const groups=[], unassigned=[];
  for (const scene of scenes) {
    if (!scene.version) unassigned.push(...scene.loops);
    else groups.push(scene);
  }
  if (unassigned.length) groups.push({
    accounting:scenes.find(s=>s.id===DEFAULT_SCENE)?.accounting, id:DEFAULT_SCENE, name:defaultName, goal:'', version:0, loops:unassigned,
  });
  return {groups,unassigned};
}

// Only results produced for the current goal version can be reviewed.
export function goalEvidence(scene) {
  if (scene.loops.some(l=>l.pendingCount)) return null;
  let latest = null;
  for (const loop of scene.loops) {
    const run=loop.lastRun;
    if (run?.forGoal && run.status==='completed' && (!latest || run.created_at>latest.lastRun.created_at)) latest=loop;
  }
  return latest;
}

// Give the operator one useful next action. Never infer delivery from run status.
export function workspaceFocus(groups) {
  const rows=groups.flatMap(g=>g.loops);
  if (!rows.length) return null;
  const health=sceneHealth(rows);
  if (health.attention) {
    const row=rows.find(l=>l.needs_attention || l.lastRun?.waiting);
    return {kind:'attention',row,count:health.attention};
  }
  const waiting=rows.find(l=>l.pendingCount);
  if (waiting) return {kind:'approval',row:waiting,count:rows.reduce((sum,l)=>sum+(l.pendingCount||0),0)};
  const ready=groups.find(g=>!g.loops.some(l=>'objective' in l) && g.goal && g.review && !g.review.confirmed && goalEvidence(g));
  if (ready) return {kind:'review',scene:ready};
  if (health.running) return {kind:'running',count:health.running};
  if (groups.every(g=>g.id===DEFAULT_SCENE)) return {kind:'organize',count:rows.length};
  if (health.next) return {kind:'next',row:health.next};
  if (!health.enabled) return {kind:'paused'};
  return {kind:'onDemand',count:health.enabled};
}

// Order dependencies only. Adjacent schedules are not evidence of a handoff.
export function workOrder(loops) {
  const rows=new Map(loops.map(row=>[row.id,row])), visited=new Set(), order=[];
  for (const row of loops) {
    let current=row;
    const chain=[];
    while (current && !visited.has(current.id)) {
      visited.add(current.id);
      chain.push(current);
      current=rows.get(current.trigger?.loopId);
    }
    order.push(...chain.reverse());
  }
  return order;
}

// Same agent on one device can run several tasks, even across different loops.
// Keep task rows for drill-down, count unique device-qualified executor IDs.
export function workforce(activity,loops) {
  if (!activity) return null;
  const ids=loops && new Set(loops.map(l=>l.id));
  const work=ids ? activity.work.filter(task=>ids.has(task.loopId)) : activity.work;
  return {work,agents:[...new Set(work.map(task=>task.agent))],uncertain:activity.uncertain};
}

// A live view, not an append-only inbox. Both surfaces use the same board
// snapshot. Pinned scenes never borrow a message from another business.
export function businessFeed(groups, inspection, scopeId='') {
  const jobs=new Map(), items=[], covered=new Set();
  for (const group of groups) {
    for (const row of group.loops) jobs.set(row.id,{group,row});
  }
  const visible=job=>job && (!scopeId || job.group.id===scopeId);
  for (const finding of inspection || []) {
    const job=jobs.get(finding.id);
    if (!visible(job)) continue;
    const row=finding.kind==='review' && !('objective' in job.row) ? goalEvidence(job.group) : job.row;
    if (!row) continue;
    const gate=['approval','empty','stale','paused'].includes(finding.kind);
    const target=finding.kind==='review'&&!row.objective?'more':gate?'approval':'control';
    const affected=finding.affected.map(id=>jobs.get(id)?.row.name).filter(Boolean);
    items.push({kind:finding.kind,row,group:job.group,target,affected,alert:true});
    covered.add(row.id);
  }
  const updates=[];
  for (const job of jobs.values()) {
    if (!visible(job)) continue;
    const {row}=job, run=row.lastRun;
    const active=['running','starting'].includes(run?.status);
    if (covered.has(row.id) && !active) continue;
    if (covered.has(row.id) && run.waiting) continue;
    const kind=run?.stopping?'stopping':run?.waiting?'waiting':active?run.status:
      row.queued?'queued':run?.status || (row.enabled && row.next_run?'planned':null);
    if (!kind) continue;
    const priority=active?0:row.queued?1:run?2:3;
    updates.push({...job,kind,priority,at:run?.finished_at || run?.created_at || row.next_run,target:'control'});
  }
  updates.sort((a,b)=>a.priority-b.priority || (a.priority===3?a.at-b.at:b.at-a.at));
  return items.concat(updates);
}

export function productionCounts(loops) {
  if (!loops.length || loops.some(l=>!l.day)) return null;
  return loops.reduce((totals,row)=>({
    completed:totals.completed+row.day.completed, failed:totals.failed+row.day.failed,
    queued:totals.queued+(row.queued||0), pending:totals.pending+(row.pendingCount||0),
  }),{completed:0,failed:0,queued:0,pending:0});
}

/** 工作台 / 盘点顶部总览。Token 只汇总已入账的近 24 小时用量，缺账本时标 incomplete。 */
export function overviewMetrics(groups) {
  const loops = groups.flatMap(group => group.loops);
  const health = sceneHealth(loops);
  const totals = productionCounts(loops);
  let tokens = 0, missing = 0, measured = false;
  for (const scene of groups) {
    const ledger = scene.accounting;
    if (!ledger) { missing++; continue; }
    measured = true;
    if (ledger.tokens == null) missing++;
    else tokens += ledger.tokens;
    missing += ledger.missing || 0;
  }
  return {
    groups: groups.length,
    runningGroups: groups.filter(group => sceneHealth(group.loops).running > 0).length,
    loops: loops.length,
    enabled: health.enabled,
    running: health.running,
    attention: health.attention,
    agents: groups.reduce((n,group)=>n+groupParticipants(group),0),
    accepted: loops.filter(loop => loop.objective?.accepted).length,
    completed: totals ? totals.completed : null,
    tokens: measured ? tokens : null,
    incomplete: missing > 0,
  };
}

/** 一组里实际参与过的智能体数。有账本用账本，没有再退回调度目标去重。 */
export function groupParticipants(scene) {
  if (scene?.accounting?.participants != null) return scene.accounting.participants;
  return new Set((scene?.loops||[]).map(loop=>loop.target).filter(Boolean)).size;
}

/** 一条 Loop 近 24 小时参与智能体数。未入账时不把调度目标当成唯一执行者。 */
export function loopParticipants(loop) {
  return loop?.accounting?.participants ?? null;
}

/** 一条 Loop 近 24 小时实际参与的智能体。没有账本时返回空列表。 */
export function loopAgents(loop) {
  return Array.isArray(loop?.accounting?.agents) ? loop.accounting.agents.filter(Boolean) : [];
}

/** 盘点页例程用量合计：智能体按 id 去重，Token 和费用只加已入账部分。 */
export function loopUsageTotals(groups) {
  const agents = new Set();
  let tokens = 0, cost = 0, tokenMissing = 0, costMissing = 0;
  let measuredTokens = false, measuredCost = false, unknownAgents = 0;
  for (const scene of groups) {
    const ledger = scene.accounting;
    if (!ledger) { tokenMissing++; costMissing++; continue; }
    for (const id of ledger.agents || []) if (id) agents.add(id);
    if (ledger.participants == null) unknownAgents++;
    if (ledger.tokens == null) tokenMissing++;
    else { measuredTokens = true; tokens += ledger.tokens; }
    tokenMissing += ledger.missing || 0;
    if (ledger.cost == null) costMissing++;
    else { measuredCost = true; cost += ledger.cost; }
    costMissing += ledger.costMissing || 0;
  }
  return {
    agents: agents.size || (unknownAgents ? null : 0),
    tokens: measuredTokens || !tokenMissing ? tokens : null,
    cost: measuredCost || !costMissing ? cost : null,
    tokenIncomplete: tokenMissing > 0,
    costIncomplete: costMissing > 0,
  };
}

/** 按 Loop 的执行目标汇总引用范围，供智能体页展示被哪些例程组使用。 */
export function citedTargets(groups) {
  const map = new Map();
  for (const group of groups) {
    for (const loop of group.loops) {
      const id = String(loop.target || '').trim();
      if (!id) continue;
      if (!map.has(id)) map.set(id, { id, loops: 0, groups: [] });
      const row = map.get(id);
      row.loops++;
      if (!row.groups.some(item => item.id === group.id)) row.groups.push({ id: group.id, name: group.name });
    }
  }
  return [...map.values()];
}

// One requirement is one draft. Punctuation and human review instructions
// never create additional production definitions or implicit dependencies.
export function buildSeed(text='',scene=null,kind) {
  const base=draftFor(text,scene,{agents:[]});
  return {requestId:base.requestId,phase:'split',trials:[],plan:{
    single:true,independent:true,groupId:base.sceneId,name:base.name,goal:'',sample:'',
    trigger:kind==='event'?{kind:'event'}:base.trigger,working_dir:'',skills:[],
    steps:[{name:base.name,prompt:text,target:'',objective:{business:'',technical:'',eval:''},collaboration:''}],
  }};
}

/** 去重后拼成一段自然语言，空段丢掉 */
export function proseText(...parts) {
  const seen = new Set(), lines = [];
  for (const part of parts) {
    const text = String(part || '').trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    lines.push(text);
  }
  return lines.join('\n');
}

/** 新记录的目标在 business；旧记录把业务/技术目标合成一段 */
export function goalText(objective) {
  if (!objective) return '';
  if (String(objective.eval || '').trim()) return String(objective.business || '').trim();
  return proseText(objective.business, objective.technical);
}

/** 新记录的验收在 eval；旧记录把原来的自动/人工合成一段 */
export function evalText(objective) {
  if (!objective) return '';
  if (String(objective.eval || '').trim()) return String(objective.eval).trim();
  return proseText(objective.technical, objective.business);
}

export function assignments(steps) {
  const targets=[...new Set(steps.map(s=>s.target).filter(Boolean))];
  const routes=targets.filter(id=>id.startsWith('agent-router-')).length;
  return {agents:targets.length-routes,routes};
}

export function buildQuestion(build) {
  if (build.phase!=='debug') return build.phase;
  if (build.status==='failed') return 'failed';
  if (build.status==='running'||build.status==='starting') return 'running';
  if (build.status==='completed' && build.tested>build.accepted) return 'accept';
  return 'debug';
}

// Production exceptions come first. A finished test requires a decision,
// whereas a test in progress only needs to be observed.
export function priorityBuild(builds,feed,scopeId) {
  if (scopeId) return builds.find(b=>b.id===scopeId);
  if (feed.some(item=>item.alert)) return;
  const priority=['release','failed','accept','debug','assemble','resources','split','goal','running'];
  return builds.reduce((chosen,b)=>!chosen || priority.indexOf(buildQuestion(b))<priority.indexOf(buildQuestion(chosen))?b:chosen,undefined);
}

// Keep the standing brief separate from the history feed. An unfinished
// draft or a past result should not keep asking for attention on every visit.
export function operationsBrief(groups,builds,updates,scopeId='') {
  const visible=group=>!scopeId||group.id===scopeId;
  const loops=groups.filter(visible).flatMap(g=>g.loops);
  const projects=builds.filter(visible);
  const feed=updates.filter(item=>visible(item.group));
  const decisions=feed.filter(item=>item.alert);
  const requiresReview=b=>['release','failed','accept'].includes(buildQuestion(b));
  const reviews=projects.filter(requiresReview);
  const current=feed.find(item=>['running','starting','stopping','queued','waiting'].includes(item.kind));
  const build=priorityBuild(reviews,feed,scopeId) ||
    (!decisions.length && (scopeId || !loops.length) ? priorityBuild(projects,feed,scopeId) : undefined);
  return {
    build,lead:build?undefined:decisions[0]||current,
    attention:decisions.length+reviews.length,
    outside:scopeId ? updates.filter(i=>i.alert&&!visible(i.group)).length+
      builds.filter(b=>!visible(b)&&requiresReview(b)).length : 0,
    totals:productionCounts(loops),health:sceneHealth(loops),
  };
}

// Keep the same scope and time window as the counters. Older clients return
// unfiltered pages, so also check timestamps and per-Loop counts locally.
export async function briefResults(rows, asOf, fetchPage) {
  const remaining = new Map(rows.filter(row => row.day?.completed > 0).map(row => [row.id, row.day.completed]));
  const found = new Map();
  function collect(run) {
    const count = remaining.get(run.loop_id);
    if (!count || !run.id || found.has(run.id) || !(run.finished_at > asOf - 86400000 && run.finished_at <= asOf)) return;
    found.set(run.id, run);
    if (count === 1) remaining.delete(run.loop_id);
    else remaining.set(run.loop_id, count - 1);
  }
  let before;
  try {
    while (remaining.size) {
      const page = await fetchPage({ before, asOf });
      for (const run of page.items) collect(run);
      const cursor = page.items.at(-1)?.id;
      if (!page.more || !cursor || cursor === before || page.items.every(run => run.finished_at <= asOf - 86400000)) break;
      before = cursor;
    }
  } catch { /* The snapshot still has the latest result for each Loop. */ }
  for (const row of rows) {
    if (row.lastRun?.status === 'completed') collect({ ...row.lastRun, loop_id: row.id });
  }
  return { runs: [...found.values()].sort((a,b) => b.finished_at - a.finished_at),
    missing: [...remaining.values()].reduce((sum,n) => sum + n, 0) };
}
