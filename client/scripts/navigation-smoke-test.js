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
      import TokenDashboard, { DevicesSection } from './src/pages/TokenDashboard';
      import CreditAccount from './src/components/CreditAccount';
      import Dashboard from './src/pages/Dashboard';
      import Sidebar from './src/components/Sidebar';
      import WorkHome, { WORK_PAGES } from './src/mobile/WorkHome';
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
      assert.ok(agents.indexOf('路由明细') > agents.indexOf('智能体路由'));
      assert.equal(agents.split('路由明细').length, 2);
      assert.match(agents, /role="tab" aria-selected="false"[^>]*>路由明细</);
      assert.match(agents, />API Key</);
      assert.ok(agents.indexOf('API Key') < agents.indexOf('智能体路由'));
      assert.doesNotMatch(agents, /模型路由 · |网关管理/);
      const getItem = localStorage.getItem;
      localStorage.getItem = key => key === 'tb.gw.agentsTab' ? 'gateway' : getItem(key);
      const management = render('/gateway', <Gateway />);
      localStorage.getItem = getItem;
      assert.match(management, /role="tab" aria-selected="true"[^>]*>路由明细</);
      assert.doesNotMatch(management, /网关服务|网关管理|网关 Key/);
      assert.equal(management.split('路由明细').length, 2);
      assert.match(management, /还没有请求记录/);
      assert.doesNotMatch(management, /设备互联|新建应用/);
      const models = render('/providers', <Providers />);
      assert.match(models.replace(/<[^>]+>/g, ' ').replace(/ +/g, ' '), /模型路由 (?:· )?0/);
      assert.match(models, />账户</);
      assert.doesNotMatch(models, /智能体路由 · /);
      const settings = render('/config', <Config />);
      assert.doesNotMatch(settings, /网关状态|网关管理/);
      assert.match(models, /role="tab" aria-selected="false"[^>]*>路由明细</);
      assert.ok(models.indexOf('路由明细') > models.indexOf('>账户<'));
      assert.match(models, />API Key</);
      assert.doesNotMatch(models, /网关服务|网关 Key/);
      assert.doesNotMatch(models, /网关管理|还没有请求记录/);
      for (const page of [agents, models]) {
        assert.doesNotMatch(page, /设备互联|修复连接/);
        assert.doesNotMatch(page, /管理应用 API Key/);
      }
      assert.doesNotMatch(settings, /管理应用 API Key/);
      assert.doesNotMatch(settings, /<nav|连接与请求/);
      assert.match(settings, /同步账户密钥/);
      assert.match(settings, /美元汇率/);
      assert.match(settings, /图像生成超时/);
      assert.doesNotMatch(settings, /失败重试次数|开机自启/);
      const menu = render('/home', <Sidebar />);
      const menuText = menu.replace(/<[^>]+>/g, ' ').replace(/ +/g, ' ');
      if (import.meta.env.VITE_LOOP_WORKSPACE === '0') {
        assert.match(menuText, /智能体 模型 资产 交易 盘点 游乐场/);
        assert.ok(!menu.includes('href="/home"'));
        assert.ok(menu.includes('href="/guardian"'));
      } else {
        assert.match(menuText, /智能体 例程 模型 资产 盘点 交易 游乐场 智能管家/);
        assert.doesNotMatch(menuText, /生产能力|经营|开发|工作台/);
        for (const [page, parent] of [['/loops', '/home'], ['/loops/42', '/home'], ['/groups/42', '/home'], ['/guardian', '/guardian']]) {
          const active = render(page, <Sidebar />).match(/<a [^>]*aria-current="page"[^>]*>/g);
          assert.equal(active?.length, 1);
          assert.ok(active[0].includes('href="' + parent + '"'));
        }
      }
      const shortcuts = render('/home', <WorkHome compact />);
      assert.equal(WORK_PAGES.length, 6);
      for (const label of ['智能管家', '智能体', '资产', '模型', '盘点', '交易']) {
        assert.ok(shortcuts.includes('>' + label + '<'), label);
      }
      assert.match(shortcuts, /管理设备/);
      assert.ok(!menu.includes('href="/devices"'));
      assert.doesNotMatch(render('/dashboard', <Dashboard />), /账户总览/);
      assert.doesNotMatch(render('/account', <TokenDashboard />), /设备互联/);
      const embedded = <><DevicesSection /><Config embedded /></>;
      const first = render('/account', embedded);
      assert.match(first, /设备互联/);
      assert.match(first, /修复连接/);
      assert.match(first, /图像生成超时/);
      assert.doesNotMatch(render('/account', <Config embedded />), /设备互联|网关状态|管理应用 API Key/);
      const device = render({ pathname: '/account', state: { focus: 'devices' } }, embedded);
      assert.match(device, /修复连接/);
      assert.doesNotMatch(device, /管理应用 API Key/);
      assert.doesNotMatch(first, /网关状态|网关管理/);
      const managed = render({ pathname: '/providers', state: { showAccounts: true } }, <Providers />);
      assert.doesNotMatch(managed, /管理模型账户|全部设备|积分账户/);
      assert.match(managed, /aria-selected="true"[^>]*>账户/);
      const credits = render('/account', <CreditAccount user={{}} />);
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
  define: { 'import.meta.env': JSON.stringify({ VITE_LOOP_WORKSPACE: process.env.VITE_LOOP_WORKSPACE }), 'process.env.NODE_ENV': '"production"' },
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
