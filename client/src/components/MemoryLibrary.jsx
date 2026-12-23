import { memoryHistorySnapshots } from "../lib/debug-session-history";
import React, { useEffect, useState } from "react";
import { useLang } from "../store/lang";
import {
  FilterMenu,
  LIB_LIST_CLS,
  libRowCls,
  LibraryRowTitle,
} from "./LibraryControls";
import { MemoryEditor, MemoryAccess, memoryAgents } from "./AgentMemory";

const ghost =
  "tb-press text-xs px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white/70 dark:bg-zinc-900/50 text-zinc-700 dark:text-zinc-200 hover:bg-white dark:hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap";
const blue =
  "tb-press text-xs font-medium px-3.5 py-1.5 rounded-lg bg-blue-600 text-white hover:bg-blue-500 shadow-sm disabled:opacity-50 whitespace-nowrap";
const link =
  "text-xs text-blue-600 dark:text-blue-400 hover:underline disabled:opacity-50";
const cols = "md:grid-cols-[minmax(0,1fr)_7rem_6rem_8rem]";
const api = (action, data) => window.electronAPI.agent.memory(action, data);
export function useMemoryCount(active) {
  const [count, set] = useState(null);
  useEffect(() => {
    if (!active || !window.electronAPI?.agent?.memory) return;
    let live = true;
    const load = () =>
      api("count")
        .then((n) => {
          if (live) set(n);
        })
        .catch(() => {});
    load();
    window.addEventListener("tb:memory", load);
    return () => {
      live = false;
      window.removeEventListener("tb:memory", load);
    };
  }, [active]);
  return count;
}

