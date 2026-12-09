// client/electron/mesh/tunnel.js
// 设备之间转一次 HTTP 请求：发起端把请求原样发过去；接收端校验路径白名单、换掉鉴权头，
// 转给自己本机的网关 127.0.0.1:<端口>。这样调用另一台设备，就等于调用那台设备自己的 :11430，接口完全一样。
// 消息怎么走（直连、经中继）由 node.js 管，这里只管 HTTP 这一层。
'use strict';

const http = require('http');

const MAX_REQUEST_BODY = 32 * 1024 * 1024;

// 对端只接受这些路径。别的一律 403，不能把隧道当通用代理用。
const ALLOWED = [
  ['GET', /^\/v1\/models$/],
  ['POST', /^\/v1\/chat\/completions$/],
  ['POST', /^\/v1\/messages$/],
  ['GET', /^\/v1\/agent\/harnesses$/],
  ['POST', /^\/v1\/agent\/responses$/],
  ['GET', /^\/v1\/agent\/responses\/[^/]+$/],
  ['POST', /^\/v1\/agent\/responses\/[^/]+\/cancel$/],
  ['PUT', /^\/v1\/devices\/self\/name$/],
  // 个人设备之间传文件：凭登记的凭证拉（mesh/files.js）
  ['GET', /^\/v1\/mesh\/files\/[A-Za-z0-9_-]{8,64}$/],
];

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer']);

function isAllowed(method, rawPath) {
  const p = String(rawPath || '').split('?')[0];
  if (p.includes('..') || p.includes('//')) return false;
  return ALLOWED.some(([m, re]) => m === String(method).toUpperCase() && re.test(p));
}

/** 接收端转给本机网关时用的请求头：外来的鉴权和 x-tb-mesh-*、x-tb-hire* 一律去掉，换成本机设备网络 Key */
function inboundHeaders(headers, { meshKey, fromDeviceId, hireKey }) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const key = k.toLowerCase();
    if (HOP_BY_HOP.has(key) || key === 'host' || key === 'content-length') continue;
    if (key === 'authorization' || key === 'x-api-key' || key.startsWith('x-tb-mesh-') || key.startsWith('x-tb-hire')) continue;
    out[key] = v;
  }
  out.authorization = `Bearer ${meshKey}`;
  out['x-tb-mesh-from'] = String(fromDeviceId);
  out['x-tb-mesh-hop'] = '1';
  // 雇来的：带上本机给这张票发的凭证（只在本进程里，对端看不到也伪造不了），网关据此按雇佣的规矩办
  if (hireKey) out['x-tb-hire'] = String(hireKey);
  return out;
}

function responseHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (HOP_BY_HOP.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

// ── 发起端 ───────────────────────────────────────────────────────────────────
// 响应的形状：{ status, headers, chunks }，chunks 是逐块到达的 Buffer（异步迭代器）

async function readAll(resp) {
  const parts = [];
  for await (const c of resp.chunks) parts.push(c);
  return Buffer.concat(parts);
}

/** 原样（或经 transform 逐块改写）写回给本机调用方 */
async function pipeTo(resp, res, transform) {
  const headers = responseHeaders(resp.headers);
  if (transform) delete headers['content-length'];
  if (!res.headersSent) res.writeHead(resp.status, headers);
  try {
    for await (const c of resp.chunks) {
      const out = transform ? transform(c) : c;
      if (out && out.length) res.write(out);
    }
    if (transform && transform.flush) {
      const tail = transform.flush();
      if (tail && tail.length) res.write(tail);
    }
  } finally {
    res.end();
  }
}

/**
 * 经设备通道发一次 HTTP 请求，等对端回 http_head，响应体逐块到达。
 * 本人设备之间（node.proxy）和雇佣（hire.proxy）用的是同一套：区别只在消息怎么封装、发给谁。
 * @param {Map} pending req_id → 等响应的条目（收到响应消息时交给 deliverResponse）
 * @param {{ peer: string, reqId: string, send: (obj) => Promise, req: { method, path, headers, body }, timeoutMs: number, label: string }} p
 * @returns {Promise<{ status, headers, chunks: AsyncIterable<Buffer> }>}
 */
function openRequest(pending, { peer, reqId, send, req, timeoutMs, label }) {
  const queue = [];
  let wake = null;
  let ended = false;
  let failure = null;
  const notify = () => { const w = wake; wake = null; w?.(); };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(reqId); reject(Object.assign(new Error(`${label} 没有响应`), { status: 504 })); }, timeoutMs);
    timer.unref?.();
    const entry = {
      device: peer,
      head: (status, headers) => {
        clearTimeout(timer);
        resolve({
          status, headers,
          chunks: (async function* gen() {
            for (;;) {
              if (queue.length) { yield queue.shift(); continue; }
              if (failure) throw failure;
              if (ended) return;
              await new Promise((r) => { wake = r; });
            }
          }()),
        });
      },
      push: (buf) => { queue.push(buf); notify(); },
      end: () => { ended = true; pending.delete(reqId); notify(); },
      fail: (e) => { failure = e; pending.delete(reqId); clearTimeout(timer); reject(e); notify(); },
    };
    pending.set(reqId, entry);
    const body = req.body ? Buffer.from(req.body) : Buffer.alloc(0);
    Promise.resolve(send({
      type: 'http_request', req_id: reqId, method: req.method, path: req.path, headers: req.headers || {}, body: body.toString('base64url'),
    })).catch((e) => entry.fail(e));
  });
}

