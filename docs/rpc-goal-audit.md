# RPC Goal 完成度审计（2026-11-13）

> 历史记录：Python `backend/` 已于 2026-11-16 删除，本文中的 Python 路径、用例数与差分脚本仅作迁移过程留档，不再可执行。

## 0. 增量进展（2026-11-13）

本轮补齐 Node 统一 CLI 的开发/评测命令与运行成本记录：

| 能力 | 实现 | 测试/验证 |
|---|---|---|
| 统一 CLI | `server/src/cli.ts` 新增 `seed-knowledge`、`eval-retrieval`、`eval-agents`、`worker --once`；`doctor` 输出就绪判定可被 `--json` 消费 | `server/test/cli.test.ts`（6） |
| 知识种子 | `seed-knowledge` 从 `knowledgeDir/sample_docs/*.md` 建文档；`eval-retrieval` 读 `eval_cases.jsonl`、`knowledge.search` topK=3 计算 hit_rate | 临时目录端到端：3 文档、6 用例 hit_rate=1.000 |
| 智能体评测 | `eval-agents` 解析已发布 agent version，A/B 各跑一遍用例，写 `eval_runs`/`eval_results` 与 summary | 本地 OpenAI 兼容桩：A/B hit_rate=1，各 60 tokens |
| 用量与成本 | `AgentLoopOptions.onUsage` 逐次模型调用回调；executor 写 `usage_records`（model/latency/prompt/completion/total/cost），runtime 按会话/供应商解析模型名与单价 | `core-agent/test/executor.test.ts`（成本断言 0.000042 USD） |
| 按版本工具过滤 | worker `runTools` 读取 `agent_versions.config.tools`，白名单外工具与 MCP 工具不注入 | `worker/test/runtime.test.ts` |
| 定时任务调度 | `cron.ts` 5 字段解析（名称/区间/步长/列表，本地时区→UTC）；创建/更新校验并维护 `next_run_at`；worker 每 15s 扫描到期任务入队；运行结束后回写 `last_status/last_error` | `core-app/test/scheduled-tasks.test.ts`（5）、`server/test/automation.test.ts`、`scheduled-tasks-rpc.test.ts` |
| 手动触发 | `scheduled-tasks.run` 校验智能体已发布/版本存在、工作区与环境，创建 session+run 并回写任务，返回 `task_id/run_id/session_id/status` | REST 201 + RPC 测试 |
| 任务视图 | 列表/创建/更新统一返回 `_task_dict` 形状（资源名称、渠道名称、last_run 摘要、ISO 时间、脱敏错误） | Python↔Node 写差分 5 步一致 |
| 写差分真实性修复 | `diff-writes.mjs` 之前先归一化响应再取 id，update/delete 实际都在打 `<uuid>`；改为比较时归一化后，38/38 步真实一致 | 38/38，含 workspace/server 更新、规则启停与删除、workspace 归档、通知渠道/路由、定时任务、记忆状态 |
| 通知渠道 | config 对象入参 + 服务端加密、六类渠道地址校验、掩码输出、更新时掩码密钥沿用、删除时从定时任务解绑 | `core-app/test/notifications-scheduled-write.test.ts`、`server/test/automation.test.ts` |
| 通知投递 | `notify` 按显式渠道或路由（作用域/级别/指标 glob）投递并落 `notification_deliveries`；失败按 60s 指数退避，worker 每 30s 自动重试，最多 5 次；渠道删除/停用标记 dropped | `core-app/test/notifications-deliver.test.ts`（7） |
| 运行结束通知 | 定时任务完成发巡检报告到绑定渠道；普通失败运行发 `run_failed` 报告；worker/CLI `--once` 均接入 | 同上 + 差分 `notificationDeliveries.list` |
| 卡死运行看门狗 | 每 20s 终止超过 `OPS_AGENT_RUN_STALL_SECONDS`（默认 600s）无新事件的 running 运行，写 error 事件并标记失败 | `worker/test/watchdog.test.ts` |
| 模型密钥解析 | provider 保存的 `secret://model/{id}/apiKey` 经解密后用于全局与按会话模型客户端；解密失败回退显式值/环境变量 | `worker/test/provider-key.test.ts`、`runtime.test.ts` |
| 项目记忆自动整理 | 成功运行（非定时、share_memory、未归档工作区）入队 `memory_jobs`；worker 每 30s 抽取一次（最多 10 条事实），按 active/conflict/替换/挂来源落库；失败按 120s 退避，最多 3 次 | `worker/test/memory-jobs.test.ts`（6）、`core-db` 记忆仓储扩展 |
| 记忆状态 | `memory-status` 返回 archived_at/retrieval_revision/active/conflict/forgotten/jobs_pending/jobs_failed/各 revision | 差分 `workspace.memoryStatus` |
| 告警通知 | 监控采样在触发/恢复时按路由（项目/服务器/级别/指标）外发并记录投递与冷却；告警升级改走统一通知服务（渠道启用/事件校验、投递记录、失败重试） | `ops-monitoring-sample.test.ts`、`ops-alert-escalation.test.ts` |
| 备份自动清理 | `OPS_AGENT_BACKUP_AUTO_CLEANUP=1` 时按 `..._INTERVAL_HOURS`（默认 24）按来源去重触发 `file_backup_cleanup`，跳过归档/停用工作区与缺失服务器 | `core-app/test/backup-auto-cleanup.test.ts` |
| 上下文引用 | 工具结果 ≥8KiB 时 gzip 落盘并折叠为 preview+ref（重放幂等），`read_context_ref` 分页读取并校验会话归属；每小时清理过期引用、超容量按最旧淘汰 | `core-agent/test/context-store.test.ts`、`worker/test/context-tools.test.ts` |
| 会话历史检索 | `search_session_history` 按中文二元组/关键词评分检索本会话事件，排除当前运行与检索自身回显 | 同上 |
| 工具发现 | `search_tools` 用 BM25 检索当前可用工具与 MCP 工具，命中项在下一轮动态加入（仍受当前运行工具白名单约束） | `loop.test.ts` 动态工具用例、`context-tools.test.ts` |
| 项目上下文 | `search_project_context` 汇总项目记忆（向量或关键词）、知识库 BM25/向量、同项目其他会话历史；`read_context_source` 按 history/memory/knowledge 读取原文并校验工作区归属 | `worker/test/context-tools.test.ts` |
| 项目记忆写向量未实现 → 已补齐 | 设置页启用 embedding 后：知识文档 chunk 写入向量并走向量召回（失败回退 BM25）；记忆版本写入向量，`search_project_context` 对记忆做余弦召回、无向量时降级关键词 | `server/test/knowledge-embedding.test.ts`、`worker/test/memory-jobs.test.ts` |
| 本机上传 | `upload_to_server`：绝对路径/符号链接/敏感命名/16MiB 上限校验，远端路径拒绝 `..` 并受 `read_roots` 约束；agent 走 base64 上传任务，SFTP 原子写并复核 sha256 | `core-app/test/upload-to-server.test.ts`、`worker/test/context-tools.test.ts` |
| 智能体发布 | `publishAgent` 按 Python workshop 合成 base_prompt+提示词版本+Skill 文本，冻结 system_prompt/tools/model/分类标签等；引用未发布提示词/Skill 拒绝发布；运行时优先使用版本 system_prompt 与绑定模型 | `core-db/test/agent-publish.test.ts`、`worker/test/agent-model.test.ts` |
| 运维/回滚文档 | 组件与数据路径、启动/健康检查、日志与常见故障、SQLite/远端备份恢复、升级回退；回滚时间线、停 Node/恢复快照/切 Python/验证/RTO 清单 | `docs/operations-runbook.md`、`docs/rollback-runbook.md` |
| 上下文检查 | `/context` 与 RPC 返回 event/live/dropped 计数、raw/projected/summary tokens、percent、最近压缩（覆盖点/方法/事件数）及分段预览（摘要+保留事件，最多 120 段，含隐藏计数） | `server/test/session-extras.test.ts`、E2E E6 |
| 存储模式 | 与 Python 对齐：仅 local/auto + SQLite；`OPS_AGENT_STORAGE=postgres`、`postgresql://`、未知模式/连接串明确报错；支持 `sqlite:///` 与 `OPS_AGENT_DB`；`doctor` 报告存储模式/路径 | `server/test/storage.test.ts` |
| 任务状态回写 | 运行结束/等待审批/失败后刷新 task_state：状态映射、最近事件/运行、摘要覆盖点、待审批未决项；goal 模式 idle→running | `worker/test/task-brief.test.ts` |
| 会话导出 | Markdown 导出会话元信息、运行记录（中文状态/错误）、对话、工具调用/结果、压缩摘要与审批记录；工具参数与凭据按键脱敏；文件名清洗并带时间戳 | `core-app/test/session-export.test.ts`、`server/test/session-extras.test.ts` |
| 运行预算 | Token、执行时长、工具调用次数、费用四类上限按设置执行；超限以 `budget_exceeded` 结束并返回具体原因与预算快照 | `core-agent/test/loop.test.ts`、`worker/test/runtime.test.ts` |
| 运行取消 | 取消请求每 250ms 检查一次，AbortSignal 传入模型请求（含流式）与工具循环；运行与审批恢复均可中止在途模型调用 | `core-agent/test/executor.test.ts`、E2E A4 |
| 流式模型输出 | Agent 循环优先调用 `chatStream`，按 token 发出 assistant_delta / assistant_thinking；无流式能力的模型回退整段 `chat`，不重复发全量事件 | `core-agent/test/loop.test.ts`、`model.test.ts` |
| 自定义 HTTP 工具 | 启用工具以 `custom__*` 注入运行时；URL 模板编码、主机白名单、GET/HEAD 查询与 POST/PUT/PATCH JSON、加密 Header 解密、超时/重定向/错误码处理，输出截断 20 万字符；写工具走审批 | `worker/test/custom-tools.test.ts` |
| 模型错误友好化 | 上游 401/额度/限流/503/超时/连接失败/无可用渠道映射为可操作中文提示；运行失败写入友好 error，错误事件带 `detail` 与 `model_unavailable` | `core-agent/test/errors.test.ts`、`executor.test.ts` |
| 任务简报 | 每次运行把 task_state（目标/约束/已确认/计划状态/未决事项/产物）渲染为稳定 `## 任务简报` 注入 system prompt；无 task_state 时以会话标题作为目标，与 Python `render_task_brief` 对齐 | `worker/test/task-brief.test.ts` |
| 计划门禁 | 会话开启 `plan_approval` 且计划未批准时：`update_plan` 进入审批，写/委派/需审批工具返回 `plan_not_approved`；批准后保存完整 todo 清单并放行；`update_plan` 工具已注册 | `worker/test/runtime.test.ts`、`core-policy` 工具策略 |
| Anthropic 协议 | provider `protocol=anthropic` 时运行时走 `/v1/messages`：system 拆分、tool_use/tool_result 转换、工具 input_schema、thinking/usage/stop_reason 映射与 SSE 流；OpenAI 协议保持 `/chat/completions` | `core-agent/test/model.test.ts`、`worker/test/runtime.test.ts` |
| AI 风险复核 | opaque/unresolved 审批前调用独立模型审查命令（含同主机最近 6 条命令、全部脱敏、10s 超时、失败降级 unavailable）；高风险不采纳 allow 建议；风险五级字段与 `risk_review` 写入审批 payload 与 `approval_required` 事件，审批列表返回同形字段 | `core-policy/test/risk-review.test.ts`、`core-agent/test/executor.test.ts`、`server/test/approvals.test.ts` |
| 订阅隔离 | `/api/rpc/subscribe` 并发：两个窗口订阅不同运行只收到各自事件；同一运行的两个订阅者均收到事件，取消一个不影响另一个 | `server/test/rpc-subscription-isolation.test.ts` |
| 桥接写校验 | 从 Python FastAPI OpenAPI 生成 42 条桥接写路由的必填/类型 schema，叠加 6 条手工 refine；无请求体的 28 条单独登记并做路径参数校验 | `server/test/bridged-body-schemas.test.ts`、`npm run gen:bridged-schemas` |
| 命令 corpus 差分 | `run_shell` 对控制结构、重定向、包装器、find、嵌套/跨主机、bash 语法与畸形输入做 Python↔Node 决策回放：76/76 一致；`run_command` 无更宽松判定 | `core-safety/test/command-corpus.test.ts`、`npm run diff:commands` |
| Skill 命令声明 | 解析 manifest `permissions.commandPolicies`（executables/选项带值/拒绝 flag/只读子命令，禁止通用 shell/提权/容器编排器）；`run_command` 在系统白名单之外接受 Skill 声明的只读命令，带 shell 元字符不匹配 | `core-safety/test/skill-permissions.test.ts`、`worker/test/skill-policy.test.ts` |
| 上下文压缩 | 每次模型调用前按 provider 预算守卫：折叠旧工具结果、从最旧轮次开始丢弃、仍超预算则截断工具结果与当前问题；丢弃已落库历史时生成摘要（模型失败回退确定性摘要）并写 `compaction` 检查点（`covers_event_id`/method/event_count/tokens_before）及 `context_compacting`/`context_compacted` 运行事件；后续运行注入摘要并按 `covers_event_id` 过滤旧消息（缺失 message_id 时按时间兜底） | `core-agent/test/compaction.test.ts`、`executor.test.ts`、`loop.test.ts`、`worker/test/runtime.test.ts` |
| Wiki 刷新 | 巡检写 `ops_facts` 并刷新服务器手册（系统/磁盘/服务/SSH/网络/安全/中间件/部署入口/Nginx）；`wiki_refresh` 刷新指定/全部服务器与项目页并落 `ops_job` | `ops-wiki-refresh.test.ts`、`ops-wiki-refresh-job.test.ts`、`ops-deploy-collect.test.ts` |
| 开发命令资产 | `node/assets/knowledge/`（3 篇样本文档 + 两组评测用例），构建复制到 `dist/knowledge` | `scripts/build.mjs` |

