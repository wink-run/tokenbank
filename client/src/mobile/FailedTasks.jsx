import React, { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useLang } from '../store/lang';
import { loopHref } from '../lib/loop-board.mjs';

export default function FailedTasks({ onClose }) {
  const { t } = useLang();
  const navigate = useNavigate();
  const dialog = useRef(null);
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState(null);
  const [submitted, setSubmitted] = useState({});
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const el = dialog.current;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    let live = true;
    setPage(null); setError('');
    async function load() {
      try {
        const result = await window.electronAPI.agent.listTodayTasks({ failedOnly: true, offset });
        if (!result?.success || !Array.isArray(result.tasks)) throw new Error(result?.error);
        if (live) {
          setPage(result);
          dialog.current.scrollTop = 0;
        }
      } catch (e) {
        if (live) setError(e.message || t('gw2.task.failedLoad'));
      }
    }
    load();
    return () => { live = false; };
  }, [offset, reload, t]);

  async function retry(task) {
    if (pending.current || submitted[task.id] || !window.confirm(t('mobile.work.confirm', { agent: task.agentId }))) return;
    pending.current = true;
    setBusy(true); setError('');
    try {
      const result = await window.electronAPI.agent.execute({ agentId: task.agentId, prompt: task.prompt });
      if (!result?.success || !result.taskId) throw new Error(result?.error);
      setSubmitted(prev => ({ ...prev, [task.id]: result.taskId }));
    } catch (e) { setError(e.message || t('mobile.work.retryError')); }
    finally { pending.current = false; setBusy(false); }
  }

  const action = 'min-h-11 px-2 text-sm text-blue-600 dark:text-blue-400 disabled:opacity-50';
  return (
    <dialog ref={dialog} aria-labelledby="failed-title" onCancel={onClose}
      className="m-auto w-[92vw] max-w-lg max-h-[80dvh] overflow-y-auto rounded-2xl bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 backdrop:bg-black/40">
      <div className="sticky top-0 bg-white dark:bg-zinc-900 flex justify-between items-center px-4 border-b dark:border-zinc-700">
        <h2 id="failed-title" className="font-semibold">{t('mobile.work.failures')}</h2>
        <button type="button" className={action} onClick={onClose}>{t('mobile.work.close')}</button>
      </div>
      <div className="px-4 pb-3 text-sm break-words">
        {error && <p role="alert" className="py-2 text-red-600">{error}
          {!page && <button type="button" className={action} onClick={() => setReload(n => n+1)}>{t('loops.retry')}</button>}
        </p>}
        {!page && !error && <p className="py-4">{t('common.loading')}</p>}
        {page?.tasks.length === 0 && <p className="py-4">{t('gw2.task.empty')}</p>}
        {page?.tasks.map(task => (
          <details key={task.id} open={page.tasks.length === 1} className="border-b dark:border-zinc-700 py-2">
            <summary className="cursor-pointer py-2">
              <b>{task.agentId}</b> · {new Date(task.createdAt).toLocaleTimeString()}
              <span className="block truncate text-zinc-500">{task.prompt}</span>
            </summary>
            <p className="whitespace-pre-wrap">{task.prompt}</p>
            <p className="my-2 text-red-600 dark:text-red-400">{task.error}</p>
            {task.loopId ? (
              <button type="button" className={action} onClick={() => { const href=loopHref(task.loopId); navigate(href.to, href.state ? {state:href.state} : undefined); }}>{t('mobile.work.openLoop')} ›</button>
            ) : submitted[task.id] ? (
              <p role="status">{t('mobile.work.submitted')} · {submitted[task.id]}</p>
            ) : task.manual && task.prompt ? (
              <button type="button" disabled={busy} className={action} onClick={() => retry(task)}>{t('loops.retry')}</button>
            ) : <p className="text-xs text-zinc-500">{t('mobile.work.origin')}</p>}
          </details>
        ))}
        <div className="flex justify-between">
          {offset > 0 && <button type="button" disabled={busy} className={action} onClick={() => setOffset(offset-20)}>{t('mobile.work.prev')}</button>}
          {page?.more && <button type="button" disabled={busy} className={action} onClick={() => setOffset(offset+20)}>{t('mobile.work.next')}</button>}
        </div>
      </div>
    </dialog>
  );
}
