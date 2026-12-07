import React from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { isElectron } from './api/adapter';
import { installWebBridge } from './api/webBridge';
import { isNativeApp, hasBackend, installNativeRequestRouting, restoreDurableStorage } from './platform/native';

const native = isNativeApp();
if (native) {
  // iOS App：相对的 /api/… 请求改到用户配置的 Docker 后端
  installNativeRequestRouting();
  document.documentElement.classList.add('tb-ios');
  // 铺满到刘海下（安全区由 index.css 的 tb-ios 规则让出），输入框聚焦时不自动放大；网页版不改 viewport
  document.querySelector('meta[name="viewport"]')
    ?.setAttribute('content', 'width=device-width, initial-scale=1.0, maximum-scale=1.0, viewport-fit=cover');
}

if (isElectron()) {
  document.documentElement.classList.add('tb-electron');
} else {
  // Docker / CLI Web：窄屏样式只挂在这一类上，不影响桌面窗口
  document.documentElement.classList.add('tb-web');
}

const root = createRoot(document.getElementById('root'));
// Docker / CLI 网页版从别的机器打开时，后端要求先登录
const needWebLogin = () => (native || isElectron() ? Promise.resolve(false)
  : import('./components/WebLogin').then((m) => m.webLoginRequired()));
// App 里先从原生存储补回后端地址和登录，再决定走哪套页面
Promise.all([native ? restoreDurableStorage() : null, needWebLogin()]).then(([, webLogin]) => {
  if (webLogin) {
    import('./components/WebLogin').then(({ default: WebLogin }) => root.render(<WebLogin />));
  } else if (native && !hasBackend()) {
    // iOS App 没配后端：智能体只有官方市场上的，工作台一栏引导绑定后端。不加载完整版的页面
    import('./mobile/NativeShell').then(({ default: NativeShell }) => root.render(<NativeShell />));
  } else {
    // Docker / CLI / 已配后端的 iOS App：先挂上资产管理与命令行智能体的 bridge，再渲染（桌面版直接跳过）
    // App 走公网/蜂窝到后端，1.5 秒常常不够；超时就没有资产和智能体接口
    // 等后端的这几秒先铺底色和加载动画，不留白屏
    if (native) {
      root.render(
        <div className="h-full flex items-center justify-center bg-zinc-100 dark:bg-zinc-950 text-zinc-400">
          <span className="tb-typing" aria-hidden><i /><i /><i /></span>
        </div>,
      );
    }
    Promise.all([
      import('./App'),
      installWebBridge(native ? { timeoutMs: 8000 } : undefined),
      native ? import('./mobile/NativeShell') : null,
    ]).then(([{ default: App }, , shell]) => {
      // iOS App 底部固定「智能体 / 工作台 / 我的」
      root.render(shell ? <shell.default App={App} /> : <App />);
    });
  }
});
