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
  // 把自己的资产装到另一台设备：只收这一条，不能拿隧道当通用代理
  ['POST', /^\/v1\/devices\/self\/resources$/],
  // 在那台设备上移除它接入的外部智能体
  ['POST', /^\/v1\/devices\/self\/externals\/remove$/],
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
function waitDrain(res) {
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); res.off('drain', done); res.off('close', closed); res.off('error', failed); };
    const done = () => { cleanup(); resolve(); };
    const closed = () => failed(new Error('调用方已断开'));
    const failed = (e) => { cleanup(); reject(e); };
    const timer = setTimeout(() => failed(new Error('调用方读取超时')), 120000);
    timer.unref?.();
    res.once('drain', done); res.once('close', closed); res.once('error', failed);
    if (res.destroyed) closed();
  });
}

async function pipeTo(resp, res, transform) {
  const headers = responseHeaders(resp.headers);
  if (transform) delete headers['content-length'];
  const closed = () => { if (!res.writableEnded) resp.cancel?.(); };
  res.once?.('close', closed);
  try {
    if (!res.headersSent) res.writeHead(resp.status, headers);
    for await (const c of resp.chunks) {
      if (res.destroyed) throw new Error('调用方已断开');
      const out = transform ? transform(c) : c;
      if (out?.length && res.write(out) === false) await waitDrain(res);
    }
    if (transform?.flush) {
      const tail = transform.flush();
      if (tail?.length && res.write(tail) === false) await waitDrain(res);
    }
    res.end();
  } catch (e) {
    resp.cancel?.();
    // 已发出响应头的残缺流不能以正常结束伪装成成功。
    if (res.headersSent) res.destroy?.();
    throw e;
  } finally {
    res.off?.('close', closed);
  }
}

/** HTTP 首包与响应体分别计时；取消只终止传输，不重新派发任务。 */
function openRequest(pending, { peer, reqId, send, req, timeoutMs, label, idleTimeoutMs = 120000, maxBufferedBytes = 16 * 1024 * 1024 }) {
  const queue = [];
  let bufferedBytes = 0;
  let wake = null;
  let ended = false;
  let failure = null;
  let headed = false;
  let timer;
  const notify = () => { const w = wake; wake = null; w?.(); };
  const cancelRemote = () => { Promise.resolve().then(() => send({ type: 'cancel', req_id: reqId })).catch(() => {}); };
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); pending.delete(reqId); };
    const fail = (e) => {
      if (ended || failure) return;
      failure = e; queue.length = 0; bufferedBytes = 0;
      cleanup(); reject(e); notify(); cancelRemote();
    };
    const arm = (ms) => {
      clearTimeout(timer);
      timer = setTimeout(() => fail(Object.assign(new Error(`${label} ${headed ? '响应中断' : '没有响应'}`), { status: 504 })), ms);
      timer.unref?.();
    };
    const entry = {
      device: peer,
      head: (status, headers) => {
        if (headed || ended || failure) return;
        headed = true; arm(idleTimeoutMs);
        resolve({ status, headers,
          cancel: () => fail(Object.assign(new Error('设备请求已取消'), { status: 499 })),
          chunks: (async function* gen() {
            try {
              for (;;) {
                if (failure) throw failure;
                if (queue.length) { const c = queue.shift(); bufferedBytes -= c.length; yield c; continue; }
                if (ended) return;
                await new Promise((r) => { wake = r; });
              }
            } finally {
              if (!ended && !failure) fail(new Error('调用方停止读取设备响应'));
            }
          }()),
        });
      },
      push: (buf) => {
        if (ended || failure) return;
        if (!headed) return fail(new Error('设备响应缺少响应头'));
        bufferedBytes += buf.length;
        if (bufferedBytes > maxBufferedBytes) return fail(Object.assign(new Error('设备响应积压过多，请重试查询结果'), { status: 502 }));
        queue.push(buf); arm(idleTimeoutMs); notify();
      },
      end: () => { if (ended || failure) return; ended = true; cleanup(); notify(); if (!headed) reject(new Error('设备响应提前结束')); },
      fail,
    };
    pending.set(reqId, entry);
    arm(timeoutMs || 120000);
    const body = req.body ? Buffer.from(req.body) : Buffer.alloc(0);
    Promise.resolve().then(() => send({
      type: 'http_request', req_id: reqId, method: req.method, path: req.path, headers: req.headers || {}, body: body.toString('base64url'),
    })).catch(fail);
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
  // 同一传输包重复到达时不再次提交本地任务。
  if (serving.has(key)) return serving.get(key);
  let finished = false;
  const finish = () => { finished = true; serving.delete(key); };
  let handle;
  handle = serveLocal({ method: m.method, path: m.path, headers: m.headers, body: Buffer.from(String(m.body || ''), 'base64url') }, ctx, {
    head: (status, headers) => { reply({ type: 'http_head', status, headers }).catch(() => { finish(); handle?.cancel(); }); },
    chunk: (buf) => reply({ type: 'chunk', d: Buffer.from(buf).toString('base64url') }),
    done: () => { finish(); reply({ type: 'done' }).catch(() => {}); },
    error: (message) => { finish(); reply({ type: 'error', message }).catch(() => {}); },
  });
  if (!finished) serving.set(key, { cancel() { finish(); handle.cancel(); } });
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
  let completed = false;
  const finish = (error) => { if (completed) return; completed = true; error ? out.error(error) : out.done(); };
  const r = http.request({ host: '127.0.0.1', port: ctx.gatewayPort, method: req.method, path: req.path, headers }, (res) => {
    if (agentPost) ctx.log?.(`[mesh] 本机网关应答 HTTP ${res.statusCode}（来自 ${ctx.fromDeviceId} 的智能体任务）`);
    out.head(res.statusCode, responseHeaders(res.headers));
    let chain = Promise.resolve();
    res.on('data', (c) => {
      res.pause();
      chain = chain.then(() => out.chunk(c)).then(() => res.resume(), () => res.destroy());
    });
    res.on('end', () => { chain.then(() => finish(), (e) => finish(e.message)); });
    res.on('error', (e) => finish(e.message));
    res.on('aborted', () => finish('本机网关响应中断'));
    res.on('close', () => { if (!res.complete) finish('本机网关响应未完成'); });
  });
  r.on('error', (e) => {
    if (agentPost) ctx.log?.(`[mesh] 转给本机网关失败（来自 ${ctx.fromDeviceId}）：${e.message}`);
    finish(`本机网关不可用：${e.message}`);
  });
  r.setTimeout(ctx.idleTimeoutMs || 120000, () => r.destroy(new Error('本机网关响应超时')));
  r.end(body);
  return { cancel() { completed = true; try { r.destroy(); } catch { /* 已结束 */ } } };
}

module.exports = { readAll, pipeTo, serveLocal, openRequest, deliverResponse, serveRequest, isAllowed, inboundHeaders, responseHeaders, ALLOWED, MAX_REQUEST_BODY };
