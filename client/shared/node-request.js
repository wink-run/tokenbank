// shared/node-request.js
// 主进程 / Node 侧发 HTTP 请求（不受浏览器跨域限制）。桌面版和 Docker 版共用。
'use strict';

const http = require('http');
const https = require('https');

/** @returns {Promise<{ status: number, body: string }>} 失败时 status 为 0，body 是错误信息 */
function nodeRequest(url, method, headers, body, agentOrOpts) {
  let agent = null;
  let timeoutMs = 120_000;
  if (agentOrOpts != null) {
    if (typeof agentOrOpts === 'object' && (agentOrOpts.timeoutMs != null || agentOrOpts.agent != null)) {
      agent = agentOrOpts.agent || null;
      if (agentOrOpts.timeoutMs != null) timeoutMs = agentOrOpts.timeoutMs;
    } else if (agentOrOpts instanceof http.Agent || agentOrOpts instanceof https.Agent) {
      agent = agentOrOpts;
    }
  }
  return new Promise((resolve) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const opts = {
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + (u.search || ''),
      method, headers, timeout: timeoutMs,
      ...(agent ? { agent } : {}),
    };
    const req = mod.request(opts, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
      res.on('error', (e) => resolve({ status: 0, body: e.message }));
    });
    req.on('error', (e) => resolve({ status: 0, body: e.message }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: 'Request timeout' }); });
    if (body) req.write(body);
    req.end();
  });
}

module.exports = { nodeRequest };
