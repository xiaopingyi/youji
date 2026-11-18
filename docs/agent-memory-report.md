# Agent 记忆与上下文改造报告

> 2026-11-15 · 针对「同一个模型，Qoder 顺畅、YOUJI 反复重来」的根因分析与修复

## 1. 结论

问题不在模型，而在我们自己的运行时：

1. **审批恢复会重建上下文**，只带回最早约 6KB 工具记录；
2. **没有自动记忆召回**，模型必须自己想起调用检索工具；
3. **任务结束后不沉淀任务总结**，只抽取零散事实；
4. **完全访问模式下只读诊断命令仍逐条审批**，打断任务连续性。

本次改造后，记忆按「任务总结 + 稳定事实」沉淀，每轮自动召回最近最相关的资料；审批恢复优先沿用中断前的完整消息。A 套件 13/13、后端 1074 项测试全部通过。

## 2. 证据：一次真实长任务的实测

会话：NAS 上 MDC 刮削 / FlareSolverr 配置排查。

| 指标 | 实测 |
|---|---|
| 运行时长 | 58 分钟 |
| 等待审批 | 10 次，合计 51 分钟（占 88%） |
| 工具调用 | 59 次；58 条结果共 293,378 字符 |
| 审批后重建上下文 | 每次最多 6,000 字符，且从最早事件开始截取 |
| 结果 | 同一份 README / 官方文档各抓 3 次，仍在重复搜索 |

模型每次批准后只记得最早约 2% 的工具结果，刚查到的文档证据被截掉，于是重新搜索。这是“看起来变笨”的直接原因。

对照 Qoder 本地实现：

- `~/.qoder/memories` 下 294 个 Markdown 记忆、29 个类别（任务总结、环境配置、常见坑、架构、决策等），frontmatter 含 `title / usage_scenario / keywords / source`；
- 会话日志里 `getRelevantMemoriesAttachments` 在 `input.pre_route` 和**每一次 `inter_turn`** 都执行，自动把相关记忆作为附件注入；
- 记忆是蒸馏后的事实与任务总结，不是原始聊天记录；`source: auto` 占 277/294。

## 3. 已实施的改造

### 3.1 记忆表扩展

`memory_entries` 新增：

- `title`、`usage_scenario`、`keywords`、`source`、`last_used_at`
- kind 支持 `fact / preference / decision / environment / pitfall / task_summary`
- 全局记忆使用 `workspace_id = 'global'`，检索时自动并入工作区结果
- 启动迁移：`migrateMemoryMetadata`（旧库自动补列）与 `migrateMemorySearch`（补建 FTS5 索引并全量回填；真实库副本实测 129 条记忆全部入索引）

相关文件：
- `node/packages/contracts/schema.sql` / `contracts/schema.sql`
- `node/packages/core-db/src/schema.generated.ts`
- `node/packages/core-db/src/migrate.ts`
- `node/packages/core-db/src/repositories/memory.ts`

### 3.2 自动任务总结

- 所有终态（成功 / 失败 / 取消）都会入队记忆整理任务；
- 整理输入包含用户问题、最近 30 个工具调用与结果、已输出内容、最终回答或失败原因；
- 模型输出 `task_summary + facts`：
  - 任务总结按「任务 / 过程 / 结论 / 坑」沉淀，带使用场景和关键词；
  - facts 覆盖环境、决策、偏好、坑与稳定事实；
- 口令、Token、私钥统一脱敏；去重、抑制、遗忘规则沿用原有仓储。

相关文件：
- `node/packages/core-agent/src/executor.ts`
- `node/packages/core-agent/src/resume.ts`
- `node/packages/worker/src/memory-jobs.ts`

### 3.3 自动召回与注入

- 运行开始（step 0）及每 6 次工具调用，自动检索：
  - 项目 + 全局记忆（FTS5 全文 + 关键词 + 向量，RRF k=60）；
  - 同项目其他会话的历史片段；
  - 知识库文档片段；
- 以「【相关记忆（自动召回）】」合并进首个 system 消息，带来源 id、相关度和
  “与当前工具结果冲突时以当前结果为准”的提示；
- 召回后写入 `last_used_at`；同一内容不重复注入。

相关文件：
- `node/packages/core-agent/src/loop.ts`（`enrichMessages` 钩子）
- `node/packages/worker/src/runtime.ts`（`enrichWithMemories`）

### 3.4 审批恢复保留工作记忆

- 审批中断时缓存完整 messages 快照（按 token 预算保留最近消息，默认 16K，可用 `OPS_AGENT_APPROVAL_CONTEXT_TOKENS` 调整；单条工具结果 12K 字符，TTL 30 分钟）；
- 恢复时若最后一条 assistant 只包含当前待审批调用，直接续用快照，仅补一条 tool 结果；
- 快照不可用时回退数据库重建，但改为**保留最近工具结果**：最多 60 条、单条 8K、总计 24K 字符。

相关文件：
- `node/packages/core-agent/src/approval-context.ts`
- `node/packages/core-agent/src/resume.ts`
- `node/packages/core-agent/src/history.ts`

### 3.5 记忆管理界面

「知识库与项目记忆 → 项目记忆」支持：

- 搜索标题 / 对象 / 正文 / 关键词；
- 按类型（事实、偏好、决策、环境、坑、任务总结）、主机作用域（从服务器列表选择）与状态过滤；
- 全局 / 工作区作用域切换；
- 新增与编辑（生成新版本）、确认冲突、遗忘；
- 展示标题、关键词、来源（自动沉淀 / 用户）与最近使用时间。

相关文件：
- `webui/src/components/KnowledgeDrawer.tsx`
- `webui/src/api/core.ts`、`webui/src/api/types.ts`
- `node/packages/server/src/routes/workspaces.ts`
- `node/packages/core-app/src/services/memory-views.ts`

## 4. 验证

- 后端：`142` 个测试文件、`1074` 项通过；FTS5 索引在真实客户端 DB 副本上完成迁移与查询验证；
  - 新增记忆元数据 / 关键词搜索 / 全局作用域 / last_used_at 测试；
  - 失败任务也会沉淀任务总结与坑；
  - 审批恢复复用快照（保留审批前刚查到的长结果）；
  - 回退重建时保留最近工具结果（70 条结果时保留尾部而非开头）。
- 浏览器 E2E：A 套件 13/13 通过；
  - A19：不调用检索工具，模型提示中自动出现相关记忆，并更新 last_used_at；
  - A20：记忆面板展示关键词、可搜索、可打开编辑弹窗。
- webui 构建与 Node typecheck 通过。

## 5. 边界与后续

- 记忆抽取仍使用当前会话模型；真实模型下建议用强模型单独跑整理任务，避免 flash 模型输出不合法 JSON。
- 任务总结按 run id 建立条目，历史上已结束的运行不会自动回填；如需冷启动可加一次性回填任务。
- 全局记忆目前由 `workspace_id='global'` 表示；跨设备同步不在本次范围。
- 完全访问模式下的只读复合命令审批仍未在本次改动中调整，建议下一步与记忆召回一起做回归。
- 记忆是辅助证据，不替代当前工具结果；注入提示已明确冲突时的优先级。
