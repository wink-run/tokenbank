// 智能体名片：名字拆解、头像、列表和对话页共用的说明行
import React from 'react';
import ServiceIcon from '../components/ServiceIcon';
import { resolveBrandIcon } from '../lib/brandIcons';

// ── 名片解析（与交易页一致：「某人的 XX」拆成作者 + 名字）──────────────────────

export function parseAgent(a) {
  let owner = String(a?.owner_nickname || '').trim();
  const raw = String(a?.display_name || a?.name || '').trim();
  let name = raw;
  if (owner) {
    if (name.startsWith(`${owner}的`)) name = name.slice(owner.length + 1).trim();
  } else {
    const m = raw.match(/^(.+?)的(.+)$/);
    if (m && m[2]) { owner = m[1].trim(); name = m[2].trim(); }
  }
  return { name: name || String(a?.name || '').trim() || a?.id || '?', owner };
}

function appRuntime(agent) {
  const m = String(agent?.id || '').match(/(?:^|:)app:([A-Za-z0-9._-]+)/);
  return m ? m[1].split('@')[0] : '';
}

// 本机应用名片的简介是桌面端写死的一句中文样板，按当前语言换成同义的说明
const APP_DESC_RE = /^(.+?)[：:]\s*(?:在出租者本机的该应用里执行|runs inside that app on the owner)/;

/** 名片简介，按当前语言显示 */
export function agentDesc(agent, t) {
  const d = String(agent?.description || '').trim();
  const m = d.match(APP_DESC_RE);
  return m ? t('mobile.market.appDesc', { name: m[1].trim() }) : d;
}

const AVATAR_COLORS = ['bg-indigo-500', 'bg-rose-500', 'bg-amber-500', 'bg-emerald-500', 'bg-sky-500', 'bg-fuchsia-500', 'bg-teal-500'];
function avatarColor(label) {
  let h = 0;
  for (const ch of String(label)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

/** 有品牌的应用（Claude Code、Codex、Cursor…）用品牌图标，没有的用首字头像 */
function brandKey(agent, name) {
  const rt = appRuntime(agent);
  if (rt && resolveBrandIcon(rt)) return rt;
  // 通用智能体就是本机装的应用：按运行时和名字认品牌；专业智能体是用户起的名字，不去猜
  if (agent?.kind === 'general') {
    const hay = `${agent.runtime || ''} ${name || ''}`.trim();
    if (hay && resolveBrandIcon(hay)) return hay;
  }
  return '';
}

/** online 传 true / false 时在头像右下角标在线（绿点）或离线（灰点）；不传不标 */
export function AgentAvatar({ agent, name, size = 44, online }) {
  const key = brandKey(agent, name);
  const label = String(name || '?').trim() || '?';
  const face = key ? (
    <div style={{ width: size, height: size }} className="shrink-0">
      <ServiceIcon id={key} name={name} boxClass="w-full h-full" imgClass="w-6 h-6" className="!rounded-xl ring-1 ring-inset ring-black/5 dark:ring-white/10 !bg-white" />
    </div>
  ) : (
    <div
      style={{ width: size, height: size }}
      className={`shrink-0 rounded-xl flex items-center justify-center text-white font-semibold ${avatarColor(label)}`}
      aria-hidden
    >
      {label[0].toUpperCase()}
    </div>
  );
  if (online == null) return face;
  return (
    <div className="relative shrink-0">
      {face}
      <span
        className={`absolute -right-0.5 -bottom-0.5 w-3.5 h-3.5 rounded-full border-2 border-white dark:border-zinc-900 ${online ? 'bg-green-500' : 'bg-zinc-300 dark:bg-zinc-600'}`}
        aria-hidden
      />
    </div>
  );
}

/** 列表第三行：自己的写在哪台设备上，最近用过的和市场上的写作者和扣积分 */
export function agentMeta(t, a, owner) {
  if (a.kind === 'route') return t('mobile.market.routeMeta');
  if (a.ownPublished) return t('mobile.market.ownCloud');
  if (a.playground && !a.hired) {
    const type = t(`mobile.market.type.${a.kind}`);
    const n = a.variants?.length || 0;
    if (n > 1) return `${type} · ${t('mobile.market.devices', { n, first: a.variants[0].device || '' })}`;
    return a.device ? `${type} · ${a.device}` : type;
  }
  const by = owner ? `${t('mobile.detail.by', { owner })} · ` : '';
  if (a.hired) return `${by}${t('mobile.market.hiredTag')} · ${t('mobile.market.paid')}`;
  const calls = Number(a.call_count ?? a.hire_count) || 0;
  return calls ? `${by}${t('mobile.market.hired', { n: calls })} · ${t('mobile.market.paid')}` : `${by}${t('mobile.market.paid')}`;
}

