import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useLang } from '../store/lang';
import { insertMention, mentionChoices, mentionQuery, readMention } from '../lib/agent-mention.mjs';

export function useAgentMention(agents, input, value, setValue, enabled = true) {
  const { lang } = useLang();
  const zh = lang === 'zh';
  const choices = useMemo(() => mentionChoices(agents), [agents]);
  const [range, setRange] = useState(null);
  const [index, setIndex] = useState(0);
  const list = useRef(null);
  const picked = useRef(new Map());
  const selected = enabled && readMention(value, choices);
  if (selected && selected.items.some(c => picked.current.has(c.token) && picked.current.get(c.token) !== c.agent.id)) {
    selected.invalid = true;
  }
  useEffect(() => {
    if (!value.trimStart().startsWith('@')) picked.current.clear();
  }, [value]);
  const open = enabled && range && range.value === value;
  const matches = open ? choices.filter(c =>
    [c.name, c.agent.id, c.device, c.token].some(s => s.toLowerCase().includes(range.query))) : [];
  const current = Math.min(index, matches.length - 1);
  useEffect(() => {
    list.current?.children[current]?.scrollIntoView({ block: 'nearest' });
  }, [current, open]);
  useEffect(() => {
    if (!open) return;
    const dismiss = e => {
      if (e.target !== input.current && !list.current?.contains(e.target)) setRange(null);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open, input]);
  function update(el) {
    const next = mentionQuery(el.value, el.selectionStart);
    setIndex(0);
    setRange(next && { ...next, value: el.value });
  }
  function pick(c) {
    const next = insertMention(value, range, c, choices);
    picked.current.set(c.token, c.agent.id);
    setValue(next);
    setRange(null);
    input.current?.focus();
    requestAnimationFrame(() => input.current?.setSelectionRange(next.length, next.length));
  }
  function keyDown(e) {
    if (!open || e.nativeEvent.isComposing || e.keyCode === 229) return false;
    if (e.key === 'Escape') setRange(null);
    else if (matches.length && ['ArrowDown','ArrowUp'].includes(e.key)) {
      setIndex((current + (e.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
    } else if (matches.length && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey))) {
      pick(matches[current]);
    } else return false;
    e.preventDefault();
    return true;
  }
  const invalid = zh ? '请检查指派的智能体是否可用' : 'Check that all assigned agents are available';
  const cost = zh ? '按次扣积分' : 'Costs credits';
  // 提示可以继续 @ 其他人；多个智能体会并行执行
  const label = zh ? '本轮指派（可 @ 多个，并行执行）' : 'Assign this turn (@ several to run in parallel)';
  const panel = open ? (
    <div className="relative z-30">
      <div className="absolute bottom-2 left-0 w-full max-w-md rounded-xl border border-zinc-200 dark:border-white/10 bg-white dark:bg-zinc-900 shadow-xl p-1">
        <div className="px-3 py-1 text-xs text-zinc-500">{label}</div>
        <div ref={list} role="listbox" aria-label={label} className="max-h-[min(32dvh,260px)] overflow-y-auto overscroll-contain">
          {matches.map((c, i) => (
            <button key={c.agent.id} type="button" role="option" aria-selected={i === current}
              onMouseDown={e => e.preventDefault()} onClick={() => pick(c)}
              className={'flex items-center w-full gap-2 rounded-lg px-3 py-2.5 text-sm text-left hover:bg-zinc-100 dark:hover:bg-white/10 ' + (i === current ? 'bg-blue-50 dark:bg-blue-500/15' : '')}>
              <span className="text-blue-500">@</span><span className="truncate flex-1">{c.name}</span>
              {c.paid && <span className="text-xs text-amber-600">{cost}</span>}
              <span className="truncate max-w-[45%] text-xs text-zinc-500">{c.duplicate ? c.agent.id : c.device || c.agent.device || c.agent.id}</span>
            </button>
          ))}
          {!matches.length && <p className="p-3 text-sm text-zinc-500">{zh ? '无匹配的可用智能体' : 'No available agents match'}</p>}
        </div>
      </div>
    </div>
  ) : selected ? (
    <div className="mb-1 text-xs text-blue-600 dark:text-blue-400" role="status">
      {selected.invalid ? invalid : <div className="flex flex-wrap gap-1 items-center">
        <span>{label}</span>
        {selected.items.map(c => <button key={c.agent.id} type="button"
          className="rounded-lg px-2 py-1 bg-blue-500/10"
          onClick={() => {
            const left = selected.items.filter(item => item !== c).map(item => item.token);
            setValue((left.length ? left.join(' ') + ' ' : '') + selected.body);
            input.current?.focus();
          }}>
          @{c.name} {c.device} {c.paid ? cost : ''} ×
        </button>)}
      </div>}
    </div>
  ) : null;
  return { selected, invalid, panel, keyDown, parse: text => readMention(text, choices),
    // 智能体路由：默认按策略执行，也可以 @ 指派；@ 多个会并行
    hint: zh ? '默认策略执行，并可以输入 @ 指派智能体，@ 多个可并行' : 'Runs the default strategy; type @ to assign agents, @ several to run in parallel',
    events: { onChange: e => { setValue(e.target.value); update(e.target); },
      onClick: e => update(e.currentTarget) } };
}
