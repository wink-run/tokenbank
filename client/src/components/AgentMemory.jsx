import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useLang } from '../store/lang';

const api = (op, data) => window.electronAPI.agent.memory(op, data);
const changed = () => window.dispatchEvent(new Event('tb:memory'));
const AGENT_ID = /^[A-Za-z0-9_.:@-]{1,120}$/;

// null = 所有本机智能体。数组 = 指定的一个或多个（id）。
export function memoryAgents(row) {
  if (!row || row.scope === 'project') return null;
  const raw = row.agents ?? row.target;
  if (Array.isArray(raw)) return raw.map((id) => String(id || '').trim()).filter((id) => AGENT_ID.test(id));
  const text = String(raw || '').trim();
  if (!text.startsWith('[')) return null;
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed)
      ? parsed.map((id) => String(id || '').trim()).filter((id) => AGENT_ID.test(id))
      : [];
  } catch {
    return [];
  }
}

function useLocalAgents() {
  const [agents, setAgents] = useState([]);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let live = true;
    Promise.resolve(window.electronAPI?.agent?.listAgents?.())
      .then((r) => {
        const list = (r?.agents || [])
          .filter(
            (a) =>
              a?.id &&
              !a.guardian &&
              (a.type === 'assistant' || (a.type === 'cli' && a.installed !== false)),
          )
          .sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id), 'zh'));
        if (live) setAgents(list);
      })
      .catch(() => {})
      .finally(() => {
        if (live) setReady(true);
      });
    return () => {
      live = false;
    };
  }, []);
  return { agents, ready };
}
const field =
  'w-full rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-2 text-sm';
const menuRow = (on) =>
  'w-full flex items-center gap-2 px-3 py-1.5 text-left text-sm ' +
  (on
    ? 'text-blue-600 dark:text-blue-400 bg-blue-50/80 dark:bg-blue-950/40'
    : 'text-zinc-800 dark:text-zinc-100 hover:bg-zinc-50 dark:hover:bg-zinc-800');

function agentSummary(ids, names, l) {
  const labels = ids.map((id) => names.get(id) || id);
  if (labels.length <= 2) return labels.join(l('、', ', '));
  return l(`${labels[0]}、${labels[1]} 等 ${labels.length} 个`, `${labels[0]}, ${labels[1]} +${labels.length - 2}`);
}

