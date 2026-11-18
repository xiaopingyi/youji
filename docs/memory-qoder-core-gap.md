# Memory Core × Qoder 核心差距对照（不含上下文管理）

> 证据来源：
> - Qoder CN 0.5.12 本机库只读：`~/.qoder-cn/memories/db/memory.db`
> - Qoder 应用代码只读：`app.asar` 中的规则/界面文案（未复制源码）
> - YOUJI：`node/packages/memory-core`、`memory-ops-adapter`、迁移/镜像/测试
> - 注意：Qoder 当前长期/短期/日志表均为 0 行，Markdown 94 个；以下“Qoder 行为”以其 schema、规则和界面为准，不代表其现网数据完整。

## 0. 结论

> 更新（2026-11-16）：§1.1 auto_extract、§1.2 completeness、§1.3 timeliness 已按 Qoder 口径修复并完成 v2 迁移；见 `docs/memory-semantic-v2.md`。剩余最大差距是 §1.4 会话级反思游标、§1.5 规则闭环、§2.3 主题树/关系图。

我们与 Qoder 的差距不在“有没有记忆表/FTS/向量”，而在 **记忆语义、反思整理闭环、组织/进化层和跨端产品能力**。最核心的 5 个差距：

1. **反思/整理规则集不完整**：Qoder 每套 profile 9 条 reflect/organize 规则；我们 7 条，且 organize/evolve 多数只是轻量实现。
2. **自动抽取策略不一致**：Qoder 只自动抽 `fact`（10 类）+ `task_summary`；我们把 `behavior/quality/diagnosis/decision` 也设成自动，越过“规范/经验需显式触发”的边界。
3. **短期/时效字段语义不同**：Qoder `completeness` 是枚举（completed/partial/failed/unknown），我们存 0–1 实数；Qoder `timeliness` 是有效期档位+到期时间戳，我们用固定 180 天文本比较。
4. **反思生命周期不同**：Qoder 用 `chat_session.latest/reflected_message_uuid` 做增量反思与频率门；我们按 run 触发，没有会话游标、增量区间和合并策略。
5. **组织/进化层缺失**：Qoder 有结构化 `topic_tree`/`memory_network` + 分类/经验提炼/冗余解决/遗忘消化/异常处理/记忆优化规则；我们的主题树/关系图只是类目统计+关键词边，且不参与召回。

## 1. P0：语义与闭环差距（建议先修）

### 1.1 自动抽取策略（已修复 v2）

实测 Qoder `system_category`：

| group | 唯一类目 | auto_extract |
|---|---:|---:|
| fact | 10 | 10 |
| specification | 9 | 0 |
| experience_lessons | 5 | 0 |
| user_preference | 3 | 0 |
| task_summary | 1 | 1 |
| others | 1 | 0 |

v1 是 12 个自动：8 个 fact + `behavior`、`quality`、`diagnosis`、`decision`。v2 已改为 fact 10 类全开（含 `goal/relationship`），specification/experience/preference/others 全关，`task_summary` 只走短期；`reflect` 对非 fact 类目 skipped，显式 `remember` 仍可写。已有库的 profile 也由 v2 迁移统一更新。

### 1.2 短期 `completeness` 语义（已修复 v2）

| 项 | Qoder | YOUJI |
|---|---|---|
| 类型 | TEXT 枚举：`completed / partial / failed / unknown`，空串=未判定 | v2 新增同枚举 `completeness_state`；数值保留派生展示 |
| 用途 | 判断“做到哪一步”、续做、跨会话归纳选材 | Worker 按 succeeded/failed/cancelled 映射；legacy 为 unknown |

v2 已按阈值回填旧数值（>=0.99 completed、>0 partial、其余 unknown），短期视图与 Drawer 均展示枚举。

### 1.3 `timeliness` 与留存/遗忘（时效部分已修复 v2）

| 项 | Qoder | YOUJI |
|---|---|---|
| 时效档位 | `timeliness` 枚举（默认 CAN_FORGET；short/medium/long 声明 1/7/30 天） | v2 同档位；默认 CAN_FORGET=7 天 |
| 到期 | `timeliness_time` 到期时间；到期不删除，召回带“需核实” | v2 同语义；FOREVER 不过期 |
| 内容变更 | 标题/正文/关键词/场景变更时重新起算 | revise/confirm 按当前档位重算 |
| 留存 | `retention_score` + `forget_count` 驱动 inactive digestion | **仍未实现**衰减/淘汰任务 |

