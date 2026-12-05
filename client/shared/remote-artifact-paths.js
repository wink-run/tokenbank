/**
 * 雇佣远程智能体时，正文里的出租方绝对路径换成中转地址。
 * 没有对应成品的路径只留文件名，避免把对方磁盘路径展示出来。
 */

const LOCAL_PATH_RE = /(?:~\/|\/(?:Users|home|tmp|var|opt|private|Volumes)|(?<![A-Za-z])[A-Za-z]:[\\/])[^\s`'"<>|]+/g;

function artifactUrlOk(url) {
  const s = String(url || '');
  return /^https?:\/\/\S+\/media\/agent\/[A-Za-z0-9_-]+\/[^/?#\s]+$/i.test(s)
    || /^\/media\/agent\/[A-Za-z0-9_-]+\/[^/?#\s]+$/.test(s);
}

function pathBasename(full) {
  const parts = String(full || '').split(/[/\\]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : full;
}

const PATH_EDGE = '[\\p{L}\\p{N}._/\\\\-]';

/**
 * 一次换完。文件名必须唯一，并且是一整段路径的最后一段。
 * 同名两个文件、或只是更长文件名的前缀，都不换。
 */
function swapRemoteArtifactPaths(text, artifacts) {
  const byName = new Map();
  for (const file of artifacts || []) {
    const url = String(file && file.url || '');
    const name = String(file && file.name || '');
    if (!artifactUrlOk(url) || !name) continue;
    if (byName.has(name) && byName.get(name) !== url) byName.set(name, null);
    else if (!byName.has(name)) byName.set(name, url);
  }
  const names = [...byName.keys()].filter((name) => byName.get(name)).sort((a, b) => b.length - a.length);
  if (!names.length) return String(text || '');
  const nameAlt = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  // 目录名只含路径字符。前面的中文标点不能被卷进路径。
  const seg = '[\\p{L}\\p{N}._-]+';
  const prefix = '(?:~/|/(?:Users|home|tmp|var|opt|private|Volumes)/|(?<![A-Za-z])[A-Za-z]:[\\\\/])';
  const re = new RegExp(
    `(?<!${PATH_EDGE})(?:${prefix}(?:${seg}[/\\\\])*|(?:${seg}[/\\\\])+)?(?:${nameAlt})(?!${PATH_EDGE})`,
    'gu',
  );
  return String(text || '').replace(re, (hit) => {
    const norm = hit.replace(/\\/g, '/');
    if (norm.includes('://') || norm.includes('/media/agent/')) return hit;
    const base = norm.split('/').pop();
    return byName.get(base) || hit;
  });
}

export function presentRemoteAgentText(text, artifacts) {
  const swapped = swapRemoteArtifactPaths(text, artifacts);
  return swapped.replace(LOCAL_PATH_RE, (full) => pathBasename(full));
}

export function presentRemoteAgentSteps(steps, artifacts) {
  if (!Array.isArray(steps)) return steps;
  return steps.map((step) => {
    if (!step || typeof step.content !== 'string' || !step.content) return step;
    const content = presentRemoteAgentText(step.content, artifacts);
    if (content === step.content) return step;
    return { ...step, content };
  });
}

export function presentRemoteAgentResult(result, artifacts) {
  if (!result || typeof result !== 'object') return result;
  const arts = artifacts || result.artifacts;
  let next = result;
  for (const key of ['summary', 'output']) {
    if (typeof next[key] !== 'string' || !next[key]) continue;
    const value = presentRemoteAgentText(next[key], arts);
    if (value === next[key]) continue;
    if (next === result) next = { ...result };
    next[key] = value;
  }
  return next;
}
