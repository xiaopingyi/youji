# remote-ops-agent 全量迁移到 Node：详细方案

> 历史记录：Python `backend/` 已于 2026-11-16 删除，本文中的 Python 路径、用例数与差分脚本仅作迁移过程留档，不再可执行。

- 状态：可执行草案 v2（未提交）
- 分支：`feat/node-backend-migration`（从 `vertical/ops` 切出）
- 基线日期：2026-11-12
- 基线提交：`daa3cb3 chore(ci): drop obsolete PostgreSQL E2E workflow`
- 本版变更：v1 推荐"混合渐进、Python 长期做工具 worker"；v2 按用户要求改为**全量迁移**——最终交付物中不包含 Python 运行时、Python 源码与 PyInstaller 产物。实施过程仍采用分域切换，但终态是 100% TypeScript/Node。

---

## 执行进度（持续更新）

| 模块 | 状态 | 证据 |
|---|---|---|
| P0 契约冻结 | 已完成 | `contracts/routes.json`（306）、`routes.unique.json`（306 method+path / 241 路径）、`events.json`（23 UI 事件）、`tools.json`（54）、`schema.sql`（88 表）、`gate_decisions.json` |
| P1 Node 骨架 | 已完成 | `node/` npm workspace；Fastify `/api/health`；Bearer 鉴权；错误/404 契约 |
| P1 存储核心 | 已完成 | 88 表 Drizzle 映射；sessions/runs/approvals/settings/workspaces/knowledge/memory/audit 仓储 |
| U03 会话/运行 | 已完成首切片 | 会话/运行/SSE/审批/恢复；工作区/记忆、library/附件、usage/ref/checkpoint、agents/评测、策略、OTP/自定义工具/MCP、服务器/接入节点/链路/交互流程 |
| U04 策略 Gate | 已完成纯逻辑 | gate 27、leases 17、approvals 25、命令决策 15 tests；黄金快照回放待 tree-sitter 接入 |
| U05 命令安全 | 骨架完成 | parser 16、readonly 35、规则匹配 17、命令决策 15 tests；tree-sitter 待接入 |
| U06 工具目录 | 已完成首切片 | BM25/RRF 25、内置诊断 12、MCP 12、命令工具 15 tests |
| U07 模型/运行 | 已完成核心 | 模型 14、循环 16、executeRun 10、Worker 10、运行时 9 tests |
| U08 连接层 | 已接入 OTP/跳板/tssh 连接 | 系统 ssh 33、子进程 13、known_hosts 23、TOTP 22、ssh2 22 tests；OTP、ssh2 多跳密码/OTP 跳板、ssh -J、tssh 连接脚本已通；交互录制（PTY + 步骤草稿）与 tssh 持久命令通道已接入 |
| U10 知识 | 已完成首切片 | 检索 21、知识仓储 14、知识 API 15 tests |
| U12 设置 API | 已完成首切片 | app settings + provider/model CRUD 17 tests |
| U11 运维域 | 部分完成 | 记忆 23、审计 15、Wiki 22/14、备份 17、巡检 11/10、监控 12/10、自动化 9/7、被控 Agent 13/8、变更 10、数据源/修复 6 tests |
| U15 桌面托管 | 首切片 | Electron `OPS_AGENT_BACKEND=node` 分支；esbuild bundle 冒烟通过；Electron ABI 待验证 |
| 测试门禁 | 已建立 | Node：typecheck 0 错误 + **1206 tests**；路由契约覆盖 **306/306**；Python：**1024 passed / 36 skipped** |
| 远端执行链路 | 文件/备份已接 | SFTP + 命令通道；备份/恢复/删除/清理、变更回滚、11 个 Agent 工具；跳板/OTP/tssh 仍待接入 |

**下一步**：真实密码/跳板/堡垒机主机的 E2E（需配置环境）、完整 electron-builder 打包与安装验证；随后删除 backend/（需用户确认）。

---

## 0. "全量迁移"的定义

本方案的"全量"指以下五条同时成立：

1. **运行时全量**：安装包里没有 `ops-agent-backend`（PyInstaller ELF/Mach-O）、没有 `.venv`、没有 Python 解释器，也没有任何"拉起 Python 子进程"的分支。
2. **代码全量**：`backend/src` 下 230 个 Python 文件、81,564 行业务代码全部由 TS 实现替代；`agent_ext_workspace` 一并迁移。
3. **接口全量**：241 条唯一 API 路径、SSE 事件、审批/租约/工具 Schema、错误码全部由 Node 实现，前端不感知后端语言。
4. **测试全量**：938 个 Python 测试函数对应的行为，在 Node 侧有可追溯的等价用例；6 个 E2E suite 全部迁移。
5. **构建全量**：`uv sync`、PyInstaller、Python 签名脚本从发布链路移除；发布只依赖 Node + Electron Builder。

迁移期允许 Python 以**只读对照实现（oracle）**存在：用于生成黄金用例、跑差分、在出现未解释差异时定位。它不进安装包，不接生产流量，在 P8 删除。

"不做"的部分也要说清楚：

- 不重写 React 前端（前端本来就是 TS/TSX，只做协议与启动方式适配）。
- 不恢复 PostgreSQL/多租户（当前已冻结）。
- 不顺手新增业务功能。
- 不追求逐行翻译；追求行为等价。

---

## 1. 结论摘要

**技术结论：可行，但这是一次重写级工程，不是"换壳"。**

- 规模：8.2 万行后端 + 4.4 万行测试；88 张表；241 条唯一路径（306 个 method+path）；54 个 Tool 定义（含任务/子 Agent/工作区/配置工具）+ MCP/自定义工具；SSH 栈含密码、密钥、Agent、多跳、堡垒机菜单、OTP。
- 粗估：**18–22 人月**（约 360–440 人日）。4 人并行约 **26–30 周**；3 人约 **32–36 周**。
- 三个不可压缩的关键路径：**存储契约**、**命令安全语义**、**SSH/堡垒机方言**。这三块必须先做、做透；其余模块可以并行。
- 推荐实施方式：**契约先行 + 绞杀式分域切换**。终态全量 Node，但中间任何一周都不出现"两套后端都写库"。
- 不推荐：在新分支上一口气重写 8 万行，最后一天整体切换。审批、租约、灾难命令、无人值守这些安全语义无法靠"重写一遍"保证。

**收益与代价要对齐预期：**

| 维度 | 迁移后得到 | 迁移付出 |
|---|---|---|
| 语言/类型 | 前后端同语言，契约可生成 TS 类型 | 8 万行重写 + 4.4 万行测试移植 |
| 分发 | 去掉 PyInstaller sidecar，安装包更小、启动链路更短 | 重做打包、原生模块 ABI、签名公证 |
| 招聘/协作 | TS 全栈，候选人池更大 | 团队需要补 Node 并发/SSE/原生模块经验 |
| 生态 | MCP TS SDK、JS 插件、npm 工具可直接用 | 需要治理 npm 供应链 |
| 性能 | 冷启动可能更快；CPU 密集任务未必更快 | 嵌入/分词/大文本处理要移入 worker_threads |
| 风险 | 长期维护单一工具链 | 迁移期安全语义漂移是最高风险 |

如果目标只是"桌面端一套语言"，全量迁移的性价比一般；如果目标是"以这个核心继续孵化多个 Agent、并开放 JS 插件生态"，全量迁移才有明显正收益。

---

## 2. 基线（迁移前必须冻结的数字）

