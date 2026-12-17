// Run with node scripts/navigation-smoke-test.js. No account, network or Electron required.
const { buildSync } = require('esbuild');
const path = require('node:path');
const vm = require('node:vm');

const bundle = buildSync({
  stdin: {
    loader: 'jsx',
    resolveDir: path.resolve(__dirname, '..'),
    contents: `
      import assert from 'node:assert/strict';
      import ReactDOM from 'react-dom';
      import { renderToStaticMarkup } from 'react-dom/server';
      import { MemoryRouter } from 'react-router-dom';
      import { ThemeProvider } from './src/store/theme';
      import { UpdaterProvider } from './src/store/updater';
      import Gateway, { ModelRoutesPanel } from './src/pages/Gateway';
      import Providers from './src/pages/Providers';
      import { DevicesSection } from './src/pages/TokenDashboard';
      import UserAccountsPanel from './src/components/UserAccountsPanel';
      import { WORK_PAGES } from './src/mobile/WorkHome';
      import Config from './src/pages/Config';

      // Server rendering omits the floating app toolbox.
      ReactDOM.createPortal = () => null;
      const render = (path, page) => renderToStaticMarkup(
        <MemoryRouter initialEntries={[path]}>
          <UpdaterProvider><ThemeProvider>{page}</ThemeProvider></UpdaterProvider>
        </MemoryRouter>
      );
      const agents = render('/gateway', <Gateway />);
      assert.ok(agents.includes('>智能体</h1>'));
      assert.match(agents, /智能体路由 · /);
      assert.doesNotMatch(agents, /模型路由 · /);
      const models = render('/providers', <Providers />);
      assert.match(models, /模型路由 · 0/);
      assert.match(models, />账户</);
      assert.doesNotMatch(models, /智能体路由 · /);
      const settings = render('/config', <Config />);
      assert.doesNotMatch(settings, /网关状态|网关管理/);
      for (const page of [agents, models]) {
        assert.match(page, /网关管理/);
        assert.doesNotMatch(page, /管理应用 API Key/);
      }
      assert.doesNotMatch(settings, /管理应用 API Key/);
      assert.doesNotMatch(settings, /<nav|连接与请求/);
      assert.match(settings, /同步账户密钥/);
      assert.match(settings, /美元汇率/);
      assert.match(settings, /图像生成超时/);
      assert.doesNotMatch(settings, /失败重试次数|开机自启/);
      const shortcut = WORK_PAGES.find(page => page.to === '/account');
      assert.equal(shortcut.state.focus, 'devices');
      const embedded = <><DevicesSection /><Config embedded /></>;
      const first = render('/account', embedded);
      assert.match(first, /设备互联/);
      assert.match(first, /修复连接/);
      assert.match(first, /图像生成超时/);
      assert.doesNotMatch(render('/account', <Config embedded />), /设备互联|网关状态|管理应用 API Key/);
      const device = render({ pathname: shortcut.to, state: shortcut.state }, embedded);
      assert.match(device, /修复连接/);
      assert.doesNotMatch(device, /管理应用 API Key/);
      assert.doesNotMatch(first, /网关状态|网关管理/);
      const inventory = render('/dashboard', <UserAccountsPanel scope="overview" initialTab="subscription" user={{}} />);
      assert.match(inventory, /订阅账户/);
      assert.match(inventory, /API/);
      assert.match(inventory, /积分账户/);
      assert.doesNotMatch(inventory, /明细与充值/);
      const credits = render('/dashboard', <UserAccountsPanel scope="overview" initialTab="p2p" user={{}} />);
      assert.match(credits, /明细与充值/);
      assert.match(credits, /每日签到/);
      const settingsPage = state => render({ pathname: '/config', state }, <Config />);
      const account = settingsPage({ focus: 'sync-secrets' });
      assert.match(account, /同步账户密钥/);
      assert.match(account, /Token Bank 服务器/);
      assert.doesNotMatch(account, /管理应用 API Key/);
      const display = settings;
      assert.match(display, /美元汇率/);
      assert.match(display, /恢复默认货币和汇率/);
      window.electronAPI = { updater: {}, diagnostics: { export() {} }, localStats: { purgeOlder() {} } };
      const maintenance = settingsPage({});
      assert.match(maintenance, /检查更新/);
      assert.match(maintenance, /导出诊断日志/);
      assert.match(maintenance, /清理历史记录/);
      delete window.electronAPI;
      const route = { id: 'r1', scene_name: 'Coding', model_key: 'llm-router-code', steps: [{ model: 'demo' }] };
      const fallback = { ...route, id: 'r2', scene_name: 'HiddenChain', model_key: 'demo', list_route: true };
      const editor = render('/providers', <ModelRoutesPanel routes={[route, fallback]} focusId="r1" />);
      assert.match(editor, /llm-router-code/);
      assert.match(editor, /adaptive/);
      assert.doesNotMatch(editor, /HiddenChain/);
    `,
  },
  bundle: true, platform: 'node', format: 'cjs', write: false, jsx: 'automatic',
  define: { 'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"' },
  loader: { '.webp': 'empty', '.svg': 'empty', '.png': 'empty', '.css': 'empty', '.js': 'jsx' },
  logLevel: 'error',
});
const storage = { getItem: () => null, setItem() {} };
vm.runInNewContext(bundle.outputFiles[0].text, {
  require, process, console, Buffer, TextEncoder, TextDecoder, URL, URLSearchParams,
  setTimeout, clearTimeout, setImmediate, clearImmediate, performance,
  localStorage: storage, sessionStorage: storage,
  window: { location: { protocol: 'http:', hostname: 'localhost', origin: 'http://localhost' }, localStorage: storage, addEventListener() {} },
  document: { visibilityState: 'visible', addEventListener() {} },
});
console.log('Navigation smoke test passed');
