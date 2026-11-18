# E2E 脚手架

隔离环境 + 桩模型驱动的端到端测试。每次运行使用临时数据目录和独立端口，不会读写你本机的真实数据。

## 快速开始

```bash
# 跑 A 套件（用户旅程）的 P0 用例
node e2e/run.mjs --suite a --batch P0

# 跑全部 A 套件
node e2e/run.mjs --suite a

# Qoder × YOUJI 对照（Qoder 需带 --remote-debugging-port=9333 启动）
node e2e/run.mjs --suite q

# 功能矩阵 / 单条用例
node e2e/run.mjs --suite e
node e2e/run.mjs --suite e --case E4

# Electron（桌面端需 8787 空闲）
node e2e/run.mjs --suite f
```

依赖：Node 22、`node/` 依赖已安装、系统 Chrome（`/Applications/Google Chrome.app`）、`playwright-core`（默认取 `/Users/yixiaoping/node_modules/playwright-core`，可用 `PLAYWRIGHT_CORE` 指定）。

可选环境变量：

| 变量 | 说明 |
|---|---|
| `PLAYWRIGHT_CORE` | playwright-core 入口路径 |
| `CHROME_PATH` | Chrome 可执行文件 |
| `E2E_KEEP_DATA=1` | 保留临时数据目录用于排查 |
| `E2E_SKIP_BUILD=1` | F1/F3 复用现有 `webui/dist`，不重新构建 |
| `E2E_BASE_URL` / `E2E_API_KEY` / `E2E_MODEL` | `--real-model` 时使用的真实模型配置 |

## 目录

```
e2e/
  run.mjs                 入口：--suite a [--batch P0] [--real-model] [--keep-data]
  fixtures/model-stub.mjs OpenAI 兼容桩模型（脚本化文本/工具调用/错误）
  fixtures/mcp-echo-server.mjs 最小 MCP stdio Server（E4 用，无外部依赖）
  lib/harness.mjs         启动隔离后端 + vite + 浏览器，提供 restartBackend/cleanup
  lib/api.mjs             API 助手（带 token）
  lib/ui.mjs              Playwright UI 助手
  lib/report.mjs          结果汇总：控制台 + reports/<runId>/report.md + report.json
  lib/seed.mjs            大会话/大事件/Wiki 播种入口（调用 seed-db.ts 直接写临时库）
  lib/electron.mjs        Electron 隔离启动：临时 userData/env、8787 端口检查
  suites/a-journey.mjs    A. 用户旅程
  suites/b-hosts.mjs      B. 主机与连接
  suites/c-failures.mjs   C. 失败注入
  suites/d-scale.mjs      D. 并发与容量
  suites/e-features.mjs   E. 功能矩阵
  suites/f-packaging.mjs  F. 平台与打包
  suites/q-qoder-compare.mjs Q. Qoder 客户端只读对照（需 Qoder CDP）
  config/hosts.example.env 真实主机别名（B 套件用）
  reports/                运行报告（已 gitignore）
```

## 隔离方式

- 临时目录：`<tmp>/ops-e2e-<时间戳>/{data,workspace}`，结束删除。
- 后端：`OPS_AGENT_DATA_DIR=<临时目录>/data`、独立端口、独立 API token。
- 前端：独立 vite 进程，`VITE_API_TARGET` 指向隔离后端，token 由 `OPS_AGENT_API_TOKEN` 注入代理。
- 桩模型：脚本队列由用例通过 `POST /__script` 控制，零成本且确定性。
- Electron（F）：`OPS_AGENT_USER_DATA_DIR` 指到临时目录、`OPS_AGENT_ENV_FILE` 指向桩模型配置；桌面端固定 8787，端口被占用时跳过。

## 用例约定

