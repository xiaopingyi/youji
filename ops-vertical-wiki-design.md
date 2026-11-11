# 运维垂直整体设计：资产、Server Wiki、观测与安全变更

> 状态：整体设计 v4；P0 已完成（含堡垒机/OTP/tssh 命令通道文本能力、PG CI、macOS dmg；Windows 包待 CI runner）；P0 备份/Wiki 前端闭环已完成；备份定时清理已实现（默认关闭）；P1 监控最小闭环、指标聚合/保留、告警只读自动排查、规则编辑/导入导出/维度、告警工作流与趋势、Wiki/证据/事件保留清理、通知渠道支持钉钉/企业微信/飞书/Slack/邮件/通用 Webhook，含投递记录/退避重试、路由与告警升级；P1 已接 Prometheus 与 Zabbix 数据源，自动排查真实模型 E2E 已跑通并完成诊断项超时治理；P2 巡检规则库与隐患生命周期已完成（40 条内置规则、确定性只读采集、隐患去重/自动解决/例外、规则覆盖率与前端巡检页签）；P2 确定性报表与容量预测已完成（日/周/月报、覆盖率/MTTR 口径、Markdown/CSV 导出、线性容量预测与前端报表页签）；P1 按工具审批与五级风险已完成（direct/ask/deny、确定性风险阈值、命令历史感知的 AI 复核、审批卡片综合风险展示）；P3 数据库数据源与只读查询控制台已完成（PostgreSQL/MySQL/SQLite/Redis、单语句只读、行数/超时限制、执行记录与前端数据源页签）；P3 统一变更中心已完成（变更计划、分步审批、串行执行、只读核验、回滚流程与前端变更页签）；P3 多主机批量变更与受限自动处置已完成（按服务器生成串行步骤、dry-run 默认、重启类动作白名单、冷却/每小时限额/时段/熔断与前端自动处置页签）；P3 数据源性能观测已完成（成功率/延迟分位数/慢查询/趋势/高频语句与项目概览）；P3 常驻被控端与反向传输已完成（一次性注册令牌、24 小时会话令牌、原子任务队列、超时/输出上限、本地拒绝规则、systemd 模板与前端 Agent 接入页签）；云监控建议经 Prometheus exporter 接入
> 分支：vertical/ops
> 日期：2026-10-26
> 范围：全部运维领域模块、数据归属、交互契约、权限、生命周期及分期验收
> 本稿替代 v1–v3；已确认的产品选择保留，新增模块与默认值是待评审方案

## 0. 总体目标与已确认约束

目标不是继续堆工具，而是围绕一个项目的全部服务器，形成四条闭环：

1. 资产绑定 → 验证连接 → 只读采集 → 实际情况 Wiki。
2. 指标/规则发现异常 → 告警/隐患 → Agent 只读排查 → 人工决定处置。
3. 文件变更 → 审批 → 备份 → 执行 → 核验 → 必要时人工审批回滚。
4. 采集/处置历史 → 确定性报表 → 通知；Wiki 随新的观测更新。

### 0.1 已确认的产品选择

| 项目 | 决策 |
|---|---|
| Wiki 内容 | 服务器实际事实、确定性聚合；不使用模型写叙述、猜角色或猜拓扑 |
| Wiki 分类 | 身份与访问、服务与端口、网络与暴露面、存储与容量、运行时与依赖、安全与合规、监控与健康、变更与事件，共八类 |
| 快扫 | 成功连接后默认后台快扫；可关闭，不阻塞交互；全量手动/定时 |
| 首期页面 | 项目 + 单机；组页放下一期 |
| 首期能力 | Server Wiki + 文件备份/回滚；不含部署辅助 |
| 小文件 | 文本/配置等小文件可在操作端本地加密备份 |
| 大文件/制品 | 在原服务器、源文件同目录备份 |
| 制品命名 | app.jar_bak261026_v1；必须避免备份仍以 .jar 结尾，防止程序加载多个 jar |
| 保留策略 | 默认每文件最近 10 版、30 天；用户可改 |
| 上限/配额 | 系统提供默认值，用户可改，不写死 |
| 敏感文件 | .env、私钥等默认禁止读写；自动 Wiki 始终不采集其内容 |
| 备注 | 支持 Markdown 导入/导出，和采集事实分开 |
| 备份页面 | 版本列表、清理、回滚；不做完整远程文件浏览器 |
| 设计与实施 | 先确认全部模块交互，再分阶段实现；本稿不授权实际扫描、服务器变更或自动清理 |

### 0.2 成功标准

- 用户能从项目页了解哪些服务器已采集、哪些失联、哪些未知，以及关键服务、存储和安全状态。
- Wiki 的每项展示可追溯到观测时间、来源和证据；没有模块数据时显示未启用/未采集，不显示健康。
- 需要改文件时能看见审批内容、备份位置、校验结果和回滚记录。
- 相同观测供 Wiki、监控、规则扫描复用；不为每个模块再执行一套 SSH 命令。
- 领域模块通过服务接口和事件交互，不绕过内核权限，不在 core 添加运维表或提示词。

## 1. 现状与设计边界

以下是当前代码核实，不是对未来能力的完成声明。

| 现有能力 | 证据 | 本次设计如何复用/补齐 |
|---|---|---|
| 扩展注册工具、策略、资源、路由、schema、迁移 | backend/src/core/extensions/contracts.py:41 | 全部运维模块由 OpsExtension 装配，不新增动态代码插件系统 |
| 会话能绑定服务器别名；worker 按绑定缩小 target_hosts | backend/src/ops_agent/worker.py:329 | 尚无项目服务器成员关系；先补 project_resources，再统一计算授权交集 |
| 无模型任务与模型运行尚未分离 | backend/src/ops_agent/worker.py:268、306 | 新增 ops_jobs 承载确定性采集，独立处理，不为每次 Wiki 扫描调用模型 |
| 定时任务触发 Run，默认无人值守只读 | backend/src/ops_agent/worker.py:238、381 | 保留；固定采集/扫描使用领域任务，Agent 巡检使用已有 Run |
| Gate 有模式、资源、策略、无人值守约束 | backend/src/core/policy/gate.py:92 | API、任务、Agent 三入口共用服务和 Gate；不能只在聊天里审批 |
| 大工具输出 context_refs 依赖 session_id，可被容量/保留期清理 | backend/src/core/context_store.py:87、148 | Wiki 使用独立的 ops_evidence；聊天上下文引用只是临时视图 |
| 前端导航条目目前是 settingsSection | webui/src/extensions/registry.ts:13 | 补页面目标类型；Wiki/告警/备份不能伪装成设置项 |
| 已有 SSH/堡垒机/OTP/tssh 连接与外部客户端启动 | backend/src/ops_agent/servers.py、connect_session.py、external_tools.py | 核实各出口能力；启动客户端不等于认证成功，不承诺所有出口都能 SFTP |
| 运维列已有 extension_contexts 存储 | backend/src/core/db/models/extensions.py:18 | 轻量绑定沿用 namespace；可查询业务数据用 ops 自有表 |
| Wiki、远程文件版本、基础设施告警、扫描隐患未实现 | 当前工具/表及本稿前版 | 分期实现，不把“已有 MCP/命令策略”算作已完成这些产品模块 |

特别澄清：import 边界干净不等于所有安全场景已经覆盖。实现前必须补策略异常拒绝、资源绑定、审批重校验、证据脱敏和断线后状态核验的回归测试。

## 2. 总体结构：模块化单体

不拆微服务、不引入 Kafka/Redis 队列、不新建另一套 AgentLoop。

```text
通用 core
  Run / Session / Workspace / ToolCatalog / Gate / Approval / Audit / Budget / RAG
                                │ 扩展装配与服务调用
                                ▼
运维领域 ops
  ├─ 项目资产与连接        资源范围、身份、能力、项目成员
  ├─ 采集与证据            一份结构化观测、多模块复用
  ├─ Server Wiki           确定性投影、版本、备注、检索
  ├─ 观测与告警            时序数据、规则、去重、失联
  ├─ 巡检与隐患            检查规则、适用性、整改与复扫
  ├─ 文件备份与恢复        原子文件操作、版本、清理与回滚
  ├─ 数据源与查询          数据库资产、查询策略、执行记录
  ├─ 变更与处置            方案、审批、执行、核验、回滚
  ├─ 自动化与运行任务      固定任务、Agent 巡检、任务编排
  └─ 报表与通知            确定性指标、解释来源、路由与限流

领域公共设施
  ops_jobs / ops_outbox / ops_job_effects / ops_resource_locks / 设置与生命周期
```

这些公共设施只服务已设计的运维用例，不提前打造通用工作流引擎。首次能用一个 handler 完成的任务，不拆成任意 DAG。

## 3. 模块职责与交互契约

| 模块 | 负责 | 不负责 | 消费/产出 |
|---|---|---|---|
| 资产连接 | 项目成员、服务器身份、标签、连接能力、访问策略 | 从端口猜业务归属；自动授权 | 产出 connection.verified、resource.scope_changed |
| 采集证据 | 只读探测、结构化解析、完整性、证据、当前事实 | 模型总结、自动整改 | 产出 observation.batch_committed |
| Wiki | 八类页、项目聚合、版本、来源、备注 | 自己 SSH 扫描、存另一份权威事实 | 消费观测/版本，产出 wiki.version_published |
| 观测告警 | 指标、阈值、迟滞、连续失败、告警状态 | 任意 Shell 修复、每条采样调用模型 | 产出 alert.opened/updated/resolved |
| 扫描隐患 | 规则适用性、检查结果、隐患去重/复扫 | 攻击探测、口令爆破、模型猜安全事实 | 消费观测，产出 finding.opened/verified_closed |
| 文件版本 | 备份/写入/删除/恢复、文件锁、哈希核验 | 承诺任意 Shell 都能备份；服务健康判断 | 产出 backup.verified、file.operation_finished |
| 数据源 | 数据库绑定、凭据引用、只读查询、SQL 风险 | 默认导出业务表、绕过第三方工具 Gate | 产出 query.executed、数据库观测 |
| 变更处置 | 变更方案、审批绑定、步骤、服务核验、回滚 | 重新实现 Approval/Graph，失败自动大范围回滚 | 产出 change.started/verified/failed |
| 自动化任务 | 触发、认领、幂等、超时、取消、进度 | 把写操作伪装成只读任务 | 产出 job.state_changed；派生 Run |
| 报表通知 | 历史聚合、覆盖率、通知投递、失败重试 | 用模型填补缺失数据；投递成功等于故障修复 | 消费领域事件，产出 report.published、notification.delivered |

同步调用用于必须立即确定成败的安全步骤：审批 → 备份 → 修改 → 核验。
异步事件用于非关键投影：更新 Wiki、告警去重、报表、通知。Wiki 更新失败不使已完成的服务器操作被误判为未执行。

## 4. 项目、服务器与授权范围

### 4.1 资源模型

- 项目复用 workspace_id 作为顶层隔离边界，不再新建一套 project ID。
- 新增 project_resources，绑定 workspace_id + resource_type + resource_id，使用服务器稳定 ID，而非地址或 alias 作身份键。
- 一台服务器可被多个项目显式关联；一个项目中的观测、备注、服务标签不自动向其它项目共享。
- 连接凭据留在现有服务器/连接资产；项目关联只存 ID、环境、角色和采集设置，不复制明文凭据。
- 项目角色 web/db/cache、业务服务归属由人工配置，或确定性采集得到已声明标签；模型建议不自动落成事实。
- 全局服务器组与项目业务组分开；搬组不改变访问权限。

### 4.2 有效范围计算

```text
有效资源 = 全局已启用且授权的资产
         ∩ 项目显式成员（有项目时）
         ∩ 会话/任务冻结的选择集合
         ∩ 当前用户权限（团队版本后启用）
```

- 无归属会话保留现有行为；没有项目时不自动生成跨会话项目 Wiki。
- 有项目但未绑定任何服务器时，项目页可用，远程操作拒绝；不回退成全部服务器。
- “项目全部服务器”在任务提交时解析成稳定 ID 集合；运行中新增服务器不悄悄加入。
- 删除成员、停用主机、撤销权限立即影响后续调用和审批恢复；冻结集合不是永久授权。
- 跨项目批量操作初期不开放。
- 多服务器读任务限并发；多服务器写任务逐台串行、逐台审批，不允许一个审批放开未列明资产。

### 4.3 纯远程项目

目前 worker 校验 workspace_folders，实际运行可能依赖本地目录。运维项目允许 folders=[]；有目录才装配本地工作区工具，无目录只启用运维工具、项目记忆和 Wiki。

这是需要实现的接缝，不声称当前已支持；不能为 Wiki 自动创建用户本机文件夹来绕过限制。

## 5. 连接成功与自动快扫

### 5.1 触发条件

connection.verified 必须满足：目标身份通过校验、SSH 认证完成、目标上执行指定只读探测成功。

| 入口 | 如何判断 | 是否触发 |
|---|---|---|
| 应用托管 SSH/诊断 | 认证和只读探测返回成功，绑定真实目标 ID | 是 |
| 保存服务器后的连接测试 | 当前测试确实到达目标，身份通过核验 | 是 |
| 启动 iTerm/系统终端/tssh 外部窗口 | 仅知道启动成功，不能证明登录/菜单选择成功 | 不直接触发；有托管复核结果才触发 |
| 打开 SFTP URL | 不能证明认证成功或支持堡垒机 | 不触发 |
| 定时健康探测 | 只记录观测和在线状态 | 不触发完整快扫，防止每分钟重扫 |

- 单机快扫 30 分钟去重窗口，配置改变或用户主动刷新可绕过去重。
- 默认开启并在设置页明确展示；身份/服务/端口/存储/基础安全先采集，八类页面始终存在。
- 单机 quick 默认 60 秒总预算、单命令 10 秒、每分类结果 256KiB；超限为 partial，不默默补成完整。
- 同主机同采集类型不重复排队；手动任务优先于周期任务。
- 采集权限不足只标记 permission_denied；不弹循环提权提示，不自动 sudo，不自动装软件。

### 5.2 连接能力矩阵

用 TransportCapabilities 描述 readonly_exec、sftp_read、sftp_write、atomic_replace、exclusive_create、remote_copy、remote_hash；保存声明与验证时间。

- 原生 SSH、堡垒机链、native_tssh 分别验证；无法 SFTP 的出口不能宣称文件功能可用。
- 首期允许已验证的 SFTP 传输；其它出口标记不支持，给出原因；不降级为未经校验的 Shell 拼接文件写入。
- 未来客户端插件是另一个 transport provider，不能绕过 Gate、主机身份验证或路径策略。
- 主机密钥变化拒绝连接与自动快扫；人工复核后重绑定，并让旧数据标记属于旧 identity_generation。

