// electron/gateway-sync.js
// 把本机配置（路由、应用）下发给网关：路由表、按密钥/路径识别应用、Claude/Codex 的模型名绑定、云端地址和登录。
// 桌面版（main.js）和 Docker / 命令行版（cli/admin-api.js）共用这一份，改了路由规则两边一起生效。
'use strict';

/** Claude Desktop 应用：按 id 或预设认 */
/** 网关上有这个方法才调（测试替身、旧版网关可能少几个） */
function call(gateway, name, ...args) {
  if (gateway && typeof gateway[name] === 'function') return gateway[name](...args);
  return undefined;
}

function isClaudeDesktopApp(app) {
  return String(app?.id || '').includes('claude-desktop') || app?.preset_id === 'claude-desktop';
}

/**
 * @param {object} gateway  local-gateway 模块
 * @param {object} cfg      本机配置（local-config）
 * @param {{ ensureAgentApiKey?: (cfg: object) => string, defaultServerUrl?: string }} [opts]
 */
function syncGatewayFromConfig(gateway, cfg, opts = {}) {
  const routes = cfg.scene_routes || [];
  const apps   = cfg.apps         || [];
  // llm-router-* → scene steps / 策略路由（从 scene_routes 生成）
  const routerMap = {};
  for (const r of routes) {
    // 策略/过滤路由：无 steps/rules，但有 strategy / flow / scope / tier —— 模型无关，
    // 网关按类型扫候选 + 策略排序(stratStepOf 识别 flow/scope/tier)。综合最优/免费源/社区源/个人源 皆此类。
    if (r.model_key && (r.strategy || r.flow || r.scope || r.tier) && !(r.steps?.length || r.rules?.length)) {
      const entry = { scene_name: r.scene_name, id: r.id || r.model_key,
        ...(r.strategy ? { strategy: r.strategy } : {}),
        ...(r.flow ? { flow: r.flow } : {}),
        ...(r.scope ? { scope: r.scope } : {}),
        ...(r.tier ? { tier: r.tier } : {}) };
      routerMap[r.model_key] = entry;
      if (r.id && r.id !== r.model_key) routerMap[r.id] = entry;
      // scene_name 别名兜底：已部署的应用配置可能直接发中文显示名（如 Codex config.toml 里 model="综合最优"），无需重纳管也能解析
      if (r.scene_name && !routerMap[r.scene_name]) routerMap[r.scene_name] = entry;
      continue;
    }
    if (r.model_key && (r.steps?.length || r.rules?.length)) {
      // 带 steps/rules 的路由也要带上路由级 scope/tier/flow，否则"路由级过滤 + 模型链"会丢过滤
      const entry = { steps: r.steps || [], scene_name: r.scene_name, rules: r.rules || null, classifier: r.classifier || null,
        ...(r.list_route ? { list_route: true, model_key: r.model_key } : {}),
        ...(r.flow ? { flow: r.flow } : {}), ...(r.scope ? { scope: r.scope } : {}), ...(r.tier ? { tier: r.tier } : {}) };
      routerMap[r.model_key] = entry;
      if (r.id && r.id !== r.model_key) routerMap[r.id] = entry;
      if (r.scene_name && !routerMap[r.scene_name]) routerMap[r.scene_name] = entry;
    }
  }
  // manual / api-key apps: if model_intercept is set, redirect that incoming model name to the configured route
  const { parseRouteBinding } = require('../shared/route-binding');
  for (const app of apps) {
    if (app.model_intercept && app.route_id) {
      const parsed = parseRouteBinding(app.route_id, routes);
      if (parsed.isScene && parsed.scene) {
        const s = parsed.scene;
        // 带上路由级 flow/scope/tier，否则 model_intercept 绑到策略/过滤路由（收费源/个人源等）会丢过滤
        routerMap[app.model_intercept] = { steps: s.steps || [], scene_name: s.scene_name, rules: s.rules || null, classifier: s.classifier || null,
          ...(s.flow ? { flow: s.flow } : {}), ...(s.scope ? { scope: s.scope } : {}), ...(s.tier ? { tier: s.tier } : {}) };
      } else {
        const modelId = parsed.modelId || app.route_id;
        routerMap[app.model_intercept] = { steps: [{ model: modelId, ...(parsed.tier ? { tier: parsed.tier } : {}) }], scene_name: app.name || modelId, rules: null, classifier: null };
      }
    }
  }
  call(gateway, 'setRouterModelMap', routerMap);
  // api key → route（从 apps 生成，替代旧的 local_keys）
  // ── 请求控制：api-key 按 key 匹配，shim 按协议路径匹配 ──────────────────────
  const PROTOCOL_PATH = {
    anthropic: '/v1/messages',
    responses: '/v1/responses',
    openai:    '/v1/chat/completions',
    gemini:    '/v1beta',
  };
  // agent_id → protocol（来自 tools 配置）
  const toolProto = {};
  let appEntityById = () => null;
  try {
    const cl = require('./config-loader');
    appEntityById = (id) => cl.appEntityById(id);
    for (const t of cl.tools()) toolProto[t.id] = t.protocol;
  } catch {}

  const appControls = [];
  const keyScene = {};
  let claudeShimScene = null;    // Claude Code CLI（anthropic shim）绑定的路由（按「非 api-key 调用方」生效）
  const codexGptFallback = {};   // Codex 内建 gpt-* 辅助模型 → 兜底到该应用绑定的主路由（按 api_key）
  const { bindClaudeRoutesToKeyScene, bindClaudeCliRouteToKeyScene, bindRouteToKeyScene } = require('../shared/route-binding');
  for (const app of apps) {
    const ctrl = { app_id: app.id, app_name: app.name };
    const aid = app.agent_id || app.preset_id;
    const ent = aid ? appEntityById(aid) : null;
    const caps = aid ? (() => { try { return require('./config-loader').appCapabilities(aid); } catch { return null; } })() : null;
    const gwProxy = caps ? !!caps.gateway_proxy : !!ent?.gateway_proxy;
    // 与 apps:list 的 resolveRouteBindable 一致：无 preset 的 manual 应用仍可按 route_id 绑路由
    const routeBindable = (() => {
      if (!aid) return app.route_bindable !== false;
      if (app.link_method === 'api-key' || app.link_method === 'manual' || app.link_method === 'shim') {
        return gwProxy && (ent ? ent.route_bindable !== false : app.route_bindable !== false);
      }
      if (app.link_method === 'session') {
        const sessCaps = caps || ent?.capabilities || {};
        return !!(sessCaps.session_trace || sessCaps.session_usage_import)
          && (ent ? ent.route_bindable !== false : app.route_bindable !== false);
      }
      return ent ? ent.route_bindable !== false : app.route_bindable !== false;
    })();
    if ((app.link_method === 'api-key' || app.link_method === 'manual' || app.link_method === 'session') && app.api_key) {
      appControls.push({ ...ctrl, match: { key: app.api_key } });
      const appRouteIds = (Array.isArray(app.route_ids) && app.route_ids.length)
        ? app.route_ids
        : (app.route_id ? [app.route_id] : []);
      if (appRouteIds.length && routeBindable) {
        // Claude Desktop：claude-* 名（inferenceModels.name）→ 绑定的 route；api_key 仅识别应用，不改写 model
        if (isClaudeDesktopApp(app)) {
          const cms = (() => { try { return require('./config-loader').claudeModels(); } catch { return []; } })();
          bindClaudeRoutesToKeyScene(keyScene, app.api_key, appRouteIds, routes, cms);
        }
        // Codex：多选路由按「模型名 → 对应 route」写入 keyScene，请求 gpt-5.6-luna 就走 luna；
        // 同时保留 gpt-* 兜底：Codex 内建辅助模型（标题/分类等，非用户配置）仍落到主路由。
        // 跳过 Claude Desktop 透明 mask 名：与真实模型同名时自指绑定会污染路由详情，且 Responses 常 400。
        {
          const { canonicalAppEntityId, routeModelId } = require('./app-handlers');
          if (canonicalAppEntityId(app.preset_id || app.agent_id) === 'codex'
            || String(app.preset_id || app.agent_id || app.id || '').includes('codex')) {
            const maskNames = new Set(
              (() => { try { return require('./config-loader').claudeModels() || []; } catch { return []; } })()
            );
            const sub = keyScene[app.api_key] || (keyScene[app.api_key] = {});
            for (const rid of appRouteIds) {
              const mid = routeModelId(rid, routes);
              if (!mid || maskNames.has(mid)) continue;
              bindRouteToKeyScene(sub, mid, rid, routes);
            }
            const primary = appRouteIds.find(rid => {
              const mid = routeModelId(rid, routes);
              return mid && !maskNames.has(mid);
            }) || appRouteIds[0];
            bindRouteToKeyScene(codexGptFallback, app.api_key, primary, routes);
          }
        }
      }
    } else if (app.link_method === 'shim' && app.agent_id) {
      if (!routeBindable || !toolProto[app.agent_id]) continue;
      const path = PROTOCOL_PATH[toolProto[app.agent_id]];
      if (path) appControls.push({ ...ctrl, match: { path } });
      // Claude Code CLI（anthropic shim）双通道：
      //  A) 旧行为兜底：shim 只注 base_url、claude 发自己的 claude.ai OAuth（无 app key）时，
      //     按 claudeShimScene 绑定（网关对「非 api-key 调用方」的 claude-* 请求用它）。
      //  B) per-app：shim 若注入了 app key（ANTHROPIC_AUTH_TOKEN={KEY}），claude 就成了 api-key 调用方，
      //     注册 match.key + 建 keyScene[key][claude模型名]。注意：CLI 客户端会发任意 claude-* 名
      //     （sonnet/haiku…，不受我们控制），所以把选中的单条 route 绑到【所有】claude 名上，
      //     而非像 Desktop 那样按 inferenceModels.name 顺序 1:1 绑（否则只有 cms[0] 命中、其余 404）。
      if (toolProto[app.agent_id] === 'anthropic') {
        const appRouteIds = (Array.isArray(app.route_ids) && app.route_ids.length)
          ? app.route_ids : (app.route_id ? [app.route_id] : []);
        if (appRouteIds.length) {
          const tmp = {};
          bindRouteToKeyScene(tmp, '_shim', appRouteIds[0], routes);
          claudeShimScene = tmp._shim || null;
          if (app.api_key) {
            appControls.push({ ...ctrl, match: { key: app.api_key } });
            const cms = (() => { try { return require('./config-loader').claudeModels(); } catch { return []; } })();
            bindClaudeCliRouteToKeyScene(keyScene, app.api_key, appRouteIds[0], routes, cms);
          }
        }
      }
    }
  }
  call(gateway, 'setAppControls', appControls);
  call(gateway, 'setAgentApiKey', typeof opts.ensureAgentApiKey === 'function' ? opts.ensureAgentApiKey(cfg) : String(cfg.agent_api_key || ''));
  call(gateway, 'setKeySceneMap', keyScene);
  call(gateway, 'setClaudeShimScene', claudeShimScene);
  call(gateway, 'setCodexGptFallback', codexGptFallback);

  // P2P backend config（登出时也要清空，避免残留 token 继续上报）
  const cc = cfg.cloud_config || {};
  call(gateway, 'setBackendConfig', { url: cc.url || opts.defaultServerUrl || null, token: cc.token || null });
  const userJwt = cfg.user_session?.jwt || null;
  call(gateway, 'setUserAuth', userJwt);
  try { call(gateway, 'setClaudeModels', require('./config-loader').claudeModels()); } catch { /* 没有 Claude 名单 */ }
}

module.exports = { syncGatewayFromConfig, isClaudeDesktopApp };
