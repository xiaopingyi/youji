# 通用 Agent 内核 + 领域扩展分层设计

> 状态：P0–P6、后续四项与列级拆分/打包基建已完成；后端 502 测试通过，真实模型/SSH 只读 E2E 通过；GitHub Actions 已同时产出 macOS dmg 与 Windows 安装包；macOS 签名/公证仍待 Apple 凭据
> 日期：2026-10-25（初稿）；2026-10-26（列级拆分与打包基建、CI 双平台构建）
> 仓库：https://github.com/xiaopingyi/remote-ops-agent（私有）
> 范围：后端 `backend/src/ops_agent` 与前端 `webui/src` 的分层与迁移路径
> 关联文档：`command-policy-design.md`、`project-memory-rag-design.md`

## 0. 一句话结论

先建一个**不认识服务器的通用 Agent 内核**（房架子），再让“运维”作为一个**领域包**装进去（装修）。
验收标准只有一条：**卸掉运维包，内核仍能启动、对话、调工具、走审批、记审计；装上运维包，现有功能和行为不变。**

## 1. 装修类比与分层

| 类比 | 层 | 内容 | 谁能改 |
|---|---|---|---|
| 地基 | L0 基础设施 | 数据库/迁移、存储、密钥存储、脱敏、模型客户端、Embedding、流式、计量 | 内核团队 |
| 承重结构 | L1 Agent 内核 | Run/Session/Workspace、AgentLoop/Graph、工具类型与目录、**权限闸门**、审批/租约、预算、上下文压缩、记忆/RAG、子智能体、审计、调度、通知 | 内核团队 |
| 预埋管线与插座 | L2 扩展契约（SPI） | ToolProvider、PolicyProvider、ContextProvider、ResourceProvider、SettingsSection、RouteProvider、Migration、UI Slot | 内核定义，领域实现 |
| 硬装 | L3 代码领域包 | `ops`：服务器/SSH 链/堡垒机/OTP、命令策略、运维工具、容器/K8s；`workspace`：本地文件与本地命令 | 领域团队 |
| 软装 | L3' 声明式扩展 | 专家模板、提示词/Skill、策略规则、诊断模板 | 用户/运营（数据，不是代码） |
| 电器 | L3'' 外接扩展 | MCP Server、自定义 HTTP 工具 | 用户（不可信来源） |
| 入住 | L4 产品装配 | 启用哪些包、品牌、菜单、打包（dmg/服务端） | 产品 |

**关键约束：承重墙不能留给装修。** 权限闸门、审批绑定、fail-closed、无人值守拒绝、审计落库、预算、密钥不进模型——这些全部在内核强制执行，领域包只能“提供规则和解释”，不能“决定放行”。

三类扩展的信任等级不同：

| 扩展类型 | 形态 | 信任 | 加载方式 |
|---|---|---|---|
| 代码领域包 | Python 包 + 前端模块 | 可信，随应用发布 | 编译期内置，配置启用 |
| 声明式扩展 | 数据（JSON/Markdown） | 半可信，受 schema 约束 | 运行期增删 |
| 外接扩展 | MCP / HTTP | 不可信 | 运行期接入，写操作必审批 |

v1 **不支持**运行期加载第三方 Python 代码。需要第三方能力时走 MCP/HTTP。

## 2. 现状诊断（基于 import 图）

后端约 3.6 万行、50 个测试文件。多数通用件已经独立，耦合集中在下面几个“穿墙管”上。

### 2.1 最大的结：`tools.py`