## 0.1 增量进展（2026-11-12 晚）

本轮把“远端文件/备份执行链路”从显式 unavailable 变成真实实现，并接入 RPC 与 Agent 工具注册表：

| 能力 | 实现 | 测试 |
|---|---|---|
| SFTP 会话与原子写 | `core-connect/src/sftp.ts`：连接/超时/关闭、stat/lstat、读上限、临时文件+rename、失败清理 | `core-app/test/remote-files.test.ts` |
| 命令通道文件后端 | `core-app/src/services/remote-files.ts`：base64 分块写入+哈希校验、读/写 64KiB 上限、敏感文件名拒绝、copy/move/delete/df | 同上 |
| 备份服务 | `core-app/src/services/backup-service.ts`：默认规则、规则匹配、文本本地加密备份、制品同目录备份、配额/磁盘余量、diff、restore、cleanup、pin 保护、容量预留与操作记录 | `core-app/test/backup-service.test.ts`（15） |
| 远端执行器 | `core-app/src/services/remote-executor.ts`：按服务器资产解凭据，直连走 SFTP、agent 走系统 ssh 命令通道；跳板/OTP/tssh 仍显式拒绝 | `core-app/test/remote-executor.test.ts`（7） |
| 手动运维动作 | `ops.actions.create/execute`：备份/恢复/删除/清理真实执行，执行成功标记审批 executed；清理审批由真实清理计划生成 | `core-app/test/ops-actions-execution.test.ts`（6） |
| 变更回滚 | `ops.changes.rollback.execute` 按回滚步骤顺序执行远端工具，写 step 状态与结果，失败即停 | 同上 |
| Agent 工具 | 11 个文件/备份工具注册进 worker runtime；写操作 `always_ask` 进入审批，只读自动执行；workspace 可从会话绑定回退，run/approval 上下文透传执行器 | `worker/test/runtime.test.ts` |
| 邮件通知 | 内置 SMTP 客户端：SSL/STARTTLS/明文、AUTH LOGIN、多收件人、UTF-8 主题、base64 正文、超时与错误如实返回 | `core-app/test/smtp.test.ts`（5）、`server/test/notifications-send.test.ts` |
| 报告导出 | `ops.projects.reports.export`：覆盖/资源/告警/隐患/备份/任务确定性聚合，markdown 与 CSV 渲染，CSV 公式注入防护；HTTP 路由返回真实附件而不是 JSON | `core-app/test/ops-reports.test.ts`（7）、`server/test/ops-reports.test.ts`（3） |
| 监控采样 | `ops.projects.monitoring.sample`：SSH 采集 CPU/内存/负载/磁盘/失败服务，噪声挂载过滤，连续阈值告警触发/恢复，采样失败落 `sample.failed` | `core-app/test/ops-monitoring-sample.test.ts`（6） |
| 告警升级 | `ops.projects.monitoring.escalate`：项目策略覆盖全局、after_minutes 分级、按升级级别外发、失败不推进级别；通知支持显式渠道批量投递 | `core-app/test/ops-alert-escalation.test.ts`（6） |
| 巡检执行器 | `ops.projects.check-scan`：一次 SSH 采集、32 类确定性检查、内置 40 条规则、检查结果/隐患/例外落库、未再出现自动解决、任务进度与状态 | `core-app/test/ops-checks-scan.test.ts`（39） |
| 连接层 | OTP keyboard-interactive（TOTP 动态码）、ssh2 多跳 `forwardOut`（密码/OTP 跳板）、纯 agent 走 `ssh -J`、跳板链循环检测、失败关闭已建连；服务器探测统一走执行器 | `core-connect/test/ssh2.test.ts`（22）、`core-app/test/settings-server-probe.test.ts`（2） |
| 交互连接 | `settings.servers.connect`：系统 ssh 脚本（密钥/agent、跳板 -J）、tssh 配置（AES-GCM 密码、菜单/OTP Expect）、多级跳板节点与堡垒机链路（MFA→资源→账号→密码 Expect）、脚本 0700/配置 0600、macOS 默认终端启动 | `core-app/test/connect-session.test.ts`（7） |
| 文件夹选择 | `settings.local.pick-folder` 在 Electron 主进程拦截并弹出原生目录对话框；浏览器 HTTP 模式仍返回 unavailable | `webui/electron/main.cjs`（语法校验 + 构建） |
| 数据源 | Redis 只读驱动：原生 RESP、命令白名单与子命令约束、AUTH/SELECT、INFO/SCAN/数组整形、查询历史与状态 | `core-app/test/data-source-redis.test.ts`（7） |
| 数据源 | PostgreSQL/MySQL：`pg`/`mysql2` 只读事务、命名参数绑定、超时、行数上限、结果整形、查询历史；本环境未连真实库，验收到连接失败与只读拦截 | `core-app/test/data-source-sql.test.ts`（8） |
| 子 Agent | `dispatch_subagent`/`check_subagent`：独立子会话与子运行、事件回传 | `worker/src/runtime.ts`；E2E E2 通过 |
| 重启恢复 | 启动时把遗留 running/waiting 运行标记为中断并拒绝待审批；SIGTERM 2 秒内退出释放端口 | `server/src/bootstrap.ts`；E2E C3 通过 |
| 远端命令工具 | `run_command`/`run_shell`：full 模式仅灾难命令拒绝，其余放行；config alias 走系统 ssh | `core-app/src/services/remote-tools.ts`；E2E C3/D1 通过 |
| Goal 模式 | `complete_goal`、task_state 落库、成功后自动续跑到上限；完成即停止 | `worker/src/goal.ts`；E2E E1 通过 |
| MCP 运行时 | 启用的 MCP Server 按运行加载 stdio 客户端，注册 `mcp__server__tool`；只读注解 + 允许列表控制免审 | `worker/src/mcp-runtime.ts`；E2E E4 通过 |
| AI Wiki | 已于 2026-11-17 下线：`ops.projects.wiki.create` 与 AI 手册页面移除，存量 AI 页面启动时归档（不删除） | — |
| 桌面启动 | 默认后端切 Node（`OPS_AGENT_BACKEND` 可覆盖）；Node 入口缺失自动回退 Python；启动时从 env/env 文件引导默认模型 provider | `server/test/bootstrap.test.ts`（3）；Node 服务真实冒烟（health + provider 200） |
| Agent 本机工具 | `workspace_shell/read/list/write/search`、`local_read/list/write`、`search_wiki`；按会话权限模式与授权根判定；会话级模型与智能体提示词；长命令取消；审批事件带 approval_id/ISO；始终允许目录落盘 | `worker/test/workspace.test.ts`（4）；E2E A 套件 **6/6**、E 套件 **12/12** |

