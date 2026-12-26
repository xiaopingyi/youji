# 多端闭环升级方案

> 目标：让 YOUJI 从「优秀的单机工具」变成「可部署、多端可用、开源可维护」的产品。
> 核心原则：安全默认值优先；信任靠身份不靠 IP；一个后端多个壳。

## 一、现状核查（2026-12）

| 维度 | 现状 | 判定 |
|---|---|---|
| 监听 | 默认 `127.0.0.1`，可用 `OPS_AGENT_HOST` 改（`main.ts`） | 合理 |
| 认证 | 单一全局 Bearer token（`auth.ts`） | 单机够用，多端不足 |
| 可旁路 | `OPS_AGENT_DISABLE_API_AUTH` 可关闭认证 | **危险开关** |
| DNS Rebinding | 有 Host 白名单（`app.ts:96`） | 已有 |
| 账号体系 | 无 | 缺失 |
| HTTPS | 无 | 缺失 |
| 设备/会话管理 | 无 | 缺失 |
| 审计 | 仅 run 事件，无登录审计 | 部分 |
| 部署 | `deploy/Dockerfile` + compose 单服务 | 可跑，缺健康检查/非 root/初始化 |
| 桌面端连远程后端 | **不支持**（`client.ts:168` 硬编码 127.0.0.1） | **最大空白** |
| LICENSE | 无 | 开源硬伤 |

**关键结论**：现有安全模型假设「只有本机能访问」。多端要求「别人也能访问且能被管住」，这是架构级假设替换。

## 二、三种产品形态

| 形态 | 场景 | 多端怎么来 |
|---|---|---|
| **单机** | 只有一台电脑 | 无需多端；临时需要时开启临时分享 |
| **主机 + 客户端** | 有 NAS/云/旧电脑 | 部署一次，桌面端与手机都连它 |
| **临时分享** | 想让手机看一眼 | 一次性地址，用完即失效 |

## 三、必须做的地基改造

### 3.1 信任模型：从 IP 到身份

```
旧：来源 IP / Host 头 → 决定信任
新：身份（账号+会话）→ 决定权限；IP 仅用于审计与限流
```

原因：容器部署时，所有请求来源都是网关 IP（`172.x.x.1`），按 IP 判信任在容器里完全失效。

角色设计：`admin`（全权）/ `operator`（可执行需审批）/ `viewer`（只读）。
权限判定统一走 `authorize(ctx, action)`，禁止按 IP 放行的旁路。

### 3.2 认证升级：设备信任模型（已落地）

**不做账号体系**。产品形态是「一个用户、多台设备」，所以用**设备凭证**区分，而不是用户名密码。

| 项 | 旧 | 新 |
|---|---|---|
| 凭据 | 单一全局 Bearer token | 每设备一个随机凭证（sha256 存库） |
| 传递 | 前端持有 token | **HttpOnly + SameSite=Lax cookie**（JS 读不到） |
| 设备识别 | 无 | `devices` 表，含角色/状态/最后在线 |
| 新设备接入 | 无限制 | 申请 → 主设备确认 → 绑定 |
| 首次启动 | 自动生成 token | 一次性 bootstrap token 绑定第一台（成为 admin） |
| 撤销 | 改文件重启 | 单设备撤销，立即失效 |
| 兼容 | — | `OPS_AGENT_API_TOKEN` 保留为程序化访问，映射 admin |

**关键决策：用设备凭证，不用浏览器指纹。** 指纹可伪造（改 UA 即可），只能作展示；凭证是随机密钥，不知道就进不来。

角色：`admin`（全权，可管设备）/ `operator`（可执行需审批）/ `viewer`（只读，手机默认）。

**表结构**：
- `devices(id, name, platform, token_hash, role, status, inventory, requests_seen, created_at, last_seen_at, approved_at, revoked_at)`
- `device_requests(id, name, platform, user_agent, client_ip, token_hash, status, decided_at, device_id, created_at)`

**接口**：
- 公开：`GET /api/device-access/status`、`POST /bootstrap`、`POST /request`、`GET /pending`、`GET /claim`
- 管理（admin）：`GET /api/devices`、`POST /requests/:id/approve|deny`、`DELETE /:id`、`PATCH /:id`

**兜底**：全部设备丢失时，`resetAllDevices()` 清空后重新走 bootstrap（需物理接触机器）。

**实现**：`node/packages/server/src/device-auth.ts` + `routes/device-access.ts`，测试 `test/device-access.test.ts`（11 例）。

#### 前端门禁（不承担安全职责）

`webui/src/app/DeviceGate.tsx` 挂载在 `main.tsx`，在渲染 App 之前分流四种状态：

| 状态 | 界面 |
|---|---|
| 已认证 | 直接进入应用 |
| 零设备 | 初始化页（输入 bootstrap 令牌） |
| 已绑定但本设备无凭证 | 发送接入请求 |
| 已发送待批准 | 等待页，3 秒轮询自动进入 |

**关键澄清**：门禁只决定"显示哪个界面"，真正的授权在后端 `onRequest` hook——绕过前端也拿不到任何数据。桌面端（Electron）通过 `getBootstrapToken()` 读本机令牌自动完成绑定，用户无感。

**设备管理面板**：`SettingsPage → 设备`，列出待确认请求（批准时选角色）与已授权设备（改角色、撤销）。撤销后该设备凭证立即 401。

### 3.3 配置契约（已落地）

`node/packages/server/src/env.ts` 集中定义、校验、脱敏输出启动摘要。
危险组合 fatal 拒绝启动：`DISABLE_API_AUTH` 在容器内、或监听非回环地址时。

## 四、桌面端改造：从"自带后端"到"可连任意后端"

