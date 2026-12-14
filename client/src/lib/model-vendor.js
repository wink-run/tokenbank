// 模型按厂商分组、去掉厂商前缀。日期和档位不再另算版本，只进同一条降级链。
const MODEL_VENDORS = [
  ['DeepSeek', /^deepseek/i, /^deepseek[-_]?/i],
  ['豆包', /^(doubao|seed|ark|skylark)/i, /^doubao[-_]?/i],
  ['GLM', /^(glm|chatglm|cogview|cogvideo|charglm|codegeex)/i, /^glm[-_]?/i],
  ['OpenAI', /^(gpt|o\d|chatgpt|codex|dall-e|text-embedding|whisper|tts)/i, /^gpt[-_]?/i],
  ['Claude', /^claude/i, /^claude[-_]?/i],
  ['Gemini', /^(gemini|gemma|imagen)/i, /^gemini[-_]?/i],
  ['通义', /^(qwen|qwq|qvq|tongyi|wan)/i, /^qwen[-_]?/i],
  ['Kimi', /^(kimi|moonshot)/i, /^(kimi|moonshot)[-_]?/i],
  ['MiniMax', /^(minimax|abab|hailuo)/i, /^minimax[-_]?/i],
  ['Grok', /^grok/i, /^grok[-_]?/i],
  ['Llama', /^(llama|meta-llama)/i, null],
  ['Mistral', /^(mistral|mixtral|codestral|devstral|magistral)/i, null],
];

/** 模型归哪个厂商：org/model 写法按 org，其余按名字开头 */
export function modelVendor(name) {
  const raw = String(name || '').trim();
  const [org, rest] = raw.includes('/') ? raw.split('/', 2) : ['', raw];
  for (const [label, re] of MODEL_VENDORS) if (re.test(rest)) return label;
  if (org) return org.charAt(0).toUpperCase() + org.slice(1);
  return '其它';
}

/** 卡片上显示的短名：去掉 org/ 和厂商前缀（deepseek-v4-flash → v4-flash） */
export function modelShortName(name) {
  const raw = String(name || '').trim();
  const rest = raw.includes('/') ? raw.split('/').slice(1).join('/') : raw;
  for (const [, re, strip] of MODEL_VENDORS) {
    if (re.test(rest) && strip) {
      const short = rest.replace(strip, '');
      return short || rest;
    }
  }
  return rest;
}