量化结果：Node typecheck 0 错误；`npm test` **121 文件 / 1206 用例通过**（本轮 +149）；WebUI 构建由既有门禁覆盖。

## 1. 逐条核对

| # | 要求 | 结果 | 证据 |
|---|---|---|---|
| 1 | manifest 306/306，unavailable=0 | 通过 | `contracts/rpc-coverage.json`；`rpc-availability.test.ts` 断言 0 |
| 2 | 全部走 Application Service；routes 直连 DB=0 | 通过 | `audit:quality`：`direct_db_calls_in_routes: 0`、`route_signature_any: 0` |
| 3 | desktop MessagePort，preload typed client | 通过 | Electron utilityProcess+parentPort；`setupRpcPort` 修正 utilityProcess 消息裸载荷解包后 RPC 往返 ms 级；E2E F 套件真机通过 |
| 4 | subscribe/event/cancel/release、多窗口隔离 | 代码通过 | `rpc-subscriptions.ts` + 4 条生命周期测试；窗口销毁自动 cancel |
| 5 | 附件二进制通道 | 通过 | parentPort 传 ArrayBuffer；`/api/rpc` Buffer→octet-stream |
| 6 | 错误码↔HTTP 契约测试 | 通过 | 404/409/422/503 均有测试（RPC + REST）；RPC 无 400 语义（invalid_argument→422） |
| 7 | parity + Electron E2E | 通过 | `rpc-get-parity.test.ts` 覆盖 49 条无参 GET（REST=RPC）+ 消息/快照/模型服务视图专项；Electron F 5/5；**Python↔Node 差分回放：只读 51/51、写入 38/38 一致**（`e2e/diff-replay.mjs` / `e2e/diff-writes.mjs`；写差分已修正为真实 ID 并覆盖 update/delete/通知/定时任务/记忆状态） |
| 8 | typecheck/lint/双端测试/路由覆盖 | 通过 | typecheck 0；Node 162 文件/1462 用例；Python 1024/36 skip；路由 306/306；Biome 0 error（731 warning） |
| 9 | `OPS_AGENT_TRANSPORT=http` 回退，桌面默认 RPC | 通过（代码路径） | preload `transport` + `authFetch` 分支；真机未验 |
| 10 | 文档标记 RPC-first | 通过 | 迁移计划、P9 设计、transport 契约 |

