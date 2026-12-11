// 历史会话面板：每个历史对话即一个可继续的 session（单一列表，不再分「已保存 / 最近任务」）
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  appendMissingSessionTurns,
  deleteAgentSessionSnapshot,
  formatSessionTime,
  sessionLastSpokenAt,
  hideAgentHistoryTasks,
  isAgentHistoryTaskHidden,
  listAgentSessionSnapshots,
  saveAgentSessionSnapshot,
} from '../lib/debug-session-history';
import { closePendingToolSteps, isInboundSessionKey, stepsFromTaskStatus, workingDirBasename } from '../lib/debug-agent-store';
import { groupInboundTasks, inboundBelongsTo, inboundSessionToSnapshot } from '../lib/inbound-sessions';
import { useLang } from '../store/lang';

function taskMatchesSessionKey(task, sessionKey) {
  const ctx = task?.context || {};
  const sk = ctx.sessionKey || task?.agent_id;
  if (sessionKey === '__hub__') {
    return sk === '__hub__' || ctx.mode === 'orchestrator';
  }
  return sk === sessionKey;
}

/** 把尚未进本地历史的 DB 单任务，提升为可继续的单轮 session 条目 */
function dbTaskToSessionItem(task, untitled) {
  const turns = [{
    user: String(task.prompt || untitled).trim() || untitled,
    steps: [],
    delegations: {},
    result: null,
    status: task.status === 'cancelled' ? 'failed' : (task.status || 'completed'),
    taskId: task.id,
    timestamp: task.completed_at || task.created_at || Date.now(),
  }];
  return {
    id: `db_${task.id}`,
    source: 'db',
    taskId: task.id,
    title: String(task.prompt || untitled).trim().slice(0, 52) || untitled,
    savedAt: task.completed_at || task.created_at || Date.now(),
    turnCount: 1,
    status: task.status,
    conversationTurns: turns,
    sessionWorkingDir: task.context?.workingDir || '',
    cliSessionId: task.result?.cliSessionId || null,
    sessionKey: task.id ? `task:${task.id}` : null,
  };
}