| 项 | 数值 | 口径 |
|---|---:|---|
| Python 业务代码 | 230 文件 / 81,564 行 | `backend/src`，排除 `__pycache__` |
| Python 测试 | 139 文件 / 44,262 行 / 938 个测试函数 | `backend/tests` |
| E2E | 6 个 suite（a–f）/ 约 4,200 行 | `e2e/suites` |
| 前端 | 129 文件 / 49,655 行 | `webui/src` |
| API | 306 个路由装饰器 / **241 条唯一路径** / 306 个 method+path / 13 个 Router | `backend/src/ops_agent/api_routers` |
| 数据表 | **88 张** | SQLAlchemy `__tablename__` 去重 |
| Tool 定义 | 54 个（其中 31 个服务端运营工具，另有 2 个客户端演示工具） | `core/tools`、`tools.py`、`local_tools.py`、`container_tools.py`、`ops_toolkit.py` 等 |
| 其他工具 | `search_tools`、`dispatch_subagent`、`run_shell`、`workspace_*`、MCP、自定义 HTTP、客户端工具 | 运行时注册 |
| Electron | 33.2.0（内置 Node 20.18） | `webui/package.json` |
| 后端进程 | FastAPI + Worker 线程，单进程 `desktop` 模式 | `ops_agent/cli.py` |
| 存储 | 仅 SQLite（WAL、foreign_keys、busy_timeout=5000） | `core/db/engine.py` |
| 打包 | PyInstaller + electron-builder + hdiutil | `backend/packaging`、`webui/scripts` |

模块级分布（按前两级目录聚合）：

| 模块 | 行数 | 文件数 | 说明 |
|---|---:|---:|---|
| `ops_agent/ops` | 13,001 | 22 | Wiki、监控、备份、巡检、变更、修复、数据源、采集、报告、被控 Agent |
| `ops_agent/repositories` | 10,913 | 29 | 29 个仓储，SQL 集中地 |
| `ops_agent/api_routers` | 7,045 | 14 | 239 条路由 |
| `ops_agent/settings` | 6,186 | 11 | 模型/连接/服务器/文件设置 |
| `core/db` + `ops_agent/db` | 4,232 | 28 | 模型与幂等迁移 |
| 其余 `ops_agent/*` | 约 11,000 | — | worker、command_policy、tssh、local_tools、external_tools 等 |
| `core/*` | 约 25,000 | — | graph、executor、policy、context、RAG、memory、MCP、SSH |
| `agent_ext_workspace` | 约 1,500 | 6 | 工作区扩展 |

---

## 3. 迁移单元清单（U01–U18）

每个单元是一个可独立合并、独立验收的有界上下文。LOC 为参考值，估算单位为**人日（pd）**。

| 编号 | 迁移单元 | 现有规模 | Node 目标 | 难度 | 对照 oracle | 估算 |
|---|---|---|---:|---|---|---:|
| U01 | 运行时骨架 | API 装配、配置、鉴权、日志、错误模型 | Fastify + Zod + pino + DI 容器 | 中 | 路由清单、错误响应 | 12 |
| U02 | 存储与迁移 | 88 表、29 仓储、幂等 ALTER | Drizzle + better-sqlite3 + 迁移 runner | 高 | DDL diff、仓储测试 | 45 |
| U03 | 会话/运行/事件 | sessions、runs、session_events、run_events、TaskState、SSE | 状态机 + 事件总线 + SSE | 高 | 事件序列黄金用例 | 30 |
| U04 | 审批/租约/Gate | gate.py、leases.py、approvals、预算 | 确定性策略引擎 | 极高 | `gate_decisions.json` 全量回放 | 20 |
| U05 | 命令安全 | command_policy 1,671 行 + bash 解析 980 行 + shell_readonly 1,048 行 + shell_safety | tree-sitter-bash + 规则引擎 + 只读证明 | 极高 | 76 条命令 corpus + 畸形输入 | 30 |
| U06 | 工具系统 | ToolCatalog、54 个 Tool 定义、MCP、自定义 HTTP、客户端工具、子 Agent | 注册表 + BM25/RRF + MCP TS SDK | 高 | 工具检索与执行用例 | 25 |
| U07 | 编排与模型 | graph 1,059、executor 1,125、loop、context、预算、计量 | LangGraph.js 或自研状态机 + 模型适配 | 极高 | 真实模型 E2E + 中断恢复 | 40 |
| U08 | 连接与 SSH | paramiko、系统 ssh、tssh、堡垒机、OTP、交互流程 | ssh2 + 子进程 + otplib + 链路引擎 | 极高 | 真机回归（hw-253/254、kaizhou、canlian） | 35 |
| U09 | 工作区与本地工具 | workspace 5 工具、目录 jail、附件、剪贴板 | node:fs + realpath 校验 | 中 | 越界/软链用例 | 12 |
| U10 | 知识/RAG/记忆 | embedding、rag、project_memory、documents/chunks | HTTP 嵌入 + FTS5 + 余弦 + 版本化 | 中高 | 检索评测集 | 20 |
| U11 | 运维域 | ops 13k 行（Wiki/监控/备份/巡检/变更/修复/数据源/报告/被控 Agent） | 领域服务 + 后台任务 | 高 | 领域 E2E | 45 |
| U12 | 设置中心 | 78 条路由、加密、模型元数据、连接管理 | 设置服务 + SecretBox 等价 | 中高 | 设置回归 + 密钥不回显 | 15 |
| U13 | API 路由层 | 239 条路径、请求/响应模型 | Fastify 路由 + Zod schema | 中 | OpenAPI 契约测试 | 15 |
| U14 | Worker 与调度 | 认领、同会话串行、看门狗、定时、保留策略 | 独立 Worker 进程 | 高 | 并发/重启/取消用例 | 10 |
| U15 | 桌面与打包 | Electron main、PyInstaller、签名、DMG/NSIS | utilityProcess + esbuild + Builder | 中高 | 安装/升级/回滚 | 20 |
| U16 | 测试与差分 | 938 测试 + 6 E2E | vitest + 差分 harness + 混沌 | 高 | 全量 | 35 |
| U17 | 前端适配 | 启动方式、健康检查、事件类型 | 最小改动 | 低 | 浏览器/E2E | 5 |
| U18 | 删除 Python 与收尾 | 构建、CI、文档、诊断 | 单一工具链 | 中 | 发布检查 | 8 |
| | **合计** | | | | | **422 pd ≈ 21 人月** |

依赖顺序：

```text
U01 → U02 → U03 → U04/U05 → U06/U08 → U07 → U11/U12/U13 → U14/U15 → U16 → U18
                     └────────── U09/U10 可与 U06 并行 ──────────┘
```

U04/U05 是安全关键路径；U02 是所有单元的地基；U16 的差分 harness 必须在 P0 就成形，否则后期无法判断"等价"。

---

## 4. 目标架构

### 4.1 进程模型

```text
Electron main (Node 22 / Electron ≥37)
  ├─ BrowserWindow + updater + 单实例锁
  ├─ utilityProcess "api"      ← Fastify 监听 127.0.0.1:8787，保留现有 HTTP+SSE 契约
  ├─ utilityProcess "worker"   ← 认领 run、执行 Agent、后台任务、定时任务
  └─ worker_threads pool       ← tree-sitter 解析、BM25、摘要、文件扫描等 CPU 任务

Renderer (React) ── HTTP + SSE ──> 127.0.0.1:8787（与现在完全一致）
SQLite（userData/ops-agent.db）── WAL ── api 与 worker 各自持有连接，写操作由 worker 串行
```

关键约束：

1. **保留 HTTP + SSE**。前端已有完整的 239 路由客户端与事件订阅逻辑；改成 Electron IPC 会额外制造一次前端重写，不在本次范围。
2. **API 与 Worker 分进程**。保留现有"API 进程 + 后台 worker"的心智模型；Node 单线程不能被长任务阻塞，worker 独立进程也让崩溃隔离和重启更简单。
3. **单写者**。所有 run 状态迁移、事件追加、审批/租约写入由 worker 串行；API 只做查询与"入队"写入。SQLite WAL + `BEGIN IMMEDIATE` 保证认领原子性。
4. **SSE 背压**。事件先写 `run_events` 再推送；订阅端按 `Last-Event-ID` 补发；慢客户端只读库，不占内存队列。
5. **审计与日志先于优化**。每个 run 的决策链（gate → approval → lease → execute）必须有结构化日志，否则差分无法定位。

### 4.2 仓库布局