时效语义已对齐；剩余差距是留存衰减与 inactive digestion 的实际调度。

### 1.4 会话级反思游标与频率门

Qoder `chat_session` 关键列：

- `latest_message_uuid` / `latest_message_at`
- `reflected_message_uuid` / `reflected_at`
- `transcript_path`
- 判定：`latest != reflected` 才反思；只读取未反思区间；`task_run` 做频率门/崩溃恢复。

YOUJI 现状：

- 无 `chat_session` 表；
- 反思由旧 `memory_jobs` 按 run 触发，每个 run 一条短期记忆；
- 没有“同一会话多次 run 合并/去重/增量”的游标。

影响：长会话多次运行会重复反思、短期记忆碎片化；无法判断“上次反思到哪里”；Qoder 的“任务停止多久”“未反思区间”都做不了。
**建议（P0/P1 之间）**：新增 `memory_chat_session`（latest/reflected refs、transcript ref、time）；反思先写游标，按未反思区间生成/合并短期记忆；把 `task_run` 频率门与 session 游标结合；保留现有 run_ref 作为证据。

### 1.5 反思/整理规则集

Qoder 每套 profile 9 条（两套共 18 行）：

- reflect：`extract_task_summary`、`extract_fact`、`memory_eval`、`exception_handling`、`memory_optimization`
- organize：`category_classification`、`task_experience_extraction`、`redundancy_resolution`、`inactive_digestion`

YOUJI 现有 7 条：`extract_task_summary`、`extract_fact`、`memory_eval`、`redundancy_resolution`、`inactive_digestion`、`topic_tree`、`memory_network`。

差距：

- 缺 `category_classification`：类目只靠 kind→category 小映射，绝大多数事实落到 `domain_knowledge`；
- 缺 `task_experience_extraction`：没有从短期任务记忆提炼“经验/坑”的独立层；
- 缺 `exception_handling`/`memory_optimization`：低质量、矛盾、异常记忆没有 LLM 修复/重写闭环；
- `redundancy_resolution`/`inactive_digestion` 只有规则外的简单函数，未接 LLM judge；
- `topic_tree`/`memory_network` 有表/轻量重建，但未由整理/进化规则驱动，也不参与召回。

## 2. P1：检索、组织与可观测差距

### 2.1 类目代码与 profile

- Qoder 唯一类目 code 与命名不同，例如 `project_introduction`、`project_architecture`、`project_tech_stack`、`project_engineering_configuration`、`event_information`、`goal_information`、`relationship_information`、`resource_information`；我们使用 `project_intro/architecture/tech_stack/...`。
- Qoder 有两套 system profile（coding 29 类 + general 20 类）；我们只有 ops 一套 29 类。

影响：从 Qoder Markdown/DB 导入时 category 不能直接映射；通用 Agent 场景类目覆盖不足。建议维护 `qoder_category_map` 与 coding/general profile。

### 2.2 FTS 权重与向量语义

| 项 | Qoder | YOUJI |
|---|---|---|
| 长期 FTS | `usage_scenario` 权重高于 content；title/content/keywords/usage | `bm25()` 默认等权 |
| 短期 FTS | digest 权重 0.7 | `bm25(...,2,2,4,2)`，digest 权重最高 |
| 短向量 | 只嵌 title | 嵌 title+keywords+content（worker 当前） |
| 向量索引 | 原生 vec0 512 维 cosine | JS cosine 遍历 scope 内向量 |

影响：召回排序与 Qoder 不同；短向量成本更高、语义更“重”；10w 条时 JS 全量 cosine 是延迟主因（实测 p95≈200ms）。
建议：长期 bm25 加 usage/title 权重；短期向量改 title-only；P2 接 vec0/pgvector。

### 2.3 主题树 / 关系图

Qoder：

- `topic_tree(scope, version, value JSON)`：`{lastBuildTime, builtByPromptHash, builtBySystemId, roots}`；
- `memory_network(scope, version, value JSON)`：`{lastMaintainTime, nodes, connections}`。

我们：按类目计数 + 共享关键词≥2 连边；存在表但未参与召回/反思选择。
影响：缺少“组织层”对召回的补充（主题邻近、关系扩展）和 evolve 闭环。
建议：先让 topic/network 生成结构化节点/边并加入召回候选扩展；再由 organize/evolve 规则驱动重建。

