// client/electron/ipc-handlers-agent.js
// Agent 聚合系统的 IPC 处理器
'use strict';

const { ipcMain, BrowserWindow, dialog } = require('electron');
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const agentExecutor = require('./agent-executor');

const ATTACH_READ_MAX_BYTES = 20 * 1024 * 1024;

/** 按扩展名给 data URL 一个 MIME，未知类型用二进制 */
function mimeFromFileName(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.png') return 'image/png';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.pdf') return 'application/pdf';
  if (ext === '.json') return 'application/json';
  if (ext === '.csv' || ext === '.txt' || ext === '.md' || ext === '.log') return 'text/plain';
  return 'application/octet-stream';
}

/**
 * macOS 27 上 Electron / 网页 file input 会把 allowedContentTypes 设成空数组，
 * 文件变成灰色无法点选。系统「选取文件」不套类型过滤。
 */
function pickFilesMac(defaultPath) {
  const start = defaultPath && fs.existsSync(defaultPath) ? defaultPath : os.homedir();
  const script = `
on run argv
  set startPath to item 1 of argv
  set theFiles to choose file with prompt "选择附件" with multiple selections allowed default location (POSIX file startPath)
  set out to ""
  repeat with f in theFiles
    set out to out & POSIX path of (f as alias) & linefeed
  end repeat
  return out
end run
`;
  return new Promise((resolve, reject) => {
    execFile('osascript', ['-e', script, start], { maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      const msg = `${err?.message || ''} ${stderr || ''}`;
      if (err && /-128|User canceled|用户已取消/.test(msg)) {
        resolve({ canceled: true, filePaths: [] });
        return;
      }
      if (err) {
        reject(err);
        return;
      }
      const filePaths = String(stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      resolve({ canceled: filePaths.length === 0, filePaths });
    });
  });
}

/**
 * 注册 Agent 相关的 IPC handlers
 */
function registerAgentHandlers() {
  ipcMain.handle('agent:memory', (event, action, data) => {
    if (event.remote && !event.memoryOwner) throw new Error('Owner access required');
    const db = agentExecutor._getDb();
    const currentOwner = require('./mesh/glue').memoryProfile;
    const owner = currentOwner();
    const api = require('./agent-memory').store(db, owner);
    const history = require('./memory-history');
    if (action === 'organizeStatus') return { ...history.historyStatus(owner), version: api('libraryVersion') };
    if (action === 'library') return { ...api(action, data), job: history.historyStatus(owner) };
    if (action === 'organize') {
      return require('./loops').getService().runMemory(event.remote ? [] : data?.snapshots);
    }
    return api(action, data);
  });
  ipcMain.handle('agent:loops', (_event, action, data) => require('./loops').api(action, data));
  /**
   * 获取可用的 Agent 列表
   */
  ipcMain.handle('agent:list', async (_event, opts = {}) => {
    try {
      const agents = await agentExecutor.listAvailableAgents({ force: !!opts.force });
      return { success: true, agents };
    } catch (error) {
      console.error('[IPC] agent:list error:', error);
      return { success: false, error: error.message };
    }
  });

  /**
   * 执行 Agent 任务
   */
  ipcMain.handle('agent:execute', async (event, { agentId, prompt, options: rawOptions = {} }) => {
    // 手机、网页版经管理口调进来：成品要交到它能打开的地方（见 task-outputs.js）
    // Keep trusted symbols local to this invocation, even if a bridge reuses the options object.
    const options = Object.fromEntries(Object.entries(rawOptions || {}));
    options.taskOrigin = 'manual';
    if (event?.remote) options.delivery = 'backend';
    try {
      if ((!event.remote || event.memoryOwner) && options.sessionInstanceId && !options.skipOrganize && !options.clientId &&
          !options.parentTaskId && !options.loopId && !options.callContext && !options.meshFrom && !options.httpIdempotency) {
        options[require('./agent-memory').origin] = require('./mesh/glue').memoryProfile();
      }
      if ((!event.remote || event.memoryOwner) && !Object.hasOwn(options, 'memory') && !options.httpIdempotency) {
        options[require('./agent-memory').access] = 'owner';
      }
      const memoryRequest = (!event.remote || event.memoryOwner) && options.memory?.agent === agentId
        && options.memory.ids?.length ? options.memory : null;
      delete options.memory;
      if (agentId === 'multi-assignment') {
        const result = await require('./multi-assignment').start(agentExecutor, prompt, options);
        return { success: true, ...result };
      }
      // 游乐场「聚合入口」带着智能体路由来：和智能体接口用同一个解析（谁来派、编排模式、按路由的规则和名单）
      if (options.agentRouteId) {
        // 「/codex 修一下」「/codex@mini 修一下」：点名了就直接交给它，跳过主智能体的挑选。
        // 点名到别的设备（…@mine/设备）也一样交给执行器，由它转到那台设备
        const meshNode = require('./mesh/glue').getNode();
        const designation = require('./agent-designation').resolveDesignation(prompt, {
          agents: await agentExecutor.listAvailableAgents(),
          devices: meshNode ? meshNode.directory.list() : [],
        });
        if (designation) {
          const { agentRouteId, mainAgentId, ...rest } = options;
          const result = await agentExecutor.execute(designation.harnessId, designation.text, rest);
          return { success: true, ...result, designated: designation.raw };
        }
        const resolved = await require('./agent-http').resolveHarness(agentExecutor, options.agentRouteId, options.mainAgentId || agentId);
        // Bind only to the local main agent previewed in the playground, never a fallback or /designation.
        if (memoryRequest && !memoryRequest.share && options.sessionInstanceId &&
            resolved.options.mode === 'orchestrator' && resolved.agentId === agentId) {
          options[require('./agent-memory').grant] = memoryRequest;
        }
        const result = await agentExecutor.execute(resolved.agentId, prompt, { ...options, ...resolved.options });
        return { success: true, ...result };
      }
      if (memoryRequest) options[require('./agent-memory').grant] = memoryRequest;
      const result = await agentExecutor.execute(agentId, prompt, options);
      return { success: true, ...result };
    } catch (error) {
      console.error('[IPC] agent:execute error:', error);
      // 续聊时上一轮的设备离线：带上能换的设备，游乐场据此问要不要换
      return {
        success: false, error: error.message,
        ...(error.code ? { code: error.code } : {}),
        ...(Array.isArray(error.alternatives) ? { alternatives: error.alternatives, device: error.device } : {}),
      };
    }
  });

  /**
   * 取消 Agent 任务
   */
  ipcMain.handle('agent:cancel', async (event, taskId) => {
    try {
      const result = await agentExecutor.cancel(taskId);
      return result;
    } catch (error) {
      console.error('[IPC] agent:cancel error:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('agent:cancelAllActive', async () => {
    try {
      return await agentExecutor.cancelAllActive();
    } catch (error) {
      console.error('[IPC] agent:cancelAllActive error:', error);
      return { success: false, error: error.message };
    }
  });

  /**
   * 选择工作目录
   */
  ipcMain.handle('agent:pickWorkingDir', async (_event, opts = {}) => {
    try {
      const win = BrowserWindow.getFocusedWindow();
      const defaultPath = opts.defaultPath && String(opts.defaultPath).trim();
      const result = await dialog.showOpenDialog(win, {
        title: '选择 Agent 工作目录',
        properties: ['openDirectory', 'createDirectory'],
        ...(defaultPath ? { defaultPath } : {}),
      });
      if (result.canceled || !result.filePaths?.length) {
        return { success: false, canceled: true };
      }
      return { success: true, path: result.filePaths[0] };
    } catch (error) {
      console.error('[IPC] agent:pickWorkingDir error:', error);
      return { success: false, error: error.message };
    }
  });

  /**
   * 选择附件。用系统对话框且不加文件类型过滤，避免网页 file input 只能选图片。
   */
  ipcMain.handle('agent:pickFiles', async (event, opts = {}) => {
    try {
      const defaultPath = opts.defaultPath && String(opts.defaultPath).trim();
      // macOS 不用 Electron 的打开面板：空的类型列表会把 zip 等文件置灰
      const result = process.platform === 'darwin'
        ? await pickFilesMac(defaultPath)
        : await (async () => {
          const win = BrowserWindow.fromWebContents(event.sender) || BrowserWindow.getFocusedWindow();
          const dialogOpts = {
            title: '选择附件',
            buttonLabel: '添加',
            properties: ['openFile', 'multiSelections'],
            ...(defaultPath ? { defaultPath } : {}),
          };
          return win
            ? dialog.showOpenDialog(win, dialogOpts)
            : dialog.showOpenDialog(dialogOpts);
        })();
      if (result.canceled || !result.filePaths?.length) {
        return { success: false, canceled: true };
      }
      const files = [];
      for (const fp of result.filePaths) {
        const name = path.basename(fp);
        const mime = mimeFromFileName(name);
        try {
          const size = fs.statSync(fp).size;
          if (size > ATTACH_READ_MAX_BYTES) {
            files.push({ name, size, mime, tooBig: true });
            continue;
          }
          const buf = fs.readFileSync(fp);
          files.push({
            name,
            size,
            mime,
            dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
          });
        } catch (e) {
          files.push({ name, size: 0, mime, error: e.message });
        }
      }
      return { success: true, files };
    } catch (error) {
      console.error('[IPC] agent:pickFiles error:', error);
      return { success: false, error: error.message };
    }
  });

  /**
   * 获取任务状态
   */
  ipcMain.handle('agent:getStatus', async (event, taskId) => {
    try {
      const status = await agentExecutor.getTaskStatus(taskId);
      return { success: true, status };
    } catch (error) {
      console.error('[IPC] agent:getStatus error:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('agent:listActiveTasks', async () => {
    try {
      const tasks = await agentExecutor.listActiveTasks();
      return { success: true, tasks };
    } catch (error) {
      console.error('[IPC] agent:listActiveTasks error:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('agent:listBlocked', async () => {
    try {
      if (!agentExecutor._launchableCliIds) await agentExecutor.listAvailableAgents({});
      return { success: true, agents: agentExecutor.listBlockedAssistants() };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  // 智能体路由（网关页「路由」）：和游乐场聚合入口同一套派发
  ipcMain.handle('agent:routesList', async () => {
    try { return { success: true, routes: require('./agent-routes').list() }; }
    catch (error) { return { success: false, error: error.message }; }
  });
  ipcMain.handle('agent:routesSave', async (_event, route = {}) => {
    try { return { success: true, route: require('./agent-routes').save(route) }; }
    catch (error) { return { success: false, error: error.message }; }
  });
  // 路由「可以派给」里显示的最近用过的社区智能体（本机任务记录 + 雇佣名单）
  ipcMain.handle('agent:routesRecentCommunity', async () => {
    try {
      const routes = require('./agent-routes');
      let db = null;
      try { db = agentExecutor._getDb(); } catch { /* 任务库没打开 */ }
      const list = require('./community-recent').recentCommunityAgents({ db, days: routes.RECENT_DAYS, max: routes.RECENT_MAX });
      return { success: true, agents: list.map((a) => ({ id: a.id, name: a.name, owner: a.owner || null, lastUsedAt: a.lastUsedAt || 0 })) };
    } catch (error) { return { success: false, error: error.message, agents: [] }; }
  });
  ipcMain.handle('agent:routesRemove', async (_event, id) => {
    try { return { success: true, removed: require('./agent-routes').remove(String(id || '')) }; }
    catch (error) { return { success: false, error: error.message }; }
  });
  // 一批任务（走智能体路由派的活）：列表和协作过程（任务树、计划、留言、时间线）
  ipcMain.handle('agent:teamsList', async (_event, { routeId, limit } = {}) => {
    try {
      const team = require('./agent-team');
      const teams = team.list({ routeId: routeId || undefined, limit: Math.min(Number(limit) || 10, 50) }).map((t) => ({
        id: t.id, routeId: t.routeId, status: t.status, prompt: String(t.prompt || '').slice(0, 160),
        createdAt: t.createdAt, endedAt: t.endedAt || null, counts: t.counts, attempts: (t.attempts || []).length,
        verified: (t.attempts || []).length ? ((t.attempts[t.attempts.length - 1].verify || {}).ok ?? null) : null,
      }));
      return { success: true, teams };
    } catch (error) { return { success: false, error: error.message }; }
  });
  ipcMain.handle('agent:teamView', async (_event, teamId) => {
    try {
      const v = require('./agent-team').view(String(teamId || ''));
      return v ? { success: true, team: v } : { success: false, error: 'not_found' };
    } catch (error) { return { success: false, error: error.message }; }
  });
  // 外部智能体（网关页「外部智能体」）：配对码、允许 / 停用 / 移除
  const ext = () => require('./external-agents');
  ipcMain.handle('agent:externalList', async () => {
    try { return { success: true, agents: ext().list(), pairing: ext().currentPairing(), pullIntervalSec: ext().pullIntervalSec() }; }
    catch (error) { return { success: false, error: error.message }; }
  });
  ipcMain.handle('agent:externalPair', async () => {
    try { return { success: true, pairing: ext().newPairingCode() }; }
    catch (error) { return { success: false, error: error.message }; }
  });
  ipcMain.handle('agent:externalSet', async (_event, { id, action, seconds, ...extra } = {}) => {
    try {
      const e = ext();
      if (action === 'interval') return { success: true, pullIntervalSec: e.setPullInterval(seconds) };
      // Webhook 唤醒：网关页里设（本机、局域网可以用 http）、清除、发测试
      if (action === 'webhook') {
        const webhook = e.setWebhook(String(id || ''), { url: extra.url, secret: extra.secret, clear: !!extra.clear });
        // 手动配好了：马上告诉它（它不用等下一轮轮询才知道），顺带验证地址和密钥
        const notice = extra.clear ? null : await e.notifyWebhookConfigured(String(id || ''));
        return { success: true, webhook, notice };
      }
      if (action === 'webhookTest') return { success: true, result: await e.testWebhook(String(id || '')) };
      // 通过 MCP 操作 Token Bank 的权限
      if (action === 'mcp') return { success: true, agent: e.setMcpLevel(String(id || ''), String(extra.level || 'off')) };
      const fn = { approve: e.approve, disable: e.disable, enable: e.enable, remove: e.remove }[action];
      if (!fn) throw new Error('unknown action');
      return { success: true, result: fn(String(id || '')) };
    } catch (error) { return { success: false, error: error.message }; }
  });
  // 外部智能体接在其他设备上：转到那台设备移除
  ipcMain.handle('agent:externalRemoveRemote', async (_event, { id, deviceIds } = {}) => {
    try {
      const glue = require('./mesh/glue');
      const ids = [...new Set((deviceIds || []).map((x) => String(x || '').trim()).filter(Boolean))];
      if (!ids.length) throw new Error('没有这台设备');
      for (const deviceId of ids) await glue.removeExternal(deviceId, id);
      return { success: true };
    } catch (error) { return { success: false, error: error.message }; }
  });

  // 智能体接口能调的：通用、专业、外部智能体和路由
  ipcMain.handle('agent:harnesses', async () => {
    try { return { success: true, harnesses: await require('./agent-http').listHarnesses() }; }
    catch (error) { return { success: false, error: error.message }; }
  });

  ipcMain.handle('agent:setAssistantRuntime', async (_event, { resourceId, runtimeAgentId } = {}) => {
    try {
      const rm = require('./resource-manager');
      rm.init();
      rm.setAssistantRuntime(resourceId, runtimeAgentId);
      return { success: true };
    } catch (error) { return { success: false, error: error.message }; }
  });

  // 每个智能体自己的接口 Key（专业智能体、外部智能体、智能体路由）
  ipcMain.handle('agent:keyGet', async (_event, agentId) => {
    try { return { success: true, key: require('./agent-keys').get(agentId) }; }
    catch (error) { return { success: false, error: error.message }; }
  });
  ipcMain.handle('agent:keyRegenerate', async (_event, agentId) => {
    try { return { success: true, key: require('./agent-keys').regenerate(agentId) }; }
    catch (error) { return { success: false, error: error.message }; }
  });

  ipcMain.handle('agent:taskMessages', async (_event, taskIds = [], opts = {}) => {
    try {
      return {
        success: true,
        byTask: agentExecutor.listTaskMessages(taskIds),
        // 和外部智能体的当前对话：它这段时间里给别的任务推的也一起显示
        byAgent: opts && opts.agentId ? agentExecutor.listAgentMessagesSince(opts.agentId, opts.since) : [],
      };
    }
    catch (error) { return { success: false, error: error.message }; }
  });

  ipcMain.handle('agent:taskStats', async () => {
    try {
      return { success: true, stats: agentExecutor.todayTaskStats() };
    } catch (error) {
      console.error('[IPC] agent:taskStats error:', error);
      return { success: false, error: error.message };
    }
  });

  // 网关页点「今天」那一列。days 跟用量明细一样：1 今天，7 / 30 / 90 往前推
  ipcMain.handle('agent:listTodayTasks', async (_event, { agentId, limit, days, failedOnly, offset } = {}) => {
    try {
      if (failedOnly === true) return { success: true, ...agentExecutor.listFailedToday(offset) };
      return { success: true, tasks: agentExecutor.listTodayTasks(agentId, limit, days) };
    } catch (error) {
      console.error('[IPC] agent:listTodayTasks error:', error);
      return { success: false, error: error.message };
    }
  });

  // 跑在其他设备上的任务：大的产出文件点了再拉回本机
  ipcMain.handle('agent:pullMeshFile', async (_event, { taskId, token } = {}) => {
    try {
      return { success: true, ...(await agentExecutor.pullMeshTaskFile(taskId, token)) };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('agent:listRecentTasks', async (_event, { agentId, limit } = {}) => {
    try {
      const tasks = await agentExecutor.listRecentTasksForAgent(agentId, limit || 3);
      return { success: true, tasks };
    } catch (error) {
      console.error('[IPC] agent:listRecentTasks error:', error);
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('agent:peekCliSessionIds', async (_event, ids) => {
    try {
      return { success: true, ids: agentExecutor.peekCliSessionIds(ids) };
    } catch (error) {
      console.error('[IPC] agent:peekCliSessionIds error:', error);
      return { success: false, error: error.message };
    }
  });

  /**
   * 一键安装 Cursor Agent CLI（游乐场运行时；官方 install 脚本）
   */
  ipcMain.handle('agent:installCursorCli', async () => {
    try {
      const { installCursorAgentCli } = require('./cursor-agent-install');
      const result = await installCursorAgentCli();
      if (result.ok) {
        try { require('./shim-installer').clearCommandCache(); } catch { /* ignore */ }
        // 强制刷新 listAvailableAgents 缓存
        try { await agentExecutor.listAvailableAgents({ force: true }); } catch { /* ignore */ }
      }
      return { success: !!result.ok, ...result };
    } catch (error) {
      console.error('[IPC] agent:installCursorCli error:', error);
      return { success: false, error: error.message };
    }
  });

  /** Agent CLI 登录状态（与 Cursor IDE 登录无关） */
  ipcMain.handle('agent:cursorCliStatus', async () => {
    try {
      const { getCursorAgentAuthStatus } = require('./cursor-agent-install');
      const result = await getCursorAgentAuthStatus();
      return { success: true, ...result };
    } catch (error) {
      console.error('[IPC] agent:cursorCliStatus error:', error);
      return { success: false, loggedIn: false, error: error.message };
    }
  });

  /** 游乐场调整 Cursor 模型：列出账号可用模型 */
  ipcMain.handle('agent:listCursorModels', async () => {
    try {
      const { listCursorCliModels } = require('./cursor-agent-install');
      const result = await listCursorCliModels();
      return { success: !!result.ok, models: result.models || [], error: result.error };
    } catch (error) {
      console.error('[IPC] agent:listCursorModels error:', error);
      return { success: false, models: [], error: error.message };
    }
  });

  /** 写入 ~/.cursor/cli-config.json，作为 Cursor Agent 的当前模型 */
  ipcMain.handle('agent:setCursorModel', async (_event, { id, name } = {}) => {
    try {
      const { setCursorCliModel } = require('./cursor-agent-install');
      const result = setCursorCliModel(id, name);
      if (result.ok) {
        try { require('./agent-executor').invalidateAgentListCache(); } catch { /* 列表缓存可稍后过期 */ }
      }
      return { success: !!result.ok, ...result };
    } catch (error) {
      console.error('[IPC] agent:setCursorModel error:', error);
      return { success: false, error: error.message };
    }
  });

  /** 打开浏览器登录 Agent CLI（agent login） */
  ipcMain.handle('agent:loginCursorCli', async () => {
    try {
      const { loginCursorAgentCli } = require('./cursor-agent-install');
      const result = await loginCursorAgentCli();
      return { success: !!result.ok, ...result };
    } catch (error) {
      console.error('[IPC] agent:loginCursorCli error:', error);
      return { success: false, error: error.message };
    }
  });

  /**
   * 监听实时步骤事件
   */
  const { isContributeSessionKey } = require('./contribute-session');
  const shouldBroadcastToUi = (data) => {
    if (!data) return true;
    if (data.clientId === 'contribute') return false;
    if (isContributeSessionKey(data.sessionKey)) return false;
    return true;
  };

  agentExecutor.on('task:step', (stepData) => {
    if (!shouldBroadcastToUi(stepData)) return;
    // 派发卡片步骤记在父任务上：补上父任务的会话号，游乐场才分得清是不是其他设备派来的那场
    if (stepData && stepData.stepType === 'delegation' && !stepData.sessionKey && stepData.taskId) {
      try {
        const sk = agentExecutor._taskEventMeta(stepData.taskId).sessionKey;
        if (sk) stepData = { ...stepData, sessionKey: sk };
      } catch { /* 查不到就原样发 */ }
    }
    // 广播给所有窗口
    BrowserWindow.getAllWindows().forEach(win => {
      win.webContents.send('agent:task:step', stepData);
    });
  });

  agentExecutor.on('task:dispatched', (data) => {
    if (!shouldBroadcastToUi(data)) return;
    BrowserWindow.getAllWindows().forEach(win => {
      win.webContents.send('agent:task:dispatched', data);
    });
  });

  /**
   * 监听任务完成事件
   */
  agentExecutor.on('task:completed', (data) => {
    if (!shouldBroadcastToUi(data)) return;
    BrowserWindow.getAllWindows().forEach(win => {
      win.webContents.send('agent:task:completed', data);
    });
  });

  /**
   * 监听任务失败事件
   */
  // 外部智能体主动推来的消息（它自己的定时任务等）：游乐场收到后刷新对应对话
  agentExecutor.on('task:message', (data) => {
    BrowserWindow.getAllWindows().forEach(win => {
      win.webContents.send('agent:task:message', data);
    });
  });

  agentExecutor.on('task:failed', (data) => {
    if (!shouldBroadcastToUi(data)) return;
    BrowserWindow.getAllWindows().forEach(win => {
      win.webContents.send('agent:task:failed', data);
    });
  });

  /**
   * 监听任务取消事件
   */
  agentExecutor.on('task:cancelled', (data) => {
    if (!shouldBroadcastToUi(data)) return;
    BrowserWindow.getAllWindows().forEach(win => {
      win.webContents.send('agent:task:cancelled', data);
    });
  });

  /** 版本和登录在列表返回后补齐，推给已打开的游乐场 */
  agentExecutor.on('list:updated', (agents) => {
    BrowserWindow.getAllWindows().forEach(win => {
      if (win.isDestroyed()) return;
      win.webContents.send('agent:listUpdated', agents);
    });
  });

  /** 流式解析到 CLI sessionId 时尽早同步前端（停止后续接用） */
  agentExecutor.on('task:cliSession', (data) => {
    if (!shouldBroadcastToUi(data)) return;
    BrowserWindow.getAllWindows().forEach(win => {
      win.webContents.send('agent:task:cliSession', data);
    });
  });

  // ── 社区智能体：没有雇佣，点开就能用；本机只记住最近用过的名片（无正文）──────
  ipcMain.handle('community:listRecent', () => {
    try {
      return { success: true, agents: agentExecutor._recentCommunityEntries() };
    } catch (e) {
      return { success: false, error: e.message, agents: [] };
    }
  });

  // 从市场点开一个社区智能体：记住名片，侧栏「最近用过」里马上有它，返回游乐场用的条目
  ipcMain.handle('community:open', (_e, card) => {
    try {
      const store = require('./community-agents');
      const entry = store.remember(card || {});
      return { success: true, agent: store.toAgentEntry(entry, { lastUsedAt: entry.used_at }) };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // 移出「最近用过」：之后再用会回来
  ipcMain.handle('community:forget', (_e, id) => {
    try {
      return { success: true, removed: require('./community-agents').forget(id) };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  console.log('[IPC] Agent handlers registered');
}

// 需要 BrowserWindow（事件广播）
// dialog / BrowserWindow 已在顶部引入

module.exports = { registerAgentHandlers };
