// 只在 VITE_APPSTORE_SHOTS=1 的截图构建里运行。
// 把登录、后端和一段对话写进本机存储，界面仍是正式组件；
// 模拟器里的 mock 服务按 /__shot 切页，再由系统截图。

const BASE = 'http://127.0.0.1:11431';
const WRITER_ID = 'pro:writer';

function seed() {
  const now = Date.now();
  localStorage.setItem('tokenbank.backendUrl', BASE);
  localStorage.setItem('tokenbank.iosOnboarded', '1');
  localStorage.setItem('token', 'appstore-shot');
  localStorage.setItem('serverUrl', BASE);
  localStorage.setItem('lang', 'zh');
  localStorage.setItem('theme', 'light');
  localStorage.setItem('tb.profile', JSON.stringify({
    email: 'ning@example.com',
    nickname: '阿宁',
    credits_balance: 1280,
    referral_code: 'NING8',
  }));
  localStorage.setItem('tb.backendDevice', JSON.stringify({ url: BASE, name: 'macbook' }));
  localStorage.setItem('tb.mobile.chats.v1', JSON.stringify({
    convs: {
      [WRITER_ID]: {
        sessionId: 's_shot',
        updatedAt: now,
        agent: {
          id: WRITER_ID,
          name: '写稿助手',
          description: '纪要已经收成三段',
          playground: true,
          kind: 'pro',
          device: 'macbook',
          online: true,
        },
        messages: [
          { id: 'u1', role: 'user', content: '把今天的会议纪要收成三段，发我。', at: now - 180000 },
          {
            id: 'a1', role: 'assistant', pending: false, device: 'macbook', credits: 0,
            startedAt: now - 170000, endedAt: now - 140000,
            content: '已在你的电脑上写好。\n\n1. 决定下周三发布 iOS 版\n2. 智能体继续放在你自己的机器上跑\n3. 公开的按次结算积分',
          },
          { id: 'u2', role: 'user', content: '再补一句：密钥不要写进纪要。', at: now - 90000 },
          {
            id: 'a2', role: 'assistant', pending: false, device: 'macbook', credits: 0,
            startedAt: now - 80000, endedAt: now - 40000,
            content: '已去掉。纪要只留结论，配置和密钥还在这台电脑上。',
          },
        ],
      },
    },
  }));
}

function show(shot) {
  // 设备列表是否展开，由「我的」页挂载时读一次
  window.__tbDevicesOpen = shot === 'me';
  window.dispatchEvent(new CustomEvent('tb:shot', { detail: shot }));
}

/** 写入本机数据，并跟着 mock 服务的 /__shot 切页面 */
export function installAppStoreShots() {
  try { seed(); } catch { /* 存储不可用时界面保持空，截图能看出来 */ }
  let seen = -1;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    let data = null;
    try {
      const res = await fetch(`${BASE}/__shot`);
      data = await res.json();
    } catch { return; }
    if (!data || data.n === seen) return;
    busy = true;
    seen = data.n;
    try { await show(data.shot || 'agents'); } finally { busy = false; }
  };
  setInterval(tick, 500);
  setTimeout(tick, 1200);
}