// 收成一行。点开后再勾选，可多选；选「所有」或「项目」后收起。
function ScopeField({ draft, set, catalog, ready, l }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const anchorRef = useRef(null);
  const popRef = useRef(null);
  const names = new Map(catalog.map((a) => [a.id, a.name || a.id]));
  const rows = [
    ...catalog,
    ...draft.agents.filter((id) => !names.has(id)).map((id) => ({ id, name: id })),
  ];
  const q = query.trim().toLowerCase();
  const shown = q
    ? rows.filter((a) => `${a.name || ''} ${a.id}`.toLowerCase().includes(q))
    : rows;
  const all = draft.scope === 'personal' && !draft.agents.length;
  const summary =
    draft.scope === 'project'
      ? l('项目 · 仅指定工作目录', 'Project · exact working directory')
      : all
        ? l('个人 · 所有本机智能体', 'Personal · all local agents')
        : `${l('个人 · ', 'Personal · ')}${agentSummary(draft.agents, names, l)}`;

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => {
      if (anchorRef.current?.contains(e.target) || popRef.current?.contains(e.target)) return;
      setOpen(false);
    };
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    };
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  function choose(next) {
    set({ ...draft, ...next });
    setOpen(false);
  }
  function toggleAgent(id, on) {
    const agents = on
      ? draft.agents.includes(id)
        ? draft.agents
        : [...draft.agents, id]
      : draft.agents.filter((item) => item !== id);
    set({ ...draft, scope: 'personal', agents, target: '' });
  }

  return (
    <div className="relative" ref={anchorRef}>
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={l('适用范围', 'Scope')}
        className={field + ' flex items-center justify-between gap-2 text-left'}
        onClick={() => {
          if (open) setOpen(false);
          else {
            setQuery('');
            setOpen(true);
          }
        }}
      >
        <span className="min-w-0 truncate">{summary}</span>
        <span className="shrink-0 text-xs text-zinc-400">{open ? '▴' : '▾'}</span>
      </button>
      {open && (
        <div
          ref={popRef}
          role="listbox"
          aria-multiselectable="true"
          aria-label={l('适用范围', 'Scope')}
          className="electron-no-drag absolute left-0 right-0 top-full z-30 mt-1 max-h-64 overflow-y-auto rounded-lg border border-zinc-200 bg-white py-1 shadow-xl dark:border-zinc-700 dark:bg-zinc-900"
        >
          <button type="button" role="option" aria-selected={all} className={menuRow(all)} onClick={() => choose({ scope: 'personal', agents: [], target: '' })}>
            <span className="min-w-0 flex-1 truncate">{l('所有本机智能体', 'All local agents')}</span>
            {all && <span aria-hidden>✓</span>}
          </button>
          <div className="my-1 border-t border-zinc-100 dark:border-zinc-800" />
          {rows.length > 6 && (
            <div className="sticky top-0 bg-white px-2 pb-1 dark:bg-zinc-900">
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={l('搜索智能体', 'Search agents')}
                className="w-full rounded-md border border-zinc-200 bg-transparent px-2 py-1 text-xs dark:border-zinc-700"
              />
            </div>
          )}
          {shown.map((agent) => {
            const on = draft.scope === 'personal' && draft.agents.includes(agent.id);
            return (
              <label key={agent.id} className={menuRow(on) + ' cursor-pointer'}>
                <input
                  type="checkbox"
                  className="accent-blue-600"
                  checked={on}
                  onChange={(e) => toggleAgent(agent.id, e.target.checked)}
                />
                <span className="min-w-0 truncate">{agent.name || agent.id}</span>
              </label>
            );
          })}
          {ready && !shown.length && (
            <p className="px-3 py-2 text-xs text-zinc-400">
              {q ? l('没有匹配的智能体', 'No matching agents') : l('没有可单独指定的本机智能体', 'No local agents to pick')}
            </p>
          )}
          {!ready && <p className="px-3 py-2 text-xs text-zinc-400">{l('读取中…', 'Loading…')}</p>}
          <div className="my-1 border-t border-zinc-100 dark:border-zinc-800" />
          <button
            type="button"
            role="option"
            aria-selected={draft.scope === 'project'}
            className={menuRow(draft.scope === 'project')}
            onClick={() => choose({ scope: 'project', agents: [] })}
          >
            <span className="min-w-0 flex-1 truncate">{l('项目 · 仅指定工作目录', 'Project · exact working directory')}</span>
            {draft.scope === 'project' && <span aria-hidden>✓</span>}
          </button>
        </div>
      )}
    </div>
  );
}
const button =
  'rounded-lg px-2.5 py-1.5 text-xs hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40';
const primary = 'rounded-lg px-3 py-1.5 text-xs bg-blue-500 text-white hover:bg-blue-600 disabled:opacity-40';

function useLabels() {
  const { lang } = useLang();
  const l = (zh, en) => (lang === 'en' ? en : zh);
  const labels = {
    enabled: l('使用记忆', 'Use memory'),
    autoSave: l('允许 MCP 应用直接保存记忆', 'Allow MCP apps to save memories without review'),
    api: l('允许应用通过智能体 API 使用记忆', 'Allow apps to request memory through the agent API'),
    personal: l('恢复使用个人记忆', 'Resume using personal memories'),
    project: l('恢复使用项目记忆', 'Resume using project memories'),
  };
  return { l, labels };
}

function issue(e, l) {
  if (/UNIQUE/.test(e.message)) return l('相同范围已有这条记忆。', 'Already saved in this scope.');
  if (/secrets/.test(e.message)) return l('请移除密码或密钥。', 'Remove passwords or keys.');
  return e.message;
}

