// 模拟器截图用的本地接口。只听 127.0.0.1，正式包不会连它。
// 改页：curl -s 'http://127.0.0.1:11431/__shot?set=chat'
// macOS 上 0.0.0.0 已占用时，再绑 127.0.0.1 不会报 EADDRINUSE，回环流量会改走后绑的进程。
// Token Bank 正在听 11430/11431 时必须让开，否则 Codex 等客户端打到 mock，流会被提前关掉。
import http from 'node:http';
import net from 'node:net';

const USER = {
  email: 'ning@example.com',
  nickname: '阿宁',
  credits_balance: 1280,
  referral_code: 'NING8',
};

const AGENTS = [
  {
    id: 'pro:writer',
    name: '写稿助手',
    description: '纪要已经收成三段',
    type: 'assistant',
    installed: true,
  },
  {
    id: 'pro:code',
    name: '代码助手',
    description: '在主人的电脑上执行',
    type: 'assistant',
    installed: true,
  },
];

const ROUTES = [
  { id: 'main', name: '智能体路由', rules: ['按你的规则，派给合适的智能体'] },
];

const PUBLIC = [
  {
    id: 'pub-poster',
    assistant_id: 'pub-poster',
    name: '海报设计',
    display_name: '海报设计',
    owner_nickname: '海宁',
    description: '做完把图送回来',
    visibility: 'public',
    online: true,
    call_count: 36,
    runtime: '设计',
  },
];

const DEVICES = [
  {
    device_id: 'dev-macbook', name: 'macbook', label: 'macbook', self: true, online: true,
    platform: 'macOS', version: '0.7.4', ip: '192.168.1.20',
  },
  {
    device_id: 'dev-mini', name: 'macmini', label: 'macmini', self: false, online: true,
    connection: 'direct', addr_kind: 'lan', rtt_ms: 7,
    platform: 'macOS', version: '0.7.4', ip: '192.168.1.21',
  },
  {
    device_id: 'dev-server', name: '服务器', label: '服务器', self: false, online: false,
    last_seen_sec_ago: 7200, platform: 'Linux', version: '0.7.4',
  },
];

const TX = [
  { id: 't1', type: 'contribute', delta: 8, balance: 1280, created_at: '2026-12-14T01:20:00Z', note: '写稿助手被使用' },
  { id: 't2', type: 'contribute', delta: 8, balance: 1272, created_at: '2026-12-14T00:05:00Z', note: '写稿助手被使用' },
  { id: 't3', type: 'contribute', delta: 12, balance: 1264, created_at: '2026-12-13T09:40:00Z', note: '代码助手被使用' },
  { id: 't4', type: 'consume', delta: -6, balance: 1252, created_at: '2026-12-13T08:12:00Z', note: '海报设计' },
  { id: 't5', type: 'contribute', delta: 8, balance: 1258, created_at: '2026-12-12T11:30:00Z', note: '写稿助手被使用' },
];

let shot = { shot: 'agents', n: 0 };

function bridge(channel) {
  if (channel === 'agent:list') return { success: true, agents: AGENTS };
  if (channel === 'agent:routesList') return { success: true, routes: ROUTES };
  return { success: true };
}

function bodyFor(url, method, raw) {
  const path = url.pathname;
  if (path === '/__shot') {
    const next = url.searchParams.get('set');
    if (next) shot = { shot: next, n: shot.n + 1 };
    return shot;
  }
  // 新接口：网关状态走这里。其它 channel 回 404，客户端会改走原来的 REST。
  if (path === '/api/rpc') {
    let channel = '';
    try { channel = JSON.parse(raw || '{}').channel || ''; } catch { channel = ''; }
    if (channel === 'gateway:status') return { ok: true, result: { running: true, port: 11430 } };
    return { __status: 404, error: 'unknown channel' };
  }
  if (path === '/api/gateway/status') return { running: true, port: 11430 };
  if (path === '/api/bridge/ping') return { ok: true };
  if (path === '/api/bridge/invoke') {
    let channel = '';
    try { channel = JSON.parse(raw || '{}').channel || ''; } catch { channel = ''; }
    return { ok: true, result: bridge(channel) };
  }
  if (path === '/user/profile') return USER;
  if (path === '/api/agents' || path === '/public/agents') return { agents: PUBLIC };
  if (path === '/user/devices') {
    return { devices: DEVICES.map((d) => ({ id: d.device_id, name: d.name, online: d.online, platform: d.platform, version: d.version, admin_urls: ['http://127.0.0.1:11431'] })) };
  }
  if (path === '/mesh/address-book') {
    return { devices: DEVICES.map((d) => ({ device_id: d.device_id, name: d.name })) };
  }
  if (path === '/v1/devices') {
    return {
      enabled: true,
      ready: true,
      address_book_ready: true,
      address_book: DEVICES.map((d) => d.device_id),
      data: DEVICES,
    };
  }
  if (path === '/user/transactions') return { transactions: TX };
  if (path === '/user/checkin/status') return { checked_in_today: true, credits_today: 1, reward: 1 };
  if (path === '/user/spin/status') return { spins_left: 0, spins_used: 1 };
  if (path === '/user/circles' || path.endsWith('/circles')) return { circles: [] };
  if (path === '/api/local-config') return { cloud_config: { url: 'http://127.0.0.1:11431' } };
  if (method === 'GET' && path === '/api/config') return {};
  return { ok: true };
}

// 回环上已经有进程在应答（常见是 Token Bank 听在 0.0.0.0）就不要再绑。
function loopbackBusy(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port, timeout: 400 }, () => {
      socket.destroy();
      resolve(true);
    });
    const free = () => resolve(false);
    socket.on('error', free);
    socket.on('timeout', () => { socket.destroy(); free(); });
  });
}

function listen(port) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Private-Network': 'true',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    if (url.pathname === '/api/bridge/events') {
      res.writeHead(200, { ...cors, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const timer = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => clearInterval(timer));
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const payload = bodyFor(url, req.method || 'GET', Buffer.concat(chunks).toString('utf8'));
      const status = payload && payload.__status ? payload.__status : 200;
      res.writeHead(status, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  // 只绑回环。调用方先确认端口空闲；这里再挡一次 EADDRINUSE。
  server.on('error', (err) => {
    console.log(`skip ${port}: ${err.code || err.message}`);
  });
  server.listen(port, '127.0.0.1');
  return server;
}

for (const port of [11431, 11430]) {
  if (await loopbackBusy(port)) {
    console.log(`skip ${port}: 127.0.0.1 already serving, not stealing loopback`);
    continue;
  }
  listen(port);
  console.log(`mock on ${port}`);
}
