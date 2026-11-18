# YOUJI Memory Core 完整迁移计划

> 状态：v1（P0/P1 已实现并有对账脚本；P3 切流待执行；见 [memory-core-implementation-status.md](./memory-core-implementation-status.md)）  
> 配套：[memory-core-architecture.md](./memory-core-architecture.md)  
> 目标：把现有单用户、运维专用的记忆实现，完整迁移为通用 Agent 记忆内核。覆盖数据、索引、运行时、镜像、API/UI、多租户、知识库、存储、验证、切流和清理。

## 0. 迁移原则

1. **不丢数据**：旧记忆、任务总结、来源、抑制、任务队列全部有映射或明确废弃记录。
2. **可回滚**：迁移前备份；旧表和旧接口保留观察期；切流失败可恢复。
3. **先对账再切流**：条数、正文 hash、scope、FTS 覆盖、向量覆盖逐项对账。
4. **单用户先跑，多用户字段先有**：tenant/user/agent 从第一天落库，默认租户回填。
5. **数据库是检索真相，Markdown 是镜像**：镜像冲突不静默覆盖。
6. **工具输出不自动变长期事实**：来源等级准入。
7. **迁移期允许临时双读/双写，但不保留永久功能开关**；切流后删除过渡代码。
8. **Qoder 只读参考，不复制源码/现网数据**。

## 1. 迁移范围

### 包含

- 现有 `memory_entries / memory_revisions / memory_sources / memory_suppressions / memory_jobs`
- 现有 FTS `memory_entry_fts`
- 现有 embedding 字段与模型
- 现有任务总结（`kind='task_summary'`）
- 现有记忆 API/RPC 与 KnowledgeDrawer
- 运行时召回、任务入队、审批恢复
- 新 Markdown 镜像
- 多用户/租户/ACL 字段回填
- 新独立 `memory.db`
- 现有知识库/Repo Wiki 的接入决策与适配
- 测试、监控、切流、回滚、清理

### 不包含（但要有决策记录）

- Qoder 现网数据迁移（只做参考）
- 账号体系本身（只定义 `MemoryContext` 接口）
- Postgres 实际部署（P2 之后）
- topic_tree/network 的历史数据（新系统从空开始建）

## 2. 现状清单

### 2.1 数据表

```text
memory_entries
  id, workspace_id, environment_alias, environment_key, kind, title,
  entity, predicate, usage_scenario, keywords, source, last_used_at,
  status, current_revision_id, created_at, updated_at
  UNIQUE(workspace_id, environment_key, entity, predicate)

memory_revisions
  id, entry_id, revision_no, content(JSON {value,confidence}),
  content_hash, origin, valid_from, valid_to,
  embedding, embedding_model_key, embedding_status

memory_sources
  revision_id, source_type, source_id, source_session_id,
  source_time, source_content_hash, readable

memory_suppressions
  workspace_id, entry_id, source_type, source_id, reason

memory_jobs
  workspace_id, source_type, source_id, pipeline_version,
  state(pending/running/ready/failed), attempts, not_before, error_code
```

### 2.2 代码与接口

- `node/packages/core-db/src/repositories/memory.ts`
- `node/packages/core-db/src/repositories/memory-jobs.ts`
- `node/packages/worker/src/memory-jobs.ts`
- `node/packages/worker/src/runtime.ts`（`enrichWithMemories`）
- `node/packages/core-agent/src/executor.ts` / `resume.ts`（入队）
- `node/packages/server/src/routes/workspaces.ts`
  - GET/POST `/api/workspaces/:workspaceId/memories`
  - GET `/memories/search`
  - PUT `/memories/:memoryId`
  - POST `/memories/:memoryId/confirm`
  - POST `/memories/:memoryId/forget`
  - GET `/memory-status`
- `node/packages/server/src/rpc-registry.ts` + `read-catalog.ts`
- `webui/src/components/KnowledgeDrawer.tsx`
- `webui/src/api/core.ts` / `types.ts`
- `contracts/schema.sql`、`node/packages/core-db/src/schema.generated.ts`
- `node/packages/core-db/src/migrate.ts`