```text
remote-ops-agent/
  contracts/
    openapi.json                 # 由 Node 路由生成，P0 先手写冻结
    sse-events.schema.json       # 事件 kind + payload
    tool-schema.schema.json      # 工具元数据
    gate-decisions.json          # 策略判定黄金集
  node/
    packages/
      contracts/                 # 共享类型、Zod schema、错误码
      core-db/                   # Drizzle schema、迁移 runner、仓储
      core-policy/               # gate、lease、command policy、shell parser
      core-tools/                # ToolCatalog、内置工具、MCP、自定义 HTTP
      core-agent/                # 状态机、模型适配、上下文、预算、子 Agent
      core-connect/              # ssh2、系统 ssh、tssh、堡垒机、OTP、链路
      vertical-ops/              # Wiki/监控/备份/巡检/变更/修复/数据源/通知
      server/                    # Fastify 路由装配
      worker/                    # run 执行器、调度、后台任务
      desktop/                   # utilityProcess 入口、健康检查、日志落盘
    package.json                 # npm workspaces
    tsconfig.base.json
  webui/                         # 不变；只改 electron/main.cjs 的启动分支
  e2e/                           # 迁移期双跑，P8 只留 Node
  backend/                       # 迁移期 oracle；P8 删除
```

### 4.3 运行模式

| 模式 | 用途 | 进程 |
|---|---|---|
| `desktop` | 安装包默认 | Electron main + api + worker |
| `dev-web` | 本地开发 | `node --watch` api + worker，Vite 5174 |
| `server`（可选） | 单机服务端 | api + worker，绑定 127.0.0.1 或显式 host |
| `oracle` | 仅迁移期 | 现有 Python 后端，只读/差分 |

---

## 5. 技术选型与 Phase 0 决策门

| 领域 | 选择 | 理由 | 备选 |
|---|---|---|---|
| 语言 | TypeScript strict + ESM | 类型、可维护性 | — |
| 运行时 | Electron ≥37（内置 Node 22） | 与 utilityProcess 同源；`node:sqlite` 可用性更好 | 保留 Electron 33 + Node 20.18 |
| HTTP | Fastify + Zod + `@fastify/swagger` | 轻、schema 驱动、测试友好 | Hono / NestJS |
| ORM | Drizzle ORM + better-sqlite3 | SQL 可控，能表达 88 张表与索引 | Kysely / Prisma |
| 队列 | SQLite `UPDATE ... RETURNING` 认领 | 保持现有语义，不引入 Redis | BullMQ |
| 编排 | 先 spike `@langchain/langgraph`（JS） | 现有 interrupt/resume/checkpoint 与 LangGraph 强耦合 | 自研显式状态机 |
| 模型 | `openai` + `@anthropic-ai/sdk` + fetch | 兼容现有内网网关与 Claude 适配 | 纯 fetch |
| MCP | `@modelcontextprotocol/sdk` | 官方 TS SDK，替代手写 JSON-RPC | 保留手写客户端 |
| SSH | `ssh2` + `child_process`（系统 ssh/tssh） | 密码/密钥/Agent 与既有方言 | 仅子进程 |
| Shell 解析 | `web-tree-sitter` + `tree-sitter-bash` WASM | 无原生编译，Electron 打包简单 | 原生 tree-sitter |
| OTP | `otplib` | TOTP/HOTP 标准实现 | 手写 HMAC |
| 定时 | `croner` | 轻量、时区明确 | node-cron |
| YAML | `yaml` | 与 PyYAML 行为接近 | js-yaml |
| RAG | HTTP 嵌入 + SQLite FTS5 + JS 余弦 | 不引入 numpy；可后续接 sqlite-vec | 向量库 |
| 加密 | `node:crypto` AES-256-GCM + 0600 | 与 SecretBox 对齐 | keytar |
| 日志 | `pino` + 脱敏 serializer | 结构化、低开销 | winston |
| 测试 | `vitest` + `fastify.inject` + 临时 SQLite | 快、TS 原生 | jest |
| 打包 | esbuild → single bundle + Builder | 去掉 PyInstaller | rolldown |

### 5.1 六个必须通过的 spike（P0 结束前）

| # | 问题 | 通过标准 | 不通过的处理 |
|---|---|---|---|
| S1 | LangGraph.js 能否等价复现 interrupt/resume/checkpoint/流式 | 用 5 个黄金会话跑通：审批中断、客户端工具中断、取消、预算停止、重启恢复；checkpoint 可跨进程读 | 自研状态机（节点少、状态明确，反而更可控） |
| S2 | ssh2 能否覆盖密码、keyboard-interactive OTP、多跳、堡垒机菜单 | 对 hw-253（跳板+堡垒机）、hw-254（多跳）、kaizhou（tssh）三条链路真机通过 | 保留"系统 ssh/tssh 子进程"为主路径，ssh2 只做密码认证 |
| S3 | web-tree-sitter 对 bash 的判定是否与 Python 一致 | 76 条 corpus + 20 条畸形/超限输入，allow/ask/deny 与 reason 完全一致 | 保留 Python 解析器作为迁移期旁路，延后替换；或引入原生绑定 |
| S4 | Drizzle 能否无损表达 88 张表 | 从现有库导出 DDL，Drizzle 生成 DDL 后逐表 diff：列、类型、默认值、索引、外键、唯一约束 0 差异 | 迁移 runner 直接执行冻结 SQL，Drizzle 只做查询映射 |
| S5 | better-sqlite3 在 Electron ABI 下的构建与升级 | `electron-rebuild` 后 api/worker 均能打开 WAL 库；DMG/NSIS 可启动 | 改用 `node:sqlite` 或 sql.js（性能待测） |
| S6 | SSE 在 Node 下的断线重连与背压 | 200 并发订阅、断网 30s 重连、`Last-Event-ID` 补发、keep-alive 均正常 | 降级为轮询 + 事件表游标 |

任何一个 spike 不通过，都必须在 P0 结束前调整方案并记录 ADR；不允许带着"以后再修"进入 P1。

---

## 6. 迁移单元详细设计

### 6.1 U01 运行时骨架（12 pd）

**现状**：`api.py` 装配 FastAPI，`core/config.py` 读环境变量，`core/api_auth.py` 校验 Bearer，日志用标准 logging + 脱敏 filter。

**Node 实现**：

- `createServer(ctx)`：注册 CORS、Bearer 鉴权、请求 ID、错误序列化、健康检查 `/api/health`。
- 配置对象一次性解析（环境变量 + `~/.ops-agent-dev` 等目录），启动时校验，失败即退出并写明确错误。
- 错误模型：`{error: {code, message, details?}}`，与现有响应保持一致；内部异常不泄露路径/密钥。
- 日志：pino，字段 `run_id/session_id/tool/decision`；脱敏 serializer 覆盖 `authorization`、`api_key`、`password`、`token`、`secret`。
- 进程生命周期：SIGTERM 优雅关闭（停止认领 → 等在途 run → 关闭 SSE → 关库）。

**等价判据**：239 条路由的 404/401/422/500 形态一致；`/api/health` 字段一致；日志中不出现明文密钥。

### 6.2 U02 存储与迁移（45 pd）

**现状**：SQLAlchemy 模型 + `create_all` + 手写幂等 `ALTER`；88 张表；29 个仓储；SQLite WAL/外键/busy_timeout。

**Node 实现**：

1. 从真实库（副本）导出 `sqlite_master`，生成基线 DDL，作为 `contracts/schema.sql` 冻结。
2. Drizzle schema 按域拆分：`conversation.ts`、`runs.ts`、`ops.ts`、`knowledge.ts`、`settings.ts`、`connections.ts`、`memory.ts`、`wiki.ts`、`automation.ts` 等。
3. 迁移 runner：`schema_migrations(version, applied_at, checksum)`；启动时按序执行；必须复现现有"补列/补表"逻辑，且对旧库幂等。
4. 仓储层：一个仓储一个 TS 文件，接口与 Python 仓储方法对齐；SQL 只在仓储内出现。
5. 事务：run 认领、审批决策、事件追加、会话状态同步使用显式事务；禁止跨仓储隐式提交。
6. 一致性校验脚本：表数、列数、索引、外键、关键行数、抽样行哈希。