[tools.py:16-18](file:///Users/yixiaoping/Desktop/project/其他/agent学习/remote-ops-agent/backend/src/ops_agent/tools.py#L16) 同时承担三件事：

1. 通用类型：`Tool`、`ToolExecution`、`requires_approval_for`、`validate_arguments`、`tool_schemas`；
2. 通用元工具：`dispatch_subagent`、`update_plan`、`search_knowledge`、客户端工具；
3. 运维工具：`check_disk_usage`、`run_command`、`run_shell`、`restart_service`，并引入 `servers`/`shell_policy`/`container_tools`。

几乎所有模块都 import `tools`，于是**所有模块都间接依赖了 SSH**。这是第一刀要切的地方。

### 2.2 穿墙管清单

| 位置 | 耦合 | 目标 |
|---|---|---|
| [permission_gate.py:12](file:///Users/yixiaoping/Desktop/project/其他/agent学习/remote-ops-agent/backend/src/ops_agent/permission_gate.py#L12) | 闸门直接 import `command_policy`/`shell_policy`，并按 `run_command`/`run_shell`/结构化工具名分支 | 闸门只做模式、来源、租约、无人值守；领域策略通过 PolicyProvider 注入 |
| [graph.py:14](file:///Users/yixiaoping/Desktop/project/其他/agent学习/remote-ops-agent/backend/src/ops_agent/graph.py#L14) | import `POLICY_TOOLS`/`evaluate_tool_policy`/`stricter_mode`；`get_command_policy_snapshot` | 通过扩展注册表取策略快照 |
| [executor.py:14](file:///Users/yixiaoping/Desktop/project/其他/agent学习/remote-ops-agent/backend/src/ops_agent/executor.py#L14)、[executor.py:28](file:///Users/yixiaoping/Desktop/project/其他/agent学习/remote-ops-agent/backend/src/ops_agent/executor.py#L28) | 直接调用命令策略与 `review_command` | 审批前钩子 `RiskReviewer` 由领域提供 |
| [loop.py:240](file:///Users/yixiaoping/Desktop/project/其他/agent学习/remote-ops-agent/backend/src/ops_agent/loop.py#L240) | 系统提示词硬拼“授权服务器别名/run_command 允许目录” | ContextProvider 贡献提示词片段 |
| [project_memory.py:810](file:///Users/yixiaoping/Desktop/project/其他/agent学习/remote-ops-agent/backend/src/ops_agent/project_memory.py#L810) | 事实抽取以 `target_hosts` 作为 environments | 通用“资源范围 facet”，由 ResourceProvider 提供 |
| [config.py:139](file:///Users/yixiaoping/Desktop/project/其他/agent学习/remote-ops-agent/backend/src/ops_agent/config.py#L139) | `Settings` 混有 `target_hosts`、`restartable_services`、`command_allowed_roots`、`server_targets`、`command_policy`、`ssh_auth_sock` | 拆为 `CoreSettings` + 按命名空间的扩展设置 |
| `settings/common.py` 等 | 设置服务基类 import `otp`/`servers`/`ssh_config` | 模型/运行时设置留内核；服务器/连接/交互录制设置归 ops |
| [settings/runtime.py:529](file:///Users/yixiaoping/Desktop/project/其他/agent学习/remote-ops-agent/backend/src/ops_agent/settings/runtime.py#L529) | 运行时设置合并服务器清单 | 由 ops 包在装配时贡献 |
| `workspace_tools.py:13` | 本地命令复用 `shell_policy.dangerous_command_reason` | 灾难命令识别下沉为内核通用 `shell_safety`，两包共用 |
| `api_routers/settings.py`（722 行） | 模型、MCP、服务器、连接、命令策略路由混在一起 | 按包注册路由，URL 不变 |
| `repo.py` | Repository 门面聚合所有 mixin，含 command_policy/otp | 内核门面 + 领域 repo 组合 |

### 2.3 已经是“房架子”的部分

`loop`、`graph`（去掉策略 import 后）、`tool_catalog`、`subagent`、`budget`、`metering`、`context`/`context_store`/`context_tools`/`session_context`、`project_memory`（去掉 hosts 后）、`rag`、`embedding`、`audit`、`redaction`、`notifications`、`scheduled_tasks`、`workshop`、`evaluation`、`streaming`、`llm`、`mcp_client`/`mcp_service`/`mcp_presets`、`custom_tools`、`secret_store`、`storage`、`db`、`leases`。

这说明不需要重写，只需要**切掉穿墙管 + 预埋插座**。

## 3. 内核不变量（承重墙）

任何领域包都不能破坏以下规则，内核用测试和 import 约束保证：

1. **所有工具调用都经过同一个闸门**，包括子智能体、workflow、定时任务、CLI。
2. **决策只能变严格**：多个 PolicyProvider 的结果按 `deny > ask > allow` 取最严；领域包不能把内核的 ask/deny 降级为 allow。
3. **fail-closed**：策略加载失败、解析异常、超时，统一 deny。
4. **无人值守只读**：`unattended` 下任何非 allow 一律 deny，任何非只读工具一律 deny。
5. **模式能力是硬门**：模式关闭的能力（如非 full 下的任意 Shell），领域规则不能打开。
6. **审批绑定决策**：审批记录绑定工具、参数、指纹、策略修订号；恢复执行时重新判定。
7. **不可信来源（MCP/HTTP）的写操作必须审批**，full 模式也不例外，除非命中有效租约。
8. **审计与事件必落**：allow/ask/deny/取消/超时都有记录。
9. **预算强制**：token/时长/工具次数/费用由内核计数，领域工具无法绕过。
10. **密钥不进模型上下文**，脱敏在内核出口统一做。

## 4. 扩展契约（SPI）

只预埋已经有两个以上真实用法、或现有代码已有明确接缝的插座，不做“将来可能用到”的接口。

### 4.1 扩展清单

```python
@dataclass(frozen=True)
class ExtensionManifest:
    id: str                    # "ops" / "workspace"
    version: str
    requires_core: str         # 例如 ">=1.0,<2.0"
    settings_namespace: str    # 设置命名空间，等于 id
```

```python
class Extension(Protocol):
    manifest: ExtensionManifest

    def tools(self, ctx: ExtensionContext) -> Mapping[str, Tool]: ...
    def policies(self) -> Sequence[PolicyProvider]: ...
    def context_sections(self, ctx: RunContext) -> Sequence[PromptSection]: ...
    def resources(self) -> ResourceProvider | None: ...
    def settings_sections(self) -> Sequence[SettingsSection]: ...
    def routers(self) -> Sequence[APIRouter]: ...
    def migrations(self) -> Sequence[Migration]: ...
    def risk_reviewer(self) -> RiskReviewer | None: ...
```

所有方法都有默认空实现，包只覆盖自己需要的。

### 4.2 插座说明

| 插座 | 作用 | 现有对应代码 | 第二个用法 |
|---|---|---|---|
| ToolProvider | 贡献工具 | `build_registry` 运维部分、`container_tools` | `build_workspace_tools` |
| PolicyProvider | 对指定工具给出 allow/ask/deny 与解释、指纹、修订号 | `command_policy.evaluate_tool_policy` | workspace 的本地命令策略 |
| ContextProvider | 贡献系统提示词片段 | `loop.py:240` 服务器别名、允许目录 | 工作区路径说明 |
| ResourceProvider | 声明可绑定的资源类型、列表、解析、记忆 facet | `server_targets`/`target_hosts`/`project_alias` | 工作区目录（可选） |
| SettingsSection | 设置 schema、读写、校验，按命名空间存储 | `settings/servers.py`、`connections.py`、`interactions.py` | workspace 默认目录 |
| RouteProvider | 注册 API 路由，URL 保持原样 | 服务器/连接/OTP/命令策略路由 | — |
| Migration | 领域表的建表与升级 | `server_targets`、`access_nodes`、`interaction_profiles`、`connection_links`、`command_policy_rules`、OTP | — |
| RiskReviewer | 审批卡上的 AI 风险解读（只提供信息） | `risk_review.review_command` | — |

### 4.3 PolicyProvider 与闸门组合

```python
class PolicyProvider(Protocol):
    def handles(self, tool: Tool) -> bool: ...
    def decide(self, tool: Tool, arguments: Mapping[str, Any], ctx: PolicyContext) -> PolicyVerdict: ...
    def snapshot_revision(self) -> int: ...
```

闸门流程（与现有 `evaluate_tool_call` 语义一致，只是把领域分支外移）：

```text
1. 元工具 → allow
2. 无人值守 + (客户端工具 | 非只读 | 需审批) → deny
3. 资源范围校验（ResourceProvider.validate_binding）→ 不在授权范围 deny
4. 模式硬门（如 run_shell 需 full，由工具声明 capability="arbitrary_exec"）
5. 收集所有 handles(tool) 的 PolicyProvider 结果，取最严
6. 内核默认：只读免审 / always_ask / full 对不可信来源仍 ask / 租约
7. unattended 下非 allow → deny
8. 产出 GateDecision + policy 事件元数据
```

“哪个工具需要 Shell 级能力”由工具元数据声明（`capability`），而不是闸门里写死工具名。

### 4.4 资源绑定泛化

现在的“服务器别名”泛化为“会话绑定的资源”：

| 现有概念 | 泛化后 | 归属 |
|---|---|---|
| `Settings.target_hosts` | `RunContext.resources["ops.server"]` | 内核存绑定，ops 提供类型 |
| `session.project_alias` | 会话的默认资源（字段名先不改） | 内核字段，语义由 ops 解释 |
| `server_targets` | ops 的 ResourceProvider 列表 | ops |
| 记忆 `environment` | 资源 facet（`kind` + `id`） | 内核记忆按 facet 过滤 |

工具参数里的 `host` 仍由 ops 工具自己校验；内核只保证“会话没绑定的资源不能用”这条通用规则。

### 4.5 设置拆分

```text
CoreSettings          模型、Embedding、存储、预算、上下文、审批 TTL、知识范围
ExtensionSettings     Mapping[namespace, frozen dict]，由各包的 SettingsSection 解析
ops 命名空间          target servers、restartable_services、command_allowed_roots、
                      command_policy 快照、ssh_auth_sock、OTP/堡垒机
```

`OPS_AGENT_*` 环境变量名保持不变，向下兼容。

## 5. 模块归属清单

### 5.1 内核（agent_core）

| 子域 | 模块 |
|---|---|
| 基础设施 | `config`（仅 CoreSettings）、`db/*`（内核表）、`storage`、`secret_store`、`redaction`、`llm`、`streaming`、`embedding`、`metering`、`model_metadata`、`checkpointer` |
| 运行时 | `loop`、`graph`、`executor`（去领域调用）、`worker`（去 experts 直连）、`budget`、`subagent`、`leases` |
| 工具 | `tools` 中的类型与校验 → `core/tools/types.py`；元工具 → `core/tools/builtin.py`；`tool_catalog`；`custom_tools`；`mcp_client`/`mcp_service`/`mcp_presets` |
| 权限 | `permission_gate`（去领域分支）、新增 `core/policy/registry.py`、`shell_safety`（从 `shell_policy` 抽出灾难命令识别） |
| 上下文与记忆 | `context`、`context_store`、`context_tools`、`session_context`、`project_memory`（去 hosts）、`rag` |
| 治理 | `audit`、`notifications`、`scheduled_tasks`、`evaluation`、`workshop`、`session_export` |
| 设置 | `settings/models.py`、`settings/runtime.py`（去服务器合并）、新的 `settings/registry.py` |
| API | `api`、`api_deps`、`api_views`、`api_models`（内核部分）、路由 `runs`/`sessions`/`workspaces`/`knowledge`/`memory`/`audit`/`automation` |

### 5.2 运维包（ops）

| 子域 | 模块 |
|---|---|
| 连接 | `servers`、`ssh_chain`、`ssh_config`、`tssh_compat`、`shell_runtime`、`connect_session`、`interaction_recorder`、`otp` |
| 工具 | `tools.py` 中的运维工具、`container_tools`、`diagnosis` |
| 策略 | `command_policy`、`command_policy_bash`、`command_policy_service`、`shell_policy`（白名单/路径部分）、`risk_review`（提示词） |
| 专家 | `experts`（巡检、排障等运维模板） |
| 设置 | `settings/servers.py`、`settings/connections.py`、`settings/interactions.py` |
| API | `api_routers/otp`、`settings` 路由中的服务器/连接/命令策略部分 |
| 数据 | `server_targets`、`access_nodes`、`interaction_profiles`、`connection_links`、`command_policy_rules`、OTP 相关表与 repositories |

### 5.3 本地工作区包（workspace）

`workspace_tools`、`workspaces` 的文件夹校验、`external_tools`（本地外部工具启动）。它是第二个真实样本，用来验证插座不是为运维量身定制的。

### 5.4 产品装配（app）

`cli`、`__main__`、`doctor`、`packaging/launcher.py`、启用包列表、Electron 外壳。

## 6. 目标目录结构

实际落地（通用模块平铺，减少机械改动；扩展点仍按子包组织）：

```text
backend/src/
  core/                      # 房架子：不得 import ops_agent / agent_ext_workspace
    tools/  policy/  context/  resources/  settings/  extensions/
    db/  config.py  loop.py  graph.py  executor.py  project_memory.py
    tool_catalog.py  custom_tools.py  mcp_*.py  audit.py  budget.py ...
  agent_ext_workspace/       # 本地工作区包
    tools.py  workspaces.py  context.py  extension.py
  ops_agent/                 # 运维领域 + 产品装配（保留包名）
    api*.py  api_routers/  settings/  repositories/  repo.py  cli.py  worker.py
    servers/ssh*/otp/command_policy*/shell_policy/container_tools/tools.py/experts...
```

保留 `ops_agent` 包名是刻意的：PyInstaller 入口、`python -m ops_agent`、环境变量、已安装客户端的数据目录都不受影响。

import 约束（由 `tests/test_architecture_boundaries.py` 执行）：

```text
core                不得 import ops_agent / agent_ext_workspace
agent_ext_workspace 只能 import core.*
ops_agent           应用层，可 import core.* / agent_ext_workspace.*
```

## 7. 数据库

- **表名不改、数据不迁**。只改“谁负责建表与升级”：内核迁移管内核表，领域包迁移管自己的表。
- 迁移执行顺序：内核 → 已启用领域包，按包内版本号幂等升级。
- 禁用某个包时**不删表**，只是不加载；重新启用后数据仍在（借鉴 Axiom“降级不丢数据”）。
- 跨包外键：领域表可以引用内核表（如 session、workspace），反之不行。

## 8. 前端分层

```text
webui/src/
  core/        对话时间线、运行流、审批卡容器、会话/工作区、模型/MCP/自定义工具/
               知识库/记忆/审计/监控、设置页外壳
  extensions/
    ops/       ServersSection、ConnectionsSection、CommandPolicySection、OtpSettings、
               AccessNodesSettings、InteractionProfilesSettings、ServerModal、
               RecordingModal、GroupManagerModal、命令审批卡渲染、服务器选择器
    workspace/ 工作区文件浏览、本地命令审批卡
  app/         装配与菜单
```

插槽（slot）只做四个：

1. `settingsSections`：设置页分组；
2. `toolCallRenderers`：按工具名或 capability 渲染调用卡与审批卡；
3. `resourcePicker`：新建会话时选择绑定资源；
4. `navEntries`：侧边栏/抽屉入口。

后端新增 `GET /api/extensions` 返回已启用包及其设置分组、资源类型；前端按它决定渲染哪些模块。`api.ts`（2226 行）按 core/ops/workspace 拆分，接口路径不变。

## 9. 分阶段迁移

每个阶段独立可合并、可回退；行为不变是硬要求。本地联调走网页版，阶段内不打 dmg。

| 阶段 | 内容 | 验收 |
|---|---|---|
| **P0 基线** | ① import-linter 配置，把当前违规登记为“已知例外”；② 闸门决策黄金测试：工具 × 模式 × 无人值守 × 租约矩阵，录制当前结果；③ E2E 清单（真实模型 + 真实 SSH 主机） | 现有测试全绿，黄金快照入库 |
| **P1 切 tools.py** | 类型与校验 → `spi/tools`；元工具 → 内核；运维工具 → ops `tools()`；`build_registry` 变为装配函数 | 工具清单与 schema 快照一致 |
| **P2 闸门注入** | PolicyProvider 注册表；`permission_gate`/`graph`/`executor` 不再 import `command_policy`/`risk_review`；`shell_safety` 下沉 | 黄金决策 100% 一致，策略事件字段一致 |
| **P3 上下文与资源** | ContextProvider 替换 `loop.py` 硬拼；ResourceProvider 替换 `target_hosts`；记忆 facet | 提示词快照一致；项目记忆测试通过 |
| **P4 设置/路由/数据归属** | `CoreSettings` + 命名空间；设置服务拆分；路由按包注册；repo 门面组合；迁移按包 | API 契约测试（路径、请求、响应）不变 |
| **P5 物理迁移** | 建 `agent_core/`、`agent_ext_workspace/`，移动文件，import-linter 改为严格 | 移除全部例外，测试全绿 |
| **P6 前端 slot** | `/api/extensions`、四个插槽、`api.ts` 拆分 | 网页版真实走查：对话、审批、服务器设置、命令策略 |
| **P7 毛坯房验收** | 只启用 core + workspace 启动；再只启用 core 启动 | 两种组合下都能完成一次带工具调用和审批的对话 |

P1–P4 可以在现有目录里完成（只加新模块、改依赖方向），P5 才搬家。这样即使后面不搬，依赖关系也已经干净。

## 10. 测试策略

- **黄金决策测试**是本次重构的生命线：P0 录制、P2 起每阶段比对，任何差异都要逐条解释。
- **import 约束**进 CI（或本地 pre-commit），防止重构完又长回去。
- **装配组合测试**：`core`、`core+workspace`、`core+workspace+ops` 三种组合各跑一遍冒烟。
- **真实 E2E**：真实模型、真实 SSH 主机，覆盖只读诊断、需审批写操作、策略 deny、无人值守定时任务、子智能体、项目记忆召回。

## 11. 非目标

- 不拆微服务、不拆数据库、不改表名。
- 不支持运行期加载第三方 Python 包。
- 不改 API 路径和前端交互（P6 之前用户无感）。
- 不在本次实现 Axiom 式“使用等级”、监控采集、文件备份；它们在新结构下作为 ops 包的后续能力。
- 不为假想的第三个领域预埋接口。

## 12. 风险

| 风险 | 缓解 |
|---|---|
| 过度抽象：插座设计成“万能接口” | 每个插座必须有两个真实用法或明确现存接缝；否则不加 |
| 安全语义在搬迁中漂移 | 黄金决策测试 + 承重墙不变量测试；闸门组合只能变严 |
| 大量 import 改动带来合并冲突 | P1–P4 不移动文件；P5 一次性机械迁移并尽快合并 |
| 设置拆分导致已有数据读不到 | 存储结构不变，仅读取侧加命名空间适配 |
| 前端改动面大 | 放到最后，后端稳定后再做；接口路径不变 |

## 13. 实施进展（2026-10-25，P0–P6）

新增 `backend/src/core/`：

- `tools/`：`Tool`/`ToolExecution` 类型、通用参数校验、内核工具。
- `policy/`：`PolicyProvider` 契约、最严组合、通用闸门、模式排序、AI 风险复核入口。
- `context/`、`resources/`：提示词片段与资源边界/记忆范围的扩展点。
- `settings/`：内核/扩展设置命名空间视图。
- `extensions/`：扩展契约与注册表。
- `shell_safety.py`：灾难命令识别，运维与工作区共用。

已完成的阶段：

| 阶段 | 结果 |
|---|---|
| P0 | 新增 3 个基线测试：架构边界、252 条闸门决策、工具目录与系统提示词快照；基线 489 测试全绿 |
| P1 | `tools.py` 拆为内核工具 + 扩展工具；`ops`/`workspace` 两个扩展包；工具类型改从 `core.tools` 导入，切断 SSH 间接依赖 |
| P2 | 闸门改为通用引擎；命令策略、风险复核、灾难命令识别全部由运维扩展注入；`graph`/`executor` 不再 import `command_policy`/`risk_review`；闸门黄金快照逐条一致 |
| P3 | `loop`/`executor` 的服务器别名与允许目录改由 ContextProvider 提供；`project_memory` 的环境范围改由 ResourceProvider 提供；闸门主机边界改由资源提供者校验 |
| P4 | 新增设置命名空间视图；OTP 路由改由扩展注册（URL 不变）；仓储模块、迁移表、路由归属改为声明 + 测试校验 |
| P5 | 通用模块物理迁入 `core/`，工作区工具迁入 `agent_ext_workspace/`；执行器改用扩展装配工具与审批摘要，最后一个架构例外清零；知识/评测数据与 PyInstaller 路径同步；新增 core-only 与 core+workspace 运行验收 |
| P6 | 新增 `/api/extensions`；前端扩展注册表、设置分组过滤、工具显示名插槽；`tsc + vite build` 通过；真实浏览器验证“只启用 workspace 时运维设置隐藏、core 设置仍可见” |
| S1 | `Settings` 拆为 `CoreSettings` + 运维 `Settings` 子类；领域字段、数据类与 env 解析全部移出内核；命令策略快照改由扩展 `prepare_run_settings` 注入 |
| S2 | 运维表模型与增量迁移迁到 `ops_agent.db`；`init_db` 通过扩展 `schema_modules/migrate` 注册；表名与数据不变，core-only schema 不含运维表 |
| S3 | `api.ts` 拆为 `client/types/core/ops/workspace/extensions`；前端补齐资源选择器与导航入口插槽，四个插槽全部接通 |
| S4 | PyInstaller sidecar 与 arm64 dmg 构建成功；用冻结 sidecar + 真实模型 + 真实 SSH `xinjiapo` 完成只读 E2E |
| S5 | 新增通用 `extension_contexts`；`app_settings` 命令策略、`approvals` 策略上下文、`sessions.project_alias` 迁入并按需水合；旧列自动搬迁后删除，新增迁移测试 |
| S6 | 增加 macOS 签名/公证钩子与 entitlements、sidecar 递归签名脚本；增加 Windows PowerShell 构建脚本与 GitHub Actions mac/windows 工作流；CI 双平台构建成功（macOS dmg 约 168MB、Windows 安装包约 124MB），无凭据时签名/公证自动跳过 |

回归结果：**502 个后端测试通过**（1 条 Paramiko 线程清理告警，原有现象）；前端构建通过；dmg 178MB（未签名）；列级拆分后重跑真实模型/SSH 只读 E2E 通过。

有意保留的显式化：现在一个工具要获得“策略驱动、必须 full、始终询问”等语义，必须在 `Tool` 上声明对应字段，闸门不再按工具名特判。真实注册工具已全部声明；仅在测试里手工构造的同名假工具需要同步声明或改用真实工具。

剩余可选项（不影响当前边界）：

- macOS 签名/公证需要有效的 Developer ID Application 证书与 Apple 公证凭据；本机当前没有有效证书，配置已就绪，`npm run dist:dmg` 在凭据存在时自动签名/公证。
- Windows 安装包已由 GitHub Actions 的 Windows runner 产出（未签名，SmartScreen 会提示）；本地 macOS 仍不能交叉编译 Windows sidecar。
- `documents`/`scheduled_tasks` 的 `project_alias` 列未在本次范围内，仍留在共享表。
- 真实 E2E 为只读（模型 + SSH + 工具）；写审批链路未做真实端到端（有测试覆盖）。
- PostgreSQL 模式已冻结（2026-11-06）：运行时仅支持本地 SQLite，`OPS_AGENT_STORAGE=postgres` 或 PG 连接串会直接报错；多人共用后端需先实现服务端 + 同步服务。

## 14. 已确认与后续

已确认并完成：

1. 内核包名使用 `core`；第二个验证包使用本地工作区。
2. P0–P6 分层重构。
3. `Settings` 拆分、运维表迁移、前端 api 拆分与四个插槽。
4. `app_settings`/`approvals`/`sessions` 运维列迁入 `extension_contexts`。
5. PyInstaller/dmg 构建、GitHub Actions 双平台构建与真实模型/SSH 只读 E2E；签名/公证链路已配置，待 Apple 凭据。

后续可选：

1. 拿到 Developer ID 证书与 Apple 公证凭据后，执行 `npm run dist:dmg` 生成签名并公证的 dmg。
2. 在 Windows runner（或 GitHub Actions）执行 Windows 构建，生成 NSIS 安装包。
3. 写审批链路与 PostgreSQL 模式的真实端到端验收。