## 6. 统一观测与证据：唯一事实来源

### 6.1 数据分层

| 数据 | 权威位置 | 允许来源 |
|---|---|---|
| 配置/声明 | 项目资产、服务定义、规则配置 | 人工配置；标记 declared |
| 实际观测 | ops_observations + ops_observation_batches | 确定性采集器；标记 observed |
| 指标序列 | metric_samples、metric_rollups | 明确单位/时间戳的采样 |
| 检查/推导 | check_results、alert_instances | 可版本化的确定性规则；引用观测 ID |
| 事件历史 | file_operations、change_records、audit/run 引用 | 执行模块返回，不以用户叙述代替 |
| Wiki 页面 | wiki_pages、wiki_versions | 上述事实的投影，不作为底层权威数据 |
| 模型排查 | diagnostic_runs/Run 引用 | hypothesis，永不自动晋升为 Wiki 事实 |
| 人工备注 | wiki_notes | 标记 authored，不覆盖观测字段 |

不再新增 wiki_facts、wiki_evidence、wiki_jobs、wiki_relations 四套重复系统。统一使用 ops_observations、ops_evidence、ops_jobs、resource_relations。

### 6.2 Observation 合约

```text
observation_id, batch_id, workspace_id, resource_type, resource_id,
identity_generation, category, fact_key, value_json, unit,
collector_id, collector_version, origin=observed|declared,
observed_at, received_at, expires_at, evidence_id,
collection_status=success|partial|failed|unsupported|permission_denied|excluded,
coverage_json, schema_version
```

- observed_at 默认使用可信操作端时钟；另存远端时间和偏差，避免目标时间错误污染报表。
- key 使用稳定资源标识，例如 filesystem:<mount-id>:usage；不以显示名称定位资源。
- 一份 batch 在 DB 事务中原子提交，已提交 batch 不修改；当前指针按成功采集项更新。
- 同批部分失败时，成功项更新，失败项保留旧值并标 stale；页面显示非同时快照及各自时间。
- 只有采集范围完整、结果未截断、退出码成功时，上一版消失项才能标 removed；失败/截断不能当作删除事实。
- 批量任务记录 planned/succeeded/failed/skipped 主机数，项目聚合始终显示分母与覆盖率。

### 6.3 Evidence 合约与保留

- ops_evidence 独立于会话：workspace_id、resource_id、collector、脱敏输出、退出码、截断/覆盖信息、hash、观测时间、保留期。
- 原始输出先按字段白名单裁剪、再脱敏；不保存未处理副本。gzip 仅压缩，不当成加密。
- Wiki 必需的规范化事实、规则值、来源版本长期随 Wiki 版本保留；较大输出是可过期附件。
- 默认附件保留 30 天/512MiB 全局可调；被活动调查或用户 pin 的证据不能静默清理。
- 附件过期后显示 evidence_expired，仍可读已保留结构化事实；哈希只证明内容身份，不等于内容可重新获取。
- 聊天读取证据时可生成 ContextRef 临时视图，删除聊天不删除 Wiki 证据。
- 扫描输出/Markdown/数据库结果均是不可信数据，前端转义，禁止 raw HTML 与可执行脚本。

### 6.4 采集器与内容最小化

- 采集器是已发布、审核过的结构化工具/模板：固定程序、参数 schema、输出字段、适用 OS、资源范围、超时、最大输出、read_only。
- OS 命令缺失显示 unsupported，不在生产上临时安装依赖。
- 不把采集器等同于现有 run_command 白名单；新增命令需作为专用只读工具接入 Gate 并测试。
- Docker 只读字段白名单，不完整导出 inspect 的 Env、Args 或 Secret；进程不采完整命令行；systemd/cron 不导出可能带凭据的原始启动命令。
- 目录探测仅用户批准根目录，默认不递归越挂载点；不做全盘 SUID/大文件遍历。
- 用户/sudo/sshd 基础安全读取允许字段，敏感路径被当前策略拒绝则记录未授权，不能借“后台扫描”绕过。
- 公网暴露只写确定事实：0.0.0.0 监听不等于互联网可访问；没有外部连通验证就标“外部可达性未知”。

## 7. Server Wiki 模块

### 7.1 八类展示

| 类别 | 内容 | 默认新鲜度 |
|---|---|---|
| 身份与访问 | OS/架构/内核/已验证主机身份、脱敏连接链、项目标签 | 静态身份 30 天；连接状态、uptime 5 分钟 |
| 服务与端口 | 服务状态、失败单元、容器摘要、监听端口；K8s 已批准 namespace | 24 小时 |
| 网络与暴露面 | 网卡/路由/DNS、监听范围、公开证书到期、允许读取的防火墙状态 | 24 小时 |
| 存储与容量 | df/inode/挂载、配置备份占用、文件版本统计 | 1 小时 |
| 运行时与依赖 | 已发现运行时版本、包版本、人工登记应用目录、定时器摘要 | 7 天 |
| 安全与合规 | 规则检查结果、覆盖率、适用性、来源；不写模型定性判断 | 7 天 |
| 监控与健康 | 指标摘要、确认告警、采样缺口；未启用监控显示未启用 | 动态指标 5 分钟，其它按来源 |
| 变更与事件 | 已记录操作、备份/恢复/服务核验；外部修改只记观测差异 | 事件不可变；新事件摘要 24 小时 |

- 每字段可配置 TTL，分类 TTL 只是默认，不能把 uptime 保鲜 30 天。
- 项目首页：成员数、已扫描数、失败数、过期数、失败服务、磁盘 Top N、安全检查覆盖率、最近已核验变更。
- Wiki 版本按有效事实变化生成；相同值的刷新只更新 freshness，不制造大量重复内容版本。
- 人工 Markdown 备注可导入/导出；备注文件不包含采集权威字段和凭据，导入不能覆盖事实。
- 版本默认每页 20 版/90 天，可 pin；与文件备份 10 版/30 天是两套独立设置。

### 7.2 Wiki 不承诺的内容

不自动猜“这台是数据库主机”“Web 依赖 Redis”“该进程是病毒”；软件安装、端口、连接只是已观测信号。

拓扑边标记 declared 或 observed，附来源。仅有地址/端口的相关性不是业务依赖；模型猜测只能留在排查对话。

### 7.3 查询与 AI

- 首期关键词+字段过滤，不为无模型 Wiki 构建强制 embedding 依赖。
- wiki_search/wiki_read 的结果始终包含 observed_at、stale、coverage、evidence 状态。
- Agent 可把 Wiki 当背景，但关键状态重新采集；排查报告放 Run/诊断页，不写进 Wiki 正文。
- wiki_note_add 是记录写入，不能声明为只读或从后台隐式发布模型内容。

## 8. 观测与告警模块

### 8.1 数据来源

共享采集器提供轻量 CPU/内存/磁盘/inode/负载/网卡计数/服务状态，分钟级采样不跑完整快扫。
已有 Prometheus/Zabbix/云监控优先由连接器导入；没有外部平台时启用轻量 SSH 采样，两种方式都支持。

每资源每指标配置主来源；不能把 SSH 的 CPU 与外部平台的另一套时间口径直接混成一条序列。

### 8.2 指标与阈值

- 指标含名称、单位、维度、采样窗口、source_id、observed_at；计数器重置和缺采不算负速率/零负载。
- 默认每 60 秒采样，可配置；多主机限并发，连接失败退避。
- 建议默认 CPU >90% 连续 3 次、内存 >85% 连续 3 次、磁盘 >85% 连续 2 次；恢复阈值低于触发阈值，防抖动。
- 连续 3 次采样失败记录 unreachable，不把认证失败/策略拒绝和机器离线混为一种原因。
- 同实例告警指纹：workspace+resource+rule+dimensions；连续命中更新，不每次开新单。

### 8.3 告警状态与排查

condition_state=firing|recovered|unknown，workflow_state=open|acknowledged|investigating|resolved|suppressed，两个维度独立。

- 点“已处理”不修改真实指标；条件仍触发时不能标已恢复。
- 告警触发后可配置只读自动排查，默认保留关闭开关、30 分钟同规则冷却、模型调用预算。
- Agent 排查生成 hypothesis+证据；执行写操作必须用户创建/确认变更，不能因为告警已确认就放行。
- 通知失败不回滚告警状态；后续独立补投递。

## 9. 巡检扫描与隐患模块

### 9.1 扫描不是 Agent 自由发挥

- 内置规则含 rule_id/version、适用 OS/软件条件、collector/字段、判定表达式、级别、解释和固定整改指引。
- 首批覆盖账户/SSH基础、服务状态、容量/inode、容器状态、证书到期；不承诺一开始复制 158 条规则。
- 状态 pass|fail|unknown|not_applicable；缺权限/缺软件是 unknown，不是 pass。
- 重型全盘扫描、rootkit/CVE 工具默认关闭，显式启用；不自动安装工具、不爆破口令、不利用漏洞。
- 威胁命中显示“匹配已知规则/特征”，不把疑似改为确诊恶意程序。

### 9.2 隐患生命周期

open → acknowledged → remediation_pending → verifying → closed；或 dismissed（附原因和到期）。

- 指纹 workspace+resource+rule+object，重复扫描只更新 last_seen。
- 关闭需要同规则/对象复扫成功或明确人工豁免；采集失败不能自动关闭。
- 规则版本升级保留来源，新增/消失结论必须显示因规则变化还是服务器变化。
- 高频动态条件交给告警，周期配置基线交给隐患；同一发现互相引用，不发两套重复通知。

## 10. 文件备份与恢复模块

### 10.1 默认规则与覆盖

| 项目 | 建议默认 | 覆盖与说明 |
|---|---|---|
| 文本/配置小文件 | 操作端本地加密，单文件 5MiB | 用户可改 |
| 大文件/制品 | 原服务器同目录，单文件 200MiB | 用户可改；大文本可显式选择同目录，不伪装为配置小文件 |
| 命名 | {filename}_bak{date}_v{version} | app.jar_bak261026_v1；不能以 .jar/.war 等源制品扩展名结尾 |
| 版本 | 每物理服务器+源路径单调递增 | 日期默认服务器配置时区的 YYMMDD，存储时间用 UTC；版本不因改名/午夜重置 |
| 保留 | 每源文件最近 10 版、30 天 | 用户可改；见下一节精确定义 |
| 配额 | 同目录备份每物理服务器 2GiB；本地备份独立 2GiB 全局配额 | 用户可改；不拿全服务器占用计为项目配额 |
| 空间门槛 | 修改后预测剩余空间至少 10%，且不少于 512MiB | 用户可改；加上真实字节预留，不能只看百分比 |
| 敏感内容 | .env/私钥默认拒绝 | 自动扫描无例外；首期文件工具不开放敏感例外开关 |
| 规则继承 | 路径 > 项目 > 全局 | 同级 priority 显式排序；审批绑定规则版本 |

命名模板只允许固定 token，不允许路径分隔、控制字符、Shell 插值或任意表达式。验证生成结果不能恢复成制品结尾；只靠文档提醒不足。

### 10.2 保留与清理语义

- eligible = 未 pin、未被活动变更/恢复引用、非最新可恢复副本，并且（超过版本数上限或超过保留天数）。
- 默认至少保留 1 个已核验可恢复版本；pin 计入配额，但不受数量/天数淘汰。
- 不会为了新备份而删除仍满足保留策略的版本；没有可清理项则拒绝新备份，保持源文件不变。
- 清理先生成计划：ID、精确路径、大小、原因、预计释放量。默认用户确认后执行，不默认开启自动删除。
- 自动清理默认关闭，需显式设置 `OPS_AGENT_BACKUP_AUTO_CLEANUP=1`；开启后授权只覆盖系统登记且合乎策略的版本，不按文件名通配删除，每次删除写审计。
- 远端同目录备份仍是写操作，手动 backup_create/cleanup/restore 都走 Gate 和审批；自动清理是显式开启后的策略执行，不能声明成无人值守只读。
- 新变更的审批不隐含批准清理旧版本；配额不足先解决清理，再重新校验变更。

### 10.3 正常变更

P0 新增托管文件写入、删除、备份创建、恢复和清理统一声明 always_ask，包括 full 模式；一次批准只覆盖预览中的精确目标及必要备份步骤，不能额外清理历史。只读 stat/read/list/diff 遵循现有模式。现有 run_shell 和服务工具的权限语义不在本稿中改变。

```text
生成变更预览（目标、规范路径、源哈希、规则、diff/制品信息）
    → 用户审批
    → 核实当前授权、身份、策略版本、审批参数
    → 取得 host+canonical_path 锁与配额预留
    → 复核源哈希/元信息未变
    → 创建备份并校验
    → 本地暂存/远端同文件系统临时文件，校验新哈希
    → 最后一次源状态核验
    → 原子替换或删除
    → 核验目标文件、记录结果
    → 发布 file.operation_finished；异步更新 Wiki
```

- 源已变化返回 conflict_requires_review；不覆盖外部修改，不重用旧审批。
- 首期仅普通文件，不修改目录/链接，不处理硬链接共享文件；realpath 后再次校验允许根和路径策略。
- 防符号链接替换需要可验证远端文件句柄/排他创建，无法保证的 transport 禁用写操作；本机锁不能阻止远端其它进程修改。
- 文件备份独占创建不覆盖既有文件；本地加密文件先临时写入再原子提交，同目录复制优先 reflink、禁用硬链接“备份”。
- 本地备份精确还原密文对应原始字节，显示时再脱敏；不拿脱敏文本当可恢复备份。
- permissions/owner 作为元信息保留；不能为保留 owner 自动提权。不可恢复必要元信息时在修改前拒绝。
- 存在检查加 rename 不天然防所有远端并发；能力不满足时应标不支持，而不是宣称“全路径绝对原子”。

### 10.4 制品处理与空间

- jar/war/zip/tar.gz 原文件同目录备份；目录网站包首期不做递归快照，可先用户提供归档制品。
- 不加载制品全文到模型或内存；哈希/上传流式；制品版本只显示大小、哈希、时间、来源，不做文本 diff。
- 大制品新文件通过独立暂存 artifact_id 提交，参数不携带 base64 大包；首期可备份/恢复已有制品，不提供部署和自动重启。
- 空间检查按当前文件、待写文件、备份副本、临时文件和安全余量计算；没有可确认 reflink 能力按完整复制估算。
- 配额按物理主机聚合；共享主机多个项目不能各自预留全额。锁与配额 reservation 在 DB 事务中占用。
- 当前源文件不存在：write 标 new_file，恢复选中旧版本前记录不存在状态；无需捏造“变更前文件”。