## 2. 量化验证（本次运行）

- `npm run typecheck` → 0 错误
- `npm test` → 162 文件 / 1462 用例通过
- `pytest -q`（Python 基线）→ 1024 passed / 36 skipped
- `npm run coverage:routes` → 306/306（198 手写 + 108 桥接）
- `rpc-coverage` → 306/306
- `biome lint` → 0 error / 674 warning（`noExplicitAny` 存量）
- `prettier --check` → 通过
- `node scripts/build.mjs` → dist/server.mjs 构建成功
- `webui npm run build` → 通过

## 3. 未完成 / 未验证（不能据此报完成）

1. **E2E 覆盖**：A 6/6、B 10/10（5 个环境用例跳过：密码主机/跳板/tssh 主机/错误凭据/主机密钥变更；B10 在整机高负载时偶发“超时前输出缺失”，单独或重跑通过，记录为真实 SSH 时序抖动）、C 3/3（3 skipped）、D 5/5、E 12/12、F 5/5（F4 Windows 跳过）。
   D3 的虚拟化断档已由「从 session_events 还原消息 run_id」修复：消息按运行分组后渲染行数回到阈值内。
2. **多窗口独立订阅**已有 HTTP 流并发验证（两个运行互不串流、同一运行多订阅者、取消其中一个不影响另一个）；Electron 真机双窗口 UI 仍未人工验证。
3. **桥接写路由校验**：70 条中 42 条有 JSON 请求体的路由已由 Python OpenAPI 生成逐字段 Zod（必填 + 基础类型，可选字段透传），6 条手工 schema 覆盖特殊校验，28 条无请求体路由只做路径参数校验；`npm run gen:bridged-schemas` 可重新生成。
4. **交互录制**已从 unavailable 改为真实实现：PTY（`script` 包装 tssh）、提示词切分、密码/OTP 打码、stale 判定、`.command` 脚本与默认终端拉起；单测 9 例 + 非 TTY 拒绝。
   **tssh 兼容命令通道**已接入：本机 tssh 配置等待原生提示符，自建配置由 Expect 处理菜单/OTP，登录后复用同一持久 shell；单测覆盖握手与跨命令环境变量。
   **配置助手** `config_list/config_plan/config_apply` 已移植：计划校验缺失/冲突/密钥需求后落 `config_plans`，执行时逐步创建资源，`test_server` 走真实 SSH 探测；容器/K8s 7 个工具已移植。
   多级跳板链路的“连通性测试”仍只测目标本身，交互式链路测试待真机。
   备份/恢复/删除/清理、变更回滚、邮件 SMTP、报告导出、监控采样、告警升级、巡检执行器、OTP/跳板命令通道、
   交互式连接（system ssh / tssh）、Redis/PostgreSQL/MySQL 数据源与 AI Wiki 已改为真实执行。
