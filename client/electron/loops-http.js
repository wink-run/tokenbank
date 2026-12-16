'use strict';
// 每条例程独立事件密钥，只能触发这一条例程，不能管理例程或调用其他智能体。
async function handle(req, res, { cleanPath, service } = {}) {
  const match = /^\/v1\/loops\/(loop_[a-zA-Z0-9-]+)\/events$/.exec(cleanPath || '');
  if (!match) return false;
  const reply = (code, value) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
  if (req.method !== 'POST') { req.resume(); reply(405, { error: 'POST required' }); return true; }
  const token = /^Bearer (\S+)$/.exec(String(req.headers.authorization || ''))?.[1];
  if (!token) { req.resume(); reply(401, { error: '事件需要 Bearer 密钥' }); return true; }
  try {
    const raw = await new Promise((resolve, reject) => {
      let size = 0, chunks = [], done = false;
      const timer = setTimeout(() => { done = true; reject(Object.assign(new Error('事件接收超时'), { status: 408 })); }, 10000);
      req.on('data', chunk => {
        if (done) return;
        size += chunk.length;
        if (size > 20000) { done = true; clearTimeout(timer); reject(Object.assign(new Error('事件内容过长'), { status: 413 })); return; }
        chunks.push(chunk);
      });
      req.on('end', () => { clearTimeout(timer); if (!done) { done = true; resolve(Buffer.concat(chunks).toString('utf8')); } });
      req.on('error', error => { clearTimeout(timer); if (!done) { done = true; reject(error); } });
      req.on('aborted', () => { clearTimeout(timer); if (!done) { done = true; reject(new Error('事件连接中断')); } });
    });
    let body;
    try { body = JSON.parse(raw); } catch { throw Object.assign(new Error('事件需要 JSON 内容'), { status: 400 }); }
    const run = await (service || require('./loops').getService()).event(match[1], token, body);
    reply(202, { id: run.id, task_id: run.task_id, status: run.status });
  } catch (e) { if (!res.headersSent && !res.destroyed) reply(e.status || 400, { error: e.message }); }
  return true;
}
module.exports = { handle };
