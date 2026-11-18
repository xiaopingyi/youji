# YOUJI Memory Core 架构设计

> 状态：设计稿 v1（P0/P1 已实现，P3 切流待执行；实现状态见 [memory-core-implementation-status.md](./memory-core-implementation-status.md)）  
> 目标：把现有运维 Agent 的记忆能力改造成通用 Agent 记忆内核；当前单用户，但 schema、接口和权限模型按多用户设计。  
> 参考：Qoder 本地记忆实现（只读参考，不复制源码或现网数据）。

## 0. 使用方式

本文说明“目标长什么样”，配套的 [memory-migration-plan.md](./memory-migration-plan.md) 说明“怎么迁、迁什么、怎么验收、怎么回滚”。

给开发 Agent 时必须同时提供两份文档：

1. 本文：分层、数据模型、流程、边界；
2. 迁移计划：逐表、逐字段、逐接口、逐测试的迁移任务。

## 1. 背景与约束

- 现有 YOUJI 是单用户运维 Agent，记忆表在 `ops-agent.db`，与业务库耦合。
- 未来要支持多用户、多 Agent、多工作区，因此 `tenant_id / owner_user_id / agent_id` 从第一天落库。
- 第一阶段仍用 SQLite；存储、FTS、向量必须有接口，未来可换 Postgres/pgvector。
- 这是重构 + 迁移，不是推倒重来；现有会话、运行、审批、UI 不能中断。
- Qoder 只作为设计参考：读结构和行为，不复制源码/数据；不要改动 Qoder 本地数据。

## 2. Qoder 参考实现

参考对象为 Qoder CN 的本机数据，国际版路径可能不同。

### 2.1 记忆 SQLite

```text
~/.qoder-cn/memories/db/memory.db
```

核心表：

| 表 | 作用 |
|---|---|
| `long_term_memory` | 长期记忆正文 + 元数据：`title/content/keywords/category/source/scope/status/quality_score/usage_scenario/timeliness_time/retention_score/forget_count/content_updated_at` |
| `long_term_memory_fts` | FTS5，`tokenize='trigram'`，索引 `title/content/keywords/usage_scenario`；`memory_id UNINDEXED` |
| `long_term_memory_vec` | sqlite-vec `vec0`，512 维，cosine；按 `memory_id/embedding_type/scope` |
| `short_term_memory` | 短期任务记忆：八段 summary、digest、title/keywords、completeness、`transcript_path` + 消息起止 UUID、任务起止时间 |
| `short_term_memory_fts` | FTS5，索引 title/keywords/digest/summary，digest 权重高 |
| `short_term_memory_vec` | vec0 512 维，只嵌 title |
| `memory_anchor` | 锚点：AGENT / DIR / URL / GROUP_CHAT / DISCUSSION / MEETING |
| `memory_scope_binding` | 锚点 → scope UUID、`mirror_path`、`read_enabled/write_enabled` |
| `system_category` | 记忆类目与抽取规则；49 行、29 个唯一类目（coding/general 两套配置重复登记） |
| `system_rule` | 反思/整理规则：`reflect/extract_task_summary`、`reflect/extract_fact`、`reflect/memory_eval`、`organize/redundancy_resolution` 等 |
| `chat_session` | 会话 → scope、JSONL `transcript_path`、`latest_message_uuid/at`、`reflected_message_uuid/at`、`agent_refs/memory_refs` |
| `task_run` | reflect / organize / evolve 的频率门与崩溃恢复窗口 |
| `agent_trace` | retrieve / reflect / organize / evolve 执行轨迹、状态、detail |
| `operation_log` | create/modify/delete/evaluate/retrieve；before/after 快照、scope、op_source |
| `topic_tree` | 每 scope 一棵主题树，JSON + version |
| `memory_network` | 每 scope 一张记忆关系图，JSON + version |

参考读取命令：

