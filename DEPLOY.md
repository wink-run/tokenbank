# Token Bank 独立部署指南

## 快速开始

### 首次部署

```bash
# 1. 准备配置
cp .env.example .env
vim .env  # 编辑必要配置

# 2. 部署服务端（会自动启动postgres）
./deploy.sh server --https --with-deps

# 3. 部署Gateway
./deploy.sh gateway
```

### 更新已运行的服务

```bash
# 仅更新服务端（不重启postgres）
./deploy.sh server

# 仅更新Gateway（不影响服务端）
./deploy.sh gateway

# 从git更新后部署
./deploy.sh server --git-pull
```

---

## 部署范围

| 命令 | 包含服务 | 用途 |
|------|---------|------|
| `./deploy.sh server` | proxy | 更新服务端API |
| `./deploy.sh server --https` | proxy + nginx | 服务端 + HTTPS反代 |
| `./deploy.sh server --with-deps` | postgres + proxy | 首次部署或需要重启数据库 |
| `./deploy.sh gateway` | gateway | 更新Gateway |
| `./deploy.sh gateway --gateway-https` | gateway + nginx-gateway | Gateway + HTTPS反代 |
| `./deploy.sh all` | postgres + proxy + gateway | 全量部署 |

**关键说明：**
- 默认仅重建目标服务，不重启其他服务
- 首次部署server需要 `--with-deps` 启动postgres
- postgres未运行时会提示，不会静默失败

---

## 常见场景

### 场景1: 生产环境更新服务端

```bash
cd /path/to/tokenbank
git pull
./deploy.sh server
# postgres和gateway保持运行，不受影响
```

### 场景2: 更新Gateway前端

```bash
git pull
./deploy.sh gateway
# 服务端完全不受影响
```

### 场景3: 资源受限环境（< 2GB RAM）

**问题**: Gateway的Vite构建占用~1.5GB内存

**方案**: 分步部署，降低并发构建压力

```bash
# 先部署服务端
./deploy.sh server --https --with-deps
# 等待完成后部署Gateway
./deploy.sh gateway
```

**注意**: 这不能完全避免OOM（Gateway本身构建仍可能OOM），但避免了同时构建多个服务。

### 场景4: 从现有部署迁移

```bash
# 1. 备份
docker compose exec postgres pg_dump -U root tokenbank > backup.sql
cp -r gateway-data .backup/

# 2. 使用新脚本重新部署
./deploy.sh all --https
```

---

## 传统命令（向后兼容）

旧的docker compose命令继续有效：

```bash
# 启动服务端 + HTTPS（依赖会自动拉起）
docker compose --profile https up -d

# 启动Gateway
docker compose up -d gateway

# 全部
docker compose up -d
```

---

## 设备网络（证书、地址簿、中继）

用户名下的设备互相直连（`client/electron/mesh/`，WebSocket），云端只负责签设备证书、地址簿、吊销列表和社区智能体调用记账（`server/mesh_router.py`、`server/mesh_hire.py`）。连不上时先经用户自己的某台设备中继，没有再走 TokenBank 官方中继。设备之间端到端加密，云端和中继都看不到内容。

**开箱即用：什么都不用配。** 后端照常部署就带着官方中继（`server/mesh_relay.py`，同一个端口上的 `/mesh/ws`）：

- 中继地址按请求的域名自动算出（经 nginx 是 `wss://<DOMAIN>/mesh/ws`），随设备证书下发；
- 签发私钥第一次用时自动生成，存在 `data/mesh_issuer.key`（Docker 里在 `app_data` 卷）；
- 签发公钥和吊销列表在进程里直接拿，不用令牌；
- nginx 模板已经把 `/mesh/ws` 转给后端。

**可选的环境变量**（`.env`）：