## 3. 目标状态

```text
app.db        业务：sessions/runs/approvals/servers/workspaces
memory.db     记忆：scope/anchor/binding/ACL、短期/长期、FTS、向量、
              operation_log、evaluation、topic_tree、memory_network
```

新代码：

```text
packages/memory-core/
packages/memory-ops-adapter/
packages/memory-jobs/（或 worker 内）
```

具体表结构见架构文档 v1 schema。

## 4. 迁移工作流

### M0 迁移准备（不完成不准动数据）

| ID | 任务 | 输出/验收 |
|---|---|---|
| M0-1 | 冻结记忆相关 schema 与接口变更，拉基线 commit | 基线 tag；迁移期间只修 bug |
| M0-2 | 全量备份 `ops-agent.db`、`settings.json`、`settings.key`、md 目录、附件 | 备份校验和；恢复演练通过 |
| M0-3 | 基线测试与指标采集 | 后端测试数、A 套件、记忆条数、revision 数、FTS 行数、embedding 模型/维度分布 |
| M0-4 | 确定默认租户/用户/Agent ID | 常量/配置；旧数据回填规则 |
| M0-5 | 定义 `MemoryContext` 与迁移期双读/双写策略 | 接口签名；切流/回滚步骤 |
| M0-6 | 输出数据映射表（旧字段→新字段） | 每个字段有映射或“废弃+原因” |
| M0-7 | 输出冲突/人工处理队列规则 | 重复、冲突、孤儿、无 embedding 的处置 |
| M0-8 | 输出迁移 runbook 与回滚脚本 | 可执行命令；负责人；预计时长 |

### M1 新库与 schema

| ID | 任务 | 输出/验收 |
|---|---|---|
| M1-1 | 创建 `memory.db` 迁移器与版本表 | 空库可初始化；重复执行幂等 |
| M1-2 | 建 scope/anchor/binding/ACL 表 | 单用户默认 scope 可解析 |
| M1-3 | 建 short_term_memory + FTS trigram + vec | 读写/查询通过 |
| M1-4 | 建 long_term_memory + revision + FTS trigram + vec | 读写/查询通过 |
| M1-5 | 建 category_profile / rules | 默认 profile 可加载；按 Agent 版本启用 |
| M1-6 | 建 operation_log / evaluation / mirror_state | create/modify/delete/evaluate/retrieve 可落 |
| M1-7 | 建 topic_tree / memory_network / task_run / agent_trace | P2 可先空表 |
| M1-8 | 建 outbox（app.db 或 memory.db） | 业务→记忆事件可重试、幂等 |
| M1-9 | 建索引与唯一约束 | tenant+agent+scope 查询计划正确 |

### M2 旧数据迁移

| ID | 任务 | 输出/验收 |
|---|---|---|
| M2-1 | 导出旧 entries + current revision 视图 | 导出文件 + 条数 |
| M2-2 | 创建 workspace → scope/anchor/binding | 每个旧工作区有 scope；global 有 AGENT scope |
| M2-3 | 映射 `kind`：task_summary → short_term；其余 → long_term | 分类统计；无误分 |
| M2-4 | 映射 `title/entity/predicate/keywords/usage_scenario` | 空 title 用 entity·predicate 兜底 |
| M2-5 | 映射 status：active/conflict/forgotten | forgotten 不导出为正常 md；写 tombstone |
| M2-6 | 映射 confidence → quality_score 初值 | 规则文档化；范围 1–5 |
| M2-7 | 映射 source/origin → source_level | manual→user_confirmed；auto→tool_verified/assistant_inferred |
| M2-8 | 迁移 revisions（正文/证据/hash/valid_from/to） | revision 数对账；current 指针正确 |
| M2-9 | 迁移 sources/suppressions | 证据链保留；抑制规则保留 |
| M2-10 | 迁移 embedding 到 staging | 按 model+dim 分组；不兼容标记重嵌 |
| M2-11 | 迁移 memory_jobs | pending/running/ready/failed 映射到 reflect/organize 任务；幂等 |
| M2-12 | 旧 task_summary 补 digest/completeness/transcript_ref | 无 transcript 标 `legacy`，不伪造 |
| M2-13 | 去重/合并候选（同 scope 同 title/语义） | 自动合并且留 operation_log；不确定进人工队列 |
| M2-14 | 建立旧 ID → 新 ID 映射 | API/UI 可回查；回滚可逆 |
| M2-15 | 对账报告 | 条数/正文 hash/scope/revision/来源/抑制逐项一致 |