```bash
sqlite3 -readonly ~/.qoder-cn/memories/db/memory.db \
  ".schema long_term_memory" \
  ".schema long_term_memory_fts" \
  ".schema short_term_memory" \
  ".schema memory_scope_binding" \
  ".schema system_category" \
  ".schema system_rule" \
  ".schema chat_session" \
  ".schema task_run" \
  ".schema agent_trace" \
  ".schema operation_log"
```

### 2.2 Markdown 镜像

```text
~/.qoder-cn/memory/*.md                        全局记忆
~/.qoder-cn/projects/<workspace>/memory/*.md   项目记忆
```

每条记忆一个文件，frontmatter 至少包含：

```yaml
name: ...
description: ...
metadata:
  type: project | feedback | reference | user
```

正文是结论、Why、How to apply 等可执行经验，不是聊天原文。

### 2.3 召回日志

```text
~/.qoder/logs/sessions/.../segments/*.jsonl
```

关键事件：

- `attachment.generator.finished`，`label=getRelevantMemoriesAttachments`
- 出现阶段：`input.pre_route` 和每次 `inter_turn`
- 同时还有 `getSkillListingAttachments / getDateChangeAttachments / getChangedFiles / getTeamContextAttachment`
- `input.attachments.collect` 的 `count` 表示实际注入几条

一个长会话中该附件生成器可出现上百次，多数 `count: 0`；命中才注入。它是每轮召回，不是每轮重建索引。

### 2.4 Repo Wiki / 代码知识

```text
~/.qoder/qoder-knowledge/knowledge-<项目>/cards/cards.v1.db
~/.qoder/qoder-knowledge/knowledge-<项目>/wiki/wiki.v1.db
~/.qoder/qoder-knowledge/knowledge-<项目>/vectors/vectors.v1.db
~/Library/Application Support/Qoder/SharedClientCache/repowiki/knowledge.db
```

实测样本：cards 211、module 42、module_card 200、relation 25；vectors 464 条 unit_text、264 条向量。

Repo Wiki 与记忆是**两套独立系统**：

- Repo Wiki 来自代码快照，按 commit/snapshot 增量重建；
- 记忆来自对话与任务执行；
- 不要共用 `memory.db` 或 memory FTS；如需合并召回，通过 `KnowledgeSource` 接口。

### 2.5 关键结论

- Markdown = 内容镜像/人工编辑/移植；SQLite = 检索、scope、生命周期、审计。
- 短期记忆只存摘要 + transcript 指针，不复制完整对话。
- 长期记忆有质量分、时效、留存分、遗忘计数；过期不删除，召回时提醒核实。
- 类目是配置（`system_category`），不是硬编码。
- 召回 = pre_route + 每个 inter_turn；FTS trigram + 向量双路。
- 完整 Q/A 不进记忆表；对话在 JSONL/业务表。

注意：检查时 `long_term_memory / short_term_memory / chat_session` 仍为 0 行，Markdown 已有 145 个文件；设计是镜像 + 索引，当前索引未必回填。以 schema 和规则为参考，不要假设现网数据完整。

## 3. 当前 YOUJI 状态

仓库：`remote-ops-agent`，Node 后端在 `node/`，前端在 `webui/`。

已有实现：

- `node/packages/core-db/src/repositories/memory.ts`
  - `memory_entries`：`workspace_id / environment_alias/key / kind / title / entity / predicate / usage_scenario / keywords / source / last_used_at / status / current_revision_id`
  - `memory_revisions`：`content`（JSON 信封 `{value,confidence}`）、`content_hash`、`origin`、`valid_from/to`、`embedding`、`embedding_status`
  - `memory_sources / memory_suppressions`
  - 唯一身份：`(workspace_id, environment_key, entity, predicate)`
- `node/packages/core-db/src/repositories/memory-jobs.ts`
  - 队列：`pending/running/ready/failed`，pipeline version 2
- `node/packages/worker/src/memory-jobs.ts`
  - 成功/失败/取消都会入队
  - 抽取任务总结 + facts，写 `memory_entries` / revisions