### 10.5 恢复与事故状态

- 恢复绑定 backup_id、backup_hash、current_hash/不存在状态，先 pin 被选版本并校验可读，再审批。
- 当前文件存在：先按其规则备份（小文本本地、大制品同目录），不是一律同目录；不存在则记录 absent。
- 历史备份保持不可变，不 mv 掉唯一备份作为恢复。
- 系统与网络断开：状态 executing_unknown；重连后核验目标/备份/临时文件，不自动重执行删除或覆盖。
- 自动回滚首期禁用；服务健康失败也不能越过新的回滚审批。
- 文件回滚成功只表示文件哈希恢复，不表示服务启动成功或数据库/业务状态回到过去。
- 同目录备份不能抗磁盘损坏/勒索/服务器丢失；UI 明示“变更回滚副本”，灾备另设异机/对象存储功能。

### 10.6 保证范围

只对 remote_file_write/delete、file_backup_restore 等托管结构化操作保证备份。run_shell、外部 SSH 客户端、第三方 MCP 任意写入不在保证内。

UI 在 full Shell 中提示“不会自动备份”；用统一执行器也无法从任意 Shell 静态识别所有文件变更，不能声称兜底所有写操作。

## 11. 数据源与查询模块

- 数据源是一等资源，支持 MySQL/MariaDB、PostgreSQL、Redis；SQLite 本地文件与 MSSQL/Oracle 待独立适配验证。
- 绑定 workspace_id 和可选 server_id；endpoint 不是从服务器开放端口自动猜出的授权。
- 凭据使用现有 SecretBox/secret reference，连接器只拿运行时解密结果，页面不回显；访问采用 least-privilege 数据库账号。
- SQL 控制台同 Agent 调用共用 QueryService：单语句、超时、行数限制、参数绑定、只读默认、事务状态。
- 初期只读查询和元数据/性能指标；开放数据库写操作是后续阶段，不能把“有 WHERE”视为安全，也不能给多语句直接放行。
- LIMIT SELECT 不代表只读，函数/存储过程、锁表、文件输出、远程执行等按语法和数据库权限处理；禁止以字符串前缀作唯一边界。
- Redis 优先 SCAN，不默认 KEYS/MONITOR/EVAL；命令明确分类。
- query_executions 存脱敏语句、参数摘要、影响计数、耗时、截断与审批引用，不默认保存完整查询业务结果。
- Wiki 仅展示数据库版本、实例/复制角色的可验证字段、容量/连接/错误摘要，不采业务记录。
- MCP provider 仍是不可信扩展，full 不自动允许写；原生适配和 MCP 返回统一结果协议，不复制另一套凭据。

## 12. 变更处置与部署辅助

P0 的文件操作先形成最小变更记录；后续变更中心扩展到 service_action、容器/K8s、制品替换、配置校验。

### 12.1 变更计划

change_record：项目、冻结资源、操作者、来源、steps、预检、预计影响、artifact/backup 引用、核验规则、策略/规则版本。

```text
draft → awaiting_approval → approved → executing
      → verifying → succeeded
                  → failed / executing_unknown / rollback_required
rollback_required → awaiting_rollback_approval → rolling_back → rollback_verified
```

- 不新建第二套审批表，change_steps 引用 core Approval 和 Run；每个重要动作按现有 Gate 判定。
- 现有服务/容器工具遵循当前 auto/full/always_ask 模式；P0 新增托管文件写/删/备份/恢复/清理按第 10.3 节强制确认，多主机大影响步骤亦明确 always_ask。敏感文件在 P0 直接拒绝，无审批例外。
- user approver 和 model proposer 分开；模型只能提出方案，不能自行批准。
- 预检失败、审批过期、目标/参数/文件哈希/策略改变不执行；核验失败不等于没执行。
- 多主机变更串行，默认第一台失败停止后续；显示部分成功，不能伪装整体回滚。
- 部署辅助后期才接上传、版本切换、服务重启、健康检查；备份/回滚不自动等于完整部署平台。

### 12.2 未来自动处置

现有 unattended 只允许无审批只读。自动修复不在本次默认范围。

未来必须单独批准内核能力与策略：精确动作/目标/时间窗/次数、熔断、回滚能力、审计。不能只在 ops 中放一个 full 开关来绕过无人值守约束。

## 13. 自动化、任务与领域事件

### 13.1 Job 与 Run

| 对象 | 适用 |
|---|---|
| ops_jobs | 固定采集、Wiki 投影、指标聚合、规则扫描、报表；无需模型 |
| core Run | 用户对话、Agent 巡检、告警原因分析、变更建议与审批中断 |
| change_record | 跨动作的业务执行记录，引用 Job/Run/Approval，不代替它们 |

ops_jobs：queued → running → succeeded|partial|failed|cancelled；有远端写副作用的执行增加 executing_unknown，禁止盲重试。

- 建议初期应用内独立有界 executor，采集不能长期堵住当前聊天 worker；最多 3 台主机并发、每主机 1 个重采集/写入任务，轻指标与快扫限流共享预算。
- 定时调度按本地配置时区触发、存 UTC；应用关机期间不执行；到期刷新启动后合并一次，不无限回补。
- 只读网络失败有限重试并退避；权限错误不重试；写入/删除不按网络失败自动重试。
- 提交任务以请求/事件 id 为幂等键；合并重复连接快扫，不制造用户可见垃圾任务。
- 锁不是 Approval 租约。资源锁带 token/到期/续租/版本，执行步骤检查持有权；进程丢锁即停止可停止步骤。
- 同一主机路径跨项目同锁；锁不能保护系统外执行者，仍需源哈希/句柄核验。

### 13.2 事件契约

```json
{
  "event_id": "唯一ID",
  "event_type": "observation.batch_committed",
  "schema_version": 1,
  "workspace_id": "项目ID",
  "resource_type": "server",
  "resource_id": "稳定资产ID",
  "subject_id": "批次/操作ID",
  "occurred_at": "UTC时间",
  "correlation_id": "串起告警排查和变更",
  "causation_id": "上游事件ID",
  "payload": {"batch_id": "事实批次ID"}
}
```

- 不在事件放命令原文、密码、配置全文或查询业务结果，只传 ID 和脱敏摘要。
- 提交业务记录与 ops_outbox 同一事务；订阅者至少一次处理，以 event_id+handler 唯一去重（ops_job_effects）。
- 不承诺“恰好一次执行远端 Shell”。本地事件幂等不等于远端写幂等，写失败需核验。
- 处理失败留在队列，重试次数有限；最终失败显示同步失败及补偿入口，不能隐藏。

### 13.3 模块事件矩阵

| 事件 | 消费方 | 动作 |
|---|---|---|
| connection.verified | 采集 | 去重后提交 quick |
| observation.batch_committed | Wiki、规则/告警 | 更新确定性投影，按相关字段计算 |
| alert.opened | 通知、诊断 | 路由通知；可选只读 Agent 排查 |
| finding.opened | Wiki、通知 | 更新检查事实/覆盖率，不把推断写成事实 |
| file.operation_finished | 采集、Wiki、变更 | 标记受影响分类待刷新；再采后更新事实 |
| change.verified | Wiki、报表、通知 | 记录已核验结果和版本；业务健康需额外健康证据 |
| backup.missing/corrupt | 告警、备份页 | 状态不可恢复，拒绝选中回滚 |
| resource.scope_changed | 调度/检索 | 取消未执行任务、失效授权与缓存 |
| report.published | 通知 | 去重发送，投递失败独立重试 |

事件防环：file.operation_finished 只触发相关采集，不再次触发文件写；指标 observation 不再触发 connection 快扫。

## 14. 报表、趋势与通知模块

### 14.1 报表

- 日/周/月报来自指标、事件、告警、隐患、文件版本的确定性聚合；默认不用模型生成正文。
- 显示时区、周期、样本量、覆盖率、缺采、公式版本和证据链接；未采集不能当在线/健康。
- 可用率定义为可验证样本/时间覆盖下的估计，不假定一次失联固定持续 30 分钟。
- MTTR 只对有确认恢复时间的告警统计；人工关闭不等于恢复时间。
- 容量趋势至少满足最少有效样本/时间窗，显示线性预测方法与置信区间/覆盖；波动过大不输出确定耗尽日。
- Markdown/CSV 优先，Excel 后续；CSV 单元格防公式注入；导出默认脱敏。

### 14.2 通知

- 复用现有钉钉/SMTP；通用 Webhook、桌面、IM 后期适配，不能当现有已实现渠道。
- 优先级：资源专用 > 项目 > 全局；事件类型/级别、静默窗口、聚合、每渠道限流。
- 初期通知只读链接，不提供移动端远程批准；未来审批仍由同一 Approval API 校验身份和参数。
- 连接凭据/配置/查询结果不进通知；最多摘要与合法页面入口。

## 15. 数据归属与最小表集

下面是逻辑模型，不要求第一期一次创建全部表。

| 模块 | 表/关系 | 创建阶段 |
|---|---|---|
| 项目资产 | project_resources、service_definitions、resource_relations | P0 成员关系；后期服务/拓扑 |
| 公共观测 | ops_observation_batches、ops_observations、ops_evidence | P0 |
| 公共任务 | ops_jobs、ops_outbox、ops_job_effects、ops_resource_locks | P0 按真实用例实现 |
| Wiki | wiki_pages、wiki_versions、wiki_notes | P0；区块以 version 内容承载，不另建 section 表 |
| 文件版本 | backup_rules、file_backups、file_operations、backup_reservations | P0；复用资源锁，不另造 backup_locks |
| 观测告警 | monitor_profiles、metric_samples、metric_rollups、alert_rules、alert_instances | P1 |
| 扫描隐患 | check_rules、check_results、finding_instances、finding_exceptions | P2 |
| 数据源 | data_sources、data_source_bindings、query_executions | P3 |
| 变更 | change_records、change_steps、artifact_staging | P0 最小操作关联，P3 扩展 |
| 报表通知 | report_definitions、report_snapshots、notification_routes、notification_deliveries | P1 通知，P4 报表 |

- 核心只拥有 core 表；领域表可 FK 引用 core，core 不反向 FK 运维。
- 可查询/过滤业务信息在领域表，不把所有指标/事实塞 extension_contexts；extension_contexts 仅轻量 namespace 元信息。
- workspace_id 的访问过滤在所有查找、事件订阅、证据获取、导出执行；不能靠 UUID 不好猜保护。
- 同服务器在多个项目的扫描不跨项目引用证据；网络结果允许同作业内复用，持久化按项目策略分别过滤。
- table schema_version、collector/rule/template version、policy_revision 分开：数据迁移、采集变更、审批变更不是同一个版本。

### 15.1 保留与删除

| 对象 | 建议默认 | 特殊保护 |
|---|---|---|
| Wiki 内容版本 | 每页 20 版/90 天 | pin 版本、引用事实链保留 |
| 证据附件 | 30 天/512MiB 全局 | 活动调查引用；过期清晰展示 |
| 指标 | 原始 24 小时、小时 30 天、天 1 年 | 聚合覆盖信息保留 |
| 文件备份 | 每文件 10 版/30 天 | pin、最新可恢复、活动变更/恢复 |
| 领域任务/告警/隐患事件 | 90 天，配置可改 | 未解决项不清理 |
| 审计 | 不在本期擅自改现有保留行为 | 后续独立设计归档与不可篡改 |

项目/资产默认归档；归档取消周期任务、拒绝新执行，保留历史。移除关联失效项目权限，不自动删除远端备份。

物理删除生成清单并确认：Wiki/证据/指标/备份元数据/远端文件/审计，各自明确影响。远端备份删除需要独立授权，服务器失联不把“清理失败”记作成功。敏感遗忘可清理内容并留最小审计摘要。

## 16. API 与工具边界

所有路径是计划中的本地 API，不是已上线接口。

| API 分组 | 查询 | 创建动作 |
|---|---|---|
| /api/ops/projects/{workspace_id}/resources | 项目资产、覆盖率 | 绑定/移除成员，更新采集配置 |
| /api/ops/projects/{workspace_id}/wiki | 页/版本/备注/导出 | refresh 提交 job；备注导入 |
| /api/ops/jobs | 状态、子任务、进度 | 取消/重试允许重试的任务 |
| /api/ops/evidence/{id} | 脱敏证据和元信息 | 不允许任意 storage_path 读取 |
| /api/ops/backups | 版本、规则、diff | create、cleanup-plan、restore-request |
| /api/ops/monitoring | 指标、规则、告警 | 规则设置、确认/静默 |
| /api/ops/findings | 规则、检查、隐患 | 复扫、豁免 |
| /api/ops/data-sources | 实例、执行记录 | 连接测试、query-request |
| /api/ops/changes | 计划、步骤、核验 | 提交审批、执行/回滚请求 |
| /api/ops/reports | 报表、公式、覆盖率 | 生成/导出 |

- 写请求返回 operation/change ID 与 Approval 引用，不能 API handler 直接修改服务器。
- 长任务返回 202 + job_id，GET 与事件流可恢复查看；进度有 done/planned/failed，不只有转圈。
- POST 关键动作支持 idempotency_key；重复请求返回同一操作，不再次执行。
- 前端、Agent、调度都调用同一服务，权限结果、审计、成本归属一致。
- wiki_refresh 是远端只读、但会写本地快照；声明远端副作用类别，不能把“本地写 DB”误当服务器写入。
- backup_create 是真实写入，always_ask/策略处理，不能借 Wiki 的只读身份执行。

工具按稳定能力提供：wiki_search/read/refresh、remote_file_stat/read/write/delete、file_backup_create/list/diff/restore、metrics_query、alert_list、finding_list、data_source_query、change_status。

不把每个采集命令注册成常驻大工具列表；ops 专用 collector 模板由采集服务调用内核 Gate 后执行，工具目录仍按需求检索。

## 17. 前端整体信息架构

```text
运维工作台（项目选择固定在顶层）
  项目概览 | 资产与连接 | Wiki | 监控告警 | 巡检隐患
  文件版本 | 数据源 | 变更中心 | 自动化 | 报表
  对话排查入口：携带项目/服务器/告警上下文创建受限会话
```

