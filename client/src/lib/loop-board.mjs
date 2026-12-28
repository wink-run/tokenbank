// New client UI only. Disabling it leaves legacy routes, data and timers intact.
export const workspaceEnabled = import.meta.env?.VITE_LOOP_WORKSPACE !== '0';

export function sceneHealth(loops) {
  let latest = null, next = null, enabled = 0, attention = 0, running = 0;
  for (const loop of loops) {
    const run = loop.lastRun;
    if (run && (!latest || run.created_at > latest.lastRun.created_at)) latest = loop;
    if (run?.status === 'starting' || run?.status === 'running') running++;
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

// Only split an explicit handoff in a single instruction. Never infer approval,
// a recipient, an executor or a permission from prose.
export function reviewedSteps(text) {
  const parts=text.split(/[,，。;；]\s*(?:等我|经我|由我|我|人工|编辑)(?:确认|审核|批准)(?:通过)?后(?:再)?\s*|[,;.]\s*after my approval[, ]+/i);
  if (parts.length!==2 || !parts.every(part=>part.trim()) || text.includes('\n')) return null;
  return {before:parts[0].trim(), after:parts[1].trim()};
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

// Only an explicit human gate suggests two deliveries. Arrows can name internal operations.
// An unstructured requirement stays intact until the owner edits the plan.
export function buildSeed(text) {
  const base=draftFor(text,null,{agents:[]});
  const reviewed=reviewedSteps(text);
  const parts=reviewed?[reviewed.before,reviewed.after]:[text];
  return {requestId:base.requestId,phase:'goal',trials:[],plan:{
    independent:true,name:base.sceneName,goal:base.sceneGoal,problem:'',criteria:'',sample:'',trigger:base.trigger,
    steps:parts.map((prompt,i)=>({name:prompt.split('\n')[0].slice(0,50),prompt,target:'',
      linked:!!reviewed && i===1,trigger:i?{kind:'manual'}:base.trigger,objective:{business:'',technical:''},
      approval:!!reviewed && i===1,collaboration:''})),
  }};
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