**等价判据**：

- 对同一份库副本，Node 启动前后 `sqlite_master` 完全一致（除 `schema_migrations`）。
- 29 个仓储的 CRUD/查询用例全部通过；分页、排序、时间字段（UTC）一致。
- 旧库升级路径：从 5 个历史版本快照启动成功。

**风险**：SQLAlchemy 的默认值/类型亲和性（如 JSON、DateTime、Boolean）与 SQLite 实际存储可能有细微差异；必须用真实数据副本验证，不能只看模型定义。

### 6.3 U03 会话/运行/事件/TaskState（30 pd）

**现状**：Session=任务，Run=执行段；`session_events` 是事实源，`messages` 是投影；`run_events` 驱动 SSE；TaskState 物化视图包含 goal/constraints/decisions/plan/artifacts/open_questions/summary；同会话串行、跨会话并发；取消/看门狗/审批过期清扫。

**Node 实现**：

- `SessionService`、`RunService`、`EventStore`、`TaskStateReducer` 四个模块。
- 状态机：`queued → running → waiting_approval | waiting_client | succeeded | failed | cancelled | budget_exceeded`；迁移集中在 reducer，禁止散落。
- 事件写入与 SSE 解耦：先 `appendEvent()` 返回 seq，再 `bus.emit()`；订阅端从库里按 seq 补。
- 投影：`messages` 由 `session_events` 投影生成；编辑/删除/插话/排队都走事件，不直接改投影。
- 取消：API 置取消标记 → worker 在下一次工具边界检查 → 杀在途子进程 → 写终态事件。
- 看门狗：每 15s 扫 `waiting_approval` 过期、`running` 心跳超时、孤儿 run。
- 上下文接口：`GET /context`、`POST /context/compact` 复用同一投影逻辑。

**等价判据**：审批中断/恢复、客户端工具中断/恢复、取消、排队、插话、重启恢复、并发串行、过期清扫 8 类黄金用例事件序列一致。

### 6.4 U04 审批/租约/Gate（20 pd）

**现状**：`evaluate_tool_call()` 的判定顺序是硬语义：

```text
元工具 → 灾难命令硬拒绝 → 无人值守 fail-closed → 客户端工具
→ 资源绑定校验 → required_mode 硬门 → 边界检查 → policy decide
→ 只读证明/租约 → taint 升级
```

租约只允许 `service` 或 `dir + file.write/file.backup`；有每小时使用上限与 7 天过期；审批指纹绑定工具、主机、规范化参数、文件哈希、策略修订号。

**Node 实现**：

- `evaluateToolCall(input): GateDecision` 纯函数，无 IO；所有上下文显式传入。
- 决策结果包含 `{action: allow|ask|deny, code, reason, risk, metadata}`，code 与 Python 完全一致。
- 审批记录：`approval_id` + 指纹；恢复执行前重新判定，不信任旧决策。
- 租约：`buildCapabilityScope()` 与 `leaseMatches()` 逐字段移植；预算窗口用 DB 计数，不用内存。
- 过期：worker 15s 清扫，过期即结束 run 并写事件。

**等价判据**：`backend/tests/fixtures/gate_decisions.json` 全量回放，action/code/reason 0 差异；19 条安全不变量各有专项测试（见第 8 节）。

**这是全项目最不能"顺手优化"的模块。** 任何顺序调整都必须先改 Python oracle、更新黄金集，再改 Node。

### 6.5 U05 命令安全（30 pd）

**现状**：三层。

1. `command_policy.py`（1,671 行）：规则模型、路径匹配、子命令/flag 解析、风险分级、决策。
2. `command_policy_bash.py`（980 行）：tree-sitter-bash 解析，管道/重定向/命令串联/变量展开限制，docker exec 只读判定。
3. `shell_readonly.py`（1,048 行）+ `shell_safety.py`：只读证明、灾难命令识别、路径边界。

**Node 实现**：

- `web-tree-sitter` 加载 `tree-sitter-bash.wasm`；解析结果转成统一的 `CommandNode` 树。
- 规则引擎照搬：可执行名归一化、flag 归一化、path matcher（prefix/glob）、critical/sensitive path、SQL 写语句识别、system hits。
- 只读证明：只对策略无法静态确认的命令启用；证明失败一律升 ask。
- 灾难命令：硬拒绝集合（`rm -rf /`、`mkfs`、块设备 dd、关机、根目录 chmod 等）在 Gate 最前面，不创建审批。
- 边界：`run_command` 白名单、`run_shell` 仅 full、工作区 realpath jail、命令超时、输出截断。
- 安全阀：解析失败、超节点数、超深度、动态变量、相对路径 → 默认拒绝/升 ask。

**等价判据**：

- 76 条命令 corpus 的 action/reason 完全一致。
- 20 条对抗输入（嵌套 bash -c、`$()`、heredoc、`find -exec`、docker 写子命令、sudo 提权、超长命令）判定一致。
- 8KB/256 节点/16 层边界行为一致。
- 灾难命令在任何权限模式下都不执行、不生成审批。

### 6.6 U06 工具系统（25 pd）

**现状**：`Tool` 元数据含 `source/domain/tags/read_only/destructive/version/defer_loading/required_mode/executor`；`ToolCatalog` 聚合内置/MCP/自定义；BM25 + 向量 RRF；目录 ≤10 全量暴露，否则延迟加载 + `search_tools`；MCP 为手写 stdio JSON-RPC；自定义 HTTP 工具有 allowed_hosts/SSRF 防护；客户端工具走 interrupt。

**Node 实现**：

- `ToolRegistry` + `ToolCatalog`：同一份元数据 schema；检索先 BM25，`search_tools` 时再走向量并 RRF 融合。
- 54 个 Tool 定义逐一移植（运营工具优先）；工具描述、参数 schema、`read_only/destructive/required_mode` 保持。
- MCP：改用官方 TS SDK，保留 `mcp__server__tool` 命名、超时、冷却、审批映射；stdio 优先，HTTP/SSE 作为后续扩展。
- 自定义 HTTP：方法白名单、Header 加密、allowed_hosts、禁内网/元数据地址；只读测试只允许 GET。
- 客户端工具：`executor=client`，走暂停/回传，不进审批记录。
- 子 Agent：同步嵌套，过滤审批/客户端/递归工具，用量计入父 run。
- JSON Schema：Draft 2020-12，ajv 保存时 + 运行时双校验。

**等价判据**：工具目录接口字段一致；工具定义的输入输出/错误码一致；BM25 Top-K 在固定语料上与 Python 一致或差异可解释；MCP echo/write 审批行为一致。

### 6.7 U07 编排、模型与上下文（40 pd）

**现状**：LangGraph `call_model ↔ execute_tools` 循环 + interrupt；手写 `run_agent` 用于子 Agent/CLI/评测；流式 `assistant_thinking/assistant_delta`；上下文投影 + LLM 增量摘要 + 确定性兜底；预算（token/时长/工具次数/费用）；模型元数据自动识别。

**Node 实现**：

- **S1 通过**：LangGraph.js 直接映射现有节点；checkpoint 用 SQLite saver；interrupt 语义逐条验证。
- **S1 不通过**：自研状态机 `while (steps < max) { model → tools → ... }`，显式中断点，checkpoint 存 `{messages, pendingToolCalls, pendingApproval, budget}`；反而更容易控制。
- 模型适配层：OpenAI 兼容（含内网网关）、Anthropic；流式增量与 `reasoning` 分通道；错误分类（限流/超时/上下文超限/鉴权）。
- 上下文：token 估算（字符级，先保持一致）、投影、压缩检查点、大结果 gzip ref、附件注入、项目记忆注入。
- 预算：run 级计数，超限不再调模型，直接确定性总结；`budget_exceeded` 后可自动压缩续跑一次。
- 计量：usage_records + cost_usd；A/B 评测保留。

**等价判据**：真实模型 8 个场景（只读问答、带工具、审批、客户端工具、子 Agent、预算停止、压缩续跑、重启恢复）行为一致；SSE 事件种类与顺序一致；token 估算偏差在可解释范围。