- `node/packages/worker/src/runtime.ts`
  - `enrichWithMemories`：运行开始 + 每 6 次工具调用召回；拼接进 system 提示
  - 当前 FTS 为 `memory_entry_fts`（`unicode61`，需改 trigram）
- `node/packages/core-agent/src/history.ts`
  - 审批恢复最近优先 trace；`approval-context.ts` 保留审批前完整消息
- 前端：`webui/src/components/KnowledgeDrawer.tsx` 已有记忆列表、搜索、编辑、全局/工作区/主机筛选
- 现有验证：后端 142 文件 / 1074 测试；A 套件 13/13；改造后需全量回归

限制：

- 记忆表在 `ops-agent.db`，和业务库耦合。
- 短期/长期未拆表；`task_summary` 也在 `memory_entries`。
- FTS 是 unicode61，中文长句命中差。
- 向量用 JS cosine，未用 sqlite-vec。
- 无 operation_log/evaluation/topic_tree/network。
- 单用户字段只有 workspace，无 tenant/user/agent。

## 4. 目标架构

```text
packages/memory-core/                 通用记忆内核
  src/types.ts                        通用类型、MemoryContext、TranscriptRef
  src/store/                          MemoryStore 接口 + SQLite 实现
  src/scopes/                         anchor / scope / binding / ACL
  src/short-term/                     任务记忆写入、FTS、向量
  src/long-term/                      长期记忆、revision、生命周期
  src/retrieve/                       FTS + 向量 + 融合 + 预算
  src/reflect/                        抽取、反思、提升
  src/maintain/                       去重、冲突、评估、衰减
  src/rules/                          类目规则加载、prompt 版本
  src/mirror/                         Markdown 导出/导入/冲突
  src/topics/                         topic_tree / memory_network（P2）
  src/jobs/                           reflect/organize/evolve 调度

packages/memory-ops-adapter/          运维 Agent 适配
  scope-map.ts                        workspace / host / global → scope
  transcript.ts                       run_events → transcript 区间
  categories.ts                       运维类目 profile
  prompts.ts                          运维抽取提示词

packages/memory-ui/ 或 webui 现有面板   记忆管理
```

独立数据库：

```text
app.db       业务：sessions / runs / approvals / servers / workspaces
memory.db    记忆：scope / 短期 / 长期 / FTS / 向量 / operation_log / 评估 / 树图
```

跨库不建外键，用 ID + outbox 最终一致。

## 5. 数据模型 v1

> 语义 v2（2026-11-16）：短期新增 `completeness_state` 枚举，长期新增 `timeliness` 档位，`timeliness_time` 改为到期时间；迁移见 `docs/memory-schema-v2.sql` 与 `docs/memory-semantic-v2.md`。

所有记忆表都带 `tenant_id`；用户相关带 `owner_user_id`；记忆带 `agent_id`。

