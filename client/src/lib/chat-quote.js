// 对话引用：点「引用」把一段回复带进下一句话。
// 存在消息上的是一小段原文（显示用），发给智能体的是「引用块 + 这句话」。

const MAX = 300;

/** 被引用的内容压成一小段：去掉 Markdown 记号和多余空白，太长截断 */
export function quoteSnippet(raw) {
  const text = String(raw || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > MAX ? `${text.slice(0, MAX)}…` : text;
}

/** 发给智能体的写法：Markdown 引用块在前，这句话在后 */
export function withQuote(text, quote) {
  const q = String(quote || '').trim();
  if (!q) return String(text || '');
  return `> ${q.replace(/\n/g, '\n> ')}\n\n${String(text || '')}`;
}