### 6.8 U08 连接与 SSH（35 pd）

**现状**：系统 ssh（key/agent）、paramiko（password/keyboard-interactive）、tssh 兼容、连接链路（目标/接入节点/堡垒机）、known_hosts TOFU、OTP、交互流程（共享 profile + 变量）、终端会话。

**Node 实现**：

- 统一 `ConnectionPlan`：目标 + 链路（多跳）+ 认证方式 + 交互流程 + 超时。
- 系统 `ssh` 子进程：保留 `-J`/ProxyCommand、tty、known_hosts、`BatchMode` 等现有参数。
- `ssh2`：密码、keyboard-interactive（OTP 自动填充）、SFTP；主机指纹 TOFU 写 `known_hosts`，变化即拒绝。
- 堡垒机：资源匹配（IP/名称）、菜单交互、`root` 选择、确认步骤；交互流程按变量展开。
- tssh：复用本机配置的 native 模式，继续走子进程，不重写 tssh 协议。
- 终端：PTY 尺寸、编码、断线重连、输出流式回传。

**等价判据**：三条真机链路（hw-253 跳板+堡垒机、hw-254 多跳、kaizhou tssh）全部通过；密码/密钥/Agent 三种认证通过；OTP 成功与失败路径一致；指纹变化被拒。

**风险最高**：paramiko 的键盘交互、通道复用、SFTP 细节与 ssh2 不完全等价。必要时保留"系统 ssh 子进程"为主路径，ssh2 只做密码认证。

### 6.9 U09 工作区与本地工具（12 pd）

- `workspaces` 表、多文件夹、补充说明、排序。
- 工具：`workspace_list/read/search/write/shell`；路径限制在多根内，`realpath` + 防符号链接逃逸。
- 写文件默认审批；本地命令始终审批；工作区缺失/停用/目录不存在 → 运行失败并提示。
- 附件：Base64 JSON 上传（10MB）、文本注入、二进制可下载、剪贴板粘贴。
- 目录浏览：`/api/workspaces/browse` 仅列目录，不读内容。

**等价判据**：越界路径、软链逃逸、缺失目录、10MB 边界、粘贴上传全部一致。

### 6.10 U10 知识与项目记忆（20 pd）

- 文档：项目/工作区隔离 + 全局；chunk、embedding、归档。
- 检索：关键词 + 向量 RRF；Top-K；来源引用。
- 项目记忆：entries/revisions/sources/jobs/suppressions；run 前自动注入；后台抽取、冲突待确认、遗忘、归档。
- 嵌入：HTTP 服务，超时/失败降级到关键词；缓存按 `base_url|model|text hash`。
- SQLite FTS5 作为关键词索引；向量仍存 JSON 或 BLOB，Python 侧余弦。

**等价判据**：固定评测集的 recall@k 与 Python 差异可解释；记忆版本化/冲突/遗忘用例一致。

### 6.11 U11 运维域（45 pd）

`ops_agent/ops` 21 个文件，按域拆分：

| 子域 | 现有文件 | 迁移要点 |
|---|---|---|
| Wiki | `wiki.py` 1,650、`ai_wiki.py` | 页面/版本/链接/证据；采集、快照、AI 补全；Markdown/DOCX 导出 |
| 监控 | `monitoring.py` 1,118、`connectors.py` | 监控源、采样、指标、告警、升级规则；Prometheus/Zabbix |
| 巡检 | `checks.py` 1,823 | 检查规则、执行、结果、异常豁免 |
| 备份 | `backup.py`、`retention.py` | 备份规则、制品、恢复、清理计划、预留 |
| 变更 | `changes.py` | 批次/步骤、逐台审批、执行记录 |
| 修复 | `remediation.py` | 自动修复策略、finding、执行 |
| 数据源 | `data_sources.py`、`data_source_metrics.py` | 连接、查询、执行记录、指标 |
| 采集/观测 | `collectors.py` 1,325、`observations.py` | 采集批次、事实、证据、outbox |
| 被控 Agent | `agent_transport.py` 995、`jobs.py` | enroll/heartbeat/claim/job 数据、上传 |
| 报告 | `reports.py` | 巡检/监控报告生成 |
| 动作 | `actions.py`、`remote_files.py`、`trusted_scripts.py` | 受控动作、远程文件、可信脚本 |
| 清理 | `upload_cleanup.py`、`scope.py` | 上传清理、范围解析 |

**等价判据**：每子域至少 1 条 E2E；后台任务在重启后不重复、不丢失；报告内容字段一致。

### 6.12 U12 设置中心（15 pd）

- 78 条设置路由：模型 provider/model entry、服务器、接入节点、链路、OTP、交互流程、MCP、自定义工具、命令策略、通知、工作区、默认设置。
- 加密：AES-256-GCM，主密钥文件 0600；API 只返回 `has_password/has_key`，不回显。
- 模型元数据：`/models` 自动识别 `max_model_len` 与输出上限；预算滑杆；重新识别。
- 缓存失效：配置变更立即失效 ToolCatalog 缓存。

**等价判据**：设置回归用例通过；密钥不出现在响应/日志/导出；缓存失效即时生效。

### 6.13 U13 API 路由层（15 pd）

按 Router 平移：

| Router | 路由数 | 备注 |
|---|---:|---|
| `ops.py` | 105 | 最大，按子域拆文件但保持路径 |
| `settings.py` | 78 | 设置/连接/OTP/工具 |
| `sessions.py` | 23 | 会话/消息/上下文/导出 |
| `knowledge.py` | 22 | 文档/检索/库 |
| `runs.py` | 20 | 运行/审批/SSE/客户端工具 |
| `automation.py` | 17 | 定时任务/通知/评测 |
| `agent.py` | 11 | 被控 Agent 协议 |
| `otp.py` | 9 | 口令 |
| `workspaces.py` | 8 | 工作区 |
| `memory.py` | 6 | 项目记忆 |
| `config_plans.py` | 3 | 配置计划 |
| `audit.py` | 3 | 审计 |
| `extensions.py` | 1 | 扩展清单 |

**做法**：路径、方法、状态码、字段名、分页参数、错误 code 全部冻结；Zod schema 从 OpenAPI 反向生成后人工校对；`fastify.inject` 做契约测试。

### 6.14 U14 Worker 与调度（10 pd）

- 认领：`UPDATE runs SET status='running' WHERE ... RETURNING`；同会话串行；跨会话并发上限可配。
- 动态线程/并发：Node 用固定 worker 池 + 每 run 异步任务；CPU 任务进 `worker_threads`。
- 看门狗：心跳、停滞、孤儿 run、审批过期、客户端等待超时。
- 后台任务：项目记忆抽取、Wiki 刷新、监控采集、巡检、备份清理、定时任务、保留策略。
- 定时：croner，进程内调度；应用退出期间错过的触发不补跑（保持现有语义）。

**等价判据**：并发 8、同会话串行、kill -9 恢复、DB 锁、审批过期、定时触发全部一致。

### 6.15 U15 桌面与打包（20 pd）

- Electron 升级到 ≥37（Node 22），或明确保留 33 并接受 Node 20.18；二选一，P0 定。
- `utilityProcess.fork()` 启动 api/worker；健康检查轮询 `/api/health`；启动页；失败降级与日志落盘。
- 构建：esbuild 把 `node/packages/*` 打成两个 bundle；`better-sqlite3` 放 `asarUnpack` 并 `electron-rebuild`。
- 打包：electron-builder 产出 `.app`，DMG 继续用 `hdiutil`（保留现有绕坑方案）；Windows 用 NSIS，原生模块在 Windows 主机重建。
- 签名/公证：macOS hardened runtime、entitlements、notarize；更新：`electron-updater`。
- 删除：`backend:bundle`、`sign:backend`、`bootstrap:env` 中的 Python 相关步骤。

**等价判据**：冷启动 ≤2s；安装/覆盖安装/升级/回滚可用；崩溃后能重启后端；日志可定位。

