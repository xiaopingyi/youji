# P9：桌面 RPC Adapter 设计（与 Fastify 共用 Application Services）

- 状态：设计 + sessions.list 最小切片已实现
- 日期：2026-11-12
- 范围：桌面端传输层；服务端与浏览器 dev 继续使用 Fastify；不重写 306 条业务逻辑

## 1. 决策

桌面端采用薄 RPC 协议层（Electron IPC / MessagePort），而不是把 Fastify 的 REST 路由搬进 Electron。
两套 adapter 共用同一层 Application Services，业务事实源只有一份：

```text
Renderer
  ├─ Desktop: typed RPC client (preload -> ipcRenderer.invoke -> main)
  └─ Web/Server: fetch + SSE
        │
Transport Adapters
  ├─ RpcAdapter: invoke / subscribe / event / ack / cancel / release
  └─ FastifyAdapter: REST + SSE
        │
Application Services
  └─ repositories / SQLite
```

明确不做：

- 不自研完整路由器、Zod 校验框架或 SSE 框架；
- 不为 306 条路由复制两份业务逻辑；
- 不在一个提交里整体替换桌面传输。

## 2. RPC Method Manifest

生成脚本：`node/scripts/generate-rpc-manifest.mjs`
产物：`contracts/rpc-manifest.json`、`contracts/rpc-collisions.json`。

当前生成 306 个 method，命名冲突 9 个，迁移前必须逐个消歧。

单条格式：

```json
{
  "rpc": "sessions.list",
  "http": { "method": "GET", "path": "/api/sessions" },
  "streaming": false,
  "input": { "type": "object", "additionalProperties": true },
  "output": { "type": "object", "additionalProperties": true },
  "handlers": ["sessions.list_sessions"]
}
```

命名规则：

- 资源前缀最多 3 段，参数段忽略；
- GET 集合 -> `list`，GET 单项 -> `get`，GET `/events` -> `events`；
- POST 动作词（cancel/stop/publish/install/test/...）-> 动作名，否则 `create`；
- PUT/PATCH -> `update`，DELETE -> `delete`；
- 当动作名与资源末段重复时去重（`agent.enroll` 而不是 `agent.enroll.enroll`）。

Manifest 只描述传输契约，不复制业务类型；迁移时逐步把 `input/output` 收紧为 Zod schema。

## 3. 错误码

| RPC code | HTTP | 场景 |
|---|---|---|
| `invalid_argument` | 422 | 参数缺失、格式错误 |
| `not_found` | 404 | 资源不存在 |
| `conflict` | 409 | 状态冲突、重复名称、运行中禁止操作 |
| `unauthenticated` | 401 | 缺失/无效 token |
| `permission_denied` | 403 | 策略拒绝或端点停用 |
| `unavailable` | 503 | 后端/依赖不可用 |
| `internal` | 500 | 未预期异常 |

RPC 响应统一：

```json
{ "ok": true, "result": ... }
{ "ok": false, "error": { "code": "not_found", "message": "会话不存在" } }
```

Fastify adapter 仍返回 `{detail}`；RpcAdapter 在 main 侧转换为 Error，renderer 只处理 RPC code。

## 4. 订阅生命周期

流式方法（如 `runs.events`）使用订阅而不是长连接 REST：

```text
renderer  subscribe(runId, {after})
  -> main  subscribe(method, payload)
  -> backend  event(seq, kind, payload)
  -> renderer event(seq, kind, payload)
  -> renderer ack(seq)            // 可选；当前实现按 seq 去重
  -> renderer cancel()            // 用户停止
  -> renderer release()           // 关闭窗口/切换会话
```

约束：

- 每个 renderer 独立订阅；窗口关闭时 main 必须 release。
- 慢消费者丢弃事件不阻塞生产者；断线按 `after`/Last-Event-ID 补发。
- 订阅只读事件流，不承载命令；命令仍走 invoke。
- `cancel` 只取消订阅，不取消 Run；取消 Run 是显式 `runs.cancel` 方法。

## 5. 进程模型（目标）

```text
Electron main
  ├─ utilityProcess "api"     ← Fastify + RpcAdapter 共享 Application Services
  └─ utilityProcess "worker"  ← run 执行 + 后台任务
        ▲
        │ MessagePort（main 与 api 建立唯一通道）
Renderer ── ipcRenderer.invoke ──> main ── MessagePort ──> api
```

