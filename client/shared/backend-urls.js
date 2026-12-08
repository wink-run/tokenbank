// client/shared/backend-urls.js
// 自建后端从外面能用哪些地址打开管理口：随心跳报给云端，手机 App 登录账号后据此列出能连的设备。
//  1. 环境变量 TOKENBANK_PUBLIC_URL（逗号分隔），放最前
//  2. 别的设备实际用来打开这里的地址（请求的 Host），最近 5 个，存盘
//  3. 本机网卡的局域网 IPv4 + 管理口（只在对外监听、且不在容器里时；容器里的网卡地址手机连不到）
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const FILE = path.join(process.env.LLM_AGENT_CONFIG_DIR || path.join(os.homedir(), '.llm-agent'), 'backend-urls.json');
const MAX_SEEN = 5;

let seen = null;

function loadSeen() {
  if (seen) return seen;
  try { seen = JSON.parse(fs.readFileSync(FILE, 'utf8')).seen || []; } catch { seen = []; }
  if (!Array.isArray(seen)) seen = [];
  return seen;
}

function isLocalHostname(h) {
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || h.endsWith('.localhost');
}

/** 记下别的设备用来打开这里的地址。本机地址不记 */
function note(req) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (!host || host.length > 120 || !/^[A-Za-z0-9.\-:[\]]+$/.test(host)) return;
  const hostname = host.replace(/:\d+$/, '');
  if (isLocalHostname(hostname)) return;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ? 'https' : 'http';
  const url = `${proto}://${host}`;
  const list = loadSeen();
  if (list[0] === url) return;
  seen = [url, ...list.filter((u) => u !== url)].slice(0, MAX_SEEN);
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify({ seen }, null, 2));
  } catch { /* 下次再记 */ }
}

function lanAddrs(port) {
  const out = [];
  for (const list of Object.values(os.networkInterfaces() || {})) {
    for (const a of list || []) {
      if (a.internal || a.family !== 'IPv4' && a.family !== 4) continue;
      if (/^169\.254\./.test(a.address)) continue;
      out.push(`http://${a.address}:${port}`);
    }
  }
  return out;
}

/** 报给云端的地址，按好用程度排 */
function list({ port, bindHost } = {}) {
  const out = [];
  const add = (u) => { const s = String(u || '').trim().replace(/\/+$/, ''); if (/^https?:\/\//.test(s) && !out.includes(s)) out.push(s); };
  String(process.env.TOKENBANK_PUBLIC_URL || '').split(',').forEach(add);
  loadSeen().forEach(add);
  const open = !['127.0.0.1', '::1', 'localhost'].includes(String(bindHost || ''));
  if (open && port && !fs.existsSync('/.dockerenv')) lanAddrs(port).forEach(add);
  return out.slice(0, 8);
}

module.exports = { note, list, _internal: { reset: () => { seen = null; }, FILE } };
