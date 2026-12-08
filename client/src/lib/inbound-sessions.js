// 我的其他设备派来、在本机执行的任务：在「历史会话」里按会话号归成一场，点开看完整过程（执行中的接着实时更新）
import { closePendingToolSteps, isInboundSessionKey, stepsFromTaskStatus } from './debug-agent-store.js';

const RUNNING = ['running', 'pending'];

function turnStatus(status) {
  return status === 'cancelled' ? 'failed' : (status || 'completed');
}

/**
 * 从 listRecentTasks 的结果里挑出其他设备派来的任务，按会话号归成历史条目（新的在前）。
 * @param {object[]} tasks
 * @param {{ untitled?: string, skipTaskIds?: Set<string> }} [opts] skipTaskIds：已经进了本地历史的
 */
export function groupInboundTasks(tasks = [], { untitled = '', skipTaskIds } = {}) {
  const groups = new Map();
  for (const task of tasks || []) {
    const key = task?.context?.sessionKey;
    if (!task?.id || !isInboundSessionKey(key)) continue;
    if (skipTaskIds && skipTaskIds.has(task.id)) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(task);
  }
  const items = [];
  for (const [sessionKey, list] of groups) {
    list.sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
    const first = list[0];
    const last = list[list.length - 1];
    const fromDevice = [...list].reverse().map(t => t.context?.meshFrom).find(Boolean) || '';
    const title = String(first.prompt || untitled).trim().replace(/\s+/g, ' ');
    items.push({
      id: `inbound_${sessionKey}`,
      source: 'inbound',
      sessionKey,
      taskIds: list.map(t => t.id),
      title: (title.length > 52 ? `${title.slice(0, 52)}…` : title) || untitled,
      fromDevice,
      running: list.some(t => RUNNING.includes(t.status)),
      status: last.status,
      turnCount: list.length,
      savedAt: last.completed_at || last.created_at || 0,
      sessionWorkingDir: last.context?.workingDir || '',
      cliSessionId: [...list].reverse().map(t => t.result?.cliSessionId).find(Boolean) || null,
      // 列表时间、删除时用；点开时再按任务号拉全量步骤
      conversationTurns: list.map(t => ({
        user: String(t.prompt || untitled).trim() || untitled,
        taskId: t.id,
        status: turnStatus(t.status),
        timestamp: t.completed_at || t.created_at || 0,
        sentAt: t.created_at || null,
      })),
    });
  }
  return items.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
}

/**
 * 点开一场：各轮的完整任务状态 → 已结束的轮次 + 还在跑的那一轮（接着实时更新）。
 * @param {object[]} statuses getTaskStatus 的结果，按时间先后
 * @param {{ aborted?: string, noResult?: string }} [text] 没收尾的工具调用写什么
 */
export function inboundSessionToSnapshot(item, statuses = [], text = {}) {
  const ordered = [...statuses].filter(Boolean).sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
  const turns = [];
  let liveTask = null;
  ordered.forEach((st, i) => {
    const raw = stepsFromTaskStatus(st);
    const live = RUNNING.includes(st.status) && i === ordered.length - 1;
    if (live) {
      liveTask = { id: st.id, prompt: st.prompt || '', steps: raw, status: st.status, created_at: st.created_at || null };
      return;
    }
    turns.push({
      user: st.prompt || item?.title || '',
      steps: RUNNING.includes(st.status)
        ? raw
        : closePendingToolSteps(raw, st.status === 'cancelled' ? (text.aborted || '') : (text.noResult || '')),
      delegations: {},
      result: st.result || null,
      status: turnStatus(st.status),
      taskId: st.id,
      timestamp: st.completed_at || st.created_at || Date.now(),
      sentAt: st.created_at || null,
    });
  });
  const lastStatus = ordered[ordered.length - 1];
  return {
    conversationTurns: turns,
    liveTask,
    sessionWorkingDir: lastStatus?.context?.workingDir || item?.sessionWorkingDir || '',
    cliSessionId: [...ordered].reverse().map(s => s.result?.cliSessionId).find(Boolean) || item?.cliSessionId || null,
    sessionKey: item?.sessionKey || null,
    historyThreadId: item?.sessionKey || null,
  };
}