/**
 * 对端回来的响应消息（http_head / chunk / done / error）交给等着的请求。
 * @returns {boolean} 是响应消息
 */
function deliverResponse(pending, peer, m) {
  if (!['http_head', 'chunk', 'done', 'error'].includes(m?.type)) return false;
  const p = pending.get(m.req_id);
  if (!p || p.device !== peer) return true;
  if (m.type === 'http_head') p.head(m.status, m.headers || {});
  else if (m.type === 'chunk') p.push(Buffer.from(String(m.d || ''), 'base64url'));
  else if (m.type === 'done') p.end();
  else p.fail(Object.assign(new Error(m.message || '对端出错'), { status: 502 }));
  return true;
}

/**
 * 接收端：对端的一次请求交给本机网关，响应按同样的消息逐块发回去。
 * @param {Map} serving `${peer}:${req_id}` → 正在处理的请求（对端取消时用）
 * @param {{ peer, m, send: (obj) => Promise, ctx: object }} p ctx 见 serveLocal
 */
function serveRequest(serving, { peer, m, send, ctx }) {
  const key = `${peer}:${m.req_id}`;
  const reply = (obj) => send({ ...obj, req_id: m.req_id });
  const handle = serveLocal({ method: m.method, path: m.path, headers: m.headers, body: Buffer.from(String(m.body || ''), 'base64url') }, ctx, {
    head: (status, headers) => { reply({ type: 'http_head', status, headers }).catch(() => handle.cancel()); },
    chunk: (buf) => reply({ type: 'chunk', d: Buffer.from(buf).toString('base64url') }),
    done: () => { serving.delete(key); reply({ type: 'done' }).catch(() => {}); },
    error: (message) => { serving.delete(key); reply({ type: 'error', message }).catch(() => {}); },
  });
  serving.set(key, handle);
  return handle;
}

// ── 接收端 ───────────────────────────────────────────────────────────────────

/**
 * 把对端的一次请求转给本机网关，响应逐块回调。
 * @param {{ method, path, headers, body: Buffer }} req
 * @param {{ gatewayPort, meshKey, fromDeviceId, log? }} ctx
 * @param {{ head(status, headers), chunk(buf): Promise|void, done(), error(message) }} out
 * @returns {{ cancel(): void }}
 */
function serveLocal(req, ctx, out) {
  if (!isAllowed(req.method, req.path)) {
    ctx.log?.(`[mesh] 拒绝 ${req.method} ${req.path}（不在白名单）`);
    out.head(403, { 'content-type': 'application/json' });
    out.chunk(Buffer.from(JSON.stringify({ error: { message: 'path not allowed over device mesh', type: 'forbidden' } })));
    out.done();
    return { cancel() {} };
  }
  const body = req.body || Buffer.alloc(0);
  const method = String(req.method || 'GET').toUpperCase();
  const pathOnly = String(req.path || '').split('?')[0];
  // 对方派来一个智能体任务：记下谁来的、本机网关回了什么。每秒来查进度不打
  const agentPost = method === 'POST' && pathOnly === '/v1/agent/responses';
  if (agentPost) ctx.log?.(`[mesh] 收到来自 ${ctx.fromDeviceId} 的智能体任务（${body.length} 字节）`);
  if (body.length > MAX_REQUEST_BODY) {
    if (agentPost) ctx.log?.(`[mesh] 拒了来自 ${ctx.fromDeviceId} 的智能体任务：正文太大（${body.length} 字节）`);
    out.head(413, { 'content-type': 'application/json' });
    out.chunk(Buffer.from(JSON.stringify({ error: { message: 'request body too large' } })));
    out.done();
    return { cancel() {} };
  }
  const headers = inboundHeaders(req.headers, ctx);
  headers['content-length'] = String(body.length);
  const r = http.request({ host: '127.0.0.1', port: ctx.gatewayPort, method: req.method, path: req.path, headers }, (res) => {
    if (agentPost) ctx.log?.(`[mesh] 本机网关应答 HTTP ${res.statusCode}（来自 ${ctx.fromDeviceId} 的智能体任务）`);
    out.head(res.statusCode, responseHeaders(res.headers));
    let chain = Promise.resolve();
    res.on('data', (c) => {
      res.pause();
      chain = chain.then(() => out.chunk(c)).then(() => res.resume(), () => res.destroy());
    });
    res.on('end', () => { chain.then(() => out.done(), () => {}); });
    res.on('error', (e) => { chain.then(() => out.error(e.message), () => {}); });
  });
  r.on('error', (e) => {
    if (agentPost) ctx.log?.(`[mesh] 转给本机网关失败（来自 ${ctx.fromDeviceId}）：${e.message}`);
    out.error(`本机网关不可用：${e.message}`);
  });
  r.end(body);
  return { cancel() { try { r.destroy(); } catch { /* 已结束 */ } } };
}

module.exports = { readAll, pipeTo, serveLocal, openRequest, deliverResponse, serveRequest, isAllowed, inboundHeaders, responseHeaders, ALLOWED, MAX_REQUEST_BODY };