function MemoryDialog({ title, close, children }) {
  const ref = useRef(null);
  useEffect(() => {
    ref.current.showModal();
  }, []);
  return createPortal(
    <dialog
      data-try-menu
      ref={ref}
      aria-label={title}
      onCancel={close}
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === ref.current) close();
      }}
      className="fixed inset-0 m-auto overflow-visible rounded-2xl max-h-[85vh] w-[540px] max-w-[95vw] bg-white dark:bg-zinc-900 text-zinc-800 dark:text-zinc-100 shadow-2xl backdrop:bg-black/25"
    >
      <div className="p-5 text-sm space-y-4">
        <div className="flex items-center justify-between">
          <strong className="text-base">{title}</strong>
          <button type="button" className={button} onClick={close} aria-label="Close">
            ✕
          </button>
        </div>
        {children}
      </div>
    </dialog>,
    document.body,
  );
}

export function MemoryAccess({ close }) {
  const { l, labels } = useLabels();
  const [config, setConfig] = useState(null);
  const [busy, lock] = useState(false);
  const [error, fail] = useState('');
  useEffect(() => {
    let live = true;
    fail('');
    api('settings')
      .then((value) => {
        if (live) setConfig(value);
      })
      .catch((e) => {
        if (live) fail(issue(e, l));
      });
    return () => {
      live = false;
    };
  }, []);
  async function update(key, value) {
    lock(true);
    fail('');
    try {
      setConfig(await api('settings', { config: { [key]: value } }));
      changed();
    } catch (e) {
      fail(issue(e, l));
    } finally {
      lock(false);
    }
  }
  return (
    <MemoryDialog title={l('记忆设置', 'Memory settings')} close={close}>
      <p className="text-xs text-zinc-500">
        {l('智能管家会将筛选后的用户原话和相关记忆交给个人模型整理，可能产生费用。', 'Guardian sends selected user messages and related memories to your personal model. Charges may apply.')}
      </p>
      {!config && !error && <p>{l('读取中…', 'Loading…')}</p>}
      {config &&
        ['enabled', 'personal', 'project', 'autoSave', 'api']
          .filter((k) => k !== 'autoSave' || config.mcp === 'manage')
          .filter((k) => (k !== 'personal' && k !== 'project') || config[k] === false)
          .map((k) => (
            <label key={k} className="flex items-center gap-2 border-t border-zinc-200/60 pt-3">
              <input
                type="checkbox"
                className="accent-blue-600"
                checked={!!config[k]}
                disabled={busy || (k !== 'enabled' && !config.enabled)}
                onChange={(e) => update(k, e.target.checked)}
              />
              {labels[k]}
            </label>
          ))}
      {config && (
        <label className="flex items-center justify-between gap-3 border-t border-zinc-200/60 pt-3">
          {l('MCP 应用访问记忆', 'Memory access for MCP apps')}
          <select className="rounded-lg border border-zinc-200 dark:border-zinc-700 bg-transparent px-2 py-1"
            value={config.mcp || 'manage'} disabled={busy || !config.enabled} onChange={e=>update('mcp',e.target.value)}>
            <option value="off">{l('关闭','Off')}</option>
            <option value="read">{l('仅查阅','Read only')}</option>
            <option value="manage">{l('查阅和管理','Read and manage')}</option>
          </select>
        </label>
      )}
      {config && config.mcp !== 'off' && (
        <label className="flex items-center gap-2">
          <input type="checkbox" className="accent-blue-600" disabled={busy || !config.enabled}
            checked={!!config.history} onChange={e=>update('history',e.target.checked)} />
          {l('允许 MCP 应用查阅历史对话', 'Allow MCP apps to read chat history')}
        </label>
      )}
      {error && (
        <p role="alert" className="text-red-500">
          {error}
        </p>
      )}
    </MemoryDialog>
  );
}