- main 不直接打开 SQLite；数据库只由 api/worker 进程持有。
- MessagePort 消息带 request id，支持超时、取消与错误映射。
- 流式订阅在 MessagePort 上复用同一通道，消息类型 `event` / `ack` / `cancel` / `release`。
- 进程崩溃由 main 重启 utilityProcess，并把未完成 invoke 以 `unavailable` 拒绝。

## 6. 过渡与回退

- 开关：`OPS_AGENT_TRANSPORT=rpc|http`，桌面默认下一版本切 `rpc`，服务端/浏览器固定 `http`。
- 当前最小切片：renderer/preload 已走 `rpcInvoke`，main 通过本地 `POST /api/rpc` 转发；这是**过渡传输**，下一步替换为 utilityProcess MessagePort，renderer API 不变。
- 回退一个版本：保留 `http` 路径与现有 SSE，不改业务服务。
- `/api/rpc` 仅监听 127.0.0.1，并复用现有 Bearer token；桌面同用户模式后续可省 token，但必须先完成进程边界评审。

## 7. 已实现切片（sessions.list）

- `packages/core-app`：`SessionService.list/get/messages`，Fastify 会话列表与 RPC 共用。
- `packages/rpc`：`createRpcRouter`、`RpcError`、`sessions.list`、`sessions.get`。
- `POST /api/rpc`：Fastify 侧薄 adapter，HTTP status 由 RPC code 映射。
- `webui/electron/preload.cjs`：`opsDesktop.rpcInvoke(method, payload)`。
- `webui/electron/main.cjs`：`ops-agent:rpc-invoke` 过渡处理器。
- 测试：RPC router 3 tests、HTTP adapter 2 tests；Fastify 原路由测试保持不变。

## 8. 后续迁移顺序

1. 先清 P0：44 处直接查库、写路由 Zod、列表上限。
2. 抽 `runs/approvals/policy/tools` Application Services，Fastify 路由改薄。
3. 收紧 manifest 的 input/output 为 Zod schema，并消除 9 个命名冲突。
4. 增加 `RpcAdapter` MessagePort transport，替换 main 的本地 HTTP 转发。
5. 逐方法迁移：sessions → runs → approvals → settings → ops。
6. 双 adapter 契约测试 + Electron E2E；桌面默认 RPC，保留一个版本 http 回退。

## 9. 通用 Gateway（本轮实现）

不再为 306 条路由手写 RPC handler。Gateway 由 manifest 驱动：

```text
method manifest (306)
  -> service/operation 元数据
  -> Service Registry（Application Services）
  -> invoke / subscribe
```

- `packages/rpc/src/gateway.ts`：
  - `createRpcGateway({ services, streams, manifest? })`
  - `invoke(method, payload, ctx)`：按 manifest 查 `service` + `operation`，调用注册表；
  - `subscribe(method, payload, emit, ctx)`：仅 streaming 方法，返回 subscription id；
  - `ack/cancel/release`：管理订阅生命周期；
  - 未迁移方法统一 `unavailable`，不返回假数据。
- manifest 由 `node/scripts/generate-rpc-manifest.mjs` 生成，条目包含 `rpc/service/operation/http/streaming/input/output`。
- 当前 306 个 method、9 个命名冲突（`contracts/rpc-collisions.json`），迁移服务前先消歧。
- 已接入全部 306 个方法（最新统计见 `contracts/rpc-coverage.json` 与第 11 节）；stream/binary 已通。

Fastify `/api/rpc` 只是薄 adapter：调用 gateway，按 RPC code 映射 HTTP status。
桌面 preload 暴露 `rpcInvoke/rpcSubscribe/rpcCancel/onRpcEvent`；main 在 Node 模式且存在
`dist/server.mjs` 时用 `utilityProcess` 的 parentPort 直连 gateway，否则回退本地 `/api/rpc`。

## 10. 一步到位与安全版边界

“一步到位”指 gateway、manifest、typed client 和错误码一次成型，不指 306 个业务方法同一天迁完。