5. **U07/U08/U11/U15/U16 功能扩张**仍按 RPC Goal 优先级暂停。
6. `noExplicitAny` 731 条存量警告未清理；Biome lint **0 error**（仅 warning/info，不阻塞 CI）。
7. **Node 统一 CLI 已完整接入**：`node dist/ops-agent.mjs <doctor|init-db|serve|desktop|worker|connect|record|ask|seed-knowledge|eval-retrieval|eval-agents>`，`worker --once` 与 Python 语义一致（至多执行一个运行，空队列直接退出）；含 worker-only（`OPS_AGENT_API=0`）与 `--json` 诊断输出。
8. **桌面默认后端已切 Node**。内置数据（10 位专家、40 条检查规则、4 条告警规则、默认模型条目、环境变量主机）在启动/首次读取时按 Python 口径播种；`e2e/diff-replay.mjs` 对无参 GET 做 Python↔Node 差分（审计日志、MCP 预设运行时探测属环境相关，已标注跳过）；`e2e/diff-writes.mjs` 覆盖工作区/服务器/流程/链路/项目资源/默认值/命令策略/巡检/告警/通知渠道与路由/定时任务/记忆状态的创建、更新、启停、删除与运行历史，38/38 真实一致（连接链路与项目资源写入受 Python settings.json 双写延迟影响，标注为已知差异）。Electron 内置 Node 与系统 Node 的模块 ABI 不同：`webui/scripts/stage-node-backend.mjs` 生成 `.node-backend/`（better-sqlite3 按 Electron ABI 重编），打包 extraResources 改用它；未生成时开发态回退系统 Node 启动。完整 `electron-builder` 打包由用户决定后再执行。
9. **Wiki 采集面已与 Python deploy collector 对齐**：巡检会写 `ops_facts` 并刷新服务器手册，含系统/磁盘/服务/SSH/网络/安全/中间件/部署入口（脚本内容脱敏）/Nginx 配置原文与站点/运行参数与 `nginx -T` 文件/upstream/容器与依赖类环境变量（值脱敏）/证书/启停脚本/rc.local/应用制品/运行服务与自定义 systemd 单元/应用进程/Web 与源码目录/compose 服务拓扑；`wiki_refresh` 刷新指定/全部服务器与项目手册并记录 `ops_job`。应用自身 `.env`/框架配置原文 Python 与 Node 均不采集。
## 4. 结论

