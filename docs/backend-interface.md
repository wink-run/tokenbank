# 后端对外接口（桌面版 / Docker 版统一）

## 目标

- 桌面版和 Docker / 命令行版对外只有一套接口，前端（桌面窗口、Docker 网页、iOS App）用同一种方式调用。
- 不假设前端和后端在同一台机器：手机、别的电脑、公网都能连，文件和图片也能看。
- 每个功能只实现一次：处理函数写在共用模块里，两边注册同一份。

## 一套接口，三种请求

| 请求 | 用途 |
| --- | --- |
| `POST /api/rpc` `{ channel, args: [] }` → `{ ok, result }` / `{ ok: false, error }` | 所有功能调用。`channel` 与桌面版 IPC 同名，如 `localConfig:get`、`resource:listResources`。 |
| `GET /api/events` | 服务端推送（SSE），每条 `{ channel, data }`，如 `agent:task:step`。 |
| `GET /api/fs/<令牌>/<绝对路径>` | 读文件原始字节：图片、视频、下载。带正确的 Content-Type，支持 Range。HTML 预览里的相对路径资源自然落在同一前缀下。 |

桌面窗口内部仍走 Electron IPC（同名 channel），不经 HTTP；文件用同样的 `/api/fs` 地址（本机管理口）或回退 data URL。

旧路径（`/api/bridge/*`、`/api/local-config/*` 等）保留为别名，内部转到同一个处理函数，给还没升级的 App 用。

## 共用的处理函数

- `electron/gateway-sync.js`：配置 → 网关（路由表、应用识别、模型名绑定）。
- `electron/ipc-handlers-core.js`：`gateway:*`、`localStats:*`、`localConfig:*`、`policies:*`、`config:*`。
- 已有：`ipc-handlers-resource.js`、`ipc-handlers-agent.js`、`ipc-handlers-mcp.js`、`guardian/ipc.js`。

每个模块导出 `registerXxxHandlers(ctx)`，用 `ipcMain.handle` 注册。桌面版是真的 ipcMain，Docker 版是 `cli/electron-stub.js` 里的替身；两边只在 `ctx` 里提供各自的读写配置、网关实例、事件推送。只有桌面才有意义的（托盘、自动更新、系统对话框）不进共用模块，也不对外开放。

## 谁能调用

- 本机回环地址来的请求：直接放行（桌面窗口、本机浏览器）。
- 其它来源：必须带 `Authorization: Bearer <账号登录令牌>`，且令牌对应的用户就是这台后端登录的用户。后端拿令牌问一次云端 `/user/profile` 核实，结果缓存几分钟。后端还没登录账号时，远程请求一律拒绝。
- `<img>`、`<video>`、`EventSource`、`<iframe>` 带不了请求头：先调 `fs:token` 换一个短时效的文件令牌（进程内随机密钥签名，默认 1 小时），放进 `/api/fs/<令牌>/…` 和 `/api/events?t=<令牌>`。
- 文件只能读家目录、工作目录（`TOKENBANK_WORKDIR`）和 Token Bank 数据目录下的；不跟随越界的符号链接。

## 文件与图片

- 预览：`resource:previewFile` 返回 `{ kind, url, … }`，图片/视频/PDF 用 `url` 显示，不再把大文件转成 base64 塞进 JSON；文本、Markdown 仍直接返回内容。
- 打开：在后端机器上「用系统打开 / 在访达中显示」只对本机有意义。远程时前端改成：能预览的就应用内预览，其它的用 `/api/fs/…?download=1` 下载。
- 对话里的本地路径、智能体产出的图片：前端统一用 `fileUrl(path)` 换成可访问的地址。

## 桌面版开放给手机

设置里打开「允许手机连接」后，桌面版在 11431 启动同一个 HTTP 服务（`/api/rpc`、`/api/events`、`/api/fs`），调用的是桌面版已注册的处理函数，校验规则同上，并像 Docker 版一样随心跳上报可访问地址。

- 实现：`client/electron/remote-access.js`。启动时包一层 `ipcMain.handle` 记下所有处理函数，窗口推送同时转到 `/api/events`。开关存在 `~/.llm-agent/config.json` 的 `remote_access.enabled`，渲染进程用 `remoteAccess:get` / `remoteAccess:set`。
- 开放的 channel 与 Docker 版同几组前缀；要弹本机窗口、打开本机程序或改电脑登录账号的（`agent:pickFiles`、`resource:openPath`、`sessions:launch`、`gateway:setUserAuth` 等）不开放。
- 比 Docker 版严一点：电脑没登录账号时，除本机外一律拒绝（局域网也不放行），因为电脑常连在别人的 Wi-Fi 上。
- 地址上报：渲染进程心跳带 `admin_urls`（开着时是局域网地址和别的设备用过的地址，关着时报空，云端清掉旧地址）。