| 变量 | 什么时候配 |
|---|---|
| `MESH_ISSUER_KEY` | 多台后端时配同一把（32 字节随机数的 hex：`python3 -c "import os;print(os.urandom(32).hex())"`）。单实例用自动生成的文件就行。**这是私钥，不要外传**；换掉后设备会在下一次同步时自动重领证书 |
| `MESH_ISSUER_OLD_KEYS` | 平滑换钥匙：旧公钥（`kid:x`，逗号分隔），旧证书到期前仍认 |
| `MESH_DIAL_BACK` | 设备上报地址时云端回拨验证公网地址（验证过才会被自动选成中继）。默认开，`0` 关掉 |
| `MESH_BUILTIN_RELAY` | `0` 关掉内置中继（改用独立的 `mesh-relay`，或者不要官方中继） |
| `MESH_RELAY_URLS` | 用独立的 `mesh-relay` 时填它的地址（`wss://…/mesh/ws`，逗号分隔）；不填就用内置的 |
| `MESH_RELAY_ACCESS_TOKEN` | 只有独立的 `mesh-relay` 要：它拉吊销列表（`/mesh/revoked-endpoints`）用的令牌，后端和中继配同一个 |

**独立的 `mesh-relay`（可选，扩容时用）**：内置中继只适合单个后端进程（`uvicorn` 一个 worker，默认就是）。要多实例或把中继流量和 API 分开时：

```bash
docker compose --profile mesh up -d mesh-relay
```

再配 `MESH_RELAY_URLS`、`MESH_RELAY_ACCESS_TOKEN`，并把 nginx 模板里 `location = /mesh/ws` 的 `proxy_pass` 换成 `http://mesh-relay:8790`。它和每个 app 里的中继是同一份代码（`client/electron/mesh/relay-server.js`），也能不用 Docker 直接跑：

```bash
PORT=8790 MESH_REVOCATIONS_URL=https://<DOMAIN>/mesh/revoked-endpoints MESH_RELAY_ACCESS_TOKEN=<令牌> node client/electron/mesh/relay-server.js
```

检查中继：`curl https://<DOMAIN>/mesh/relay/healthz`（内置），应该看到 `"enabled": true` 和 `"issuer_keys": 1`。

用社区智能体也经官方中继走设备通道（凭云端签的调用票跨账号转发，端到端加密）；出租方没开设备网络时照旧走云端转发。

设备自己当中继：不另开端口，设备网络挂在网关已有端口上（`/mesh/ws`、`/mesh/ping`，默认 11430）。同一局域网的设备直接连这个端口，不经中继。有公网 IP、网关对外开着时，云端回拨验证通过后会被自动选成中继，不在同一局域网的设备来连它；也可以在 app 的「本机设置」里手动指定。

## 监控和维护

### 查看状态

```bash
docker compose ps
docker compose logs -f proxy
docker compose logs -f gateway
```

### 健康检查

```bash
curl http://localhost:8000/health
curl http://localhost:11431/api/gateway/status
docker compose exec postgres pg_isready -U root -d tokenbank
```

### 备份和恢复

```bash
# 备份数据库
docker compose exec postgres pg_dump -U root tokenbank | gzip > backup.sql.gz

# 恢复
gunzip < backup.sql.gz | docker compose exec -T postgres psql -U root tokenbank

# 配置会自动备份到 .backup/YYYYmmdd-HHMMSS/
```

---

## 故障排查

### 依赖服务未运行

```bash
# 错误: postgres未运行且未指定 --with-deps
# 解决:
docker compose up -d postgres
# 然后重试
./deploy.sh server
```

### 构建内存不足

```bash
# 分步部署
./deploy.sh server
# 等待完成
./deploy.sh gateway

# 或限制并发
docker compose build --memory 1.5g gateway
```

### 配置丢失

```bash
# 查看备份
ls -lt .backup/

# 恢复最新备份
cp .backup/20241112-143000/local-config.json gateway-data/
docker compose restart gateway
```

---

## 参考

- `./deploy.sh --help` - 查看所有选项
- [docker-compose.yml](./docker-compose.yml) - 服务配置
- [.env.example](./.env.example) - 环境变量示例


# Pro 会员与官方中继

## 部署