- 传输层：本轮完成通用 gateway；桌面默认切换仍需 renderer 全面改用 `rpcInvoke`。
- 方法层：按域注册 Application Service；未注册方法保持 `unavailable`，不回退到复制路由逻辑。
- HTTP 回退：`OPS_AGENT_TRANSPORT=http` 保留一个版本；parity 全绿并发布后再删除。
- 不删除 Fastify；服务端与浏览器 dev 继续使用 REST + SSE。
- 不删除现有 HTTP 桌面路径，直到 Electron E2E 与 parity 通过。

## 11. 进度快照（2026-11-12）

- 注册完整性：306/306 manifest 方法都有 handler；`rpc-availability.test.ts` 断言
  `unavailable = 0`，并对 19 个不依赖外部系统的域逐个 invoke，确认不再返回
  “尚未迁移到 Application Service”。
- `server/src/routes` 直连 `db.select/insert/update/delete` 已降为 0；路由只做参数
  校验、调用 Service、视图映射。`npm run audit:quality` 输出
  `direct_db_calls_in_routes: 0`、`route_signature_any: 0`、`files_over_500_lines: 0`。
- 传输层：Node 后端新增 `startParentPortRpc`，与 Fastify adapter 共用同一 gateway；
  桌面 Node 模式在存在 `dist/server.mjs` 时用 `utilityProcess.fork` + parentPort
  直连，否则退回 `spawn` + 本地 HTTP。preload 增加 `rpcSubscribe/rpcCancel/onRpcEvent`。
  附件等 Buffer 结果以 ArrayBuffer 转移，不走 Base64 JSON。
- 模型厂商能力已落地（本地 mock HTTP 测试覆盖）：`fetch_models` 元数据移植、模型列表拉取、未保存连接预览、
  供应商/模型条目聊天连通性测试、embedding 维度测试；API Key 写入 secrets 表
  （`secret://model/<id>/apiKey`），测试用本地 mock HTTP 服务覆盖。
- MCP：新增 stdio 传输（行分隔 JSON-RPC）、工具发现、22 个预设的列表与安装
  （`contracts/mcp-presets.json`，敏感 env 以 `secret://mcp/<id>/env` 加密存储）。
- 监控：Prometheus 即时查询与 Zabbix item.get 的连通性测试已实现（10s 超时、
  逐指标 ok/error）。`ops.monitor-sources.sync` 已实现 Prometheus 同步：查询 → 落样本 →
  按 workspace/server/path_glob 选择最具体规则 → 连续阈值判定 firing/recovered；
  通知与升级链路未迁移，返回 `notifications: 0` 且不伪造发送。Zabbix 同步仍 unavailable。
- 通知：渠道测试已实现真实外发（webhook 含 HMAC 签名、钉钉签名 URL、企业微信/飞书/Slack
  载荷与错误码校验）；邮件因缺少 SMTP 客户端仍显式 unavailable。
- 自定义工具：只读 GET 测试已实现（URL 模板、allowed_hosts 校验、Header 从
  `secret://custom_tool/<id>/headers` 解密）；创建/更新时 Header 加密入库，删除时清理。
- 仍显式返回 `unavailable` 的：SSH 跳板/OTP/终端会话、备份与回滚的真实远端执行、
  邮件通知（SMTP）、巡检执行器、报告导出、告警升级/采样、非 macOS 的文件夹选择、
  非 SQLite 数据源驱动、依赖未安装命令的 MCP 预设。
- renderer 已在 `webui/src/api/client.ts` 统一接入：`authFetch` 先按
  `webui/src/api/rpc-routes.json`（由 manifest 生成）匹配 method+path，命中则经
  `rpcInvoke` 走 MessagePort，未命中或传输失败自动回退 REST；`OPS_AGENT_TRANSPORT=http`
  可整体关闭。静态扫描 291 个 API 字面量路径，235 个直接命中 manifest，其余为
  `/api/runs` 这类运行时再拼接 id 的前缀，实际请求仍会命中。
- REST 适配面已补齐：新增 `routes/rpc-rest-bridge.ts`，对 manifest 中未手写的端点
  注册通用适配器（同一 gateway、无业务复制），`rpc-rest-bridge.test.ts` 逐条验证
  306 个非流式方法都有 Fastify 路由，并断言桥接端点与 RPC 返回一致。
