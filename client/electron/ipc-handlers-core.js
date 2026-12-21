// electron/ipc-handlers-core.js
// 网关状态、用量统计、本机配置（路由、密钥、云端地址）、策略组、模型配置。
// 桌面版（main.js）和 Docker / 命令行版（cli/ipc-bridge.js）共用这一份；两边只在 ctx 里提供各自的东西。
// 设计见 docs/backend-interface.md。
'use strict';

const { ipcMain } = require('electron');
const { nodeRequest } = require('../shared/node-request');

// 用到时再加载（测试里可替换）
const oauthMod = { prepare: (...args) => require('./oauth').prepare(...args) };

function rndHex(bytes) {
  return require('crypto').randomBytes(bytes).toString('hex');
}

/**
 * @param {object} ctx
 * @param {object} ctx.gateway               local-gateway 模块
 * @param {object} ctx.localStats            local-stats 模块
 * @param {Function} ctx.readLocalConfig / ctx.writeLocalConfig / ctx.readAgentConfig / ctx.writeAgentConfig
 * @param {(cfg: object) => void} ctx.syncGateway          配置 → 网关
 * @param {() => object[]} ctx.listApps                    已纳管应用（盘点按应用聚合）
 * @param {(app: object) => object} ctx.resolveAppDataSources
 * @param {() => void} [ctx.beforeStatsQuery]              打开盘点前补录会话用量
 * @param {(url: string, token: string) => Promise} [ctx.refreshPeerModels]
 * @param {(c: { url: string, token: string }) => void} [ctx.afterCloudConfig]
 * @param {(cfg: object) => void} [ctx.afterConfigWrite]
 * @param {(channel: string, data?: any) => void} [ctx.notify]   推给前端
 */
