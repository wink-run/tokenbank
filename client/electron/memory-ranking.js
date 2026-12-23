'use strict';
function terms(value) {
  const set = new Set();
  for (const [word] of value.toLowerCase().matchAll(/[\p{Script=Han}]+|[a-z0-9_-]{2,}/gu)) {
    if (/^[a-z0-9_-]/.test(word)) set.add(word);
    else for (let i = 1; i < word.length; i++) set.add(word.slice(i - 1, i + 1));
  }
  if (/写作|文章|文风|小标题|撰写/.test(value)) set.add('写作');
  for (const word of ['以后','今后','默认','我的','平时','习惯','喜欢','偏好','尽量','请帮','帮我','不要']) set.delete(word);
  return set;
}

// Only collapse unqualified preferences. Keep exceptions and project-specific rules.
function preferenceTopic(content) {
  const text = content.replace(/^(?:以后|今后|默认|请|始终|一律|都|[，, ])+/, '');
  if (
    /^(?:回复|回答)?(?:用|使用|以)?(?:简体中文|繁体中文|中文|英文|英语)(?:回复|回答|交流|沟通)?[。！!]?$/.test(
      text,
    )
  )
    return 'language';
  if (/^(?:写文章时?|文章)?(?:尽量)?(?:少用|多用|减少|不用|不要用|增加)小标题[。！!]?$/.test(text))
    return 'headings';
}

// Rank only after the user submits a task.
function rankMemories(rows, text, skip = []) {
  const query = terms(String(text || '').slice(0, 3000));
  const asksForMemory =
    /记忆|记得什么|记住了什么|我的偏好|\b(?:memories|memory|what do you remember)\b/i.test(text);
  let left = 1200;
  const latest = new Set();
  // A newer, relevant writing profile can include a replacement for an
  // older standalone rule. Never discard the rest of a compound profile.
  const headingProfiles = new Set();
  return rows
    .filter((row) => {
      if (skip.includes(row.id)) return false;
      const topic = preferenceTopic(row.content);
      if (!topic) {
        if (query.has('写作') && /(?:少用|多用|减少|不用|不要用|增加)小标题/.test(row.content)) {
          headingProfiles.add(JSON.stringify([row.scope, row.target]));
        }
        return true;
      }
      if (topic === 'headings' && headingProfiles.has(JSON.stringify([row.scope, row.target]))) return false;
      const key = JSON.stringify([row.scope, row.target, topic]);
      if (latest.has(key)) return false;
      latest.add(key);
      return true;
    })
    .map((row) => {
      let score = row.pinned * 1000;
      for (const t of terms(row.content)) if (query.has(t)) score++;
      return { ...row, score };
    })
    .filter((r) => r.score || asksForMemory)
    .sort((a, b) => b.score - a.score)
    .filter((r) => {
      if (r.content.length > left) return false;
      left -= r.content.length;
      return true;
    })
    .slice(0, 8);
}

// Parse only user-authored messages, never the agent's "I remembered" response.
function memoryIntent(text) {
  const input = typeof text === 'string' ? text.trim() : '';
  const explicit = /^(?:请)?(?:帮我)?(?:记住|牢记|remember\b)[，,：:\s]*/i;
  const requested = explicit.test(input);
  if (!requested && !/^(?:以后|今后).+/s.test(input)) return null;
  const content = input.replace(explicit, '').trim();
  return content && content.length <= 500 ? { content, requested } : null;
}

module.exports = { rankMemories, memoryIntent };
