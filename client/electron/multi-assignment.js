'use strict';

const { randomUUID } = require('crypto');
const { parseMineHarness, matchesDevice } = require('./mesh/scheduler');

// One visible turn, one independently tracked child for each explicit recipient.
async function start(executor, prompt, options) {
  if (!Array.isArray(options.assignedIds) || typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error('缺少指派目标或任务内容');
  }
  const ids = [...new Set(options.assignedIds)];
  if (ids.length < 2 || ids.some(id => typeof id !== 'string' || !id || id !== id.trim())) {
    throw new Error('请检查指派的智能体');
  }
  const local = await executor.listAvailableAgents();
  const devices = ids.some(parseMineHarness) ? require('./mesh/glue').getNode()?.directory.list() || [] : [];
  const targets = ids.map(id => {
    const remote = parseMineHarness(id);
    const device = remote?.device && devices.find(d => !d.self && d.online && matchesDevice(d, remote.device));
    const desc = device?.descriptor;
    const entry = remote
      ? [...(desc?.apps || []), ...(desc?.assistants || []), ...(desc?.externals || [])].find(a => a.id === remote.id)
      : local.find(a => a.id === id);
    if (!entry || entry.guardian || entry.id === 'assistant:tb-guardian' || entry.installed === false ||
        entry.ready === false || entry.online === false) throw new Error('智能体不可用：' + id);
    return { id, name: (entry.name || entry.id) + (remote ? '@' + remote.device : '') };
  });
  const labels = targets.map(t => t.name);
  for (const target of targets) {
    if (labels.indexOf(target.name) !== labels.lastIndexOf(target.name)) target.name += ' · ' + target.id;
  }
  const db = executor._getDb();
  const taskId = 'multi_' + randomUUID();
  const now = Date.now();
  const { workingDir, sessionKey, sessionInstanceId, images, files, delivery } = options;
  const context = { workingDir, sessionKey, sessionInstanceId, taskOrigin: 'manual',
    memoryProfile: 'excluded', executorPid: process.pid, assignedIds: ids };
  db.prepare(`INSERT INTO agent_tasks (id,agent_id,prompt,context,status,created_at,started_at)
    VALUES (?, 'multi-assignment', ?, ?, 'running', ?, ?)`).run(taskId, prompt, JSON.stringify(context), now, now);

  async function run({ id, name }) {
    const opts = { workingDir, images, files, delivery, mode: 'direct', parentTaskId: taskId,
      parentSessionKey: sessionKey, parentSessionInstanceId: sessionInstanceId };
    const child = await executor._startDispatch(id, prompt, opts);
    // A remote submit may finish after the user pressed Stop.
    if (db.prepare('SELECT status FROM agent_tasks WHERE id=?').get(taskId)?.status === 'cancelled') {
      await executor.cancel(child.taskId);
      throw new Error('已停止');
    }
    const status = await executor._waitDispatch(child, opts);
    return { id, name, taskId: child.taskId, status: status.status,
      text: status.result?.summary || status.result?.output || status.error || status.status,
      artifacts: status.result?.artifacts || [] };
  }

  Promise.allSettled(targets.map(run)).then(rows => {
    const parts = rows.map((r, i) => r.status === 'fulfilled' ? r.value :
      { ...targets[i], status: 'failed', text: r.reason?.message || String(r.reason) });
    const summary = parts.map(p => '### ' + p.name + (p.status === 'completed' ? '' : '（未完成）') + '\n\n' + p.text).join('\n\n');
    const failed = parts.filter(p => p.status !== 'completed');
    const error = failed.length ? '未完成：' + failed.map(p => p.name).join('、') : null;
    const status = error ? 'failed' : 'completed';
    const result = { summary, output: summary, artifacts: parts.flatMap(p => p.artifacts || []),
      assignments: parts.map(({ id, taskId, status }) => ({ id, taskId, status })) };
    const changed = db.prepare(`UPDATE agent_tasks SET status=?,result=?,error=?,completed_at=?
      WHERE id=? AND status='running'`).run(status, JSON.stringify(result), error, Date.now(), taskId);
    if (changed.changes) executor._notifyTaskTerminal(taskId, { status, result, error });
  }).catch(err => {
    console.error('[multi-assignment]', err);
    if (db.prepare("UPDATE agent_tasks SET status='failed',error=?,completed_at=? WHERE id=? AND status='running'")
      .run(err.message, Date.now(), taskId).changes) executor._notifyTaskTerminal(taskId, { status: 'failed', error: err.message });
  });
  return { taskId, workingDir };
}

module.exports = { start };