```text
memory_scope
  id, tenant_id, agent_id, owner_user_id, scope_key, visibility,
  created_at, updated_at

memory_anchor
  id, tenant_id, type, value, created_at, updated_at
  type: AGENT | USER | DIR | URL | CHAT | GROUP_CHAT | DISCUSSION | MEETING | CUSTOM

memory_scope_binding
  tenant_id, agent_id, anchor_id, scope_id,
  mirror_path, read_enabled, write_enabled, created_at, updated_at

memory_acl
  resource_type, resource_id, subject_type, subject_id, permission

short_term_memory
  id, tenant_id, agent_id, scope_id, owner_user_id,
  session_ref, run_ref,
  category='task_summary', title, digest, summary_json, completeness,
  keywords, transcript_ref, transcript_start_ref, transcript_end_ref,
  event_start, event_end, created_at, updated_at

short_term_memory_fts
  FTS5(trigram): memory_id UNINDEXED, title, keywords, digest, summary

short_term_memory_vec
  memory_id, scope_id, embedding, embedding_model, dim

long_term_memory
  id, tenant_id, agent_id, scope_id, owner_user_id,
  kind, category, title, status,
  quality_score, timeliness_time, retention_score, forget_count,
  usage_scenario, keywords, source, source_level,
  current_revision_id, content_updated_at,
  created_at, updated_at

long_term_memory_revision
  id, memory_id, revision_no, content, content_hash,
  evidence_json, embedding, embedding_model, embedding_status,
  origin, op_id, valid_from, valid_to

long_term_memory_fts
  FTS5(trigram): memory_id UNINDEXED, title, content, keywords, usage_scenario

long_term_memory_vec
  memory_id, scope_id, embedding_type, embedding, embedding_model, dim

memory_category_profile
  id, agent_type, version, code, title, group_code,
  description, extraction_rule, auto_extract,
  merge_strategy, singleton, max_chars, enabled

memory_operation_log
  id, tenant_id, agent_id, scope_id, memory_id, op_type, op_source,
  before_snapshot, after_snapshot, op_detail, cross_refs, created_at

memory_evaluation
  id, memory_id, agent_trace_id, relevance, adherence, quality,
  reason, created_at

memory_mirror_state
  memory_id, path, file_hash, file_mtime, last_synced_at,
  direction, conflict_state

topic_tree
  tenant_id, agent_id, scope_id, version, value_json, updated_at

memory_network
  tenant_id, agent_id, scope_id, version, value_json, updated_at

task_run
  tenant_id, agent_id, task_type, task_id, last_run_at, lease_until, status

agent_trace
  id, tenant_id, agent_id, type, chat_session_ref, scope_id,
  triggered_at, created_at, completed_at, status, detail_json
```

### 5.1 类目默认 profile

默认抄 Qoder 的 6 组 29 个唯一类目，按 Agent 版本启用：

- fact（10）：项目介绍、架构、技术栈、工程配置、环境配置、领域知识、事件、目标、关系、资源
- specification（9）：行为、流程、内容、格式、质量、开发架构/命名/风格/测试
- experience_lessons（5）：工具与 MCP、技能、诊断、决策、流程经验
- user_preference（3）：用户信息、爱好、沟通风格
- task_summary（1）
- others（1）

`auto_extract=1` 才允许反思自动写；偏好/规范/经验默认显式触发。49 行是 coding/general 两套配置重复，实现时按 profile + version 去重。

## 6. 核心流程

### 6.1 写入（用户明确记住）

```text
用户“记住：生产库是 PG16”
→ 解析 MemoryContext：tenant/user/agent/scope
→ 来源级别 user_confirmed
→ 写 long_term_memory + revision
→ 更新 FTS trigram
→ 更新向量
→ 导出 Markdown 镜像（脱敏）
→ operation_log(create, op_source=chat_agent)
```

### 6.2 任务结束反思

```text
run/session 结束
→ chat_session 判断 latest != reflected
→ task_run 频率门
→ agent_trace(type=reflect)
→ 读 transcript 区间，生成短任务记忆
→ 写 short_term_memory + FTS + 向量
→ 按 system_rule 抽取 facts/experience
→ 写 long_term_memory（source_level 限制）
→ operation_log
→ 更新 chat_session.reflected_message_uuid
```

### 6.3 回答时召回

```text
用户输入
→ pre_route：scope + ACL
→ 短期：short_term FTS + 向量（上次做到哪）
→ 长期：long_term FTS trigram + 向量
→ 过滤 status/过期/质量/权限
→ 融合 top 3–5
→ 注入“相关记忆”附件（带来源、时间、过期标）
→ ReAct 每个 inter_turn 再召回；查询缓存，内容不变不重复注入
→ operation_log(retrieve)，记忆进 pending eval
```

### 6.4 评估与维护

```text
召回后 reflect/memory_eval 打分 relevance/adherence/quality
→ 低分触发 memory_optimization / exception_handling
→ organize/redundancy_resolution 去重/冲突
→ organize/inactive_digestion 淘汰候选
→ 重建 topic_tree / memory_network
→ agent_trace(type=organize/evolve)
```

### 6.5 Markdown 镜像