### 6.16 U16 测试与差分（35 pd）

- 单测：938 个测试函数按模块映射到 vitest；测试名保留原编号（如 `gate.L3_catastrophic_deny`）。
- 契约：`contracts/openapi.json` + `fastify.inject` 覆盖 239 条路由。
- 黄金用例：60–100 个场景，记录 HTTP、SSE 序列、DB 关键行、审批/租约记录。
- 差分 harness：同一输入同时打 Python/Node，规范化 ID/时间后逐字段 diff；差异分"可解释/已知/未解释"。
- 专项：命令 corpus、gate fixtures、租约、审批指纹/重放、SSH 方言、混沌（杀进程/锁库/断网/磁盘满）、覆盖率门禁。
- E2E：6 个 suite 迁移；打包后再跑一遍真实 utilityProcess。

### 6.17 U17 前端适配（5 pd）

- `electron/main.cjs`：去掉 Python 二进制路径与 spawn 参数，改 utilityProcess；保留健康检查。
- `webui/src/api/*`：类型不变；仅在 `isDesktop`、错误提示、健康状态处做兼容。
- SSE：事件 kind 不新增；若必须新增，先加 Python oracle 再同步。
- 构建脚本：移除 `backend:bundle*`。

### 6.18 U18 删除 Python 与收尾（8 pd）

- 删除 `backend/`（含测试与打包）、`uv.lock`、PyInstaller spec、Python 签名脚本。
- CI 只剩 Node lint/typecheck/test/e2e/package；删除 Python matrix。
- 文档：架构、开发、迁移、回滚 runbook；README 更新。
- 发布检查：安装包内 `find` 无 `python`、无 `ops-agent-backend`、无 `.py`。

---

## 7. 数据迁移与 Schema 冻结

### 7.1 原则

1. **Node 不主动改表。** 第一阶段只读；写路径切换时表结构保持不变。
2. **单一写者。** 切换前停 Python worker；禁止 dual-write。
3. **迁移器可重入。** `schema_migrations` + checksum；重复启动无副作用。
4. **快照先行。** 所有测试在真实库副本上跑；保留 5 个历史版本快照。
5. **checkpoint 不做格式转换。** 旧 run 只读；新 run 用 Node checkpoint；跨版本不互读。

### 7.2 88 张表按域分组

| 域 | 表 |
|---|---|
| 会话/运行（14） | `sessions`、`messages`、`runs`、`run_events`、`run_injections`、`session_events`、`approvals`、`capability_leases`、`client_tool_calls`、`context_refs`、`task_states`、`attachments`、`message_feedback`、`agent_sessions` |
| 知识/记忆（11） | `documents`、`document_chunks`、`memory_entries`、`memory_revisions`、`memory_sources`、`memory_jobs`、`memory_suppressions`、`library_items`、`library_versions`、`wiki_chunks`、`wiki_notes` |
| Wiki（4） | `wiki_pages`、`wiki_versions`、`wiki_chunks`、`wiki_notes` |
| 运维（12） | `check_rules`、`check_results`、`finding_instances`、`finding_exceptions`、`change_records`、`change_steps`、`auto_remediation_policies`、`backup_rules`、`backup_reservations`、`file_backups`、`file_checkpoints`、`file_operations` |
| 监控/告警（9） | `monitor_sources`、`metric_samples`、`metric_rollups`、`alert_rules`、`alert_instances`、`alert_escalation_rules`、`ops_observations`、`ops_observation_batches`、`ops_facts` |
| 数据源（3） | `data_sources`、`query_executions`、`ops_evidence` |
| 被控 Agent（6） | `agent_endpoints`、`agent_jobs`、`agent_versions`、`agent_sessions`、`upload_jobs`、`ops_job_effects` |
| 连接（7） | `server_targets`、`access_nodes`、`connection_links`、`interaction_profiles`、`otp_credentials`、`project_resources`、`workspaces` |
| 设置/密钥（8） | `app_settings`、`app_state`、`config_state`、`config_plans`、`config_plan_secrets`、`secrets`、`model_providers`、`provider_models` |
| 工具/策略（4） | `custom_tools`、`mcp_servers`、`command_policy_rules`、`tool_policies` |
| 自动化（4） | `scheduled_tasks`、`notification_channels`、`notification_routes`、`notification_deliveries` |
| 审计/计量（4） | `audit_logs`、`usage_records`、`eval_runs`、`eval_results` |
| 扩展/队列（4） | `extension_contexts`、`ops_jobs`、`ops_outbox`、`ops_resource_locks` |
| 智能体（2） | `agents`、`agent_versions` |

（表有跨域复用，分组以主用途为准；总计 88 张，以源码 `__tablename__` 去重为准。）

### 7.3 迁移步骤

1. 从真实库副本导出 `sqlite_master`，生成 `contracts/schema.sql` 与 DDL diff 报告。
2. Drizzle schema + 迁移 runner；先在副本上跑 10 次，确认幂等。
3. 仓储层逐表接读；P2 前 Node 只读，Python 继续写。
4. P2 末切换写路径到 Node worker；停 Python worker；保留 Python 只读回滚。
5. P7 影子期：Node 写、Python 只读对照；每日跑一致性校验。
6. P8：删除 Python；保留数据库快照与回滚 runbook 30 天。

---

## 8. 安全不变量（必须逐条等价）

| # | 不变量 | Node 测试名 |
|---:|---|---|
| 1 | 灾难命令硬拒绝，先于模式/租约/审批，不创建审批 | `gate.L3_catastrophic_deny` |
| 2 | 无人值守 fail-closed，需审批即拒绝 | `gate.unattended_fail_closed` |
| 3 | 客户端工具只允许 client executor，不进审批记录 | `gate.client_tool` |
| 4 | 资源绑定校验：host/环境/workdir 不匹配拒绝 | `gate.resource_binding` |
| 5 | `required_mode` 硬门 | `gate.required_mode` |
| 6 | 边界检查：越界目录/路径先转 ask | `gate.boundary_ask` |
| 7 | 判定顺序：deny → ask → 只读证明/租约 → taint | `gate.order` |
| 8 | 只读证明只对静态不可确认的只读命令放行 | `gate.readonly_proof` |
| 9 | taint 升级：不可信内容后扩大能力面重新审批 | `gate.taint_escalation` |
| 10 | 审批绑定工具/主机/参数/文件哈希/策略修订号 | `approval.fingerprint` |
| 11 | 恢复执行前重新判定，不信任旧决策 | `approval.revalidate` |
| 12 | 租约范围/预算/7 天过期/超限回审批 | `lease.scope_budget` |
| 13 | 审批 15s 清扫，过期即结束 run | `approval.expiry_sweep` |
| 14 | 审批/命令/日志/导出统一脱敏 | `redaction.all_surfaces` |
| 15 | 密钥 AES-256-GCM，文件 0600，API 不回显 | `secrets.at_rest` |
| 16 | 本地目录 jail：多根、realpath、防软链逃逸 | `workspace.jail` |
| 17 | 自定义工具 SSRF：allowed_hosts、禁内网/元数据 | `custom_tool.ssrf` |
| 18 | 工具 JSON Schema Draft 2020-12，保存+运行时校验 | `tool.schema_validation` |
| 19 | API Bearer，仅绑 127.0.0.1，CORS 白名单 | `api.auth_binding` |

任何一条不通过，禁止进入下一阶段；不允许"先上后补"。

---

## 9. 等价性与测试策略

### 9.1 黄金用例（60–100 个）

每个用例记录：

- HTTP：方法、路径、请求体、状态码、响应体（规范化 ID/时间）；
- SSE：事件 kind 序列、payload、顺序、终止条件；
- DB：关键表最终行（sessions/runs/approvals/leases/usage）；
- 审批/租约：记录是否存在、指纹、决策 code；
- 耗时：只记录，不作等价条件。

覆盖清单：