1. 先升级云端、反向代理，再更新桌面或 CLI、iOS 客户端。云端启动时自动创建 Pro 表及设备地址索引。数据库用仓库默认的 PostgreSQL 17。部署前设置独立的强 JWT_SECRET、ADMIN_KEY，使用 HTTPS 和 WSS。
2. 同一台单进程 FastAPI 接收 /ws/pro、/relay/ 和 /user/pro。设备连接保存在进程内，多 worker 或多副本不能随机分发请求。代理须透传 Authorization、WebSocket Upgrade、X-TokenBank-Bridge、Range、Idempotency-Key，关闭流式响应缓冲。长时间同步任务应把代理读取超时调至 660 秒以上，或改用异步任务。不要记录中继完整 URL、请求体或凭证。
3. 管理后台「系统配置」调整 pro_monthly_cost（默认 10000 积分）、pro_exchange_enabled、pro_relay_enabled。关闭兑换不影响已购时长。用户管理中展开 Pro 可看最近 100 笔记录和累计中继请求量、有效载荷字节数。统计仅用于运维，不作为计费依据。
4. 桌面端在积分账户兑换。按北京时间自然月计算，月底截到目标月份最后一天。Apple 订阅与积分会员重叠时暂停消耗积分时长，Apple 权益结束后顺延。Apple 订阅生效期间暂停兑换。
5. 保持设备登录、在线及设备网络开启。桌面端开启「允许手机连接」后，手机选择设备，优先直连，网络不通时自动回退。CLI 在管理服务启动时注册。单独开放智能体 API 时，进入智能体 API 示例，开启官方中继并复制地址。开关按设备生效，影响该设备全部智能体。对外应用使用权限合适的智能体 Key，勿分享管理凭证。轮换地址或停用后，旧地址不再接受新请求。
6. 官方中继分段使用 TLS，云端能处理请求和响应内容。已有 Mesh 设备互联协议和自建中继保持原样。中继请求体上限 10 MiB，每台设备最多 64 个同时进行的请求。账号登录凭据失效需要重新登录。

## iOS

在 App Store Connect 为 run.wink.tokenbank.app 创建同一订阅组内的两项自动续期商品。月订阅 ID 为 run.wink.tokenbank.pro.monthly，年订阅 ID 为 run.wink.tokenbank.pro.yearly。价格和上架地区由 App Store Connect 配置。App 展示 StoreKit 本地化价格。配置 App Store Server Notifications V2 到 https://域名/apple/pro/notifications。

安装 server/requirements.txt 依赖，下载 Apple PKI 官方根证书 DER 文件，放在服务端可读、不可公开访问的位置。Compose 挂载的 /app/data 可用于存放证书。以下为环境变量示例，使用真实的数字 App ID 和证书文件路径替换。

```dotenv
APPLE_ENVIRONMENT=Production
APPLE_APP_ID=1234567890
APPLE_ROOT_CERTS=/app/data/apple/AppleRootCA-G3.cer
```

沙盒使用独立环境和数据库，设置 APPLE_ENVIRONMENT=Sandbox，单独配置沙盒通知 URL。未配置验证器时隐藏购买按钮。服务端须允许 Apple 在线证书检查。客户端在服务端确认后才完成交易，恢复购买需登录原 TokenBank 账号。发布前在 client 下构建 Web 资源并同步到 iOS 工程，避免打包旧的 App/public。

## 验收

- PostgreSQL 测试库中使用 10000 积分账户并发发起两笔单月兑换，再重放成功的 request_id。检查余额归零、流水一笔、会员一个月。后台调价后提交旧价格应返回 409。
- 两个账号、两个独立网络测试手机管理。验证同账号直连、中继回退、网络切回、退出、会员到期、关闭手机连接、设备重绑。异账号不得读取文件或订阅事件。
- 外部应用验证 POST /relay/{endpoint}/v1/agent/responses 同步、SSE、异步任务，测试查询、取消、签名文件下载及 Range。测试错误 Key、地址更换、停用、断网重连、慢速大文件下载。不能从此地址访问管理 API。
- StoreKit 沙盒验证购买、取消、待批准、支付后断网恢复、跨设备恢复、重复通知、顺序颠倒、退款、宽限期、订阅结束恢复积分时长。确认沙盒交易无法在生产库入账。