function registerCoreHandlers(ctx) {
  const { gateway, localStats, readLocalConfig, writeLocalConfig, readAgentConfig, writeAgentConfig } = ctx;
  const syncGatewayFromConfig = (cfg) => ctx.syncGateway(cfg);
  const getApps = () => (typeof ctx.listApps === 'function' ? ctx.listApps() : []) || [];
  const resolveAppDataSources = (app) => ctx.resolveAppDataSources(app);
  const scheduleSessionTelemetry = (opts) => { try { ctx.beforeStatsQuery?.(opts); } catch { /* 补录失败不挡查询 */ } };
  const fetchPeerModels = async (url, token) => { try { await ctx.refreshPeerModels?.(url, token); } catch { /* 下次再刷 */ } };
  const notify = (channel, data) => { try { ctx.notify?.(channel, data); } catch { /* 窗口没开 */ } };

  // ── 策略组（policies[]，存 local-config）
  function getPolicies() { return readLocalConfig().policies || []; }
  function savePolicies(policies) {
    const cfg = readLocalConfig();
    cfg.policies = policies;
    writeLocalConfig(cfg);
  }

  ipcMain.handle('gateway:status',        () => gateway.getStatus());
  ipcMain.handle('gateway:getLog',        () => gateway.getLog());
  ipcMain.handle('gateway:cooldowns',     () => {
    try {
      const byId = {};
      try { for (const p of (readLocalConfig().providers || [])) byId[p.id] = p; } catch {}
      const parts = (k) => String(k || '').split('::');
      return require('./gateway-cooldown').list().map(e => {
        const [provider_id, model = null, sharer = null] = parts(e.key);
        const p = byId[provider_id] || {};
        // 联 provider 补展示/匹配字段：个人直连源按 agent_id/source_id 归卡，其余按 provider_id
        return { ...e, provider_id, model, sharer,
                 label: p.label || p.name || provider_id, agent_id: p.agent_id || null, source_id: p.source_id || null };
      });
    } catch { return []; }
  });
  ipcMain.handle('gateway:clearCooldown', (_e, key) => {
    try { require('./gateway-cooldown').clear(key); return { ok: true }; }
    catch (e) { return { ok: false, error: e && e.message }; }
  });
  ipcMain.handle('gateway:speedMap',      () => {
    try {
      const ps = require('./provider-speed');
      let latency = {};
      try { latency = localStats.queryModelProviderLatency(localStats.sinceTsForDays(7)); } catch {}
      return ps.getSpeedMapWithLatency(latency);   // 被动/探针测速 + 历史请求延迟兜底
    } catch { return {}; }
  });
  ipcMain.handle('gateway:restart',       () => gateway.restart());
  ipcMain.handle('gateway:testProvider', async (_e, p = {}) => {
    const base_url = p.base_url;
    if (!base_url || typeof base_url !== 'string') return { ok: false, error: 'base_url required' };
    try {
      const { providerTestTargets, logProviderTestProbe, parseProviderProbeError } = require('../shared/provider-test');
      const { resolveOutboundProxyAgent } = require('../shared/outbound-proxy');

      const agentCfg = readAgentConfig() || {};
      const ctx = { id: p.id, api_format: p.api_format, base_url: p.base_url };
      console.log('[provider-test] start', ctx);

      /** 解析响应体中的错误详情 */
      function parseProbeError(body, status) {
        const raw = String(body || '').trim();
        if (!raw) return status ? `HTTP ${status}` : 'Connection failed';
        try {
          const j = JSON.parse(raw);
          return j.error?.message || j.message || raw.slice(0, 300);
        } catch {
          return raw.slice(0, 300);
        }
      }

      // OAuth 供给源：刷新凭证后用 provider 注入头探测
      if (p.auth_type === 'oauth' && p.oauth_provider) {
        let headers = {};
        let oauthBaseUrl = base_url;
        let oauthTestUrl = null;
        const ready = await oauthMod.prepare(
          { id: p.id, auth_type: 'oauth', oauth_provider: p.oauth_provider, credentials: p.credentials },
          readAgentConfig, writeAgentConfig,
        );
        if (ready._oauth) {
          const ap = ready._oauth.applyAuth({ headers: {}, body: {}, credentials: ready.credentials });
          headers = { ...ap.headers };
          oauthBaseUrl = ap.baseUrl || base_url;
          oauthTestUrl = ap.testUrl || null;
          delete headers['Content-Type'];
          delete headers['Content-Length'];
        }
        // OAuth may use a different upstream than the API-key template.
        // Prefer its read-only account probe when a models endpoint is unsuitable.
        const base = oauthBaseUrl.replace(/\/$/, '');
        const oauthTargets = oauthTestUrl ? [oauthTestUrl] : [`${base}/models`, `${base}/v1/models`];
        let result = null;
        for (const probeUrl of oauthTargets) {
          logProviderTestProbe(ctx, { url: probeUrl, headers }, 'request');
          const agent = resolveOutboundProxyAgent({
            provider: { proxy: p.proxy },
            urlStr: probeUrl,
            networkProxy: agentCfg.network_proxy,
          });
          result = await nodeRequest(probeUrl, 'GET', headers, null, agent);
          const ok = result.status >= 200 && result.status < 400;
          logProviderTestProbe(ctx, { url: probeUrl, headers }, 'response', {
            ok,
            status: result.status,
            error: ok ? undefined : parseProbeError(result.body, result.status),
          });
          if (ok || (result.status !== 404 && probeUrl === oauthTargets[0])) break;
        }
        const ok = result.status >= 200 && result.status < 400;
        return { ok, status: result.status, error: ok ? undefined : parseProbeError(result.body, result.status) };
      }

      const { targets, error } = providerTestTargets({
        id: p.id,
        base_url,
        token: p.token,
        api_format: p.api_format,
      });
      if (error === 'missing_api_key') return { ok: false, error: 'API Key required' };
      if (error === 'invalid_base_url') return { ok: false, error: 'Invalid Base URL' };

      let last = { ok: false, status: 0, error: 'Connection failed' };
      for (const target of targets) {
        logProviderTestProbe(ctx, target, 'request');
        const method = target.method || 'GET';
        const payload = target.body ? JSON.stringify(target.body) : null;
        const agent = resolveOutboundProxyAgent({
          provider: { proxy: p.proxy },
          urlStr: target.url,
          networkProxy: agentCfg.network_proxy,
        });
        const result = await nodeRequest(target.url, method, target.headers, payload, agent);
        const ok = result.status >= 200 && result.status < 400;
        last = { ok, status: result.status, error: ok ? undefined : parseProviderProbeError(result.body, result.status) };
        logProviderTestProbe(ctx, target, 'response', last);
        if (ok) return last;
      }
      return last;
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  ipcMain.handle('gateway:refreshPeerModels', async () => {
    const cc = readLocalConfig().cloud_config || {};
    await fetchPeerModels(cc.url, cc.token);
    return gateway.getStatus();
  });
  ipcMain.handle('localStats:compression', (_e, days) => {
    const d = Math.max(1, Math.min(365, parseInt(days, 10) || 1));
    try {
      const since = localStats.sinceTsForDays(d);
      const rates = localStats.queryGatewayInputCostRate(since);
      return require('./compression-report').readCompressionSummary(d, rates);
    }
    catch (e) { console.error('[localStats:compression]', e.message); return { count: 0, before: 0, after: 0, saved: 0, ratio: 0, saved_usd: 0, models: [] }; }
  });
  ipcMain.handle('localStats:todaySummary', () => {
    try { return localStats.queryTodaySummary(); }
    catch (e) { console.error('[localStats:todaySummary]', e.message); return { inTok: 0, outTok: 0, totalTokens: 0, calls: 0 }; }
  });
  ipcMain.handle('localStats:purgeOlder', (_e, days) => {
    try {
      const result = localStats.purgeOlderThan(days);
      if (result?.ok) {
        notify('localStats:changed');
      }
      return result;
    } catch (e) {
      console.error('[localStats:purgeOlder]', e.message);
      return { ok: false, error: e.message };
    }
  });
  ipcMain.handle('localStats:query', (_e, days) => {
    const d = Math.max(1, Math.min(365, parseInt(days, 10) || 1));
    // 打开盘点页时先补录 Skill/工具（WorkBuddy trace 等），避免「会话有 Skill、盘点却是 0」
    try { scheduleSessionTelemetry(); } catch {}
    const data = localStats.queryDashboard(d);
    // 按应用聚合（合并网关实时 + 会话补录），供「应用用量分布」按应用分组、判定网关/订阅/混合徽章
    try {
      const apps = getApps().filter(a => !a.draft);
      data.app_usage = apps.map(app => {
        const st = localStats.queryAppStatsInPeriod({
          appId: app.id,
          apiKey: app.api_key,
          dataSources: resolveAppDataSources(app),
          days: d,
        });
        return {
          id: app.id,
          name: app.name,
          icon: app.icon || '🔧',
          agent_id: app.agent_id || app.preset_id || null,
          calls: st.calls,
          tokens: st.tokens,
          proxyCalls: st.proxyCalls,
          sessionCalls: st.sessionCalls,
          cost: st.cost || 0,
          // 这个智能体用过哪些供给源，盘点页据此反查「一个供给源被谁用」
          providers: st.providers || {},
          routes: st.routes || [],
        };
      }).filter(a => a.calls > 0).sort((a, b) => b.calls - a.calls);
    } catch { data.app_usage = []; }
    // Skill / 工具调用排行（会话补录）
    try {
      data.skill_usage = localStats.querySkillUsageStats({ days: d, limit: 20 });
      data.tool_usage = localStats.queryToolUsageStats({ days: d, limit: 20 });
      data.mcp_usage = localStats.queryMcpUsageStats({ days: d, limit: 20 });
    } catch {
      data.skill_usage = { total: 0, items: [] };
      data.tool_usage = { total: 0, items: [] };
      data.mcp_usage = { total: 0, servers: [], items: [] };
    }
    return data;
  });
  ipcMain.handle('localStats:skillUsage', (_e, daysOrOpts) => {
    const opts = (daysOrOpts && typeof daysOrOpts === 'object') ? daysOrOpts : { days: daysOrOpts };
    const d = Math.max(1, Math.min(365, parseInt(opts.days, 10) || 1));
    const limit = Math.max(1, Math.min(100, parseInt(opts.limit, 10) || 20));
    try { return localStats.querySkillUsageStats({ days: d, limit }); }
    catch (e) { console.error('[localStats:skillUsage]', e.message); return { total: 0, items: [] }; }
  });
  ipcMain.handle('localStats:toolUsage', (_e, days) => {
    const d = Math.max(1, Math.min(365, parseInt(days, 10) || 1));
    try { return localStats.queryToolUsageStats({ days: d, limit: 20 }); }
    catch (e) { console.error('[localStats:toolUsage]', e.message); return { total: 0, items: [] }; }
  });
  ipcMain.handle('localStats:mcpUsage', (_e, days) => {
    const d = Math.max(1, Math.min(365, parseInt(days, 10) || 1));
    try { return localStats.queryMcpUsageStats({ days: d, limit: 20 }); }
    catch (e) { console.error('[localStats:mcpUsage]', e.message); return { total: 0, servers: [], items: [] }; }
  });
  ipcMain.handle('localStats:modelLatency', (_e, days) => {
    const d = Math.max(1, Math.min(365, parseInt(days, 10) || 7));
    try {
      const since = localStats.sinceTsForDays(d);
      return localStats.queryModelProviderLatency(since);
    } catch (e) {
      console.error('[localStats:modelLatency]', e.message);
      return {};
    }
  });
  ipcMain.handle('localStats:reassignProviderTier', (_e, providerId, tier) => {
    try {
      const result = localStats.reassignProviderTier(providerId, tier);
      if (result.updated > 0) {
        notify('localStats:changed');
      }
      return result;
    } catch (e) {
      console.error('[localStats:reassignProviderTier]', e.message);
      return { updated: 0, error: e.message };
    }
  });
  ipcMain.handle('localConfig:get', () => readLocalConfig());
  ipcMain.handle('localConfig:createSceneRoute', (_e, payload = {}) => {
    const { scene_name, icon, steps, rules, classifier, flow, caveman_level, scope, tier, model_key, list_route } = payload;
    const cfg = readLocalConfig();
    const key = String(model_key || '').trim();
    // 模型列表的降级链用模型名当 model_key。同名已有则更新，避免调一次多一条。
    if (key) {
      const idx = (cfg.scene_routes || []).findIndex(r => r && r.model_key === key);
      if (idx !== -1) {
        const prev = cfg.scene_routes[idx];
        const next = {
          ...prev,
          scene_name: scene_name || prev.scene_name,
          icon: icon || prev.icon,
          steps: steps === undefined ? prev.steps : (steps || []),
          rules: rules === undefined ? prev.rules : (rules || null),
          classifier: classifier === undefined ? prev.classifier : (classifier || null),
          flow: flow === undefined ? prev.flow : (flow || null),
          scope: scope === undefined ? prev.scope : (scope || null),
          tier: tier === undefined ? prev.tier : (tier || null),
          caveman_level: caveman_level === undefined ? prev.caveman_level : (caveman_level || null),
          list_route: list_route === undefined ? !!prev.list_route : !!list_route,
          user_owned: true,
        };
        delete next.from_server;
        cfg.scene_routes[idx] = next;
        writeLocalConfig(cfg);
        syncGatewayFromConfig(cfg);
        return next;
      }
    }
    const route = {
      id: rndHex(8), scene_name, icon: icon || '🔀',
      steps: steps || [],             // 每步可选带 when 条件（统一后不再单独存 rules）
      rules: rules || null,           // 兼容旧条件路由规则（when → steps）
      classifier: classifier || null, // 语义分类器配置
      flow: flow || null,             // 链级流转策略
      scope: scope || null,           // 路由级来源过滤(personal/community)
      tier: tier || null,             // 路由级价格过滤(free/paid)
      caveman_level: caveman_level || null, // 输出风格
      model_key: key || ('llm-router-' + rndHex(6)),
      list_route: !!list_route,       // 模型列表里用户调整过顺序的降级链
      user_owned: true,               // 用户自建：在线同步不删、不覆盖
      created_at: new Date().toISOString(),
    };
    cfg.scene_routes.push(route);
    writeLocalConfig(cfg);
    syncGatewayFromConfig(cfg);
    return route;
  });
  ipcMain.handle('localConfig:updateSceneRoute', (_e, { id, scene_name, icon, steps, rules, classifier, flow, caveman_level, scope, tier }) => {
    const cfg = readLocalConfig();
    const idx = cfg.scene_routes.findIndex(r => r.id === id);
    if (idx === -1) return null;
    // 用户本地改过 → 标记为自有配置，在线同步不删、不覆盖
    const prev = cfg.scene_routes[idx];
    const next = {
      ...prev, scene_name, icon, steps, rules: rules || null, classifier: classifier || null,
      flow: flow || null, caveman_level: caveman_level || null, scope: scope || null, tier: tier || null,
      user_owned: true,
    };
    delete next.from_server;
    cfg.scene_routes[idx] = next;
    if (Array.isArray(cfg.synced_server_route_ids)) {
      cfg.synced_server_route_ids = cfg.synced_server_route_ids.filter(x => x !== id);
    }
    writeLocalConfig(cfg);
    syncGatewayFromConfig(cfg);
    return cfg.scene_routes[idx];
  });
  ipcMain.handle('localConfig:deleteSceneRoute', (_e, id) => {
    const cfg = readLocalConfig();
    cfg.scene_routes = cfg.scene_routes.filter(r => r.id !== id);
    writeLocalConfig(cfg);
    syncGatewayFromConfig(cfg);
    return { ok: true };
  });
  ipcMain.handle('localConfig:createKey', (_e, { note }) => {
    const cfg = readLocalConfig();
    const key = {
      id: rndHex(8),
      key: 'sk-local-' + rndHex(16),
      note: note || '',
      model_key: null,
      created_at: new Date().toISOString(),
    };
    cfg.local_keys.push(key);
    writeLocalConfig(cfg);
    return key;
  });
  ipcMain.handle('localConfig:deleteKey', (_e, id) => {
    const cfg = readLocalConfig();
    cfg.local_keys = cfg.local_keys.filter(k => k.id !== id);
    writeLocalConfig(cfg);
    syncGatewayFromConfig(cfg);
    return { ok: true };
  });
  ipcMain.handle('localConfig:bindKey', (_e, { id, model_key }) => {
    const cfg = readLocalConfig();
    const key = cfg.local_keys.find(k => k.id === id);
    if (!key) return null;
    key.model_key = model_key || null;
    writeLocalConfig(cfg);
    syncGatewayFromConfig(cfg);
    return key;
  });
  // 网关 Key 重置：旧钥匙立刻作废，网关改认新钥匙
  ipcMain.handle('localConfig:regenAgentKey', () => {
    try {
      const cfg = readLocalConfig();
      const key = 'sk-local-' + rndHex(16);
      cfg.agent_api_key = key;
      writeLocalConfig(cfg);
      try { gateway?.setAgentApiKey?.(key); } catch { /* 网关还没起来时，下次同步会带上 */ }
      try { syncGatewayFromConfig(cfg); } catch { /* 同步失败不挡这次重置 */ }
      return { ok: true, api_key: key };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
  ipcMain.handle('localConfig:setCloudConfig', (_e, { url, token } = {}) => {
    const cfg = readLocalConfig();
    cfg.cloud_config = { url: url || null, token: token || null };
    writeLocalConfig(cfg);
    syncGatewayFromConfig(cfg);
    // 刷新社区模型列表、补拉供给源（各端自己的做法）
    try { ctx.afterCloudConfig?.({ url, token }); } catch (e) { console.warn('[localConfig:setCloudConfig]', e.message); }
    return { ok: true };
  });
  ipcMain.handle('policies:list', () => getPolicies());
  ipcMain.handle('policies:create', (_e, { name, strategy, providers }) => {
    const policies = getPolicies();
    const policy = {
      id: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),   // name → kebab-case id
      name: name || 'untitled',
      strategy: strategy || 'fallback',
      providers: (providers || []).map(p =>
        typeof p === 'string' ? { id: p, weight: 1 } : p
      ),
      created_at: new Date().toISOString(),
    };
    // id 冲突时加后缀
    const existing = policies.find(p => p.id === policy.id);
    if (existing) policy.id = policy.id + '-' + rndHex(3);
    policies.push(policy);
    savePolicies(policies);
    return policy;
  });
  ipcMain.handle('policies:update', (_e, { id, name, strategy, providers }) => {
    const policies = getPolicies();
    const idx = policies.findIndex(p => p.id === id);
    if (idx === -1) return { ok: false, error: 'not-found' };
    policies[idx] = {
      ...policies[idx],
      ...(name      !== undefined && { name }),
      ...(strategy  !== undefined && { strategy }),
      ...(providers !== undefined && {
        providers: providers.map(p => typeof p === 'string' ? { id: p, weight: 1 } : p)
      }),
    };
    savePolicies(policies);
    return policies[idx];
  });
  ipcMain.handle('policies:delete', (_e, id) => {
    const policies = getPolicies().filter(p => p.id !== id);
    savePolicies(policies);
    return { ok: true };
  });
  ipcMain.handle('config:read',  () => readAgentConfig());
  // 只改给出的字段（网页版 / App 的设置页这样用）；providers 整组替换
  ipcMain.handle('config:merge', (_e, patch = {}) => {
    const merged = { ...(readAgentConfig() || {}), ...(patch || {}) };
    if (Array.isArray(patch?.providers)) merged.providers = patch.providers;
    writeAgentConfig(merged);
    try { ctx.afterConfigWrite?.(merged); } catch (e) { console.warn('[config:merge]', e.message); }
    return { ok: true };
  });

  // 本机网关的 /v1/models（前端可能在别的机器上，不能直接连 11430）
  ipcMain.handle('gateway:v1Models', async () => {
    const st = gateway.getStatus?.() || {};
    if (!st.running || !st.port) return { object: 'list', data: [] };
    const r = await nodeRequest(`http://127.0.0.1:${st.port}/v1/models`, 'GET', {}, null, { timeoutMs: 15000 });
    try { return r.status === 200 ? JSON.parse(r.body) : { object: 'list', data: [] }; }
    catch { return { object: 'list', data: [] }; }
  });

  ipcMain.handle('config:write', (_e, cfg) => {
    writeAgentConfig(cfg);
    try { ctx.afterConfigWrite?.(cfg); } catch (e) { console.warn('[config:write]', e.message); }
    return { ok: true };
  });
}

module.exports = { registerCoreHandlers };