- 基础设施监控与已有“Agent运行/费用监控”分开，避免名称相同但数据不同。
- 项目总览展示覆盖率、未启用模块，而不是无数据的绿色健康卡。
- Wiki 保留八类固定树，未知/过期醒目；项目层可查看全部绑定服务器，单机页保留上次筛选与滚动。
- 告警可展开采样证据 → 创建排查会话 → 查看变更；文件版本可跳审计 → 源资产 Wiki。
- 备份页面只版本/规则/清理/恢复，制品不做网页文件浏览器或大包文本预览。
- 任务中心展示扫描主机列表、进度、部分失败、取消、证据过期；后台执行不依赖面板一直打开。
- Markdown 导入默认转义/净化，图片或链接不自动下载到第三方服务。

### 17.1 需要补的前端接缝

当前 UiNavEntry 只有 settingsSection。改为 target 联合类型：settings(section) 或 page(page_id)，由应用装配层注册懒加载页面，不让领域组件在 Sidebar 私自打开不同状态。

资源选择器由单服务器 alias 扩展为 project member IDs + selection；后端重新做范围交集，前端隐藏项不等于安全边界。

## 18. 设置与默认行为统一

- 全局提供默认，项目覆盖、资源/路径覆盖；同级规则 priority 和稳定 ID 决定顺序，预览展示实际生效值和来源。
- 提交操作冻结规则版本，执行前重验；后台采集下一轮读取配置，无需重启。
- 项目归档、停用资源、关采集只暂停任务，不删除事实/告警/备份。
- 自动快扫默认开启；周期指标、Agent自动排查、重型扫描、自动清理、自动处置是不同开关，不能一个“自动化”全打开。
- 配额/次数/超时设置验证在系统边界，0 的含义逐项明确；不把 0 有时不限、有时关闭混用。
- 密钥永不作为普通 settings payload 回显，备份路径/排除根也不作为授权凭据。

## 19. 五条端到端交互

### A. 连接后形成项目 Wiki

绑定服务器 → 应用验证目标连接 → 连接事件去重 → quick job → 各 collector 走 Gate → 原子提交观测及 outbox → Wiki 刷新 → 前端提示分类变化/未知数。

未验证的外部终端启动不触发；采集部分失败仍发布覆盖摘要，不谎称快扫全成功。

### B. 告警到核验恢复

指标持续超限 → 一张告警 → 限流通知 → 可选只读诊断 Run → 模型提出原因/方案 → 用户发起变更 → Gate/Approval → 备份及修改 → 独立健康采样 → 条件恢复 → 告警 recovered → Wiki 更新可验证字段。

诊断“认为修好了”不关闭告警；没有恢复采样保持 unknown。

### C. jar 备份与回滚

选择已登记 app.jar → 展示版本/哈希/备份规则 → 审批创建备份 → 生成 app.jar_bak261026_v1 且校验 → 后续需要恢复时选择 backup_id → 再审批 → 备份当前 jar → 原子恢复 → 校验 → 文件版本及审计事件 → 刷新运行时/Wiki。

P0 不顺带重启服务；备份名不被启动程序当多个 jar；磁盘不足保持原文件。

### D. 基线整改

只读检查 fail → 单一隐患指纹 → 固定指引 → 用户接受变更 → 托管修改及核验 → 相同规则复扫 pass → 隐患 verified_closed → Wiki 安全检查同步。

未知/权限不足不当 pass，忽略仅人工豁免，不修改服务器事实。

### E. 删除/归档项目

预览影响 → 确认归档 → 停调度/拒绝新变更 → 冻结任务范围失效 → 历史保留；若物理删除，单独确认内容及远端备份清理清单 → 分项结果可追溯。

## 20. 工程质量、恢复与迁移

### 20.1 测试矩阵

- Core 回归：权限黄金快照、core-only/工作区组合、import 边界、现有 API 契约。
- 采集：多 OS、命令缺失、无权限、截断、非 UTF8、远端时钟偏差、假 JSON、秘钥出现在环境字段。
- Wiki：同事实刷新无版本膨胀、数据过期、证据过期、部分 batch、备注不覆盖事实、跨项目禁止访问。
- 文件：冲突源哈希、同名备份、午夜并发、改命名规则、备份 .jar 尾拒绝、符号链接、硬链接、磁盘/配额不足、pin 清理、删除后恢复。
- 执行：审批撤销/过期/参数变更、网络在 rename 前后断开、进程重启、锁丢失、事件重复、部分主机成功。
- 告警/扫描：迟滞、防抖、去重、缺采不归零、规则升级、复扫关闭、豁免到期。
- 数据源：只读数据库账号、函数副作用、返回超限、事务异常、敏感字段、CSV公式注入。
- 前端：默认路径及关闭 ops 的真实渲染，项目切换不泄漏旧数据，后台任务页面恢复、Markdown 注入。

### 20.2 真实验收

只读快扫使用用户授权测试资源；写入/回滚用测试目录和无业务服务，逐次审批，不覆盖线上制品。

至少原生 SSH + 一个实际堡垒机/OTP 出口验证；不支持的 transport 明示。SQLite 与 PostgreSQL 都验证迁移、事务、锁和事件重放；macOS/Windows 产物验证后端启动和关键模块，不只看打包成功。

### 20.3 数据升级与退回

- 新增表优先，不直接破坏已有 schema；所有迁移幂等并在数据副本测旧库升级。
- 升级记录 schema_version；旧二进制不能在新库上盲写，必要时拒绝启动；退回版本须配套备份库恢复，不靠 git switch 回退数据库。
- extension_contexts 删除/归档由领域清理显式处理，补孤儿检查；它没有 FK，不能依赖级联自动完成。
- 重要计划/审批/备份/远端结果入库前后有恢复记录，不能只靠内存回调。

## 21. 实施路线：整体设计、分期交付

### P0：事实底座 + Wiki + 备份恢复

| 子阶段 | 范围 | 完成标准 |
|---|---|---|
| P0-A | 项目资产关系、范围交集、纯远程项目、transport 能力、连接事件、ops_jobs/观测证据 | 一个项目两台服务器，快扫可追溯、部分失败透明、无模型依赖 |
| P0-B | 项目及单机八类 Wiki、版本/freshness、备注Markdown、关键词检索/导出、页面导航接缝 | 无未来模块也可用；监控/扫描缺数据正确显示未启用 |
| P0-C | 备份规则、文本本地/制品同目录、手动 create/list/diff、pin、空间/配额预览 | jar备份命名、哈希、默认10版30天可调；不自动删除 |
| P0-D | 文件写/删/恢复、审批绑定、锁/源冲突、未知状态核验、清理确认 | 测试目录写→备份→改→恢复全链路，断线不重复执行 |
| P0-E | 全回归、项目隔离、原生/堡垒机能力验收、SQLite/PG、网页版走查 | 基线不倒退；所有不支持项明确；用户验收后再打包 |

P0 包含多服务器成员和批量任务的数据模型及项目汇总；组页/复杂拓扑放 P2。不能把“项目概览”缩成只有单机截图。

### P1：持续观测与告警

共享轻采样、外部监控连接器最小适配、阈值/失联/去重、通知路由、只读排查 Run，Wiki 监控类自动有真实数据。

### P2：巡检隐患与项目拓扑

首批确定规则、适用性和覆盖率、隐患复扫、角色组/来源明确的拓扑；重型规则可选。

### P3：数据源与变更中心

数据源只读控制台/性能观测、统一变更计划、部署辅助与服务核验；数据库写入及自动处置另行审批范围，不默认启用。

### P4：报表、趋势与集成

周期报表与可信覆盖、容量趋势、Webhook/IM、灾备独立后端/客户端 transport；保持部署可离线、本地默认。

### P5：团队与更强自主性（未来）

统一账号/RBAC/团队空间、审批身份、积分计量、经过授权的有限自动处置。不是本地单用户阶段的隐含功能。

每期都有真实验收，不预设固定工期。未交付模块不创建空壳页伪装完成。

## 22. 与通用 main 的协作纪律

- vertical/ops 的变更主要在 ops 模块和前端 ops 扩展；核心修正是通用语义才合回 main，再同步垂直分支。
- 通用缺口（导航 target、任务接缝、策略异常 fail-closed）单独列提交与测试，不混入 Wiki 表或服务器常量。
- 标签保留快照，不作为长期复制分叉；main 核心升级向垂直分支同步，不能每个领域各修一套内核。
- 本轮只修改此设计稿；不更改 core、服务器、Git 配置、CI、标签或分支，不提交/推送。

## 23. 整体评审项与下一步

以下使用本稿建议默认，可在整体评审时调整，不阻塞形成设计：

1. 配额不足默认拒绝新备份，清理需独立确认；不靠自动删除“腾位置”。
2. P0 文件工具始终对恢复/敏感内容从严；不承诺 full Shell 自动备份。
3. Wiki 证据独立存储，不绑定聊天生命周期；八类无数据显式未启用。
4. 项目初期允许多个服务器并显式关联；实际授权按交集；组页/高级拓扑后置。
5. 自动处置、递归目录灾备、MCP数据库写、移动端审批不在 P0。
6. 数据模型和事件契约整体定好，但各期只创建真正用到的表与 handler。

下一步是整体评审本稿；确认后按 P0-A 至 P0-E 实施，Wiki 和备份不是两条互不相干的功能，而是共享同一项目资源、任务、证据、权限和审计底座。

## 24. P0 实施进展（2026-10-26）

### 24.1 已实现

| 范围 | 内容 |
|---|---|
| 数据 | `project_resources`、`ops_jobs`、`ops_observation_batches`、`ops_observations`、`ops_facts`、`ops_evidence`、`ops_outbox`、`ops_job_effects`、`ops_resource_locks`、`wiki_pages`、`wiki_versions`、`wiki_notes`、`backup_rules`、`file_backups`、`file_operations`、`backup_reservations` |
| 项目范围 | 全局授权 ∩ 项目成员 ∩ 会话选择；支持 folders=[] 的纯远程项目；成功连接测试后才入队快扫 |
| 采集 | 身份、服务、端口、网络、存储、安全基础；全量额外包含运行时/变更；只读命令、TTL、证据脱敏与截断 |
| Wiki | 8 类服务器页 + 项目概览；确定性 Markdown；版本、freshness、人工备注、搜索、Markdown 导出；不调用模型 |
| 文件 | 文本本地加密备份；jar/war/zip 等制品同目录备份；命名 `{filename}_bak{date}_v{version}`；默认 10 版/30 天可改；配额/空间检查、敏感文件硬禁止、写/删/恢复前备份、哈希核验、清理计划 |
| 任务 | `ops_jobs` 认领/执行/进度/失败；worker 空闲时处理；自动快扫和手动刷新共用 |
| API/工具 | 项目资源、扫描/刷新、Wiki 页/备注/导出/搜索、任务、备份列表/详情/diff/cleanup-plan；`wiki_*`、`remote_file_*`、`file_backup_*` 工具，远端写操作 always_ask |
| 前端 | 侧边栏“运维 Wiki”入口；项目选择、添加服务器、Wiki 页面、备注、备份版本列表、任务进度抽屉 |

### 24.2 验证

- 后端 **519 个测试通过**；前端 `tsc + vite build` 通过。
- 真实 SSH `xinjiapo`：连接测试成功触发自动快扫，生成项目概览 + 8 个服务器页；采集到 30 个运行服务、28 个监听端口。
- 真实 SFTP：`/tmp` 文本写入 → 自动备份 → 恢复成功；jar 制品同目录备份名为 `ops_p0_app.jar_bak261026_v1`（不以 `.jar` 结尾），恢复成功。
- 真实 PostgreSQL 16.15 + pgvector 隔离 schema E2E 通过（见 24.5）。
- 备份页恢复/删除/清理按钮通过真实 dev 环境验收（见 24.6）。
- 网页走查：运维 Wiki 抽屉正常打开，项目/服务器页面、事实表格、监听端口、备注编辑均可见。

### 24.3 P0 未完成/待补

1. **PostgreSQL 真实 E2E** 已完成（见 24.5）；当前远程账号无 `CREATEDB`，使用隔离 schema 而非独立测试库，正式 CI 仍建议补独立测试库。
2. **堡垒机/OTP/tssh 的文件能力**未验证；当前文本读写要求直连 SFTP，非直连明确不支持；制品同目录复制走服务器端命令。
3. **手动运维操作 API** 已开放：`/api/ops/actions` 创建审批、`/api/ops/actions/{id}/execute` 执行；复用 always_ask 工具与 `approvals` 表，不提供绕过审批的裸写接口。
4. **定时自动清理**已实现（见 24.7）：默认关闭；显式开启后由 Worker 每小时检查，按周期为每个有备份的项目入队一次 `backup_cleanup` 任务。
5. **备份制品上传/部署辅助**不在 P0；P0 只能备份/恢复服务器上已有文件。
6. **监控最小闭环**已实现（见 24.8）：SSH 轻采样、默认阈值、去重/恢复、通知与监控页；组页/拓扑、规则扫描、数据源仍按计划在 P1/P2。
7. 未重新打包 dmg/Windows；P0 以网页版联调为准。
8. 前端备份页已支持恢复/删除/清理；操作先创建审批，确认后通过 Agent 工具执行。

### 24.4 下一步建议

P0 已完成；Windows 安装包需在 CI Windows runner 上产出。P1 主要能力已齐：Prometheus/Zabbix 数据源、通知/路由/投递/Webhook/IM、告警升级、真实自动排查 E2E。云监控建议优先通过 Prometheus exporter 接入；Zabbix 需要用户配置 URL/Token/版本后做真实联调。

### 24.5 PostgreSQL 真实 E2E（2026-10-26）

- 环境：远程 PostgreSQL 16.15 + pgvector（服务端模式）。测试账号没有 `CREATEDB`，因此使用独立 schema `ops_p0_e2e_*`，并先把 `public` 的 21 张核心表以空结构复制进该 schema，再执行 `init_db`；最终 62 张表，全部 P0 运维表均在测试 schema 中。
- 流程：`/api/health` → 创建纯远程项目 → 创建 key 认证服务器 → 绑定项目资源 → 真实 SSH 连接测试（11.4s，自动快扫）→ 2 个 scan job 均 `succeeded`（121.1s）→ 项目概览 + 8 类服务器 Wiki（identity 246B / services 2013B）→ 备注、导出、搜索。
- 数据：2 个 observation batch、40 条 observation、20 条 fact、12 条 evidence、2 条 outbox、9 个 Wiki 页、15 个 Wiki 版本；`ops_jobs.payload` / `ops_facts.value` / `wiki_pages.content_json` 为 JSONB，`ops_jobs.created_at` 为 `timestamp with time zone`；`uq_ops_jobs_idempotency`、`uq_ops_facts_key`、`uq_wiki_pages_scope`、`uq_file_backups_version` 均存在。
- 文件：文本写入 → 自动备份 → diff → 恢复 → 删除 → 备份清理；jar 制品同目录备份名为 `...jar_bak261026_v1`（不以 `.jar` 结尾）→ 恢复 → 删除 → 清理；8 个 `file_operations` 全部 `succeeded`，最终 `ops_resource_locks` / `backup_reservations` / `file_backups` 均为 0。
- 隔离：`public` 仍为 21 张表、`server_targets` 仍 1 条；测试 schema 已 `DROP`，远程 `/tmp` 测试文件已清理。
- 结论：P0 的 PG 存储、JSONB、时区、唯一约束、任务认领、观测/事实/证据、Wiki、备份/恢复/清理链路已通过真实 E2E。测试脚本为临时脚本，未入库；正式 CI 建议改用独立测试库。

