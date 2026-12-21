import React, { useState } from 'react';
import skill from '../../electron/skills/tokenbank-skill/SKILL.md?raw';
import { buildApiHandoff } from '../lib/api-handoff';
import { copyText } from '../lib/resource-enable';

export default function ApiSkill({ origin, target, kind, mode, t, general = false }) {
  const [result, setResult] = useState(null);
  if (!general && (!target || !origin)) return null;
  let content;
  try { content = general ? skill : buildApiHandoff(skill, { origin, target, kind, mode }); }
  catch { return <p role="alert">{t('handoff.invalid')}</p>; }
  const prompt = t(general ? 'handoff.guidePrompt' : 'handoff.prompt') + '\n\n' + content;
  const status = result?.prompt === prompt ? result.status : '';
  const button = 'tb-press text-xs rounded-lg border border-zinc-300/70 dark:border-zinc-700 px-2.5 py-1.5 hover:bg-zinc-500/10';
  const copy = async () => setResult({ prompt, status: await copyText(prompt) ? 'done' : 'manual' });
  function download() {
    const a = document.createElement('a');
    const url = URL.createObjectURL(new Blob([content], { type: 'text/markdown;charset=utf-8' }));
    a.href = url;
    a.download = 'SKILL.md';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
  return <details className="text-xs space-y-2">
    <summary className="cursor-pointer text-blue-600 dark:text-blue-400 py-1">{t(general ? 'handoff.guideTitle' : 'handoff.title')}</summary>
    <p className="text-zinc-500">{t(general ? 'handoff.guideHint' : 'handoff.hint')}</p>
    <div className="flex gap-2 flex-wrap">
      <button type="button" className={button} onClick={copy}>{t(status === 'done' ? 'gw2.copied' : 'handoff.copy')}</button>
      <button type="button" className={button} onClick={download}>{t('handoff.download')}</button>
    </div>
    {status === 'manual' && <textarea readOnly rows={5} aria-label={t('handoff.copy')}
      onFocus={e => e.target.select()} className="w-full rounded-lg p-2 bg-zinc-500/5" value={prompt}/>}
    <p className="text-zinc-500 break-all">{t('handoff.path')} <code>.agents/skills/tokenbank-skill/SKILL.md</code></p>
  </details>;
}
