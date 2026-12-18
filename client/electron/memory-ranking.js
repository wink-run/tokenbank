'use strict';
function terms(value) {
  const set = new Set();
  for (const [word] of value.toLowerCase().matchAll(/[\p{Script=Han}]+|[a-z0-9_-]{2,}/gu)) {
    if (/^[a-z0-9_-]/.test(word)) set.add(word);
    else for (let i = 1; i < word.length; i++) set.add(word.slice(i - 1, i + 1));
  }
  return set;
}

// Rank only after the user submits a task.
function rankMemories(rows, text, skip = []) {
  const query = terms(String(text || '').slice(0, 3000));
  const asksForMemory =
    /记忆|记得什么|记住了什么|我的偏好|\b(?:memories|memory|what do you remember)\b/i.test(text);
  let left = 1200;
  return rows
    .filter((row) => !skip.includes(row.id))
    .map((row) => {
      let score = row.pinned * 1000;
      for (const t of terms(row.content)) if (query.has(t)) score++;
      return { ...row, score };
    })
    .filter((r) => r.score || r.scope !== 'project' || !text || asksForMemory)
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
  const explicit = /^(?:请)?(?:帮我)?(?:记住|remember\b)[，,：:\s]*/i;
  const requested = explicit.test(input);
  if (!requested && !/^(?:以后|今后).+/s.test(input)) return null;
  const content = input.replace(explicit, '').trim();
  return content && content.length <= 500 ? { content, requested } : null;
}

module.exports = { rankMemories, memoryIntent };