export default function AgentSessionHistoryPanel({
  open,
  onClose,
  agentKey,
  agentLabel,
  listAgentId,
  onRestore,
  onDeleted,
}) {
  const { t } = useLang();
  // 列表从空开始。这次查询的 readyKey 对上之前，不画任何一条。
  const [localItems, setLocalItems] = useState([]);
  const [orphanDbItems, setOrphanDbItems] = useState([]);
  const [readyKey, setReadyKey] = useState(null);
  const [loading, setLoading] = useState(false);
  const agentKeyRef = useRef(agentKey);
  agentKeyRef.current = agentKey;

  // 打开或换了智能体：同一帧清掉上一份，避免请求回来前先闪旧会话。
  const openKey = open ? (agentKey || '') : null;
  const [shownKey, setShownKey] = useState(null);
  if (shownKey !== openKey) {
    setShownKey(openKey);
    setLocalItems([]);
    setOrphanDbItems([]);
    setReadyKey(null);
    setLoading(!!openKey);
  }

  const listReady = readyKey === agentKey;

  const refreshLocal = useCallback(() => {
    setLocalItems(listAgentSessionSnapshots(agentKey));
  }, [agentKey]);

  // 数据库只补还没进本地的任务，而且只取摘要。整份列表等这次返回后再画。
  const loadOrphanDbSessions = useCallback(async (requestedKey, locals) => {
    if (!window.electronAPI?.agent?.listRecentTasks || !listAgentId) {
      return { locals, orphans: [] };
    }
    const res = await window.electronAPI.agent.listRecentTasks({ agentId: listAgentId, limit: 25 });
    if (agentKeyRef.current !== requestedKey) return null;
    if (!res.success || !res.tasks?.length) return { locals, orphans: [] };

    const untitled = t('debug.history.untitled');
    const localTaskIds = new Set(
      (locals || []).flatMap(
        (it) => (it.conversationTurns || []).map((tr) => tr.taskId).filter(Boolean),
      ),
    );
    const byCli = new Map();
    for (const it of locals || []) {
      const sid = String(it.cliSessionId || '').trim();
      if (sid && !byCli.has(sid)) byCli.set(sid, it);
    }

    const inboundTasks = [];
    const pendingCli = [];
    for (const task of res.tasks) {
      const inbound = inboundBelongsTo(task, requestedKey);
      // 发来的会话归到另一个列表（智能体路由 / 具体智能体）的，这里不列
      if (!inbound && isInboundSessionKey(task.context?.sessionKey)) continue;
      if (!inbound && !taskMatchesSessionKey(task, requestedKey)) continue;
      if (isAgentHistoryTaskHidden(task.id) || localTaskIds.has(task.id)) continue;
      if (inbound) inboundTasks.push(task);
      else pendingCli.push(task);
    }

    // 只有还没进本地快照的本机任务才去结果里找 CLI 会话号，避免每次打开都读整段输出
    let cliIds = {};
    if (pendingCli.length && window.electronAPI.agent.peekCliSessionIds) {
      try {
        const peeked = await window.electronAPI.agent.peekCliSessionIds(pendingCli.map((task) => task.id));
        if (peeked?.success && peeked.ids) cliIds = peeked.ids;
      } catch {
        // 对不上就当成单独一条
      }
    }
    if (agentKeyRef.current !== requestedKey) return null;

    const additions = [];
    const orphanTasks = [];
    for (const task of pendingCli) {
      const cliId = String(cliIds[task.id] || '').trim();
      const mergeTarget = cliId ? byCli.get(cliId) : null;
      if (mergeTarget?.conversationTurns?.length) {
        additions.push({
          cliSessionId: cliId,
          turn: {
            user: String(task.prompt || untitled).trim() || untitled,
            steps: [],
            delegations: {},
            result: null,
            status: task.status === 'cancelled' ? 'failed' : (task.status || 'completed'),
            taskId: task.id,
            timestamp: task.completed_at || task.created_at || Date.now(),
            sentAt: task.created_at || null,
          },
        });
        continue;
      }
      const item = dbTaskToSessionItem(task, untitled);
      if (cliId) item.cliSessionId = cliId;
      orphanTasks.push(item);
    }

    const nextLocals = additions.length
      ? appendMissingSessionTurns(requestedKey, additions)
      : locals;
    return {
      locals: nextLocals,
      orphans: [
        ...orphanTasks,
        ...groupInboundTasks(inboundTasks, { untitled, phoneLabel: t('debug.history.phone') }),
      ],
    };
  }, [listAgentId, t]);

  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    const requestedKey = agentKey;
    const locals = listAgentSessionSnapshots(requestedKey);
    // 结果回来之前保持空白 loading，不先铺本地快照
    setLoading(true);
    loadOrphanDbSessions(requestedKey, locals).then((result) => {
      if (cancelled || !result || agentKeyRef.current !== requestedKey) return;
      setLocalItems(result.locals);
      setOrphanDbItems(result.orphans);
      setReadyKey(requestedKey);
      setLoading(false);
    }).catch(() => {
      if (cancelled || agentKeyRef.current !== requestedKey) return;
      // 库没读到时退回本地快照，也算这次的结果，不再留着上一份
      setLocalItems(locals);
      setOrphanDbItems([]);
      setReadyKey(requestedKey);
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [open, agentKey, loadOrphanDbSessions]);

  // 按最后一次说话排，和每行显示的时间一致。savedAt 是上次写入时间，打开旧会话也会被改成现在。
  const sessions = useMemo(() => {
    if (!listReady) return [];
    const local = (localItems || []).map(it => ({ ...it, source: it.source || 'local' }));
    const merged = [...local, ...(orphanDbItems || [])];
    return merged.sort((a, b) => sessionLastSpokenAt(b) - sessionLastSpokenAt(a));
  }, [listReady, localItems, orphanDbItems]);

  async function handleRestore(item) {
    if (item.source === 'local') {
      onRestore?.({
        conversationTurns: item.conversationTurns || [],
        sessionWorkingDir: item.sessionWorkingDir || '',
        cliSessionId: item.cliSessionId || null,
        sessionKey: item.sessionKey || null,
        historyThreadId: item.sessionKey || null,
      });
      onClose?.();
      return;
    }

    // 其他设备派来的一场：逐轮拉全量步骤；还在跑的那一轮交给游乐场接着实时更新
    if (item.source === 'inbound') {
      if (!window.electronAPI?.agent?.getTaskStatus) return;
      try {
        const results = await Promise.all((item.taskIds || []).map(id => window.electronAPI.agent.getTaskStatus(id)));
        const statuses = results.filter(r => r?.success && r.status).map(r => r.status);
        if (!statuses.length) return;
        const snap = inboundSessionToSnapshot(item, statuses, {
          aborted: t('debug.agent.aborted'),
          noResult: t('debug.agent.noResult'),
        });
        // 都做完了才存成本地会话；还在跑的等它收尾时由游乐场照常存
        if (!snap.liveTask && snap.conversationTurns.length) {
          saveAgentSessionSnapshot(agentKey, {
            conversationTurns: snap.conversationTurns,
            sessionWorkingDir: snap.sessionWorkingDir,
            cliSessionId: snap.cliSessionId,
            historyThreadId: snap.historyThreadId,
          });
        }
        onRestore?.(snap);
        onClose?.();
      } catch {
        // ignore
      }
      return;
    }

    // DB 孤儿任务：拉全量步骤后写入本地 session，便于之后当普通会话继续
    if (!item.taskId || !window.electronAPI?.agent?.getTaskStatus) return;
    try {
      const res = await window.electronAPI.agent.getTaskStatus(item.taskId);
      if (!res.success || !res.status) return;
      const status = res.status;
      const stepsRaw = stepsFromTaskStatus(status);
      const steps = ['running', 'pending'].includes(status.status)
        ? stepsRaw
        : closePendingToolSteps(
          stepsRaw,
          status.status === 'cancelled' ? t('debug.agent.aborted') : t('debug.agent.noResult'),
        );
      const conversationTurns = [{
        user: status.prompt || item.title,
        steps,
        delegations: {},
        result: status.result || null,
        status: status.status === 'cancelled' ? 'failed' : (status.status || 'completed'),
        taskId: status.id,
        timestamp: status.completed_at || status.created_at || Date.now(),
      }];
      const sessionWorkingDir = status.context?.workingDir || '';
      const cliSessionId = status.result?.cliSessionId || null;
      const sessionKey = `task:${status.id}`;

      // 提升为本地 session，列表里不再出现「最近任务」分区
      saveAgentSessionSnapshot(agentKey, {
        conversationTurns,
        sessionWorkingDir,
        cliSessionId,
        historyThreadId: sessionKey,
      });

      onRestore?.({
        conversationTurns,
        sessionWorkingDir,
        cliSessionId,
        sessionKey,
        historyThreadId: sessionKey,
      });
      onClose?.();
    } catch {
      // ignore
    }
  }

  function taskIdsOf(item) {
    const ids = (item?.conversationTurns || []).map(t => t?.taskId).filter(Boolean);
    if (item?.taskId) ids.push(item.taskId);
    return ids;
  }

  function handleDelete(e, item) {
    e.stopPropagation();
    // 数据库里的单轮任务没有本地快照，记下 id 才不会下次又冒出来
    hideAgentHistoryTasks(taskIdsOf(item));
    if (item.source === 'local') {
      deleteAgentSessionSnapshot(item.id);
      refreshLocal();
    } else {
      setOrphanDbItems(prev => prev.filter(x => x.id !== item.id));
    }
    // 删的是当前窗口这场时，对话区也清掉，避免历史没了气泡还在
    onDeleted?.(item);
  }

  if (!open) return null;

  // 这次结果还没回来：只显示 loading，不画上一份会话
  const pending = !listReady || loading;
  const empty = !pending && !sessions.length;

  return createPortal(
    <div
      className="electron-no-drag fixed inset-0 z-[9998] flex items-end sm:items-center justify-center bg-black/40 p-0 sm:p-4"
      onClick={onClose}
    >
      <div
        className="w-full sm:max-w-md max-h-[75vh] bg-white dark:bg-zinc-900 rounded-t-2xl sm:rounded-2xl border border-zinc-200 dark:border-zinc-700 shadow-xl flex flex-col"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-200 dark:border-zinc-800">
          <div>
            <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">{t('debug.history.title')}</h3>
            <p className="text-[11px] text-zinc-500 mt-0.5">{agentLabel || agentKey}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-lg text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            ✕
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-2 py-2">
          {empty && (
            <p className="text-center text-sm text-zinc-400 py-10">{t('debug.history.empty')}</p>
          )}
          {pending && (
            <div className="flex items-center justify-center gap-2 py-10 text-sm text-zinc-400">
              <span className="w-4 h-4 border-2 border-zinc-300 dark:border-zinc-600 border-t-blue-500 rounded-full animate-spin" aria-hidden />
              {t('debug.history.loading')}
            </div>
          )}

          {!pending && sessions.length > 0 && (
            <ul className="space-y-1">
              {sessions.map(item => (
                <li key={item.id}>
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => handleRestore(item)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleRestore(item);
                      }
                    }}
                    className="w-full text-left px-3 py-2.5 rounded-xl hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors group cursor-pointer"
                  >
                    <div className="flex items-start gap-2">
                      <div className="flex-1 min-w-0">
                        <p className="text-sm text-zinc-800 dark:text-zinc-200 truncate">{item.title}</p>
                        <p
                          className="text-[11px] text-zinc-400 mt-0.5 truncate"
                          title={item.sessionWorkingDir || undefined}
                        >
                          {formatSessionTime(sessionLastSpokenAt(item))}
                          {item.fromDevice ? t('debug.history.fromDevice', { device: item.fromDevice }) : ''}
                          {item.turnCount > 1
                            ? t('debug.history.turns', { n: item.turnCount })
                            : (item.status && !item.running ? ` · ${item.status}` : '')}
                          {item.running ? t('debug.history.running') : ''}
                          {workingDirBasename(item.sessionWorkingDir)
                            ? t('debug.history.dir', { dir: workingDirBasename(item.sessionWorkingDir) })
                            : ''}
                        </p>
                      </div>
                      <button
                        type="button"
                        title={t('debug.history.delete')}
                        onClick={e => handleDelete(e, item)}
                        className="shrink-0 text-zinc-400 hover:text-red-500 text-xs px-1"
                      >
                        {t('debug.history.delete')}
                      </button>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