export function MemoryEditor({ initial, close }) {
  const { l } = useLabels();
  const { agents: catalog, ready: agentsReady } = useLocalAgents();
  const specified = memoryAgents(initial);
  const [draft, set] = useState({
    ...initial,
    agents: specified || [],
    // 指定智能体存在 target 里，编辑时不要把它当成项目目录。
    target: specified ? '' : initial.target || '',
  });
  const [busy, lock] = useState(false);
  const [error, fail] = useState('');
  async function change(op, data) {
    lock(true);
    try {
      await api(op, data);
      changed();
      close();
    } catch (e) {
      fail(issue(e, l));
    } finally {
      lock(false);
    }
  }
  return (
    <MemoryDialog
      title={draft.id ? l('编辑记忆', 'Edit memory') : l('保存记忆', 'Save memory')}
      close={close}
    >
      {error && (
        <p role="alert" className="text-red-500 break-all">
          {error}
        </p>
      )}

      {draft.content.length > 500 && (
        <p className="text-amber-600 text-xs">
          {l(
            '单条限 500 字。请精简内容，或回到整理结果中选中一段再保存。',
            'Shorten to 500 characters or select an excerpt from the original.',
          )}
        </p>
      )}
      <textarea
        autoFocus
        className={field}
        rows={6}
        maxLength={500}
        value={draft.content}
        onChange={(e) => set({ ...draft, content: e.target.value })}
        placeholder={l('例如，技术文章优先引用一手资料', 'What should be remembered?')}
      />
      <p className="text-right text-xs text-zinc-500">{draft.content.length}/500</p>
      <ScopeField draft={draft} set={set} catalog={catalog} ready={agentsReady} l={l} />
      {draft.scope === 'project' && !window.electronAPI?.apps?.selectDirectory && (
        <input
          className={field}
          value={draft.target || ''}
          placeholder={l('执行设备上的绝对路径', 'Absolute path on execution host')}
          onChange={(e) => set({ ...draft, target: e.target.value })}
        />
      )}
      {draft.scope === 'project' && window.electronAPI?.apps?.selectDirectory && (
        <button
          className={button + ' text-blue-600 break-all'}
          onClick={async () => {
            const dir = await window.electronAPI.apps.selectDirectory();
            if (dir) set({ ...draft, target: dir });
          }}
        >
          {draft.target || l('选择工作目录', 'Select folder')} ↗
        </button>
      )}
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={!!draft.pinned}
          onChange={(e) => set({ ...draft, pinned: e.target.checked })}
        />
        {l('置顶，优先使用', 'Pin for priority')}
      </label>
      <p className="text-xs text-zinc-500 leading-relaxed">
        {l(
          '保存在本机。使用时会随任务交给智能体及其模型服务。请勿保存密码或密钥。',
          'Stored locally. Selected memories reach the agent and its model provider. Never save secrets.',
        )}
      </p>
      <div className="flex gap-2 justify-end">
        {draft.id && (
          <button
            className={button + ' text-red-500 mr-auto'}
            disabled={busy}
            onClick={() => {
              if (
                window.confirm(
                  l(
                    '删除这条记忆？已发送的内容仍在原会话中。',
                    'Delete this memory? Earlier conversations are unaffected.',
                  ),
                )
              )
                change('delete', draft);
            }}
          >
            {l('删除', 'Delete')}
          </button>
        )}
        <button
          className={button}
          onClick={() => {
            close();
            fail('');
          }}
        >
          {l('取消', 'Cancel')}
        </button>
        <button
          className={primary}
          disabled={
            busy ||
            !draft.content.trim() ||
            draft.content.length > 500 ||
            (draft.scope !== 'personal' && !draft.target)
          }
          onClick={() =>
            change('save', {
              ...draft,
              agents: draft.scope === 'personal' ? draft.agents : [],
              target: draft.scope === 'personal' ? '' : draft.target,
            })
          }
        >
          {l('保存', 'Save')}
        </button>
      </div>
    </MemoryDialog>
  );
}