### M3 FTS 与向量索引

| ID | 任务 | 输出/验收 |
|---|---|---|
| M3-1 | 用 trigram 重建 long_term FTS | 行数=active long_term 数；中文/术语 MATCH 抽样通过 |
| M3-2 | 用 trigram 重建 short_term FTS | 行数=short_term 数；digest/summary 命中 |
| M3-3 | 向量覆盖率报告 | 有 vector / pending / 失败 / 维度不兼容 |
| M3-4 | 缺失向量重嵌队列 | 可重试、限速、按租户公平 |
| M3-5 | 旧 `memory_entry_fts` 只读保留 | 切流前可回退 |
| M3-6 | 查询对比：旧 FTS vs 新 FTS | 抽样问题命中率/延迟报告 |
| M3-7 | 删除/遗忘同步索引 | forgotten 不进 FTS/向量 |
| M3-8 | 索引重建幂等脚本 | 可重复执行，不重复行 |

### M4 运行时与反思

| ID | 任务 | 输出/验收 |
|---|---|---|
| M4-1 | 新建 memory-core store/retrieve/reflect 接口 | 单元测试 |
| M4-2 | ops adapter：workspace/host/global → scope | 与旧 workspace 行为一致 |
| M4-3 | transcript adapter：run_events → 区间 | 能回读指定区间；无 JSONL 依赖 |
| M4-4 | 终态 run 入队 reflect（成功/失败/取消） | 与旧 memory_jobs 不双跑 |
| M4-5 | 反思先生成 short_term，再提升 long_term | 任务总结不再进 long_term |
| M4-6 | 来源准入：user_confirmed/tool_verified/assistant_inferred | 工具输出不能独立成长期事实 |
| M4-7 | 召回：pre_route + 每个 inter_turn | 命中 0 不注入；查询缓存/去重 |
| M4-8 | 召回预算与排序 | token 预算、来源/过期标、top 3–5 |
| M4-9 | 固定召回 user preference/behavior | 会话概览稳定带上 |
| M4-10 | 审批恢复兼容 | 缓存消息/最近 trace 不被召回破坏 |
| M4-11 | 旧 memory_jobs 排空/停写 | 无双写双抽 |
| M4-12 | 后台任务 lease/重试/限流/公平调度 | 崩溃恢复测试 |

### M5 Markdown 镜像

| ID | 任务 | 输出/验收 |
|---|---|---|
| M5-1 | 定义镜像根目录与 frontmatter | `memory_id/scope/category/version/hash/updated_at` |
| M5-2 | 首次导出 active long_term | 一条一文件；目录按 tenant/user/agent/scope |
| M5-3 | 导入已有 md（如有） | hash 相同跳过；新内容生成 revision |
| M5-4 | 冲突策略：DB-only/md-only/both | both 标 conflict，不静默覆盖 |
| M5-5 | 删除/遗忘 → tombstone/trash | 不把 forgotten 导出成正常记忆 |
| M5-6 | 脱敏扫描 | 密码/Token/私钥/Cookie 不落盘 |
| M5-7 | 原子写/文件锁/debounce | 并发不产生半文件 |
| M5-8 | 定期扫描/文件监听 | 可配置；默认关闭或仅应用数据目录 |
| M5-9 | 镜像状态与 operation_log | 可查最后同步/冲突 |
| M5-10 | 工作区 .git 策略 | 默认不污染 git；或明确 opt-in |

### M6 API / RPC / UI 兼容

