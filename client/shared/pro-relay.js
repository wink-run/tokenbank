// Outbound-only tunnel. Dispatch to the existing handlers, never to arbitrary URLs
// or a loopback HTTP listener (which would bypass remote account checks).
'use strict';
const { Readable, Writable } = require('stream');
const WebSocket = require('ws');
const remoteAuth = require('./remote-auth');

let cloud, socket, retry, heartbeat;
const handlers = {};
const active = new Map();
const modes = () => Object.keys(handlers);
const send = (ws, data, done) => {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data), done);
  else done?.(new Error('offline'));
};

function dispatch(ws, msg, base) {
  const { id, endpoint, method, headers, ticket } = msg;
  const kind = endpoint ? 'agent' : 'mobile';
  const handler = handlers[kind];
  const path = msg.url.split('?')[0];
  const allowed = endpoint
    ? /^[\w-]{32}$/.test(endpoint) && /^\/v1\/agent\/(?:harnesses|responses(?:\/[\w.-]+(?:\/cancel)?)?|files\/[\w-]+\/[^/]+)$/.test(path)
    : path.startsWith('/api/');
  if (!handler || !allowed || active.size >= 64 || active.has(id)) return send(ws, { id, error: true });

  const req = new Readable({ autoDestroy: false, read() {} });
  req.method = method;
  req.headers = headers;
  req.url = msg.url;
  req.socket = { remoteAddress: 'relay' };
  if (cloud) req.relayAccount = remoteAuth.jwtSub(cloud.token) || 'invalid';
  if (endpoint) req.relayOrigin = base + '/relay/' + endpoint;
  if (ticket) {
    if (endpoint || !['GET', 'HEAD'].includes(method)) return send(ws, { id, error: true });
    // Only cloud-verified media/event tickets can be translated to local URL tokens.
    if (path === '/api/events' || path === '/api/bridge/events') req.url = path + '?t=' + remoteAuth.signToken();
    else if (path.startsWith('/api/fs/')) req.url = req.url.replace(/^\/api\/fs\/[^/]+\//, '/api/fs/' + remoteAuth.signToken() + '/');
    else return send(ws, { id, error: true });
  }
  req.push(Buffer.from(msg.body, 'base64'));
  req.push(null);
  const out = {};
  // Keep slow mobile downloads from filling the shared tunnel queue.
  let outstanding = 0;
  let resume;
  function ack() {
    outstanding = Math.max(0, outstanding - 8);
    const next = resume;
    resume = null;
    next?.();
  }
  const res = new Writable({
    write(chunk, enc, done) {
      let offset = 0;
      const more = (err) => {
        if (err || offset >= chunk.length || res.destroyed) return done(err);
        if (outstanding >= 32) { resume = more; return; }
        outstanding++;
        const data = chunk.subarray(offset, offset + 65536).toString('base64');
        offset += 65536;
        send(ws, { id, data }, more);
      };
      more();
    },
    final(done) { send(ws, { id, end: true }, done); },
  });
  res.setHeader = (k, v) => { out[k.toLowerCase()] = v; };
  res.getHeader = k => out[k.toLowerCase()];
  res.removeHeader = k => { delete out[k.toLowerCase()]; };
  res.writeHead = (status, values) => {
    res.headersSent = true;
    send(ws, { id, status, headers: { ...out, ...values } });
    return res;
  };
  active.set(id, { kind, res, ack });
  res.on('error', () => {});
  res.once('close', () => {
    if (active.get(id)?.res === res) active.delete(id);
    if (!res.writableFinished) send(ws, { id, error: true });
    req.destroy();
    resume?.();
  });
  Promise.resolve().then(() => handler(req, res)).catch(() => res.destroy());
}

function disconnect() {
  clearInterval(heartbeat);
  clearTimeout(retry);
  const old = socket;
  socket = null;
  old?.terminate();
  for (const { res } of active.values()) res.destroy();
  active.clear();
}

function connect() {
  if (socket || !cloud?.token || !cloud.deviceId || !modes().length) return;
  const base = String(cloud.serverUrl).replace(/\/+$/, '');
  let url;
  try { url = new URL(base + '/ws/pro'); } catch { return; }
  if (url.protocol === 'https:') url.protocol = 'wss:';
  else if (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)) url.protocol = 'ws:';
  else return;
  url.searchParams.set('device', cloud.deviceId);
  const ws = socket = new WebSocket(url, {
    headers: { Authorization: 'Bearer ' + cloud.token }, handshakeTimeout: 10000,
    maxPayload: 16 * 1024 * 1024, perMessageDeflate: false,
  });
  let last = Date.now();
  ws.on('open', () => {
    if (socket !== ws) return;
    send(ws, { modes: modes() });
    heartbeat = setInterval(() => {
      if (Date.now() - last > 60000) ws.terminate();
      else send(ws, { modes: modes() });
    }, 20000);
    heartbeat.unref();
  });
  ws.on('message', raw => {
    if (socket !== ws) return;
    try {
      const msg = JSON.parse(raw);
      if (msg.pong) last = Date.now();
      else if (msg.ack) active.get(msg.ack)?.ack();
      else if (msg.cancel) active.get(msg.cancel)?.res.destroy();
      else dispatch(ws, msg, base);
    } catch { ws.terminate(); }
  });
  ws.on('error', () => ws.terminate());
  ws.on('close', (code) => {
    if (socket !== ws) return;
    disconnect();
    retry = setTimeout(connect, (code === 4403 ? 30000 : 3000) + Math.random() * 2000);
    retry.unref();
  });
}

function setCloud(ctx) {
  if (cloud?.deviceId === ctx?.deviceId && cloud?.serverUrl === ctx?.serverUrl && cloud?.token === ctx?.token) return;
  disconnect();
  cloud = ctx;
  connect();
}

function register(kind, handler) {
  if (handler) handlers[kind] = handler;
  else {
    delete handlers[kind];
    for (const entry of active.values()) if (entry.kind === kind) entry.res.destroy();
  }
  if (!modes().length) disconnect();
  else if (socket) send(socket, { modes: modes() });
  else connect();
}

module.exports = { register, setCloud, dispatch };