### 24.6 备份页手动操作（2026-10-26）

- 复用 `approvals` 表与 always_ask 闸门：用隐藏锚点会话/运行（`__ops_manual_actions__`）承载审批；锚点运行创建后立即 `succeeded`，不会被 Worker 认领，`GET /api/sessions` 过滤锚点会话。
- 新增 `POST /api/ops/actions`：支持 `restore` / `delete` / `cleanup`，校验项目范围、备份归属、工具参数与权限闸门后创建待审批记录；新增 `POST /api/ops/actions/{approval_id}/execute`，复用内核 `_execute_approved` 做参数绑定、过期检查、重放保护和执行权原子认领。批准/拒绝仍走现有 `/api/approvals/{id}/decision`。
- 新增 `file_backup_cleanup` 工具（always_ask）与 `BackupService.cleanup`；前端备份表增加恢复/删除按钮和“清理过期版本”入口，确认弹窗后执行并刷新列表。
- 验证：后端 519 passed，前端构建通过；dev 环境真实 12 个文本备份，UI 恢复（远端内容恢复为 target）、删除（13→12）、清理（12→10，删除 v1/v2）均成功；临时服务器目标、项目关联、备份和远端文件已清理。
- 测试浏览器页处于后台时 AntD 离场动画会被浏览器暂停，弹窗 DOM 可能停留在关闭动画起点；组件状态已清空，前台浏览器不受影响。

### 24.7 备份定时清理（2026-10-26）

- **开关**：`OPS_AGENT_BACKUP_AUTO_CLEANUP` 默认关闭；`OPS_AGENT_BACKUP_AUTO_CLEANUP_INTERVAL_HOURS` 默认 24 小时。关闭时 Worker 不产生任务。
- **调度**：Worker 每小时维护周期检查一次，按时间桶生成幂等键 `backup_cleanup:{bucket}`，每个项目每个周期最多一个 `ops_jobs.backup_cleanup`；空项目和已归档/停用项目不入队。
- **范围**：只处理项目已绑定且在全局授权内的服务器；逐来源获取 `server:path` 资源锁，锁被写入/恢复占用时跳过并标记 `busy`，不重试、不等待。
- **删除语义**：复用 `BackupService.cleanup_plan`，只删除系统登记、未 pin、非最新、且超过版本数或保留天数的版本；不按文件名通配，不删除未登记文件。
- **审计与结果**：每个实际删除的来源写一条 `ops/backup.cleanup` 审计（删除版本、backup_id、释放字节、job_id）；任务 `progress/result` 记录 `done/planned/deleted/freed_bytes/succeeded/failed/skipped` 与逐来源结果，失败不中断其他来源。
- **验证**：新增 `tests/test_ops_scheduled_cleanup.py` 7 个用例（默认关闭、周期幂等、空/归档项目、保留版本、pin/过期、忙碌锁/越权、环境变量解析）；后端全量 **526 passed**。未做真实 SSH 制品定时清理的常驻观察，留待启用后观察首轮日志与审计。

### 24.8 P1 监控最小闭环（2026-10-26）

- **开关**：`OPS_AGENT_MONITORING_ENABLED` 默认关闭；`OPS_AGENT_MONITORING_INTERVAL_SECONDS` 默认 60；`OPS_AGENT_MONITORING_TIMEOUT_SECONDS` 默认 10；告警通知冷却默认 30 分钟。
- **采样**：每条服务器一次只读 SSH 命令读取 `vmstat 1 2`、`/proc/meminfo`、`/proc/loadavg`、`df -PkTk`、`systemctl --failed`，产出 CPU、内存、负载 1m、磁盘（按挂载点/文件系统分维度）、失败服务数；不含模型调用，不写入对话。
- **数据**：`metric_samples`（指标序列）、`alert_rules`（默认规则）、`alert_instances`（告警实例，按 `workspace+server+rule+dimensions` 指纹唯一）。
- **默认规则**：CPU >90% 连续 3 次（恢复 ≤85%）、内存 >85% 连续 3 次（恢复 ≤80%）、磁盘 >85% 连续 2 次（恢复 ≤80%）、连续 3 次采样失败标记不可达。恢复需要同样次数的低值样本，避免抖动。
- **状态与通知**：`condition_state=firing|recovered`，`workflow_state=open|acknowledged`；只在状态变化时通知，触发通知受冷却限制，恢复通知不冷却；通知事件新增 `alert`，复用现有钉钉/邮件渠道。通知失败不影响采样与告警落库。
- **展示**：Worker 按间隔采样；`GET /api/ops/projects/{id}/monitoring` 返回指标/规则/活动告警，`POST .../monitoring/sample` 立即采样，`POST /api/ops/alerts/{id}/ack` 确认告警；前端运维抽屉新增“监控”标签页；Wiki 监控类展示指标摘要与活动告警，项目概览增加活动告警数。Wiki 仅在有状态变化或首次采样时刷新，避免每分钟制造版本。
- **验证**：后端全量 **533 passed**；真实 SSH `xinjiapo` 采样到 9 个指标（CPU 1%、内存 20.32%、磁盘多挂载点、负载 0.05、失败服务 0），无告警、无错误；前端构建通过；本地 `.env` 已开启监控。
- **边界**：外部 Prometheus/Zabbix/云监控连接器、自动修复尚未实现；指标聚合/保留与只读自动排查见 24.9，规则编辑见 24.10。

### 24.9 指标聚合/保留与告警只读自动排查（2026-10-26）

- **采样线程**：监控采样从 Worker 主循环拆到独立 daemon 线程 `ops-agent-monitor`，每分钟采样不再被长时间 Agent Run 阻塞；主 Worker 仍负责运行、任务和每小时聚合维护。SQLite 继续使用 WAL + busy_timeout=5s，采样写入失败只记录日志并在下一周期重试。
- **聚合与保留**：新增 `metric_rollups`。原始样本默认保留 24 小时，按小时聚合并保留 30 天，按天聚合保留 1 年；每轮重算最近 25 小时/32 天窗口，先删后插保证幂等。配置项：`OPS_AGENT_MONITORING_RAW_RETENTION_HOURS`、`..._HOURLY_RETENTION_DAYS`、`..._DAILY_RETENTION_DAYS`。
- **自动排查**：`OPS_AGENT_MONITORING_AUTO_INVESTIGATE` 默认关闭；开启且模型已配置时，告警首次进入 firing 会创建只读 Run，提示词包含告警、最近 20 条指标和 15 条 Wiki 事实；同规则冷却默认 30 分钟。通知内容附带 Run ID，前端告警表显示“已启动”标记。
- **只读保证**：`runs.read_only` 与定时任务一样进入 `read_only_only` 分支，工具在 `ExecuteRun` 中被过滤为只读集合，系统提示要求只输出建议、不执行变更；不会绕过审批执行写操作。
- **迁移**：`runs.read_only`、`alert_instances.diagnostic_run_id`、`alert_instances.last_diagnosed_at` 由 `init_db` 的幂等列升级补齐。
- **验证**：后端全量 **538 passed**，前端构建通过；新增测试覆盖小时/天聚合、幂等重算、原始/小时/天保留清理、自动排查默认关闭、只读 Run 创建、冷却与只读标记。本地实例已应用迁移并启动监控线程；未执行真实自动排查（会消耗模型调用），只做了单元级验证。
- **边界**：自动排查不做修复动作；多个规则同时触发会各自创建 Run；外部监控连接器未实现；规则编辑见 24.10。

### 24.10 告警规则编辑（2026-10-26）

- **后端**：新增 `GET/POST /api/ops/alert-rules`、`PATCH/DELETE /api/ops/alert-rules/{id}`；校验指标、比较符、阈值/恢复阈值、连续次数（1-30）和级别。内置规则只能停用不能删除；自定义规则可删除。
- **覆盖语义**：项目级规则与全局规则同指标时，项目级规则覆盖全局规则，避免同一指标重复告警；同一作用域内同指标多条规则仍并行生效。
- **前端**：监控页新增“规则”入口；弹窗支持查看内置/自定义规则、快速启停、编辑阈值/恢复阈值/连续次数/级别，以及新增和删除自定义规则。
- **验证**：后端全量 **541 passed**，前端构建通过；新增 API CRUD/校验/内置删除保护、阈值修改生效、项目规则覆盖全局规则测试；浏览器中实际新增了一条项目规则并删除，最终只保留 4 条内置规则。
- **边界**：规则导入/导出、恢复默认规则、按服务器/路径维度的规则匹配尚未实现；规则修改立即影响下一次采样评估，不回填历史告警。

### 24.11 浏览器全量验收（2026-10-26）

- **范围**：临时项目 + 真实 `xinjiapo`，通过网页完成：项目选择、界面添加服务器、快扫任务、Wiki 项目/服务器页、人工备注保存、监控自动采样与“立即采样”、规则新增/删除、告警触发与确认、备份列表/恢复/删除/清理审批、定时清理任务、通知渠道“监控告警”事件选项。
- **结果**：扫描任务 `succeeded`；Wiki 9 页生成；备注持久化；监控页显示 CPU/内存/磁盘/负载/失败服务；自定义低阈值规则触发告警并可确认；制品备份 v1-v7 的列表、恢复（远端内容回到 v3）、删除（v7）和清理（保留最新 v6）均通过审批执行成功；定时清理任务自动删除 v1/v2 并记录 `deleted=2, freed_bytes=12`；通知渠道表单显示“监控告警”选项。
- **发现并修复**：`supports_direct_sftp` 过去只检查认证/跳板/OTP，没有要求显式地址，导致仅有 SSH config 别名的主机被误判支持 SFTP，paramiko 报 `nodename nor servname`。现在无显式地址时一律使用命令后端：制品备份/恢复/清理可正常走 SSH 命令通道，文本 SFTP 明确不支持；新增能力判断测试。
- **已知现象**：测试浏览器在后台时 AntD 离场动画会被暂停，操作成功、状态已清空后弹窗 DOM 可能短暂残留（同 24.6）；前台浏览器不受影响。
- **清理与回归**：临时项目、扫描/清理任务、告警、规则、备份记录、审批和远端 `/tmp` 测试文件均已删除；原“nas”项目与 4 条历史会话不变；后端全量 **542 passed**，前端构建通过。

### 24.12 P0 备份/Wiki 前端闭环（2026-10-26）

- **备份**：新增“创建备份”审批入口；备份表支持 pin/取消 pin、查看 diff、清理计划预览后再发起审批；新增备份规则 API 与前端增删改启停，支持项目级/服务器级/路径级、类型/位置/保留版本/天数。
- **Wiki**：新增关键词搜索、Markdown 导出、版本历史弹窗（查看内容、pin、恢复指定版本）；`wiki_versions` 增加 pinned 列并做幂等升级；版本恢复生成新的 `rollback` 版本，不覆盖历史。
- **修复**：`/api/ops/backups/cleanup-plan` 曾被 `/backups/{backup_id}` 抢先匹配导致 404，已调整路由顺序；清理计划现在使用项目级备份规则（此前只用全局设置）；补充对应 API 测试。
- **验证**：当前工作区后端 **570 passed / 31 skipped**（eval 默认跳过），前端构建通过；浏览器用临时项目验证了备份创建审批、pin、diff、清理计划预览、备份规则增删，以及 Wiki 搜索、版本查看/pin/恢复；临时项目、备份、审批、任务、Wiki 数据和远端 `/tmp` 文件均已清理，原“nas”项目与 4 条会话不变。
- **边界**：文本 SFTP 仍要求显式地址；堡垒机/OTP/tssh 文本、桌面打包与正式 PG CI 未完成。

### 24.13 P0 文本能力、PG CI 与打包（2026-10-26）

- **堡垒机/OTP/tssh 文本能力**：`CommandBackend` 增加有上限的文本读写；不再要求 SFTP。读取用 base64 输出，写入按 16 KB base64 分块解码到同目录临时文件，校验 sha256、保留权限后原子 `mv`，失败清理临时文件。命令通道文本上限 **64 KiB**，超过明确不支持；直连 SFTP 仍支持最长 5 MiB。
- **验证**：真实别名主机 `xinjiapo` 完成 写入 → 读取 → 文本本地备份 → 修改 → 恢复 全链路；`kaizhou` 的 tailscale 地址当前不可达，未做真实 tssh 验证，但同属命令通道并已覆盖单元测试。
- **PG CI**：新增 `.github/workflows/ops-postgres-e2e.yml`（pgvector/pg16 service）与 `tests/test_ops_pg_smoke.py`；冒烟覆盖 schema 初始化、JSONB、timestamptz、任务幂等唯一约束、观测/Wiki/备份最小链路。远程 PG 用隔离 schema 结构复制后实测通过（约 2 分钟），public 未改动。
- **打包**：macOS arm64 dmg 已构建：`webui/release/Ops Agent Studio-0.1.0-arm64.dmg`（约 178 MB，未签名/未公证）。Windows 安装包需在 CI Windows runner 上执行 `dist:win`，本机未产出。
- **回归**：当前工作区后端 **583 passed / 35 skipped**（含并行加入的 eval 套件），前端构建通过。注意工作区还有并行会话的未提交改动（eval/CI/core 等），提交时需按文件范围拆分。

### 24.14 P1 保留清理、告警工作流、趋势与规则维度（2026-10-26）