| 类别 | 场景 |
|---|---|
| 基础 | 只读问答、带工具运行、流式回答、Markdown 导出 |
| 审批 | 批准、拒绝、过期、重放、并发决策、租约授予/拒绝 |
| 权限 | full/auto/always_ask、灾难命令、无人值守、taint |
| 连接 | 密码、密钥、Agent、多跳、堡垒机、OTP、指纹变化 |
| 工具 | MCP echo/write、自定义 HTTP、客户端工具、子 Agent、工具检索 |
| 上下文 | 36KB 结果 ref、跨轮压缩、手动压缩、预算停止、自动续跑 |
| 领域 | 知识检索、项目记忆、巡检、监控、备份、变更、通知、定时 |
| 异常 | 模型超时、限流、SSH 失败、DB 锁、kill -9、磁盘满 |

### 9.2 差分 harness

```text
fixture → [Python oracle] → 规范化 → 快照 A
        → [Node candidate] → 规范化 → 快照 B
        → diff(A, B) → 分类：可解释 / 已知 / 未解释
```

- 差异分三类：ID/时间戳 → 白名单；已知行为差异 → ADR + 记录；未解释 → 阻断。
- CI 每次 PR 跑 P0 黄金集；每日跑全量。
- 差分只做只读与影子，不允许两边同时写库。

### 9.3 专项

- 命令解析：76 corpus + 畸形 + 边界。
- Gate：`gate_decisions.json` 全量。
- 租约：scope、预算窗口、过期、跨会话。
- 审批：指纹、修订号、重放、并发、过期。
- SSH：三种认证、三条链路、OTP 成功/失败、菜单交互。
- 混沌：杀 worker、DB 锁、SSH 超时、模型停滞、磁盘满、进程重启。
- 覆盖率：policy/approval/lease ≥95%，整体 ≥80%。

### 9.4 E2E

6 个 suite（a-journey、b-hosts、c-failures、d-scale、e-features、f-packaging）全部迁移；打包后跑真实 utilityProcess；保留至少 1 条"从安装包启动到完成一次审批运行"的冒烟。

---

## 10. 阶段计划与门禁

| 阶段 | 周 | 内容 | 交付 | 门禁 |
|---|---:|---|---|---|
| P0 契约与基线 | 1–3 | 冻结 OpenAPI/SSE/工具/审批 schema；采集黄金用例；6 个 spike；建差分 harness | `contracts/`、golden fixtures、6 份 spike 报告、ADR | 契约评审通过；spike 结论明确；差分 CI 可跑 |
| P1 骨架与存储 | 3–8 | U01/U02：Fastify、配置、日志、鉴权、88 表 Drizzle、迁移器、仓储只读 | 可启动 Node 服务；只读路由；DDL 0 差异 | 239 条路由中只读部分契约通过；旧库升级成功；无写库 |
| P2 核心状态机 | 8–14 | U03/U04：Session/Run/Event/TaskState/Approval/Lease/SSE/预算 | Node 写路径；审批/租约/取消/过期 | 8 类核心黄金用例全绿；19 条不变量中 1–7、10–13 通过 |
| P3 安全与连接 | 12–19 | U05/U08：命令解析、只读证明、灾难命令、SSH/堡垒机/OTP | 安全引擎 + 三条真机链路 | 76 corpus 0 差异；三条链路通过；不变量 8/9/16 通过 |
| P4 工具与编排 | 14–21 | U06/U07：ToolCatalog、MCP、自定义、客户端、子 Agent、Graph/Loop/上下文/预算 | 可运行的完整对话 Agent | 真实模型 8 场景；SSE 一致；工具/审批全链路 |
| P5 领域与设置 | 19–25 | U09–U14：工作区、知识、RAG、记忆、运维域、设置、路由、Worker | 239 路由 100%；后台任务 | 领域 E2E；并发/重启/定时；密钥不回显 |
| P6 桌面打包 | 24–27 | U15/U17：utilityProcess、构建、签名、DMG/NSIS、前端适配 | Node 版安装包 | 冷启动 ≤2s；安装/升级/回滚；打包后 E2E |
| P7 差分与影子 | 26–30 | 全量差分、14 天影子、soak、混沌 | 差分报告、soak 报告、回滚演练 | 0 个未解释差异；14 天影子；回滚成功 |
| P8 全量切换与删除 | 30–33 | 默认 Node；删除 Python；CI/文档收尾 | v1.0 Node 版本 | 退出标准全满足；安装包无 Python |

并行说明：P3 与 P4 可并行（安全/连接 与 工具/编排）；P5 依赖 P2/P4 的接口；P6 可在 P5 中后期并行；P7 必须等 P5/P6 完成。

**日历估算**：若 2026-11-16 启动、4 人并行，约 2027-07 初完成；3 人约 2027-08。排期不含迁移期新增功能与外部依赖等待。

---

## 11. 分支、提交与 CI

- 主分支：`feat/node-backend-migration`（已创建）。
- 子分支：`mig/contracts`、`mig/storage`、`mig/session-run`、`mig/policy`、`mig/connectivity`、`mig/tools-agent`、`mig/domain`、`mig/desktop`、`mig/parity`。
- 每个子分支只在对应门禁通过后合并；合并前必须跑差分。
- 功能开关：`OPS_AGENT_BACKEND=python|node`，默认 `python`；P8 后默认 `node`，随后删除开关。
- CI 矩阵：
  - `node:lint/typecheck/unit`
  - `contracts:openapi`
  - `parity:golden`（PR）
  - `parity:full`（每日）
  - `e2e:node`（PR 后）
  - `package:mac` / `package:win`（合并到主分支后）
  - `python:regression`（迁移期保留，P8 删除）
- 提交约定：`mig(<unit>): ...`；每个 PR 关联一个 U 编号与一个门禁项。
- ADR：LangGraph.js、ssh2、tree-sitter、Drizzle/sqlite 驱动、Electron 版本、进程模型，各一页。

**当前工作区有 `vertical/ops` 未提交改动**（leases/gate/command policy 等）。开工前必须先提交或隔离到独立 worktree，否则迁移分支会混入业务变更，差分基线不可信。

---

## 12. 切换与回滚

### 12.1 切换步骤

1. **只读影子**：Node 接管查询路由，Python 继续写；对比响应。
2. **写路径切换**：停 Python worker → Node worker 认领 → 验证无重复/丢失 run。
3. **默认切换**：`OPS_AGENT_BACKEND=node`；Python 只读回滚镜像。
4. **删除 Python**：shadow 14 天 + soak 30 天 + 0 未解释差异后执行。

### 12.2 回滚

- 触发：安全不变量失败、未解释差异、数据校验失败、启动/升级失败。
- 动作：切回 `OPS_AGENT_BACKEND=python`；恢复数据库快照；保留现场日志/差分报告。
- 演练：P7 至少 1 次完整回滚，记录 RTO；目标 ≤15 分钟。
- 回滚不回滚数据：只回滚进程与代码，数据以快照为准。

---

## 13. 风险登记册

| 风险 | 影响 | 概率 | 缓解 | 触发信号 |
|---|---|---|---|---|
| 安全语义漂移（审批/租约/gate） | 极高 | 中 | 纯函数化 + 黄金集 + 差分 + 不变量测试 | 决策 code 不一致 |
| 命令解析漂移 | 高 | 高 | 76 corpus + 对抗输入；必要时保留 Python 旁路 | allow/ask/deny 不一致 |
| SSH/堡垒机方言 | 高 | 高 | 三条真机链路；系统 ssh 为主路径；ssh2 只做密码 | 认证/菜单/PTY 失败 |
| LangGraph.js 不等价 | 高 | 中 | S1 spike；不通过自研状态机 | 中断/恢复/checkpoint 失败 |
| 88 表 schema 漂移 | 高 | 中 | DDL diff + 历史快照 + 逐表测试 | 列/索引/约束差异 |
| 双跑数据竞争 | 高 | 中 | 禁止 dual-write；切换前停旧 worker | 同一 run 两套状态 |
| CPU 阻塞事件循环 | 中 | 高 | worker_threads；解析/嵌入/摘要移出主循环 | SSE 延迟/心跳丢失 |
| 原生模块 ABI | 中 | 中 | P0 验证 electron-rebuild；asarUnpack | 安装后无法打开库 |
| npm 供应链 | 中 | 中 | 锁版本、审计、最小依赖、私有 registry 可选 | 高危漏洞/可疑包 |
| 打包/签名/公证 | 中 | 中 | P6 提前验证双平台 | 安装/升级失败 |
| 范围蔓延 | 高 | 高 | 功能冻结；变更走 ADR | 迁移期新增需求 |
| 团队学习曲线 | 中 | 中 | 小切口 + 结对 + 先做 U01/U02 | 进度持续落后 |
| 测试移植失真 | 高 | 中 | 测试名映射 + 差分 + 覆盖率门禁 | 测试数量够但行为不测 |