- DB 为真相，md 为镜像；`memory_scope_binding.mirror_path` 指定目录。
- 写库后原子导出（temp + rename），frontmatter 带 `memory_id/scope/category/version/content_hash/updated_at`。
- 导入时按 hash/mtime：
  - 仅 DB 变 → 导出；
  - 仅 md 变 → 新 revision；
  - 两边都变 → `conflict_state`，不静默覆盖；
  - 删除 → tombstone，md 移 `_trash/`。
- 写 md 前脱敏；密码/Token/私钥不落盘；私有 scope 不导出到共享目录。

## 7. 多用户前置设计

- 每个 API 显式传 `MemoryContext { tenantId, userId, agentId, scopes, permissions }`，禁止全局单例。
- 所有查询强制 `tenant_id + agent_id + scope`；跨 scope 需 ACL。
- 可见性：`private / user / team / tenant / global`，默认 private。
- 镜像路径包含 tenant/user/agent；租户删除级联清理记忆、镜像、向量、日志。
- 配额：记忆条数、镜像大小、向量数、反思频率。
- 后台任务按租户公平调度，`task_run.lease_until` 防重入。
- 存储抽象：SQLite → Postgres；FTS5 trigram → PG tsvector；向量 → sqlite-vec/pgvector/外部服务。

当前 sqlite-vec 未随 better-sqlite3 打包；先实现 `VectorStore` 接口 + JS cosine，P2 再接 sqlite-vec。embedding 维度不要写死 512，存 `dim/model`。

## 8. 非目标与阶段

### 非目标（当前阶段）

- 不在 P0 做 topic_tree/network/evolve。
- 不在 P0 启用全部 29 类；先默认 profile + 10–12 类。
- 不把 Markdown 变成第二真相；DB 仍是检索真相。
- 不复制 Qoder 源码或现网数据。

### 阶段

- P0：独立 `memory.db`、短长期拆分、trigram FTS、每轮召回、来源准入、数据迁移。
- P1：类目/规则、operation_log、评估、质量/时效、Markdown 镜像、API/UI。
- P2：topic_tree/network/evolve、多租户 ACL/配额、sqlite-vec/Postgres。
- P3：产品化、压测、切流、清理。

## 9. 验收标准

- 两个租户、两个 Agent 共用内核，互不串记忆。
- scope 隔离、ACL 越权拒绝。
- trigram 命中中文短语、路径、`waiting_approval`。
- 任务总结跨会话召回，能回读 transcript 细节。
- md 修改可导入；双方修改识别冲突，不静默覆盖。
- 工具输出不自动变长期事实。
- 过期记忆带“需核实”标；低质量可评估/修正。
- 独立 memory.db 崩溃恢复后 outbox 不丢事件。
- 旧记忆迁移条数/正文/scope/向量对账一致。
- 现有后端测试与 A 套件回归通过；新增多租户/镜像/召回测试。

## 10. 风险与决策

- **双存冲突**：DB 真相、md 镜像；冲突必须人工可见。
- **独立库无强事务**：outbox + 幂等键 + 孤儿清理是硬要求。
- **29 类规则**：默认 profile 可抄，P0 只启用 10–12 类。
- **向量维度**：不要写死 512；按 provider/model 记录 dim。
- **多租户**：字段和 `MemoryContext` 现在不加，后面全表/全 API 返工。
- **知识库边界**：Repo Wiki/知识文档是否合并召回必须先决策，不能默认混入记忆 FTS。
- **过渡代码**：双读/双写只存在于迁移期，切流后删除。

## 11. 交付物

1. 本文 `docs/memory-core-architecture.md`
2. [memory-migration-plan.md](./memory-migration-plan.md)
3. `docs/memory-schema-v1.sql`
4. `packages/memory-core`
5. `packages/memory-ops-adapter`
6. 迁移脚本、对账报告、回滚脚本
7. API/RPC/UI 改造与兼容报告
8. 测试报告：单元/集成/多租户/镜像/性能/安全
9. 切流 runbook、监控面板、遗留问题清单