- **保留清理**：Worker 每小时执行 Wiki 版本（默认 20 版/90 天，pin 保护）、证据附件（30 天/512 MiB）、告警与任务事件（90 天，未解决/运行中不清理）；配置项 `OPS_AGENT_WIKI_VERSION_*`、`OPS_AGENT_EVIDENCE_*`、`OPS_AGENT_EVENT_RETENTION_DAYS`。
- **告警工作流**：新增 `GET /api/ops/alerts/{id}` 详情和 `POST /api/ops/alerts/{id}/workflow`，支持 open/acknowledged/investigating/resolved/suppressed；详情返回自动排查 Run 状态、结论预览和会话 ID，前端可从告警直接打开排查会话。
- **指标趋势**：新增 `GET /api/ops/projects/{id}/metrics`，读取小时/天聚合，返回采样缺口（stale、gap_seconds）；前端监控页“趋势”弹窗用内联 SVG 展示均值曲线，支持 24h/7d/30d。
- **规则维度与导入导出**：告警规则增加 `server_id`、`path_glob`；按 path > server > project > global 选择最具体规则，path_glob 匹配磁盘按挂载点过滤。新增规则导出/导入/恢复默认 API 与前端入口。
- **验证**：后端 **589 passed / 35 skipped**，前端构建通过；浏览器抽检趋势图、采样缺口、告警详情/状态更新、规则导入弹窗均正常；临时项目、告警、指标和审批数据已清理，原项目/会话不变。
- **仍待补**：Prometheus/Zabbix/云监控连接器与 monitor_profiles、通知路由/投递记录/重试/Webhook/更多 IM、自动排查真实模型 E2E。

### 24.15 通用 Webhook 渠道与投递记录（2026-10-26）

- **通用 Webhook（`kind=webhook`）**：`url` 支持 http/https（禁止内嵌用户名密码），可选 `secret` 做 HMAC-SHA256 签名（`X-Ops-Signature: sha256=HMAC(时间戳.请求体)`、`X-Ops-Timestamp`），可选自定义 `headers`（最多 20 个，禁止覆盖 Content-Type/Host 与 `X-Ops-*` 保留头），`format=json|text` 决定载荷是结构化 JSON（含 event/title/content/timestamp/source）还是 Markdown 文本。
- **脱敏与合并**：URL 中的 `access_token`/`token`/`key`/`secret` 查询参数与自定义头值在接口层一律显示为 `***`；编辑时留空或提交掩码即沿用原值，请求头按 key 合并、删掉行即删除。
- **投递记录**：新增 `notification_deliveries` 表（渠道、事件、标题、脱敏正文、状态、尝试次数、HTTP 状态码、错误、下次重试时间）。每次通知投递落一条，成功 `sent`、失败 `failed`、渠道删除/停用后 `dropped`。
- **退避重试**：失败后按 1/2/4/8 分钟退避，最多 5 次尝试；Worker 每 30 秒扫一次到期记录自动重发。前端通知渠道页新增“最近投递”列表与“重发”按钮，可直接看 HTTP 状态码和错误原因。
- **保留**：投递记录保留 30 天、最多 500 条，随 Worker 每小时保留清理一起裁剪。
- **接口**：`GET /api/notifications/deliveries?limit=&event=`、`POST /api/notifications/deliveries/{id}/retry`。
- **验证**：后端 **651 passed / 1 skipped / 36 deselected**（含新增 `tests/test_notifications_webhook.py` 8 条）；前端 `tsc` 与 `vite build` 通过。
- **边界**：尚未做按项目/服务器/级别的路由规则；钉钉/邮件保持原样，企微/飞书/Slack 后续按需增加。

### 24.16 通知路由规则（2026-10-26）

- **数据**：新增 `notification_routes`（name、workspace_id、server_id、events、min_severity、channel_ids、enabled）。
- **作用域优先级**：服务器（`server_id`）> 项目（`workspace_id`）> 全局；同级多条规则取渠道并集。显式传入的 `channel_ids`（定时任务绑定）优先于路由，不受规则影响。
- **级别过滤**：只对 `alert` 生效，按 info < warning < critical 比较 `min_severity`；`schedule`/`run_failed` 不参与级别过滤。
- **静默语义**：只要存在覆盖该事件与作用域的路由，就以路由为准；命中作用域但级别不够时**不发**，不回退成"全部渠道"，避免用户按级别收敛后仍被低级别噪音刷屏。没有路由覆盖时才按原有行为发给全部订阅渠道。
- **告警接线**：`_notify_transition` 把 `workspace_id`、`server_id`、`severity` 一并传给 `notify()`，保证路由能匹配到具体告警。
- **接口**：`GET/POST /api/notifications/routes`、`PATCH/DELETE /api/notifications/routes/{id}`；校验事件白名单、级别、渠道存在性、项目/服务器存在性。
- **前端**：通知渠道页新增“路由规则”区与弹窗（作用域、项目、服务器、事件、最低级别、渠道多选），列表展示作用域与目标渠道。
- **验证**：后端 **658 passed / 1 skipped / 36 deselected**（新增路由用例 4 条）；前端 `tsc` 与 `vite build` 通过。
- **边界**：一个事件只按最具体作用域路由；暂不支持按指标名/标签路由，也不支持告警升级（第 N 次未确认升级到另一渠道）。

### 24.17 企业微信与飞书渠道（2026-10-26）

- **企业微信（`kind=wecom`）**：只接群机器人 Webhook，强制 `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...`（校验 host、路径与 key 参数）；消息用 markdown，正文按 4000 字节截断（官方上限 4096）；`errcode != 0` 视为失败并带出 `errmsg`。
- **飞书（`kind=feishu`）**：Webhook 限 `open.feishu.cn` / `open.larksuite.com` 的 `/open-apis/bot/v2/hook/{token}`；发送文本消息；开启签名校验时按飞书算法生成 `sign = base64(HMAC-SHA256(key="时间戳\n密钥", data=""))` 并附带 `timestamp`；返回体兼容新 `code` 与旧 `StatusCode`。
- **共用行为**：两类渠道都走同一套掩码/合并（Webhook 里 `key`、`access_token`、`token` 查询参数与密钥显示 `***`，留空或掩码即沿用旧值）、同一套投递记录与退避重试、同一套路由规则。
- **前端**：渠道类型新增“企业微信机器人 / 飞书机器人”，复用机器人表单（Webhook + 可选密钥）；企业微信不显示密钥输入框，占位符与说明按类型切换。
- **验证**：后端 **660 passed / 1 skipped / 36 deselected**（新增企业微信/飞书用例 2 条，覆盖 URL 校验、载荷、签名、errcode/code 失败）；前端 `tsc` 与 `vite build` 通过。
- **边界**：企业微信只做 markdown（未做图文/文件卡片）；飞书只做纯文本（未做 interactive 卡片与 @人）；Slack 未实现。

### 24.18 Prometheus 外部数据源（2026-10-26）

- **数据**：新增 `monitor_sources`（name、kind=prometheus、base_url、token 密文、workspace_id、queries、instance_map、enabled、last_status/last_error/last_checked_at）。数据源按项目归属。
- **拉取**：`GET {base_url}/api/v1/query?query=<PromQL>`，可选 `Authorization: Bearer <token>`；`queries` 是 `metric key → PromQL` 的映射，metric key 与告警规则的 `metric` 对齐，默认给 node_exporter 的 CPU/内存/磁盘三条查询。
- **实例映射**：先用 `instance_map`（完整 instance 或纯主机名），再按 `server_targets.address` 的主机名匹配（`10.0.0.5:9100` 与 `10.0.0.5` 等价）；匹配不到的实例不落库，计入本次同步错误，不会静默丢数据。
- **写入**：样本 `source="prometheus"`，`dimensions` 带 instance / mountpoint / device / job，与 SSH 采样同表同结构，所以趋势、聚合、保留、Wiki 投影全部自动复用。
- **告警复用**：把 `sample_project` 里的告警后处理抽成 `_apply_transitions`，连接器与 SSH 采样共用——阈值、连续次数、去重、通知路由、只读自动排查一条链路只有一个实现。
- **调度**：监控线程每轮 SSH 采样后同步全部启用数据源；也支持手动 `POST /api/ops/monitor-sources/{id}/sync`。单个数据源失败不影响其他数据源与 SSH 采样。
- **接口**：`GET/POST /api/ops/monitor-sources`、`PATCH/DELETE /api/ops/monitor-sources/{id}`、`POST .../{id}/test`（只查询不落库，返回序列数与样本）、`POST .../{id}/sync`。token 只写不回显，接口仅返回 `token_set`。
- **前端**：监控页新增“数据源”入口，弹窗里可新增/编辑（名称、地址、Token、每行 `metric=PromQL`、每行 `instance=别名`）、测试、同步、删除，并显示最近状态与时间。
- **验证**：后端 **666 passed / 1 skipped / 36 deselected**（新增 `tests/test_ops_connectors.py` 6 条）；前端 `tsc` + `vite build` 通过；真实 HTTP 端到端（本地假 Prometheus + 本地 webhook 接收端）跑通：2 条样本入库 `source=prometheus` → CPU 95% 触发 critical 告警 → webhook 收到 `event=alert` → 数据源状态 ok。
- **边界**：只支持 Prometheus 即时查询（不做 range、不做 Prometheus 自身告警同步）；Zabbix/云监控未实现；拉取周期跟随监控间隔，暂不支持按数据源单独设周期；同一 instance 多 job 会按 instance 合并成一条序列。

### 24.19 自动排查真实模型 E2E（2026-10-26）

- **脚本**：`backend/scripts/live_diagnostic.py`，默认用临时 data dir + 临时 SQLite，不碰本机数据；真 SSH 采样一台服务器 → 触发一次告警 → 模型真实执行只读排查 Run。参数：`--alias`（必填）、`--metric`、`--threshold`、`--cooldown`、`--keep`。
- **前置**：`.env` 里有可用模型（`OPS_AGENT_BASE_URL/API_KEY/MODEL`），`--alias` 在本机 SSH 可连通；脚本会在临时库里登记这条服务器、项目、告警规则和一个 default provider。
- **实测结果（xinjiapo，Qwen3.8-27B）**：
  - 第一次：SSH 采样 2.8s，9 条样本，`memory.percent=20.28` 触发 critical；Run 执行 **175s**、5 步、12 次工具调用、**0 审批**，结论 1088 字，判定「误报——阈值设置过低，系统实际健康」。
  - 第二次（脚本化后）：采样 2.8s，Run 执行 **135.7s**、7 次工具调用、1 次拒绝、0 审批，结论 1155 字，引用实测「总内存 23 GiB / used 4.8 GiB≈20.3%」佐证。
- **只读边界被真实验证**：模型主动调用了 `docker_ps`，先被命令策略拒绝（`缺少结构化资源标识`），再被权限层拒绝（`无人值守运行不允许需要审批的操作`），最终 0 审批记录；证明无人值守 + 只读链路在真实模型行为下仍然收得住。
- **错误模型也在真实链路生效**：`run_diagnostic` 超时返回 `[tool_error:transient/timeout]` + 处置建议，`docker_ps` 返回 `[tool_error:policy/unattended_approval]` + 「不要绕过权限」提示，模型据此重试或换路并继续推进。
- **发现但不修的问题**：`run_diagnostic` 部分诊断项会 10s 级超时（两次运行共 3 次超时），模型靠重试与 `run_command` 兜底；后续可考虑按诊断项设置超时或拆分诊断项。
- **定位**：这是本地验证脚本，不进 CI（依赖真实 SSH、真实模型与 token 消耗）。

### 24.20 Slack 渠道（2026-10-26）

- **`kind=slack`**：Slack Incoming Webhook，强制 `https://hooks.slack.com/services/{T}/{B}/{token}`（校验 host 与路径）；消息用 mrkdwn 文本（`*标题*` + 正文），超过 3500 字符截断并标注。
- **错误处理**：非 2xx 即失败，带出响应体前 200 字符（Slack 失败返回纯文本如 `invalid_payload`），进投递记录并按退避重试。
- **复用**：与钉钉/企微/飞书同一套掩码合并、投递记录、退避重试与路由规则，`_send` 只加一个分支。
- **前端**：渠道类型新增「Slack Webhook」，复用机器人表单（只填 Webhook，不显示密钥框）。
- **验证**：后端 **670 passed / 1 skipped / 36 deselected**（新增 Slack 用例 1 条：3 种非法 URL、mrkdwn 载荷、400 失败体）；前端 `tsc` + `vite build` 通过。未做真实 Slack 工作区发送（无可用 webhook）。

### 24.21 诊断项超时治理（2026-10-26）

- **问题**：`run_diagnostic` 统一走 SSH 默认 15s 超时，真实排查中 `journalctl`/`systemctl` 类诊断项频繁超时（首轮 E2E 两次运行共 3 次 `[tool_error:transient/timeout]`），模型靠重试和 `run_command` 兜底，排查被拉长到 135–175s。
- **分级超时**：按诊断项设默认值——`journalctl` 类（recent_errors / service_logs / oom_events）40s，`failed_services` 30s，`top_cpu`/`top_memory`/`listening_ports` 20s，其余 15s。
- **可覆盖**：工具新增可选 `timeout_seconds`（5–120，越界按边界截断，校验器同步约束），模型可对个别慢查询单独放宽。
- **可操作报错**：捕获 `TimeoutExpired` 后抛 `TimeoutError`，消息含诊断项名、实际超时值与建议（减小 lines / 改用 run_command 分段 / 显式传 timeout_seconds），经错误模型输出为 `[tool_error:transient/timeout]` 并附标准处置建议。
- **验证（同一台 xinjiapo、同一告警场景）**：

  | | 治理前 | 治理后 |
  |---|---|---|
  | Run 耗时 | 175.4s / 135.7s | **92.3s** |
  | 工具错误 | 3 次超时 + 1 次策略拒绝 | **0** |
  | 工具调用 | 12 / 7 次 | 5 次 |
  | 结论 | 1088 / 1155 字 | 1038 字（结论一致：阈值过低误报） |

- **注意**：工具 schema 变了，`tests/fixtures/tool_registry.json` 用 `UPDATE_SNAPSHOTS=1` 重录（仅新增 `timeout_seconds` 字段）。

### 24.22 Zabbix 数据源（2026-10-26）