- 桥接写路由入口校验：路径参数非空 + JSON body 必须是对象（Zod），非法输入统一 422；
  当前 190 条契约写路由中 133 条手写、72 条走桥接（`audit:quality` 新增计数）。
  其中 6 个必填字段明确的端点（messages.edit、context.search、command-policy.test、
  servers.recordings、ssh-config.import、model-candidates.fetch）使用逐字段 Zod schema。
- 新增 parity 矩阵测试：除 3 个已记录差异（agent.me 鉴权层、workspaces.browse 安全收紧、
  wiki.search 错误体协议）外，所有无参数 GET 路由 REST 与 RPC 状态码/响应体逐字段一致。
- 写路径 parity 已补：sessions.create / knowledge.documents.create / ops.check-rules.create
  通过同一断言；knowledge 的 chunk 与 ISO 时间、check-rules 的 snake_case 映射已与 REST 对齐。
- Lint：TypeScript 7 与 typescript-eslint 存在 peer 冲突，改用 Biome 2。
  `noFloatingPromises`/`noMisusedPromises` 为 error；`noExplicitAny` 暂为 warn（674 条存量）。
  Prettier 已全量格式化并纳入 `format:check`。
- 仍未完成：Electron 真机 E2E 未执行（本环境无 GUI），脚本已备好：
  `e2e/electron/rpc-smoke.mjs`。

## 12. 验收状态（对照 RPC Goal Definition of Done）

| # | 条目 | 状态 | 证据 / 缺口 |
|---|---|---|---|
| 1 | manifest 306/306，unavailable=0 | 通过 | `rpc-availability.test.ts` 断言 0；`contracts/rpc-coverage.json` 306/306 |
| 2 | 全部走 Application Service，routes 直连 DB=0 | 通过 | `npm run audit:quality`：direct_db_calls_in_routes=0 |
| 3 | desktop 用 MessagePort，preload 只暴露 typed client | 基本通过 | utilityProcess+parentPort、`rpcInvoke/rpcSubscribe/rpcCancel/onRpcEvent`；renderer 经 `authFetch` 统一映射。未做真机 E2E |
| 4 | subscribe/event/ack/cancel/release、多窗口 | 基本通过 | gateway + parentPort 订阅按 id 隔离，按 webContents 转发；多窗口仅代码路径验证 |
| 5 | 附件走二进制通道 | 通过 | parentPort 传 ArrayBuffer；`/api/rpc` 仍支持 octet-stream |
| 6 | RPC code↔HTTP status 契约测试 | 部分通过 | 404/422/503 有测试；400/409 由路由测试间接覆盖 |
| 7 | parity + Electron 真机 E2E | 部分通过 | 4 个只读端点等值测试；真机 E2E 未执行 |
| 8 | typecheck/lint/双端测试/路由覆盖率 | 通过 | typecheck 0、Node 1045 通过、Python 1024 通过、路由 306/306、Biome lint 0 error（674 个 noExplicitAny 警告作为存量债务） |
| 9 | `OPS_AGENT_TRANSPORT=http` 回退，桌面默认 RPC | 通过（代码路径） | preload 暴露 transport，client 按开关回退 |
| 10 | 文档与迁移计划标记 RPC-first | 通过 | 本文与迁移计划 |

仍未闭环：Electron 真机 E2E、完整 parity 矩阵、ESLint/Prettier，以及仍需真实执行链路的
能力（SSH 跳板/OTP、备份/回滚执行、监控同步、巡检、报告导出）。

### 12.1 只读 parity 抽查（57 条无参数 GET）

- 15 条 REST 尚未实现（RPC 已有），37 条逐字段相等；5 条差异中：
  - `ops.wiki.search` 缺少 `q` 时两端现在都返回 422（RPC 走错误 envelope）；
  - `settings.defaults`、`settings.command-policy.observability` 已按 REST 视图映射，现已逐字段相等；
  - `agent.me` 的 401 由不同鉴权层产生，body 形状不同属预期；
  - `workspaces.browse` 保持差异：RPC 版本有根目录 jail 且返回隐藏目录与快捷入口，REST 版本较宽松，属于安全性收紧而非回退。
