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

export function draftFor(prompt, scene, targets) {
  const local = targets.agents.filter(a=>!a.deviceId && !a.offline && !a.community);
  const name = prompt.split('\n')[0].trim().slice(0,50);
  return {
    requestId: Array.from(crypto.getRandomValues(new Uint8Array(16)),v=>v.toString(16).padStart(2,'0')).join(''),
    sceneId:scene?.id, sceneVersion:scene?.version, sceneName:scene?.name || name,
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

export function partitionScenes(scenes) {
  const groups=[], singles=[];
  for (const scene of scenes) {
    if (!scene.version && scene.loops.length===1) singles.push(scene);
    else groups.push(scene);
  }
  return {groups,singles};
}