export default function MemoryLibrary({ query, active, addSignal, onInstallPeer }) {
  const { lang } = useLang();
  const l = (zh, en) => (lang === "en" ? en : zh);
  const scopes = {
    personal: l("个人", "Personal"),
    project: l("项目", "Project"),
  };
  const [{ rows, pending, enabled, memoryEnabled = true, version }, set] = useState({
    rows: [],
    pending: [],
    enabled: false,
  });
  const [filter, scope] = useState("");
  const [status, show] = useState("");

  const [notice, report] = useState("");
  const [error, fail] = useState("");
  const [job, setJob] = useState(null);
  const running = job?.status === "running";
  function historySummary({ added, updated, fallback, deferred, reviewed }) {
    const summary = historyChanges(added, updated, reviewed);
    if (fallback) return summary + l("。管家暂时不可用，已用本机规则整理", ". Guardian unavailable. Used local rules.");
    if (deferred) return summary + l(`，还有 ${deferred} 条消息待整理`, `, ${deferred} messages remaining`);
    return summary;
  }
  function historyChanges(added, updated, reviewed) {
    if (reviewed && !added && !updated)
      return l(`已检查 ${reviewed} 条消息，记忆无需更新`, `Checked ${reviewed} messages. No changes needed.`);
    if (updated) return l(`新增 ${added} 条，更新 ${updated} 条记忆`, `${added} added, ${updated} updated`);
    return added
      ? l(`已保存 ${added} 条新记忆`, `${added} new memories saved`)
      : l("没有发现新记忆", "No new memories found");
  }
  useEffect(() => {
    if (!active) return;
    if (!running) {
      let live = true;
      const refresh = async () => {
        if (document.hidden) return;
        try {
          const next = await api("organizeStatus");
          if (live && (next.startedAt !== job?.startedAt || next.version !== version))
            window.dispatchEvent(new Event("tb:memory"));
        } catch {}
      };
      const timer = setInterval(refresh, 5000);
      window.addEventListener("focus", refresh);
      return () => {
        live = false;
        clearInterval(timer);
        window.removeEventListener("focus", refresh);
      };
    }
    let live = true;
    let timer;
    async function poll() {
      try {
        const next = await api("organizeStatus");
        if (!live) return;
        setJob(next);
        if (next.status !== "running") {
          window.dispatchEvent(new Event("tb:memory"));
          return;
        }
      } catch {
        // A transient bridge disconnect does not stop the gateway job.
      }
      if (live) timer = setTimeout(poll, 1200);
    }
    timer = setTimeout(poll, 600);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [active, running, job?.startedAt, version]);
  const [busy, lock] = useState(false);
  const [access, openAccess] = useState(false);
  const [draft, edit] = useState(null);
  const [agentNames, setAgentNames] = useState({});
  useEffect(() => {
    let live = true;
    Promise.resolve(window.electronAPI?.agent?.listAgents?.())
      .then((r) => {
        const names = {};
        for (const a of r?.agents || []) if (a?.id) names[a.id] = a.name || a.id;
        if (live) setAgentNames(names);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  const [chosen, check] = useState([]);
  const [loaded, ready] = useState(false);
  const lastAdd = React.useRef(addSignal);
  useEffect(() => {
    if (lastAdd.current === addSignal) return;
    lastAdd.current = addSignal;
    edit({ scope: "personal", target: "", content: "" });
  }, [addSignal]);
  useEffect(() => {
    if (!active) return;
    let live = true,
      seq = 0;
    async function load() {
      const n = ++seq;
      try {
        const data = await api("library");
        if (live && seq === n) {
          set(data);
          if (data.job) setJob(data.job);
          ready(true);
        }
      } catch (e) {
        if (live) fail(e.message);
      }
    }
    load();
    window.addEventListener("tb:memory", load);
    return () => {
      live = false;
      window.removeEventListener("tb:memory", load);
    };
  }, [active]);
  async function run(op, data = {}) {
    lock(true);
    fail("");
    report("");
    try {
      if (op === "organize" && !window.electronAPI.__web)
        data = { snapshots: memoryHistorySnapshots() };
      const r = await api(op, data);
      if (op === "organize") {
        scope("");
        show("");
        setJob(r.status ? r : { status: "completed", result: r });
      }
      if (op === "approve" || op === "dismiss")
        report(l("已处理 " + r + " 条记忆。", "Processed " + r + " memories."));
      check([]);
      window.dispatchEvent(new Event("tb:memory"));
    } catch (e) {
      fail(e.message);
    } finally {
      lock(false);
    }
  }
  const visible = [...pending, ...rows].filter(
    (m) =>
      (!filter || filter === m.scope) &&
      (!pending.length || !status || (status === "pending" ? m.digest : !m.digest)) &&
      [m.content, m.target, m.source, scopes[m.scope]]
        .join(" ")
        .toLowerCase()
        .includes(query.toLowerCase().trim()),
  );
  const selectable = visible.filter((m) => m.digest).map((m) => m.digest);
  const selected = selectable.filter((key) => chosen.includes(key));
  return (
    <>
      <div className="flex items-center gap-2 flex-wrap">
        <FilterMenu
          label={l("范围", "Scope")}
          value={filter}
          onChange={scope}
          allLabel={l("全部", "All")}
          options={Object.entries(scopes).map(([value, label]) => ({
            value,
            label,
          }))}
        />
        {pending.length > 0 && <FilterMenu
          label={l("状态", "Status")}
          value={status}
          onChange={show}
          allLabel={l("全部", "All")}
          options={[
            { value: "pending", label: l("待确认", "Pending") },
            { value: "saved", label: l("已保存", "Saved") },
          ]}
        />}
        {pending.length > 0 && (
          <button
            className={link}
            onClick={() => show(status === "pending" ? "" : "pending")}
          >
            {l("待确认", "Pending")} · {pending.length}
          </button>
        )}
        <label className="ml-auto flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-300">
          <input
            type="checkbox"
            className="accent-blue-600"
            checked={memoryEnabled && enabled}
            disabled={busy || !memoryEnabled}
            onChange={(e) => run("autoOrganize", { enabled: e.target.checked })}
          />
          {l("智能管家自动整理", "Auto-organize with Guardian")}
        </label>
        <button className={ghost} onClick={() => openAccess(true)}>
          {l("记忆设置", "Memory settings")}
        </button>
        <button
          className={blue}
          disabled={busy || running || !loaded || !memoryEnabled}
          onClick={() => run("organize")}
        >
          {running
            ? l("后台整理中", "Organizing") +
              (job.total ? ` ${job.processed} / ${job.total}` : "…")
            : l("整理历史对话", "Organize history")}
        </button>
      </div>
      {!memoryEnabled && (
        <p role="status" className="text-xs text-zinc-500">
          {l("记忆已关闭，可在记忆设置中开启。", "Memory is off. Enable it in Memory settings.")}
        </p>
      )}
      {memoryEnabled && job?.status === "completed" &&
        !notice &&
        (job.result.added > 0 || !job.result.failed) && (
          <p role="status" className="text-xs text-blue-600">
            {historySummary(job.result)}
          </p>
        )}
      {memoryEnabled && !!job?.result?.unreadable && (
        <p role="alert" className="text-xs text-amber-600">
          {l(
            `${job.result.unreadable} 个会话无法读取`,
            `Could not read ${job.result.unreadable} chats`,
          )}
        </p>
      )}
      {memoryEnabled && job?.result?.failed && (
        <p role="alert" className="text-xs text-red-500">
          {l(
            "本机应用会话读取失败，已整理游乐场历史。",
            "Local session scan failed. Playground history was processed.",
          )}
        </p>
      )}
      {memoryEnabled && job?.status === "failed" && (
        <p role="alert" className="text-xs text-red-500">
          {l("整理失败，可重试。", "Couldn’t organize history. Try again.")}
        </p>
      )}
      {notice && (
        <p role="status" className="text-xs text-blue-600">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-red-500">
          {error}
        </p>
      )}
      {!!selectable.length && (
        <div className="flex gap-4 items-center text-xs text-zinc-500">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={selected.length === selectable.length}
              onChange={(e) => check(e.target.checked ? selectable : [])}
            />
            {l("全选待确认项", "Select suggestions")} · {selected.length}
          </label>
          <button
            disabled={busy || !selected.length}
            className={link}
            onClick={() => run("approve", { digests: selected })}
          >
            {l("保存所选", "Save selected")}
          </button>
          <button
            disabled={busy || !selected.length}
            className="disabled:opacity-50"
            onClick={() => run("dismiss", { digests: selected })}
          >
            {l("忽略所选", "Dismiss selected")}
          </button>
        </div>
      )}
      <div className={LIB_LIST_CLS}>
        <div
          className={
            "hidden md:grid " +
            cols +
            " gap-3 px-4 py-2 text-[11px] text-zinc-400 border-b border-zinc-100 dark:border-white/[0.05]"
          }
        >
          <span>{l("记忆内容", "Memory")}</span>
          <span>{l("更新时间", "Updated")}</span>
          <span>{l("状态", "Status")}</span>
          <span />
        </div>
        {!visible.length && (
          <div className="py-12 text-center text-sm text-zinc-500">
            {!loaded
              ? l("读取中…", "Loading…")
              : rows.length || pending.length
                ? l("没有符合条件的记忆", "No matches")
                : l("暂无记忆", "No memories yet")}
          </div>
        )}
        <ul>
          {visible.map((m) => {
            const suggested = !!m.digest;
            const picked = memoryAgents(m);
            const who = picked
              ? picked.map((id) => agentNames[id] || id).join("、")
              : m.scope === "project"
                ? m.target
                : "";
            const subtitle = [
              who,
              m.source,
              m.origin && new Date(m.origin).toLocaleDateString(),
            ]
              .filter(Boolean)
              .join(" · ");
            return (
              <li
                key={m.id || m.digest}
                className={
                  libRowCls(false) + " grid-cols-[minmax(0,1fr)_auto] " + cols
                }
                onClick={() => edit(m)}
              >
                <LibraryRowTitle
                  wrapName
                  name={m.content}
                  sub={subtitle || l("手动添加", "Manual")}
                  chips={
                    <span className="text-[11px] shrink-0 text-blue-600 dark:text-blue-400">
                      {scopes[m.scope]} {m.pinned ? "★" : ""}
                    </span>
                  }
                  logo={
                    suggested ? (
                      <input
                        type="checkbox"
                        aria-label={m.content}
                        checked={chosen.includes(m.digest)}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) =>
                          check(
                            e.target.checked
                              ? [...chosen, m.digest]
                              : chosen.filter((k) => k !== m.digest),
                          )
                        }
                      />
                    ) : (
                      <span className="w-9 h-9 rounded-xl flex items-center justify-center bg-blue-500/10 text-blue-600 shrink-0">
                        <svg
                          viewBox="0 0 24 24"
                          width="18"
                          height="18"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.6"
                          strokeLinejoin="round"
                        >
                          <path d="M6 3h12v18l-6-4-6 4zM9 8h6M9 11h4" />
                        </svg>
                      </span>
                    )
                  }
                />
                <span className="hidden md:block text-xs text-zinc-500">
                  {new Date(m.updated).toLocaleDateString()}
                </span>
                <span
                  className={
                    "hidden md:block text-xs " +
                    (suggested ? "text-amber-600" : "text-emerald-600")
                  }
                >
                  {suggested ? l("待确认", "Pending") : l("已保存", "Saved")}
                </span>
                <div
                  className="flex justify-end gap-2"
                  onClick={(e) => e.stopPropagation()}
                >
                  {suggested ? (
                    <>
                      <button
                        className={link}
                        disabled={busy}
                        onClick={() => run("approve", { digests: [m.digest] })}
                      >
                        {l("保存", "Save")}
                      </button>
                      <button
                        className={ghost}
                        disabled={busy}
                        onClick={() => run("dismiss", { digests: [m.digest] })}
                      >
                        {l("忽略", "Dismiss")}
                      </button>
                    </>
                  ) : (
                    <>
                      {typeof onInstallPeer === "function" && (
                        <button
                          className={link}
                          disabled={busy}
                          onClick={() => onInstallPeer(m)}
                        >
                          {l("同步到其他设备", "Sync to another device")}
                        </button>
                      )}
                      <button className={ghost} onClick={() => edit(m)}>
                        {l("编辑", "Edit")}
                      </button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      </div>
      {access && <MemoryAccess close={() => openAccess(false)} />}
      {draft && <MemoryEditor initial={draft} close={() => edit(null)} />}
    </>
  );
}