**已完成（B3）**。原先 `client.ts` 硬编码：`file:` 协议 → `http://127.0.0.1:8787`。

改造后：

| 层 | 文件 | 职责 |
|---|---|---|
| 主进程 | `electron/connection-config.cjs` | 读写 `userData/connection.json`，凭证经 safeStorage 加密 |
| 主进程 | `electron/main.cjs` | 远程模式**不启动本地后端**；新增 5 个 IPC |
| preload | `electron/preload.cjs` | 暴露 `getConnection / saveConnection / getDeviceToken / getApiOrigin` |
| 渲染层 | `api/client.ts` | `API_BASE` 改为运行时解析（`initApiBase()` 启动时异步确定） |
| 渲染层 | `app/DeviceGate.tsx` | 远程模式不走本机 bootstrap 自动绑定 |
| UI | `settings/RemoteConnectionSection.tsx` | 本机 / 远程切换 + 地址 + 凭证 |

**关键设计决策**：

1. **凭证必须加密，不可用时拒绝保存**。safeStorage 不可用（少数无 keyring 的 Linux）时直接报错，
   而不是静默降级为明文文件——那等于把长期钥匙放进人人可读的 JSON。
2. **只改地址时保留原凭证**。避免用户微调 URL 就掉登录。
3. **申请阶段的 token 不落盘**，批准（claim 成功）后才交给主进程保存。
4. **渲染进程永远拿不到明文凭证**，只能通过 `getDeviceToken()` 在需要时向主进程索取，
   且 `getConnection()` 只返回 `hasToken: boolean`。
5. **默认无配置文件 = 本机模式**，与旧版本行为完全一致（零破坏）。

**验证**：`connection-config.test.ts` 11 例；端到端实测申请 → 批准前 401 → claim → 访问 200 → viewer 查设备 403。

## 五、安全闸门：SecurityReadiness（已落地）

把安全从文档变成代码约束。`node/packages/server/src/security-readiness.ts`。

**核心规则**：`required` 项全部 `pass` 才允许开启公网；否则返回阻塞项清单。

| 检查项 | required | 判定方式 |
|---|---|---|
| 已完成设备绑定 | ✅ | `countActiveDevices() > 0` |
| 存在管理员设备 | ✅ | 至少一台 `role=admin && status=active` |
| 已启用 HTTPS | ✅ | **以请求实际协议为准**，不是只看配置 |
| 反向代理配置一致 | ✅ | 声明 https 必须同时 `TRUST_PROXY=1`，否则 Secure cookie 失效 |
| 已配置 Host 白名单 | ✅ | `OPS_AGENT_ALLOWED_HOSTS` 非空，防 DNS Rebinding |
| 数据目录可用 | ✅ | 目录存在 |
| 最小权限 | ❌ 建议 | 存在非 admin 设备 |
| 审计可用 | ❌ 建议 | 写库 |

**设计要点**：
- 阻断项**必须**带 `fix` 字段（有测试强制校验），否则用户不知道怎么修
- `requestScheme` 优先于配置判断：配置写 https 但实际是明文，恰恰是最危险的状态
- 暴露程度分 `local / lan / public`，由监听地址与 `PUBLIC_URL` 推导

**接口**：
- `GET /api/remote-access` — 当前暴露程度 + 全部检查 + 配置快照
- `POST /api/remote-access/check` — 预检，返回 `allowed` 与阻塞项

**UI**：设置 → 远程访问，逐项显示状态与修复建议；点「检查公网就绪状态」触发预检。

**验证**：`security-readiness.test.ts` 18 例；实测两种场景——
配置缺失时 `ready: false` 且两项阻塞；配置齐全（含 `X-Forwarded-Proto: https`）时 `ready: true`、无阻塞项。

## 六、执行批次

| 批次 | 内容 | 状态 |
|---|---|---|
| **B1** | LICENSE、配置契约 `env.ts`、`.env.example`、容器安全校验、启动摘要 | ✅ 完成（LICENSE 待定选型） |
| **B2** | 设备信任模型：表、认证、绑定/申请/批准/撤销、角色、HttpOnly cookie、**前端门禁 + 设备管理面板** | ✅ 完成 |
| **B3** | 桌面端远程连接：`API_BASE` 运行时化、`connection.json`、safeStorage 加密、设置页切换 | ✅ 完成 |
| **B4** | `/api/ready` + `/api/doctor`、非 root 镜像、HEALTHCHECK、tini 信号转发、优雅关闭、compose profiles + Caddyfile、部署文档 | ✅ 完成 |
| **B5** | `SecurityReadiness` 闸门、`/api/remote-access` + 预检、远程访问面板 | ✅ 完成 |
| **B6** | 移动端降权（角色闸门）、并发接管（会话写入租约） | ✅ 完成（本地部分） |
| **B6+** | 临时分享（cloudflared quick tunnel） | ⏸ 待网络条件允许 |

**顺序理由**：B2 先于 B3——桌面端连远程时若无账号体系，多端无法区分身份。B3 先于 B4——成本最低但让混合场景立刻成立。

## 七、待决策

| # | 决策 | 建议 |
|---|---|---|
| 1 | LICENSE 选型 | AGPL-3.0（防云厂商白嫖）或 Apache-2.0（易被集成） |
| 2 | 桌面端默认行为 | 默认本机，可手动连远程（零破坏） |
| 3 | 远程默认权限 | readonly + 需审批，admin 显式授予 |
| 4 | 是否保留 API token | 保留，仅程序化访问，显式创建 |
| 5 | tsnet 是否做 | 延后，前三层稳定后评估 |

## 八、明确不做

- 多租户
- Google Docs 式实时协同
- 自研 VPN / 重写 tsnet
- K8s 编排