- **接入**：`monitor_sources.kind` 新增 `zabbix`；通过 `POST {base_url}/api_jsonrpc.php` 调用 `item.get` 读取 `lastvalue`，优先使用 `Authorization: Bearer <token>`。
- **查询映射**：`queries` 为 `metric key → Zabbix item key`，默认 CPU `system.cpu.util`、内存 `vm.memory.utilization`、磁盘 `vfs.fs.size[*,pused]`、负载 `system.cpu.load[percpu,avg1]`；磁盘通配 key 解析挂载点写入 `dimensions.mount`。
- **主机映射**：Zabbix host 先按 `instance_map` 匹配，再按服务器地址主机名匹配；未匹配的 host 计入同步错误，不静默丢弃。
- **复用链路**：样本 `source="zabbix"`，与 SSH/Prometheus 共用指标表、聚合/保留、阈值、去重、通知路由、升级和只读自动排查；单数据源失败不影响 SSH 与其他数据源。
- **接口/前端**：数据源 CRUD 沿用 `/api/ops/monitor-sources`，`test` 与 `sync` 按 kind 分派；前端数据源弹窗新增类型选择、Zabbix URL/Token 与 item key 输入。
- **验证**：后端全量 **683 passed / 37 skipped**，前端构建通过；新增 Zabbix JSON-RPC 解析/错误、host/挂载点映射、同步触发告警、API test/sync 用例。未连接真实 Zabbix 实例，需用户提供 URL/Token/版本后做真实联调。
- **边界**：只读 `item.get.lastvalue`，不同步 Zabbix problem/event、不做历史区间查询、不自动发现主机；云监控仍建议经 Prometheus exporter 接入。

### 24.23 巡检规则库与隐患生命周期（2026-10-27）

- **规则库**：新增 `check_rules` 表，内置 40 条确定性规则，覆盖安全基线（SSH/账号权限/sudo/SUID/端口/内核参数/防火墙/SELinux/审计/时间同步/Docker Socket）、故障征兆（磁盘/inode/失败服务/OOM/僵尸进程/Swap/内存/负载/只读挂载/近期重启）、异常行为（root 历史/临时目录隐藏文件/可疑计划任务）与病毒特征（LD_PRELOAD/临时目录可执行文件/已知挖矿进程与文件）。规则 ID 固定为 `builtin:<key>`，内置规则可停用、不可删除；支持项目/服务器级自定义规则、导入导出与恢复默认。
- **只读采集**：巡检使用单独的内置只读脚本（`CHECK_COMMAND`），一次 SSH 采集输出所有分节，不依赖也不修改 `collect_server` 的采集快照；命令失败或主机不在授权列表时按服务器失败处理，不把采集失败当作通过。
- **判定与证据**：规则判定全部是 Python 纯函数（32 种 check_type），单条规则可产出多个隐患（按挂载点、服务、进程、文件路径等拆分）；所有证据先经 `redact_text` 脱敏再入库，单条证据上限 4000 字符。
- **隐患生命周期**：`finding_instances` 以 `workspace + server + rule + fingerprint` 唯一；重复命中只刷新 `last_seen_at`，不重复创建；本轮未再命中的活动隐患自动转 `resolved`；人工可置 `acknowledged/investigating/resolved/suppressed`。状态机为 open → acknowledged → investigating → resolved，suppressed 仅由例外产生。
- **例外**：`finding_exceptions` 按同一指纹抑制隐患并保留原因、创建人与到期时间；到期后在下一次判定时自动清理，删除例外会把已抑制隐患重新打开。例外只抑制单条隐患，不关闭规则。
- **任务与接口**：新增 `check_scan` 后台任务，沿用项目范围校验、任务进度与审计；API 覆盖规则 CRUD/导入导出/恢复默认、发起巡检、隐患列表/详情/工作流/例外、例外列表与删除、规则覆盖率统计。扫描任务串行复用现有 worker。
- **前端**：运维控制台新增「巡检」页签：发起巡检、按状态/级别/分类/服务器筛选隐患、查看详情与脱敏证据、状态流转、添加/删除例外、规则库管理（启停、编辑、新建、删除自定义规则、导入导出、恢复默认）与规则覆盖率表。
- **验证**：后端全量 **704 passed / 37 skipped**（新增 `tests/test_ops_checks.py` 11 条：解析、规则判定、内置规则幂等、隐患新建/刷新/自动解决、例外抑制与过期、作用域拒绝、API CRUD/内置保护/导入导出/工作流/覆盖率）；前端 `tsc --noEmit` 通过。未连接真实主机跑全量巡检，命令与解析按 Linux/systemd 目标编写，非 systemd 发行版会出现 skipped 而非误报。
- **边界**：不自动安装 rootkit/CVE 工具、不爆破口令、不利用漏洞；威胁命中表述为“匹配已知规则/特征”，不把疑似直接定性为恶意程序；重型全盘检查标记 `heavy`，默认随规则启用但可在规则库停用。

### 24.24 确定性报表与容量预测（2026-10-27）

- **报表聚合**：新增 `ops/reports.py`，按日/周/月窗口聚合指标样本、告警、隐患、备份版本与任务记录；全部为确定性计算，不调用模型。输出包含周期、时区、公式版本、生成时间、样本量、覆盖率与缺采服务器。
- **可用率口径**：`availability` 只有 `unknown|estimated` 两态；按「实际样本数 / 期望样本数（窗口秒数 ÷ 采样间隔）」估计覆盖率，缺采不视为在线；告警 MTTR 只统计 `recovered_at` 与 `first_fired_at` 都存在的样本，人工关闭不算恢复。
- **资源摘要**：每台服务器输出 CPU/内存平均值、磁盘最高值与各挂载点最新值、1 分钟负载平均值、失败服务峰值；磁盘按挂载点取最新样本，不把历史样本堆成列表。
- **导出**：Markdown 报表与服务器摘要 CSV；CSV 对以 `= + - @ TAB CR` 开头的单元格加单引号前缀，防止公式注入；导出接口带 `Content-Disposition`。
- **容量预测**：`build_capacity` 按 `服务器 + dimensions` 分组，使用最小二乘线性回归（时间单位为天），输出斜率、R²、预计天数与预计时间；样本数 < 10 或跨度 < 24h 返回 `insufficient_data`，R² < 0.5 返回 `low_confidence`，斜率 ≤ 0 返回 `stable`，超过 3650 天返回 `no_forecast`，当前值已过阈值返回 `exceeded`。默认阈值：磁盘/inode 90%、内存/Swap 95%、失败服务 1。
- **接口**：新增 `GET /api/ops/projects/{id}/reports`、`/reports/export?format=markdown|csv`、`/capacity`、`/capacity/export`；周期/格式/天数均有白名单与范围校验。
- **前端**：运维控制台新增「报表」页签：日/周/月切换、时区输入、覆盖与资源摘要表、告警/隐患/备份/任务摘要、Markdown/CSV 导出；容量预测支持指标/窗口/阈值选择、状态与 R² 展示、Markdown 导出。
- **验证**：新增 `tests/test_ops_reports.py` 4 条（聚合与覆盖率/MTTR、CSV 注入防护、容量预测 forecast/stable/insufficient/low_confidence、API 报表/导出/容量）；前端 `tsc --noEmit` 通过。
- **边界**：时区目前作为报表标签与展示口径，窗口按 UTC 滚动计算；Excel 导出、可用率置信区间与按自然日切分留待后续。

### 24.25 按工具审批与五级风险（2026-10-27）

- **按工具策略**：新增 `tool_policies` 表与 `ops_agent/tool_policy.py`，对 `run_command`、`run_shell`、`restart_service`、Docker/Kubernetes 工具分别配置 `direct|ask|deny`。未配置的工具继续跟随命令策略；系统硬拒绝（灾难命令、路径越界、无效命令等）始终优先，任何按工具设置都不能把 `deny` 变成放行。
- **direct 的边界**：`direct` 只对确定性风险不超过阈值的结论自动放行；阈值取 `none|low|medium|high|critical`，默认 `low`。无法静态确认的命令（`opaque/unresolved/partial`）至少为 `high`，因此默认阈值下仍需审批。灾难性命令（如 `curl | sh`、`rm -rf /`）无论阈值多高都保留人工二次确认；阈值只影响确定性策略，不读取 AI 建议。
- **五级风险**：统一为 `none|low|medium|high|critical`，由策略效果、`dangerous`、解析状态与命中代码确定性映射；AI 复核只能提高展示等级，不能降低策略等级，审查不可用时不改变策略等级。审批记录与 `approval_required` 事件新增 `risk_level/risk_label/risk_source/risk_guidance`，并保留 `dangerous` 与命中的 `tool_policy`。
- **历史感知复核**：AI 复核升级到 `risk-review-2`，把同一工作区、同一主机最近 6 条 `tool_call` 命令（脱敏、由旧到新）作为不可信上下文，用于识别“先写脚本/下载文件再执行”等单条命令看不出的模式；历史不代表已批准或安全。高风险/非常危险时 AI 的 `allow` 建议会被强制改为 `ask`。
- **接口与前端**：新增 `GET /api/settings/tool-policy`、`PUT/DELETE /api/settings/tool-policy/{tool_name}`、`POST /api/settings/tool-policy/reset`，更新与重置均写审计并递增工具策略修订；命令策略设置页新增「按工具审批」表格（审批方式、风险阈值、恢复默认、全部重置）。审批卡片显示「综合风险」标签、来源（策略 / 策略 + AI）、风险指引，以及 AI 复核参考的历史条数。
- **验证**：新增 `tests/test_ops_tool_policy.py` 8 条（五级映射与 AI 只升不降、direct/ask/deny 与硬拒绝优先、策略提供者集成、历史感知复核、legacy `unknown` 归一、审批风险字段持久化与重算、命令历史按主机过滤/脱敏/限量、仓储与 API CRUD/重置）；后端全量 **716 passed / 37 skipped**，前端 `tsc --noEmit` 通过。
- **边界**：按工具策略是命令策略之上的第二层，不替代项目/服务器作用域与权限模式；AI 复核始终是建议，不参与自动放行；历史窗口固定为最近 6 条、最多回看 800 条事件，避免无界查询。

### 24.26 数据库数据源与只读查询控制台（2026-10-27）

- **数据源是一等资源**：新增 `data_sources` 表与 `ops/data_sources.py`，支持 PostgreSQL、MySQL/MariaDB、SQLite 本地文件与 Redis。数据源绑定 `workspace_id`，可选绑定项目内 `server_id`；跨项目绑定会被拒绝。凭据沿用 `SecretBox`，页面只返回 `password_set`，不回显明文。
- **只读边界**：SQL 仅允许 `SELECT/WITH/SHOW/EXPLAIN/DESCRIBE/VALUES` 开头；解析前先剥离字符串/注释，避免把字面量里的关键字当语法。多语句、写入关键字（`INSERT/UPDATE/DELETE/DDL/SET/CALL` 等）与危险函数（`pg_sleep`、`lo_import`、`load_extension` 等）直接拒绝。Redis 使用命令白名单，`KEYS/MONITOR/EVAL/SET/DEL/FLUSH*` 等默认禁止，并对 `MEMORY/SLOWLOG/CLIENT/COMMAND` 限制子命令。
- **运行时兜底**：SQLite 开启 `PRAGMA query_only=ON` 并设置进度回调超时；PostgreSQL 使用只读事务 + `statement_timeout`；MySQL 使用只读会话 + `MAX_EXECUTION_TIME`。即使绕过语句校验，底层连接也不会写入。默认最多 200 行、最长 15 秒，上限分别为 1000 行 / 60 秒；结果超过 400 KB 时要求缩小查询范围。
- **执行记录**：`query_executions` 只保存脱敏语句、参数摘要（SHA-256）、状态、行数、耗时、截断与错误，不保存查询结果；连接失败同样落记录并更新数据源状态。创建、更新、删除、连接测试与查询均写审计。
- **接口与前端**：新增 `GET/POST /api/ops/data-sources`、`GET/PATCH/DELETE /api/ops/data-sources/{id}`、`POST .../test`、`POST .../query`、`GET .../executions`；运维抽屉新增「数据源」页签，提供列表、创建/编辑、连接测试、查询控制台（结果表格、截断/耗时提示）与执行历史。查询控制台明确提示只读范围，不提供写操作入口。
- **验证**：新增 `tests/test_ops_data_sources.py` 8 条（SQL 只读校验、Redis 白名单、SQLite 查询/截断/执行记录、底层 query_only 兜底、失败记录与状态、字段校验与更新、假 RESP 服务器上的 Redis 查询、API CRUD/查询/项目与服务器作用域）。后端全量 **724 passed / 37 skipped**；前端 `tsc --noEmit` 与 `vite build` 通过。
- **边界**：只读查询不等于数据库账号最小权限，仍需给数据源配置只读账号；`LIMIT` 不是安全边界，写入拦截依赖语法校验 + 数据库只读事务；MySQL 驱动为可选依赖 `pymysql`，缺失时返回明确的驱动错误而不是静默降级。

### 24.27 统一变更中心（2026-10-27）

- **变更记录**：新增 `change_records` / `change_steps` 与 `ops/changes.py`。变更绑定项目、创建人、来源（manual/agent/scheduled）、预计影响、策略修订与步骤；步骤分 `forward`（执行）、`verify`（只读核验）、`rollback`（回滚）三类，最多 20 步。步骤主机必须在项目服务器范围内，参数复用工具 JSON Schema 校验。
- **不新建第二套审批**：提交变更时为每个执行/回滚步骤调用现有手动操作链路创建 `Approval`，审批绑定参数摘要与变更/步骤 ID；执行时复用内核 `_execute_approved` 的参数绑定、重放保护与执行权原子认领。模型只能提出变更计划，批准仍由用户完成。
- **状态机**：`draft → awaiting_approval → executing → verifying → succeeded`；步骤失败或未知时进入 `failed` / `executing_unknown`；核验失败时若有回滚步骤则进入 `rollback_required`，否则 `failed`。回滚：`rollback_required/failed/executing_unknown → awaiting_rollback_approval → rolling_back → rollback_verified`。`draft/awaiting_approval` 可取消，取消会拒绝仍在等待的审批。
- **执行语义**：步骤串行执行，默认第一个失败即停止，后续步骤标记 `skipped`，如实显示部分成功；审批被拒绝或过期时不执行任何步骤。写操作执行失败可能已产生副作用，统一按 `unknown` 处理并禁止盲目重试；核验失败明确提示“核验失败不等于未执行”。
- **接口与前端**：新增 `GET/POST /api/ops/changes`、`GET/PATCH/DELETE /api/ops/changes/{id}`、`POST .../submit|cancel|execute|rollback|rollback/execute`；创建、更新、删除、提交、取消、执行、回滚均写审计。运维抽屉新增「变更」页签：列表、创建（步骤 JSON 参数）、详情、提交/执行/取消/回滚/删除。
- **验证**：新增 `tests/test_ops_changes.py` 7 条（计划校验与作用域、提交审批后执行与核验、失败停止后续并标 unknown、审批拒绝、核验失败→回滚→回滚核验、取消拒绝待审批、API 全流程）。后端全量 **731 passed / 37 skipped**；前端 `tsc --noEmit` 与 `vite build` 通过。
- **边界**：变更中心是跨动作的业务记录，不替代 `ops_jobs`、`Run` 或 `Approval`；暂未实现跨主机并行、自动重试和制品暂存；回滚步骤必须由用户预先定义并单独审批，不能假设所有变更都可自动回滚。