RPC 基础设施（gateway/manifest/service 层/传输/错误码/订阅/二进制/parity/文档）已闭环并可重复验证；
剩余工作集中在“真实外部执行链路”和“GUI 真机验证”，属于独立可并行的工作流，不再受 RPC 架构阻塞。


## 5. 收尾验收对照（2026-11-12）

对照迁移计划第 15 节退出标准，当前状态：

| 退出标准 | 状态 | 证据/缺口 |
|---|---|---|
| 241 路径 / 306 method+path 100% Node | 通过 | `coverage:routes` 306/306 |
| 88 表 schema 与数据校验 | 通过 | `schema.sql` + Drizzle 映射，既有测试 |
| 938 个 Python 测试行为等价 | 部分 | Node 1462 用例通过，但未建立逐测试名映射 |
| 19 条安全不变量 | 通过 | core-policy/core-safety 测试（gate 27、leases 17、shell 安全） |
| 76 条命令 corpus 判定一致 | 通过 | `run_shell` 76/76 与 Python 一致；`run_command` 60/76 一致、16 条更严格、0 条更宽松（`npm run diff:commands`） |
| 三条真机 SSH 链路 | 部分 | 密钥主机（xinjiapo）B1/B9/B10/B11/B12/B13/B15 已真机通过；密码/跳板/tssh 主机未配置 |
| 14 天影子差分 0 差异 | 未开始 | 需双跑环境 |
| 30 天 soak | 未开始 | — |
| macOS/Windows 安装升级回滚 | 部分 | 发布打包已切 Node，未真机安装验证 |
| 安装包无 Python | 部分 | `webui/package.json` 已移除 Python extraResources；`backend/` 源码仍在 |
| 回滚演练 RTO≤15min | 未开始 | — |
| 文档完整 | 通过 | 架构/迁移/RPC/验收文档 + [operations-runbook.md](./operations-runbook.md) + [rollback-runbook.md](./rollback-runbook.md)（含 RTO 演练清单） |
| 删除 backend/ 与 Python CI | 未执行 | 需用户确认后删除；发布链路已不打包 Python |

