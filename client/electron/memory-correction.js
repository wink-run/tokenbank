'use strict';

// Only change a single unambiguous phrase in the preceding user preference.
// Never treat the agent's response, tool output, or a one-off request as an edit.
function editIntent(prompt) {
  const s = String(prompt || '').trim().replace(/[。！!]$/, '');
  if (s.length > 120 || /这次|本次|暂时|仅此|这篇|本篇|这回|不要记住|不要保存|别保存|别记住|[?？\n]|密码|密钥|验证码|身份证|token|secret|password|api[_ -]?key|sk-|tbk_|bearer|PRIVATE KEY|[<>`]/i.test(s)) return null;
  const heading = s.match(/^(?:以后|今后|默认)?(?:请|要|改为|改成)?(?:尽量)?(多用|少用|减少|增加|不用|不要用)小标题$/);
  if (heading) return { pattern: /(?<!不|不要|别)(?:尽量)?(?:多用|少用|减少|增加|不用|不要用)小标题/g, value: heading[1] + '小标题' };
  const length = s.match(/^(?:以后|今后|默认)?(?:字数|篇幅)(?:改为|改成|调整为|控制在)(\d{2,5})字(?:左右)?$/);
  if (length) return { pattern: /\d+(?=字)/g, value: length[1] };
  const replace = s.match(/^(?:请)?把[“「]?(.{2,40}?)[”」]?(?:改成|改为|换成)[“「]?(.{1,50}?)[”」]?$/);
  if (replace) return { pattern: replace[1], value: replace[2] };
  return null;
}

function revise(rows, edit, origin) {
  if (!edit || !origin) return null;
  const matches = [];
  for (const row of rows) {
    const parts = row.content.split(edit.pattern);
    if (parts.length > 2) return null;
    if (parts.length === 2) matches.push({ ...row, before: row.content, content: parts.join(edit.value), origin });
  }
  return matches.length === 1 ? matches[0] : null;
}

module.exports = { editIntent, revise };