### 24.28 多主机批量变更（2026-10-27）

- **批量是变更计划的一种生成方式**：新增 `POST /api/ops/changes/batch` 与 `create_batch_change`，按服务器顺序为每台主机生成 `forward` 步骤，可选附带只读 `verify` 与 `rollback` 步骤。不改变内核 Run 绑定，也不新建第二套执行通道。
- **串行与部分成功**：服务器顺序即执行顺序，重复别名只保留一次；执行阶段沿用变更中心的串行语义，第一台失败即停止后续并标记 `skipped`，如实显示部分成功。核验阶段在全部执行步骤完成后统一进行。
- **作用域与审批**：每台服务器必须属于项目范围；每个执行/回滚步骤仍单独创建审批，参数复用工具 JSON Schema 校验。批量入口只是减少重复录入，不降低审批强度。
- **前端**：变更页签新增「批量操作」入口，可选择多台服务器、执行工具、核验工具与回滚工具，参数中的 `host` 由服务器自动填充。
- **验证**：`tests/test_ops_remediation.py` 覆盖批量步骤分组、去重、串行执行顺序、首台失败停止与越权服务器拒绝。

### 24.29 受限自动处置（2026-10-27）

- **默认不自动执行**：新增 `auto_remediation_policies` 表与 `ops/remediation.py`。策略默认 `dry_run=True`，告警触发时只创建变更草稿等待人工审批；只有显式关闭 dry-run 且打开 `auto_approve` 才会自动批准并执行。`dry_run` 与 `auto_approve` 同时为真会被拒绝。
- **动作白名单**：自动处置只允许重启类动作：`restart_service`、`docker_container_action`（仅 `restart`）、`k8s_rollout`（仅 `restart`）。文件写入/删除、扩缩容、删除资源等一律不能由告警自动触发。策略必须绑定具体项目、服务器、告警规则或指标，并必须定义回滚步骤；核验工具必须是只读工具。
- **多重限流**：冷却时间（默认 30 分钟）、每小时次数上限（默认 1，最大 10）、允许时段（支持跨午夜）与连续失败熔断（连续 3 次失败自动停用并记录原因）同时生效；命中限制时返回 `skipped` 与明确原因。人工可通过「重置熔断」恢复。
- **执行与审计**：自动执行仍走统一变更中心：创建变更 → 提交审批 → 以 `system:auto_remediation` 记录批准 → 执行 → 核验。审计记录 actor 与变更 ID，策略的 `last_triggered_at` / `last_change_id` 可追溯。自动处置失败不会阻塞其他策略，也不会回滚已成功的步骤。
- **接口与前端**：新增 `GET/POST /api/ops/auto-remediation`、`GET/PATCH/DELETE /api/ops/auto-remediation/{id}`、`POST .../reset`。运维抽屉新增「自动处置」页签：策略列表、创建/编辑、启停、重置熔断与删除；真实自动执行时显示红色警示。
- **验证**：`tests/test_ops_remediation.py` 9 条覆盖策略校验、CRUD/重置、dry-run 草稿、自动批准执行、冷却/时段/每小时限额、熔断、批量变更串行与 API 作用域。
- **边界**：自动处置不是无人值守万能开关，仍受工具策略与审批链约束；暂不提供跨主机批量自动修复、告警恢复后自动回滚、策略模板市场；熔断只统计连续失败，不区分失败类型。

### 24.30 数据源性能观测（2026-10-27）

- **确定性聚合**：新增 `ops/data_source_metrics.py`，只读取已脱敏的 `query_executions`，计算执行次数、成功率、平均/P50/P95/最大延迟、慢查询（默认 ≥1000 ms）、截断次数、返回行数、最近失败与高频语句 Top 5。不调用模型，也不重新执行查询。
- **窗口与分桶**：支持最近 1–720 小时；窗口同时约束起点与终点，避免未来记录混入。≤48 小时按小时分桶，更长窗口按天分桶；桶内同样给出执行/失败/平均延迟/P95/返回行数。
- **项目隔离**：单数据源接口先校验数据源存在；项目级概览按 `workspace_id` 聚合，只返回本项目数据源，未执行的数据源显示为 0 而不是隐藏。
- **接口与前端**：新增 `GET /api/ops/data-sources/{id}/metrics?hours=` 与 `GET /api/ops/projects/{workspace_id}/data-source-metrics?hours=`。数据源页签新增「性能」与「性能概览」：时间窗口切换、关键指标、趋势表、高频语句与最近失败提示。
- **验证**：新增 `tests/test_ops_data_source_metrics.py` 3 条（分位数/分桶/窗口、项目隔离、API 与参数校验）。后端全量 **743 passed / 37 skipped**；前端 `tsc --noEmit` 与 `vite build` 通过。
- **边界**：观测基于执行记录，不包含数据库自身的慢查询日志/锁等待/连接池指标；性能数据不落第二份副本，保留策略跟随执行记录；`query_executions` 被清理后历史趋势随之消失。

### 24.31 常驻被控端（Agent 插件）与反向传输（2026-10-27）

- **定位**：面向只能反向出网、无法被 SSH 直连的被控机。被控端主动轮询后端领取任务，不需要开放入站端口；原有 SSH/堡垒机/tssh 链路保持不变。端点启用后，`run_remote` 优先走 Agent 通道；没有端点时继续走原链路，端点停用时显式报错而不是静默回退。
- **令牌模型**：新增 `agent_endpoints` 表。创建端点时签发一次性注册令牌（默认 24 小时、最长 168 小时），被控端用 `POST /api/agent/enroll` 换取 24 小时会话令牌。数据库只保存 SHA-256 摘要与 8 位公开前缀，明文只在创建/轮换响应中出现一次；注册令牌使用后立即清除，轮换会同时作废旧会话令牌。停用端点会立即拒绝认证（403），无效/缺失令牌返回 401。
- **任务队列**：新增 `agent_jobs` 表。`run_remote` 为启用的端点创建 `queued` 任务，被控端通过 `POST /api/agent/jobs/claim` 原子领取（`UPDATE ... WHERE status='queued'`，可长轮询最多 25 秒），再通过 `POST /api/agent/jobs/{id}/result` 上报。任务状态为 `queued|claimed|succeeded|failed|timeout|cancelled`；重复上报幂等，不覆盖首次结果；过期任务由后端标记为 `timeout`。
- **确定性边界**：任务带超时（默认 15 秒、最大 300 秒）与输出上限（默认 20000 字符、最大 200000），后端和被控端双重截断并标记 `truncated`。被控端在执行前应用本地拒绝/允许正则（默认拒绝 `rm -rf /`、`mkfs`、关机/重启与 fork bomb），超时会杀掉整个进程组。后端只保存任务元数据与截断输出，不额外保存查询结果副本。
- **取消传播**：等待任务期间服务端每 0.3 秒检查运行取消信号，命中后把任务标记为 `cancelled` 并立即结束等待；被控端执行期间每 0.5 秒通过 `GET /api/agent/jobs/{id}` 查询状态，看到 `cancelled` 后杀掉命令进程组（持久会话直接丢弃），再幂等上报。取消持久会话命令时服务端同时关闭会话记录，下一次执行重新打开；取消 `session_open` 会补一条 `session_close`，避免被控端残留 shell。
- **文件上传**：Agent-only 主机新增 `file_upload` 任务。服务端通过 `GET /api/agent/jobs/{id}/upload` 下发远端目标与摘要，被控端按 `offset` 从受会话令牌保护的 `/data` 接口流式读取本地文件，写入 `<remote>.upload-*` 临时文件，校验大小与 sha256 后原子替换；每 4MB 上报进度，支持断点续传与运行取消。文件内容不进入任务队列或事件，`upload_jobs` 继续负责临时文件清理。
- **客户端**：新增 `ops_agent/agent_client.py`，提供注册、心跳、长轮询领取、执行与上报的完整守护循环；会话文件默认 `~/.ops-agent/agent/session.json`（目录 0700、文件 0600），支持 `--once`、`--allow`、`--deny`、`--state-dir`。随包提供 `packaging/ops-agent-client.service` systemd 模板，建议使用专用低权限账号。
- **接口与前端**：新增管理接口 `GET/POST /api/ops/agent-endpoints`、`GET/PATCH/DELETE /api/ops/agent-endpoints/{id}`、`POST .../rotate`、`GET .../jobs`；被控端接口 `/api/agent/enroll`、`/api/agent/heartbeat`、`/api/agent/me`、`/api/agent/jobs/claim`、`/api/agent/jobs/{id}`、`/api/agent/jobs/{id}/output`、`/api/agent/jobs/{id}/result`。运维抽屉新增「Agent 接入」页签：端点列表、注册/重签令牌、启停、删除、任务记录与一次性令牌展示。
- **验证**：新增 `tests/test_ops_agent_transport.py` 8 条，覆盖端点作用域与别名唯一性、注册令牌单次/过期/停用、心跳、原子领取、结果截断/幂等/归属、状态归一化、网关执行与回退/停用报错/超时、API 401/403 语义、客户端允许/拒绝/截断/超时/状态文件权限。后端全量 **751 passed / 37 skipped**。
- **边界**：Agent 通道解决的是传输可达性，不替代工具策略、审批与变更中心；被控端仍需按最小权限运行。暂不提供自动升级、证书双向认证、命令任务断点续传、多后端高可用与流量压缩；任务输出保留跟随 `agent_jobs`，由统一维护任务按 30 天清理已结束任务（`OPS_AGENT_AGENT_JOB_RETENTION_DAYS`，0 关闭），排队/执行中的任务不受影响。

### 24.32 内置规则并发写入修复（2026-10-28）

- **问题**：巡检页签首次打开时并行请求「隐患列表 / 规则列表 / 覆盖率」，三处都会补写内置规则；两个请求同时插入同一 `builtin:*` 主键时，后到者触发 UNIQUE 约束，规则接口返回 500，页面显示「加载巡检数据失败」。
- **修复**：`ensure_default_check_rules` 与 `ensure_default_alert_rules` 增加进程内互斥锁，并把「唯一约束冲突」视为已由其他请求写入而跳过；跨进程部署时同样不会因为竞争失败。
- **验证**：新增 `test_default_rules_survive_concurrent_seed` 回归用例，模拟并发插入后仍能补齐全部内置规则；后端全量 **752 passed / 37 skipped**。

### 24.33 模型协议适配与推理参数（2026-11-11）

- **协议适配**：新增 `core/anthropic_adapter.py`，对外保持 `chat.completions.create` 调用面，内部把 OpenAI 风格消息转换为 Anthropic Messages：system 合并、assistant `tool_calls` → `tool_use`、tool 结果 → `tool_result`（连续结果合并为一条 user 消息）、tools → `input_schema`。流式 SSE 事件翻译回 OpenAI 兼容 chunk（text/thinking/tool_use/usage），复用同一套流看门狗与取消逻辑；`build_chat_client` 按 `model_protocol` 选择客户端。
- **推理参数**：`reasoning_effort`、`reasoning_budget_tokens`、`extra_body`、`supports_tools` 统一由 `apply_model_options` 注入。Anthropic 把预算映射为 `thinking.budget_tokens`（最高 `max_tokens` 自动放宽、temperature 固定 1），强度档位在未显式预算时映射为 1024/4096/8192/16384；OpenAI 协议把预算放进 `extra_body`，避免 SDK 未知关键字报错。`extra_body` 直接合并请求体，可覆盖自动生成字段。
- **工具能力**：`supports_tools=false` 时不再发送工具清单，适用于纯文本模型；`supports_tools` 为空按支持处理。
- **供应商测试与模型列表**：连接/模型测试、模型目录拉取都按协议选择认证方式（`x-api-key` + `anthropic-version` 或 Bearer），不再拒绝 Anthropic。
- **边界**：未实现 OpenAI Responses API、Anthropic prompt caching / batch；`extra_body` 是用户显式配置的透传口，字段是否被上游接受由服务端决定；Anthropic 只做消息与工具调用，不接管 embedding。

### 24.34 本地目录授权简化与按需审批（2026-11-11）

- **工作区隐式根**：会话绑定工作区时，`workspace_folders` 自动注入 `local_workspace_roots`（读+写、上传 false）；若工作区已被显式根目录覆盖，则尊重显式配置，不自动提权。
- **简化设置页**：只保留「授权目录」清单。新增目录默认读+写，上传单独勾选；路径规则、权限模式、敏感目录、大小上限不再暴露为表单，敏感目录与上限保持代码内置。
- **越界访问转审批**：`local_*` 工具新增 `boundary_check`。访问授权目录之外的路径时，策略层不直接报错，而是生成审批卡（工具名 + 路径 + 动作）；审批通过后自动把该目录授权给本次任务（内存、8 小时），工具继续执行。审批卡还提供“始终允许此目录”：把目录与本次动作能力合并进 settings.json 的授权目录（写/上传同时补读），设置页可撤销；持久化失败不撤销本次批准，但会明确提示。无人值守运行直接拒绝，不等待审批。
- **硬边界不变**：敏感目录、规则 deny、只读模式、大小上限仍由 `LocalAccess` 拒绝，审批不能绕过；同一路径的长期配置与任务授权按能力合并，避免只读根目录覆盖本次批准。
- **验证**：A11 覆盖「越界读取→审批卡→允许并授权→读取成功」；后端新增边界检查、自动授权与只读根合并测试；全量 **1014 passed / 37 skipped**。


### 24.35 MCP 工具自动可用（2026-11-11）

- **自动进入工具列表**：MCP 工具不再 `defer_loading`，Server 启用并发现工具后直接随请求下发，不再要求模型先调用 `search_tools`。
- **只读自动放行**：`trust_readonly_annotations` 语义调整为「已注册且自称只读的工具免审批」，不再要求同时出现在 `allowed_tools`；`allowed_tools` 仍用于过滤工具范围。写工具、未声明只读的工具、`approval_mode=always` 以及 `always_ask` 会话模式仍然逐条审批。
- **安全边界**：MCP annotations 由 Server 自报，该开关只建议对可信 Server 开启；工具 schema 全部下发会增加上下文与工具选择成本，Server 数量多时应按需启用。
- **验证**：新增 MCP 管理器测试（空 allowed_tools + trust=true 时只读免审批、写工具仍需审批、工具非延迟加载）；E4 MCP 调用通过；后端全量 **1017 passed / 37 skipped**。