| ID | 任务 | 输出/验收 |
|---|---|---|
| M6-1 | 盘点现有 REST/RPC 记忆接口 | 路由/字段/错误码清单 |
| M6-2 | 兼容层：旧路径返回旧字段 + 新字段 | 旧客户端不 404/不崩 |
| M6-3 | 新增 short-term/long-term 查询 | 分页/筛选/排序 |
| M6-4 | 新增 quality/timeliness/source/operation log/eval | 字段与权限 |
| M6-5 | 新增 mirror status/conflict 处理 | 可查看/解决冲突 |
| M6-6 | REST 与 RPC 字段/行为一致 | parity 测试 |
| M6-7 | 更新 `rpc-routes.json`/types | 客户端构建通过 |
| M6-8 | KnowledgeDrawer：类型/主机/全局/短期长期/质量/过期/来源/最近使用 | 浏览器 E2E |
| M6-9 | 编辑/遗忘/确认/冲突处理 | 版本生成正确 |
| M6-10 | 旧 ID 可解析、错误码统一 | 回滚期可查旧记录 |

### M7 多用户、租户与权限

| ID | 任务 | 输出/验收 |
|---|---|---|
| M7-1 | 所有记忆表加 `tenant_id/owner_user_id/agent_id` | 迁移回填默认值 |
| M7-2 | `MemoryContext` 注入所有 API/worker | 无全局单例 |
| M7-3 | visibility + ACL 回填 | 旧 workspace 可见性映射 |
| M7-4 | 跨租户/跨 scope 隔离测试 | 越权拒绝 |
| M7-5 | 配额与限流 | 每租户记忆/镜像/向量/反思频率 |
| M7-6 | 后台任务按租户公平调度 | 大租户不饿死小租户 |
| M7-7 | 删除/导出/审计 | 租户级级联与可导出 |
| M7-8 | 身份来源接入方案 | 先接口后账号体系 |

### M8 知识库 / Repo Wiki

| ID | 任务 | 输出/验收 |
|---|---|---|
| M8-1 | 决策：记忆召回是否合并知识库/Wiki | 文档化选择 |
| M8-2 | 若合并：定义 `KnowledgeSource` 接口 | 统一结果/来源/去重 |
| M8-3 | 若合并：知识文档/wiki/向量迁移或适配 | 不混入 memory FTS |
| M8-4 | 若不合并：明确独立通道与 UI 展示 | 避免用户误解 |
| M8-5 | 召回融合与引用格式 | 记忆/知识来源可区分 |

### M9 存储与扩展

| ID | 任务 | 输出/验收 |
|---|---|---|
| M9-1 | `MemoryStore` / `FtsStore` / `VectorStore` 接口 | SQLite 实现 |
| M9-2 | embedding 维度/模型配置 | 不写死 512 |
| M9-3 | JS cosine → sqlite-vec/pgvector 适配 | P2 可切换 |
| M9-4 | Postgres schema 与迁移路径 | 不在 P0 实施，但接口不阻塞 |
| M9-5 | 跨库 outbox/幂等/孤儿清理 | 崩溃恢复测试 |

### M10 验证与质量门禁

| ID | 任务 | 输出/验收 |
|---|---|---|
| M10-1 | 单元测试：store/retrieve/reflect/mirror/ACL | 覆盖率与边界 |
| M10-2 | 迁移 dry-run + 对账 | 条数/hash/scope/向量/FTS |
| M10-3 | 多租户隔离测试 | 2 tenants × 2 agents |
| M10-4 | 镜像冲突/导入/删除测试 | 人工处理路径 |
| M10-5 | FTS trigram 中文/术语测试 | 抽样 MATCH |
| M10-6 | 召回质量回归 | 固定问题集 hit@k |
| M10-7 | 性能：1k/1w/10w | 召回 p95、反思队列、镜像同步 |
| M10-8 | 安全：脱敏/越权/注入/明文密钥 | 扫描报告 |
| M10-9 | 崩溃/重启/回滚演练 | outbox、lease、恢复 |
| M10-10 | 现有后端 + A 套件回归 | 全绿 |