---

## 14. 人力与排期

- 推荐配置：1 名架构/安全负责人 + 2 名 TS 全栈 + 1 名连接/运维域工程师；Python 维护 0.5 人。
- 总工作量：约 422 人日（21 人月）。
- 排期：4 人并行约 26–30 周；3 人约 32–36 周。
- 不含：迁移期新增功能、等待真机/堡垒机/VPN 的时间、应用商店审核。
- 建议节奏：每 2 周一个可演示增量；每阶段结束做一次"从安装包启动 + 真实模型 + 真实 SSH"的全链路演示。

**不建议压缩的部分**：U04/U05/U08/U16。压缩这些等于把风险推迟到上线后。

---

## 15. 退出标准（全量完成定义）

全部满足才算完成：

1. 241 条唯一路径（306 个 method+path）100% 由 Node 实现，契约测试通过。
2. 88 张表 schema 与数据校验通过，无数据丢失；5 个历史快照可升级。
3. 938 个 Python 测试对应的行为在 Node 有可追溯用例并通过。
4. 19 条安全不变量专项测试全绿。
5. 76 条命令 corpus + 20 条对抗输入判定一致。
6. 三条真机 SSH 链路 + 三种认证通过。
7. 差分：14 天影子期 0 个未解释差异。
8. soak：30 天无 P0/P1 故障。
9. 打包：macOS/Windows 可安装、可升级、可回滚；冷启动 ≤2s。
10. 安装包内不存在 Python 解释器、`ops-agent-backend`、`.py` 文件、PyInstaller 产物。
11. 回滚演练成功，RTO ≤15 分钟。
12. 文档：架构、开发、运维、迁移、回滚 runbook 完整。
13. `backend/`、`uv.lock`、Python CI 已删除；仓库只保留一条构建链。

---

## 16. 前 10 个工作日（可直接开工）

| 天 | 任务 | 产出 |
|---:|---|---|
| D1 | 提交/隔离 `vertical/ops` 未提交改动；确认基线提交 | 干净工作区；基线 tag |
| D1 | 建 `mig/contracts` 子分支 | 分支 |
| D2 | 导出路由清单、SSE 事件、工具元数据、审批/租约 schema | `contracts/` 初版 |
| D3 | 采集 10 个黄金场景（只读、审批、租约、灾难命令、SSH） | golden fixtures |
| D4 | 写差分 harness 骨架（Python/Node 双打，规范化 diff） | `node/tools/parity` |
| D5–D6 | Spike S1：LangGraph.js 中断/恢复/checkpoint | spike 报告 + 结论 |
| D6–D7 | Spike S2：ssh2 密码/OTP/多跳 | spike 报告 |
| D7–D8 | Spike S3：web-tree-sitter 对 76 corpus | 判定 diff 报告 |
| D8–D9 | Spike S4/S5：Drizzle 88 表 DDL diff、better-sqlite3 ABI | 报告 |
| D9–D10 | 评审：六个 spike 结论、方案调整、P1 任务拆解 | ADR + P1 backlog |

**门禁**：六个 spike 全部有明确结论；任一不通过则先调整方案，不进入 P1 的存储/编排实现。

---

## 附录 A：Router 与路由数

| Router | 路由数 | 主要职责 |
|---|---:|---|
| `ops.py` | 105 | Wiki、监控、巡检、备份、变更、修复、数据源、被控 Agent、报告 |
| `settings.py` | 78 | 模型、服务器、接入节点、链路、OTP、交互流程、MCP、自定义工具、命令策略、通知 |
| `sessions.py` | 23 | 会话、消息、附件、上下文、导出、租约、任务状态 |
| `knowledge.py` | 22 | 文档、检索、库、技能预设 |
| `runs.py` | 20 | 运行、审批、SSE、客户端工具、插话、排队 |
| `automation.py` | 17 | 定时任务、通知、评测 |
| `agent.py` | 11 | 被控 Agent enroll/heartbeat/claim/job |
| `otp.py` | 9 | 动态口令与备份导入 |
| `workspaces.py` | 8 | 工作区、目录浏览、项目记忆 |
| `memory.py` | 6 | 项目记忆确认/遗忘 |
| `config_plans.py` | 3 | 配置计划与密钥 |
| `audit.py` | 3 | 审计查询/详情/导出 |
| `extensions.py` | 1 | 扩展清单 |

## 附录 B：Tool 定义（54）

```text
check_disk_usage            check_service_status       docker_container_action
docker_logs                 docker_ps                  file_backup_cleanup
file_backup_cleanup_plan    file_backup_create         file_backup_delete
file_backup_diff            file_backup_list           file_backup_restore
k8s_delete_pod              k8s_get                    k8s_logs
k8s_rollout                 list_running_services      propose_batch_change
read_context_source         remote_file_delete         remote_file_read
remote_file_stat            remote_file_write          restart_service
run_command                 run_diagnostic             search_knowledge
search_project_context      wiki_note_add              wiki_read
wiki_refresh
```

另有运行时工具：`search_tools`、`dispatch_subagent`、`run_shell`、`workspace_list/read/search/write/shell`、`client__echo`、`client__local_time`、MCP `mcp__server__tool`、自定义 `custom__name`。

## 附录 C：Python 依赖替换表

| Python | Node | 备注 |
|---|---|---|
| FastAPI / Starlette | Fastify | 路由/SSE/依赖注入重写 |
| Pydantic | Zod | 请求/响应/工具参数 |
| SQLAlchemy | Drizzle + better-sqlite3 | DDL 以冻结 SQL 为准 |
| LangGraph | `@langchain/langgraph` 或自研 | S1 决策 |
| openai / anthropic | `openai` / `@anthropic-ai/sdk` | 保留内网网关 |
| paramiko | `ssh2` + 系统 ssh | 密码/OTP/多跳 |
| cryptography (Fernet) | `node:crypto` AES-256-GCM | 与 SecretBox 对齐 |
| tree-sitter / tree-sitter-bash | `web-tree-sitter` + WASM | 无原生编译 |
| numpy | 纯 JS 余弦 / Float32Array | 规模小，无需 BLAS |
| croniter | `croner` | 进程内调度 |
| PyYAML | `yaml` | 保持兼容 |
| jsonschema | `ajv` | Draft 2020-12 |
| httpx | 内置 `fetch` | 超时/取消 |
| uvicorn | Fastify listen | 127.0.0.1 |
| logging | `pino` | 结构化 + 脱敏 |
| pytest | `vitest` | 测试名映射 |
| PyInstaller | esbuild + Builder | 删除 sidecar |

## 附录 D：建议的 ADR 清单

1. ADR-001：为什么全量 Node，而不是混合或保持 Python。
2. ADR-002：为什么保留 HTTP+SSE，而不是改成 Electron IPC。
3. ADR-003：api 与 worker 分进程，单写者模型。
4. ADR-004：LangGraph.js 还是自研状态机（S1 结论）。
5. ADR-005：SSH 主路径（系统 ssh vs ssh2）。
6. ADR-006：SQLite 驱动（better-sqlite3 vs node:sqlite）。
7. ADR-007：Electron 版本升级策略。
8. ADR-008：checkpoint 兼容策略（旧 run 只读）。
9. ADR-009：差分测试与"未解释差异"的判定规则。
10. ADR-010：Python oracle 的保留期限与删除条件。