- 每条用例在 `cases` 数组里声明 `{ id, name, priority, run }`；`run` 内使用 `assert`。
- 用例开始前会自动 `stub.reset([])`；用例里在发送消息前自行 `ctx.stub.reset([...])`。
- 脚本步骤：
  - `{ type: 'text', content }` 最终回答
  - `{ type: 'tool_call', name, arguments }` 单工具调用
  - `{ type: 'tool_calls', calls: [...] }` 同轮多个工具调用
  - `{ type: 'error', status, message }` 返回 HTTP 错误
  - 任意步骤可加 `repeat: N`：连续 N 次请求都返回同一步（SDK 会重试一次，
    模型失败类用例必须让重试也失败）
- 审批：写操作才触发（只读命令按策略自动放行），用 `approveOnce(ctx)` / `maybeApprove(ctx)`。
- 会话标题必须唯一（用 `Date.now()` 后缀），以便在侧栏定位。

## 报告

`e2e/reports/<runId>/report.md`（人读）与 `report.json`（机器），失败项附截图和错误堆栈。退出码：0 全通过，1 有失败，2 环境/启动失败。

## 当前覆盖

| 套件 | 状态 |
|---|---|
| A 用户旅程 | A1 单轮问答、A2 工具+审批、A4 停止打断、A7 草稿/重启恢复、A11 越界目录审批（含始终允许）、A12 工作区自动授权（6/6） |
| B 主机场景 | B1 持久会话、B5 常驻 Agent 端点、B6 未知主机、B9 输出截断、B10 超时重建、B11 sudo、B12 二进制输出、B13 只读白名单、B15 同主机并发、B16 Agent 取消传播；B2/B3/B4/B7/B8 需专用环境（10 通过 / 5 跳过） |
| C 失败注入 | C1 模型 5xx、C2 模型 429、C3 运行中重启后端；C4/C5/C7 需要锁/磁盘/等待环境（3 通过 / 3 跳过） |
| D 并发容量 | D1 三运行并行、D2 保活上限 8、D3 320 条消息长会话、D4 5200 事件快照、D5 20 次切换无泄漏（5/5） |
| E 功能矩阵 | E1 goal、E2 子 Agent、E3 客户端提问、E4 MCP、E5 附件、E6 压缩、E7 模型切换、E8 工作区隔离、E9 SQLite 数据源、E10 Prometheus、E11 Wiki、E12 智能体提示词（12/12） |
| F 平台打包 | F1 Electron 启动、F2 打包产物、F3 子窗口隔离、F5 更新桥接、F6 本地更新源检查（5 通过）；F4 需 Windows（1 跳过） |

B 套件依赖 `config/hosts.env`（默认 `E2E_HOST_KEY=xinjiapo`），命令均为只读；主机登记只写入临时数据库。
D3/D4 通过 `lib/seed.py` 直接向临时库播种（按“每轮一个 run”的真实形态），不依赖真实模型。
E 套件全部使用桩模型；E4 的子进程是仓库内的 `fixtures/mcp-echo-server.mjs`，E10 在用例内起一个本地假 Prometheus。
E9 只覆盖 SQLite（MySQL/PostgreSQL/Redis 需要外部实例），E5 的附件通过 API 上传、界面只断言附件名展示。

F 套件说明：
- 桌面端后端固定占 8787；运行前若端口已有监听（你自己的客户端），用例直接跳过，不会连接真实实例。
- 数据目录与配置通过 `OPS_AGENT_USER_DATA_DIR` / `OPS_AGENT_ENV_FILE` 指向临时目录，后端使用临时 SQLite。
- F1/F3 会自动执行一次 `npm run build`（可用 `E2E_SKIP_BUILD=1` 复用现有产物）。
- F2 需要先运行 `npm run dist:app` 生成 `webui/release/mac-arm64/*.app`；打包时机由用户决定。
- F4 需要 Windows 环境；F5 验证更新 IPC 与关于页，F6 用本地静态源验证真实 feed 检查；真实下载/替换需打包产物与签名。
- 8787 残留清理：F 套件启动前与关闭桌面端超时后，只清理“打开的文件位于 `ops-e2e-*` 临时目录”的监听进程；用户自己的客户端不会被杀，仍按端口占用跳过。

用例全清单见仓库根目录 `system-test-matrix.md`。