### M11 切流、回滚与运维

| ID | 任务 | 输出/验收 |
|---|---|---|
| M11-1 | 迁移窗口与停写/只读策略 | 公告与执行 |
| M11-2 | 执行迁移 + 对账 | 报告签字 |
| M11-3 | 双读对比（旧表 vs 新库） | 差异清单 |
| M11-4 | 切新读/新写 | 旧表只读 |
| M11-5 | 观察期监控 | 错误率/延迟/召回命中/镜像冲突 |
| M11-6 | 回滚脚本 | 恢复旧表/旧接口/备份 |
| M11-7 | 旧任务队列/outbox 收尾 | 无悬挂任务 |
| M11-8 | runbook/告警/值班 | 文档可执行 |

### M12 清理与收尾

| ID | 任务 | 输出/验收 |
|---|---|---|
| M12-1 | 观察期后归档旧表 | 备份 + 删除计划 |
| M12-2 | 删除旧 FTS/旧代码/旧路由 | 全量测试通过 |
| M12-3 | 清理过渡开关/双写代码 | 无残留 |
| M12-4 | 更新 README/AGENTS/架构文档 | 与实现一致 |
| M12-5 | 迁移复盘与遗留问题清单 | 已知限制 |

## 5. 阶段映射

| 阶段 | 必做工作流 | 说明 |
|---|---|---|
| P0 | M0、M1、M2、M3、M4、M10 基础、M11 准备 | 内核、数据、索引、召回、迁移对账 |
| P1 | M5、M6、M7 基础、M10 完整 | 镜像、API/UI、租户字段、质量/时效 |
| P2 | M7 完整、M8、M9、topic/network/evolve | 多用户、知识接入、向量后端、拓扑 |
| P3 | M11 执行、M12 | 切流、观察、清理、文档 |

M0 和 M10 不能被“功能阶段”挤掉；它们决定迁移是否可回滚。

## 6. 验收门禁

- **数据门禁**：旧条目/新版条目、revision、来源、抑制、scope 全部对账；无静默丢失。
- **索引门禁**：long/short FTS 覆盖率 100%；向量覆盖率有清单；trigram 中文/术语抽样通过。
- **行为门禁**：任务总结跨会话召回；工具输出不自动变长期事实；过期带核实标。
- **兼容门禁**：旧 API/RPC/UI 不 404、不崩；新字段可读写。
- **隔离门禁**：跨 tenant/user/agent/scope 全部拒绝。
- **镜像门禁**：导出/导入/冲突/删除/脱敏通过。
- **回滚门禁**：备份可恢复；回滚演练成功。
- **性能门禁**：召回 p95、反思队列、镜像同步在目标内；10w 记忆不退化到全表扫描。
- **回归门禁**：后端全量测试、A 套件、构建全绿。

## 7. 交付物

1. `docs/memory-core-architecture.md`
2. `docs/memory-migration-plan.md`（本文）
3. `docs/memory-schema-v1.sql`
4. `packages/memory-core`
5. `packages/memory-ops-adapter`
6. 迁移脚本、对账报告、回滚脚本
7. API/RPC/UI 改造与兼容报告
8. 测试报告：单元/集成/多租户/镜像/性能/安全
9. 切流 runbook、监控面板、遗留问题清单

## 8. 关键风险与决策

- **双存冲突**：DB 真相、md 镜像；冲突必须人工可见，不能静默覆盖。
- **独立库无强事务**：outbox + 幂等键 + 孤儿清理是硬要求。
- **29 类规则**：默认 profile 可抄，P0 只启用 10–12 类。
- **向量维度**：不要写死 512；按 provider/model 记录 dim，分组迁移。
- **多租户**：字段和 `MemoryContext` 现在不加，后面全表/全 API 返工。
- **知识库边界**：Repo Wiki/知识文档是否合并召回必须先决策，不能默认混入记忆 FTS。
- **过渡代码**：双读/双写只存在于迁移期，切流后删除，不做永久功能开关。
