import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { loopApi } from '../api/loops';
import { partitionScenes, workspaceEnabled, overviewMetrics, loopUsageTotals, loopHref } from '../lib/loop-board.mjs';
import { useDisplayPolling } from '../hooks/usePageActivity';
import { useLang } from '../store/lang';
import { useCurrency } from '../store/currency';

/** 从工作台看板取出例程组，供盘点页指标卡使用 */
function useBoardGroups() {
  const { t } = useLang();
  const [board, setBoard] = useState(null);
  useDisplayPolling(async () => {
    if (!workspaceEnabled) return;
    try { setBoard(await loopApi('board')); }
    catch { setBoard({ scenes: [] }); }
  }, 20000);
  const { groups } = partitionScenes(board?.scenes || [], t('board.default'));
  return { board, groups, t };
}

/** 盘点页指标卡：和调用指标放进同一组，样式保持紧凑 */
export function GroupMetricCards() {
  const { board, groups, t } = useBoardGroups();
  if (!workspaceEnabled || !board || !groups.length) return null;
  const metrics = overviewMetrics(groups);
  const tokenText = metrics.tokens == null ? '—' : (metrics.incomplete ? '≥ ' : '') + metrics.tokens.toLocaleString();
  const cards = [
    [t('ia.metric.loops'), String(metrics.loops), t('ia.metric.enabledLoops', { n: metrics.enabled })],
    [t('ia.metric.accepted'), metrics.accepted + ' / ' + metrics.loops, ''],
    [t('board.day'), metrics.completed == null ? '—' : String(metrics.completed), metrics.completed == null ? t('board.unknown') : t('board.finished', { n: metrics.completed })],
    [t('ia.metric.tokens'), tokenText, t('ia.home.today')],
  ];
  return cards.map(([label, value, hint]) => (
    <div key={label} className="tb-soft-card rounded-xl px-2.5 py-2">
      <div className="text-[10px] text-zinc-400 dark:text-zinc-500 truncate">{label}</div>
      <div className="text-lg font-bold leading-none tabular-nums tracking-tight mt-1 text-zinc-900 dark:text-zinc-50">{value}</div>
      <div className="text-[10px] text-zinc-400 dark:text-zinc-500 mt-1 leading-snug truncate min-h-[1em]">{hint}</div>
    </div>
  ));
}

function usageText(n, incomplete, format) {
  if (n == null) return '—';
  return (incomplete ? '≥ ' : '') + format(n);
}

/** 盘点页：例程组和例程近 24 小时用了多少智能体、Token 和费用，含合计与明细 */
export function GroupUsageList() {
  const { board, groups, t } = useBoardGroups();
  const { fmtCost } = useCurrency();
  const navigate = useNavigate();
  if (!workspaceEnabled || !board) return null;
  const totals = loopUsageTotals(groups);
  const agentText = n => n == null ? '—' : String(n);
  const tokenText = (n, incomplete) => usageText(n, incomplete, v => v.toLocaleString());
  const costText = (n, incomplete) => usageText(n, incomplete, fmtCost);
  const row = (key, name, indent, agents, tokens, tokenIncomplete, cost, costIncomplete, onClick) => (
    <tr key={key} className="border-t border-zinc-100 dark:border-white/[0.06]">
      <td className={`py-1.5 pr-3 ${indent ? 'pl-4 text-zinc-600 dark:text-zinc-300' : 'text-zinc-800 dark:text-zinc-100 font-medium'}`}>
        {onClick ? <button type="button" className="text-left hover:text-blue-600 dark:hover:text-blue-400" onClick={onClick}>{name}</button> : name}
      </td>
      <td className="py-1.5 pr-3 text-right tabular-nums">{agentText(agents)}</td>
      <td className="py-1.5 pr-3 text-right tabular-nums">{tokenText(tokens, tokenIncomplete)}</td>
      <td className="py-1.5 text-right tabular-nums">{costText(cost, costIncomplete)}</td>
    </tr>
  );
  return (
    <div className="tb-soft-card rounded-2xl p-5">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 mb-3">
        <div className="text-sm font-semibold text-zinc-800 dark:text-zinc-200">{t('ia.dash.loopUsage')}</div>
        <div className="text-[11px] text-zinc-400 dark:text-zinc-500">{t('ia.dash.loopUsageHint')}</div>
      </div>
      {!groups.length ? <p className="text-xs text-zinc-500">{t('ia.dash.loopUsageEmpty')}</p> : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-[11px] text-zinc-400 dark:text-zinc-500 text-left">
                <th className="font-normal py-1.5 pr-3">{t('ia.dash.col.item')}</th>
                <th className="font-normal py-1.5 pr-3 text-right">{t('ia.metric.agents')}</th>
                <th className="font-normal py-1.5 pr-3 text-right">Token</th>
                <th className="font-normal py-1.5 text-right">{t('dashboard.col.cost')}</th>
              </tr>
            </thead>
            <tbody>
              {row('total', t('ia.dash.total'), false, totals.agents, totals.tokens, totals.tokenIncomplete, totals.cost, totals.costIncomplete)}
              {groups.flatMap(group => {
                const ledger = group.accounting;
                return [
                  row(group.id, group.name, false, ledger?.participants ?? null, ledger?.tokens ?? null, !!(ledger?.missing), ledger?.cost ?? null, !!(ledger?.costMissing),
                    () => navigate('/groups/' + encodeURIComponent(group.id))),
                  ...group.loops.map(loop => {
                    const item = loop.accounting;
                    const href = loopHref(loop.id);
                    return row(loop.id, loop.name, true, item?.participants ?? null, item?.tokens ?? null, !!(item?.missing), item?.cost ?? null, !!(item?.costMissing),
                      () => navigate(href.to, { state: href.state }));
                  }),
                ];
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