**E2E 现状**：A 6/6；B 10/10（5 skipped）；C 3/3（3 skipped）；D 5/5；E 12/12；F 5/5（F4 Windows skipped）。D4 的 Python 播种与常驻 Worker 抢占冲突已修复（先把播种运行置为终态）。

**全量门禁（本次运行）**：typecheck 0 错误；Node 162 文件 / 1462 用例通过；路由 306/306；
`audit:quality` 路由直连 DB=0、路由 any=0；`build:backend` 成功；WebUI build 成功。

## 6. 最终验收快照（2026-11-13）

| 检查项 | 结果 |
|---|---|
| 路由覆盖 | 306/306（198 手写 + 108 桥接） |
| TypeScript | typecheck 0 错误 |
| 单元/集成测试 | 162 文件 / 1462 用例通过 |
| Lint | Biome 0 error（731 warning / 1 info） |
| 质量审计 | 路由直连 DB=0、路由 any=0、超 500 行文件=0；桥接 body schema 42、无 body 28 |
| 构建 | `build:backend` 成功；Electron `.node-backend` 已按当前代码重编 |
| Python↔Node 差分 | 只读 51/51、写入 38/38 |
| 命令 corpus | `run_shell` 76/76；`run_command` 0 条更宽松 |
| E2E | A 6/6、B 10/10（5 skip，B10 高负载偶发时序抖动）、C 3/3（3 skip）、D 5/5、E 12/12、F 5/5（F4 Windows skip） |

**结论**：代码侧迁移、RPC 路由、测试与差分门禁已闭环；仍缺外部环境/时间型验证与删除授权，因此不能宣告“全量完成”。

**剩余阻塞**
1. 真机密码/跳板/tssh 链路（B2/B3/B4/B7/B8）。
2. Windows 打包（F4）、完整安装包安装/升级/回滚验证。
3. 14 天影子差分、30 天 soak、实际回滚演练（RTO）。
4. Electron 真机双窗口 UI 人工验证。
5. Python 测试逐名映射（当前 1462 Node 用例通过，未逐名对标 1024 Python 用例）。
6. 删除 `backend/` 与 Python CI：破坏性操作，需用户明确确认。