### 2.4 Anchor 覆盖

Qoder 实际 anchor：`AGENT 1 / DIR 11 / URL 1`；支持 AGENT/DIR/URL/GROUP_CHAT/DISCUSSION/MEETING。
我们 schema 支持这些 type，但 ops adapter 只创建 AGENT + workspace CUSTOM，没有 DIR/URL 的写入/召回路径。

影响：目录级/页面级记忆无法复用；Qoder 的 11 个 DIR 绑定能力缺失。
建议：ops adapter 增加 host/目录 anchor、URL anchor，并与 workspace scope 做多 anchor 绑定。

### 2.5 审计与 trace 口径

Qoder：

- `operation_log.op_source` 固定分类：init/user/chat_agent/retrieve_agent/reflect_agent/organize_agent/meta_memory/file_system；op_type 5 类。
- `agent_trace.session_id` 是 SDK 真实会话 UUID，type=retrieve/reflect/organize/evolve，detail 含消息区间。

我们：

- op_source 为自由字符串（runtime/reflect/mirror/api/rpc/reembed/migration）；
- agent_trace 用内部 id，`chat_session_ref` 有值但没有 SDK session 唯一键；type 一致但缺少 meta health/scope。

影响：跨工具追踪、健康分、整理水位线、从 trace 跳回原始 SDK 轨迹的能力弱。
建议：标准化 op_source 枚举；agent_trace 增加 SDK session 唯一键/消息区间；task_run 扩展 meta_scope/meta_health。

## 3. P2：产品与互操作差距

| 能力 | Qoder | YOUJI | 影响 |
|---|---|---|---|
| 云端记忆 | 按云端 Agent 管理记忆、开关、查看/清空云端文件 | 本地 memory.db | 多设备/多 Agent 共享缺失 |
| 本地/全局开关 | “本地全局记忆”开关、关闭后新会话不读写 | scope/visibility + share_memory | 会话级开关有，但全局开关/云端语义缺 |
| 外部记忆导入 | WorkBuddy/Codex 记忆同步、导入本地全局记忆 | 通用 Markdown import | 迁移其他 Agent 记忆需手工转换 |
| 记忆更新事件 | 会话时间线“记忆更新 Memory” | 无显式 UI 事件 | 用户看不到本轮记忆变化 |
| Qoder Markdown 互操作 | frontmatter `name/description/metadata.type` | 自有 frontmatter + category | 直接导入 Qoder md 会 category 不匹配 |
| 类目 profile | coding + general 两套 | 仅 ops | 通用 Agent 复用不足 |

## 4. 我们领先/不弱的部分

不要为了“对齐 Qoder”回退：

- revision 不可变 + current 指针 + 冲突/确认/审计：Qoder 长期正文直接更新，无 revision 表；
- 多租户/ACL/配额/公平调度：Qoder 只有 scope 字符串严格等值；
- 迁移/对账/回滚/双读/切流门禁：Qoder 无对应工具链；
- 脱敏审计、镜像冲突人工处理、`_trash`、缺失文件 review：比 Qoder 的镜像管理更完整；
- 来源等级准入（工具输出未验证不得提升）：Qoder schema 只有 source=auto，没有显式 source_level；
- 测试：178 文件/1559 用例 + A 14/14。

## 5. 建议修复顺序

1. **先改语义（P0）**：auto_extract 策略、completeness 枚举、timeliness 档位/到期/重算。越晚改，真实数据迁移成本越高。
2. **补反思闭环（P0/P1）**：`chat_session` 游标 + 增量/合并；补齐 category_classification、task_experience_extraction、exception_handling、memory_optimization。
3. **检索质量（P1）**：长期 FTS 权重、短向量 title-only、topic/network 参与召回、DIR/URL anchor。
4. **产品能力（P2）**：云端/多 Agent 共享、WorkBuddy/Codex 导入、记忆更新事件。
5. **规模（P2）**：sqlite-vec/pgvector 替换 JS cosine；保留 `VectorStore` 接口。

验证方式：沿用 `docs/memory-qoder-comparison-testcases.md` 与 `docs/memory-qoder-playwright-comparison.md`，新增语义用例（completeness 枚举、timeliness 到期/重算、auto_extract 边界、session 游标增量反思、topic/network 召回扩展）。
