# Memory Core 实现状态与验收清单

> 状态日期：2026-11-16
> 计划：`docs/memory-migration-plan.md`；架构：`docs/memory-core-architecture.md`
> 结论：P0/P1 内核、数据迁移、召回/反思、镜像、API/RPC/UI 字段、隔离与测试已落地；P3 切流/清理未在真实数据上执行（runbook 已就绪）。

## 1. 交付物

| 交付物 | 位置 | 状态 |
|---|---|---|
| 架构文档 | `docs/memory-core-architecture.md` | 已有 |
| 迁移计划 | `docs/memory-migration-plan.md` | 已有 |
| schema v1/v2 | `docs/memory-schema-v1.sql`、`docs/memory-schema-v2.sql` | v2 已实现：completeness_state/timeliness/fact-only 自动抽取；自动迁移幂等 |
| 通用内核 | `node/packages/memory-core` | 已实现 |
| 运维适配 | `node/packages/memory-ops-adapter` | 已实现 |
| 迁移脚本/对账/回滚 | `node/scripts/memory-migrate.mjs` | 已实现并实测；支持 `--export-legacy` |
| API/RPC/UI | 路由 + read-catalog + KnowledgeDrawer | 已实现（兼容报告：`docs/memory-api-compat.md`） |
| Runbook | `docs/memory-core-runbook.md` | 已实现 |
| 知识库边界 | `docs/memory-knowledge-boundary.md` | 已决策 |
| 测试报告 | 单元/集成/隔离/镜像/迁移/租约/outbox | 31+2+2 用例 |
| 性能基线 | `node/scripts/memory-bench.mjs` | 已提供（1k/1w/10w 可配） |
| 遗留清单 | 本文第 5 节 | 已记录 |

## 2. 工作流逐项

### M0 迁移准备

| ID | 状态 | 证据 / 说明 |
|---|---|---|
| M0-1 冻结基线 | 部分 | 仓库已记录实现；未创建 tag（需人工确认） |
| M0-2 备份 | 完成 | `scripts/memory-backup.mjs` 备份/校验/恢复（DB+WAL、settings、附件、镜像）；CLI 对目标 `memory.db` 自动备份 |
| M0-3 基线指标 | 完成 | `scripts/memory-baseline.mjs` 输出旧/新库条数、FTS、embedding 模型/维度、队列；迁移报告 + bench |
| M0-4 默认 ID | 完成 | `memory-ops-adapter/scope-map.ts`，env 可覆盖 |
| M0-5 MemoryContext + 双读/双写 | 完成 | `types.ts`、REST/RPC 双写、运行时新库优先旧表回退 |
| M0-6 字段映射 | 完成 | `memory-core/migrate.ts`（见第 3 节） |
| M0-7 冲突/人工队列 | 完成 | `memory_review_queue`：duplicate/conflict/orphan/no_embedding/mirror_conflict/low_quality/stale |
| M0-8 runbook/回滚 | 完成 | `docs/memory-core-runbook.md`、CLI `--rollback` |

### M1 新库与 schema——完成

- 独立 `memory.db`，`memory_schema_migrations` v1/v2，DDL 幂等；v2 自动加列、回填、更新 profile 自动抽取策略。
- scope/anchor/binding/ACL；short/long、revision、FTS trigram、向量、类目、规则、operation_log、evaluation、mirror_state、topic/network、task_run/agent_trace、outbox、legacy_map、review_queue、quota。
- 测试：schema 幂等、29 类目、仅 fact 10 类自动抽取、v1→v2 迁移。

### M2 旧数据迁移——完成

- entries/current revision、workspace→scope/binding、task_summary→short-term、其余→long-term；`--export-legacy` 可留存含条数的旧数据审计副本（0600）。
- status/forgotten→tombstone+suppression；confidence→quality（1–5）；source/origin→source_level。
- revision 全量保留（正文/hash/valid_from/to/来源），embedding 进 staging 并按 model/dim 分组。
- memory_jobs→task_run；无 transcript 的旧总结标 `legacy`。
- 旧 ID→新 ID（`memory_legacy_map`）；同 title 同内容自动合并（留 operation_log），不确定进 review queue。
- 语义 v2：task_summary `completeness_state=unknown`；长期 `timeliness=CAN_FORGET`，旧 valid_from 作为到期时间。
- 对账：条数/hash/revision/FTS/错误数，CLI 失败返回非 0。
- 幂等：重跑不重复条目/revision/任务/抑制。

### M3 FTS 与向量——完成

- long/short 均为 trigram；中文短语、路径、`waiting_approval` 抽样通过。
- coverage 报告：FTS 行数、向量数、pending/failed/incompatible、维度/model 分布。
- `rebuildIndexes` 幂等；forgotten 不进 FTS/向量。
- 缺失/不兼容向量：`queueMissingEmbeddings` 生成 `organize/reembed:*` 任务，worker `processMemoryEmbeddingJobs` 回填并置 ready；仍保留 `no_embedding` 人工队列。

### M4 运行时与反思——完成（旧队列保留观察期）

- `retrieve`：长期+短期、FTS+向量、RRF、质量/时效/权限过滤、token 预算、引用、检索日志/trace、query cache；旧/新召回对比见 `scripts/memory-recall-diff.mjs`。
- transcript：`buildTranscriptRef` + `sliceRunEvents` 可按事件 ID/call_id 回读区间，不依赖 JSONL。
- 固定偏好召回：`retrieveWithPreferences` 始终带上 `user_info/behavior/communication_style`。
- `reflect`：先 short-term，再按类目 auto_extract 与来源等级提升 long-term；任务总结不进长期。
- 工具输出未验证（`evidenceKind=tool && !verified`）不会成为长期事实。
- 运行时召回：新库有命中用新库，无命中回退旧表；审批恢复路径未改动。
- `task_run`：终态运行入队 reflect（由旧 memory_jobs 驱动、不双跑），成功/失败/空抽取后同步 done/failed/skipped；lease、失败重试、stale 重置、按租户公平领取；向量回填消费者已接。
- 旧 `memory_jobs` 未停写（迁移窗口内），未双跑新 task_run worker。

### M5 Markdown 镜像——完成（监听默认关闭）

- 一条长期记忆一个文件；frontmatter：`memory_id/scope/category/version/content_hash/source_level/updated_at`；目录按 tenant/user/agent/scope 分层。
- 原子写、脱敏（密码/Token/私钥/Cookie）、`_trash` tombstone。
- 导入：仅 md 变→新 revision；仅 DB 变→导出；两边都变→conflict + review，不静默覆盖。
- 缺失文件→missing 标记 + review，不删 DB。
- `watchMirror` 可选文件监听（`OPS_AGENT_MEMORY_WATCH=1`，debounce，默认关闭）；`.git` 不污染：默认镜像根在数据目录，不在工作区。
- 冲突处理 UI：记忆面板显示“镜像待处理”，可查看双方修改并选择以数据库/文件为准；A21 浏览器 E2E 覆盖。

### M6 API / RPC / UI——完成（E2E 未跑）

REST（新增，旧接口保留）：

- `GET /memories/long-term`
- `GET /memories/short-term`、`GET /memories/short-term/:id`、`POST .../forget`
- `GET /memories/operations`
- `GET /memories/evaluations`
- `GET /memories/mirror`、`POST /memories/mirror/sync`、`POST /memories/mirror/import`
- `POST /memories/:id/mirror/resolve`
- `GET /memories/reviews`、`POST /memories/reviews/:id/resolve`
- `GET /memories/stats`
- `POST /memories/:id/evaluate`
- `GET /memories/:id/core`（旧 ID 可解析）

旧接口兼容：

- 列表/搜索/详情附加 `quality_score / source_level / timeliness_time / retention_score / needs_verification / category / memory_core_id`；
- 创建/编辑/确认/遗忘同时双写新库。

RPC：

- `workspaces.memories` 支持 `store=short_term|long_term` 分支；
- 旧 `list` 输出附加相同兼容字段；
- RPC create/confirm/forget 与 REST 一样双写新库。

UI：

- KnowledgeDrawer 增加“最近任务记忆”区块；
- 记忆卡片显示质量、来源等级、需核实；
- 新 API/类型已接入，Drawer 增加内核统计行（长期/短期/FTS/向量/待处理/镜像冲突）、最近任务记忆、质量/来源/需核实标签与镜像冲突处理弹窗；`tsc` + `vite build` 通过。

### M7 多租户/ACL/配额——完成（账号体系未接）

- 所有表带 tenant/agent；scope 带 owner；读取强制 tenant+agent。
- visibility（private/user/team/tenant/global）+ ACL；越权拒绝。
- 配额：记忆数/镜像/向量/反思频率配置；超限拒绝。
- 任务按租户公平调度；`lease_until` 防重入。
- 身份来源仍为 `MemoryContext` 注入。
- 租户级导出/删除/审计：`exportTenant`、`deleteTenantMemory`（admin + 确认 tenant）、`memory_tenant_audit`；`cleanupOrphans` 清理跨表孤儿；配额可通过 admin API 读写。

### M8 知识库边界——已决策

见 `docs/memory-knowledge-boundary.md`：不合并存储/FTS，召回层预留 `KnowledgeSource`。

### M9 存储与扩展——P0/P1 完成

- `FtsStore / VectorStore` 接口 + SQLite 实现（`store.ts`）。
- 向量维度记录 `dim/model`，不写死 512；JS cosine。
- Postgres/pgvector、sqlite-vec 为 P2，接口不阻塞。
- outbox 幂等/重试/崩溃重置；孤儿向量/FTS/镜像/revision/staging 清理。
- 召回在 100k 条下仍走 FTS+向量索引，不做全表扫描；100k p95≈200ms，超过 20k 后主要由融合与快照构建开销决定。

### M10 验证——已完成主要门禁

| 门禁 | 证据 |
|---|---|
| 单元：store/retrieve/reflect/mirror/ACL | `memory-core/test` 31 用例 |
| 迁移 dry-run + 对账 | `migrate.test.ts` + CLI 实测 PASS |
| 多租户隔离 | `tenant.test.ts`（2 tenant × 2 user/agent） |
| 镜像冲突/导入/删除/脱敏 | `mirror.test.ts` |
| trigram 中文/术语/路径 | `core.test.ts` |
| 召回质量/预算 | `recall-quality.test.ts`（固定 10 问 hit@3 + 跨会话短期召回）、`core.test.ts` |
| 崩溃/租约/outbox | `jobs-outbox.test.ts`（含 stale task/outbox 恢复）；索引计划测试 |
| SQL 注入/明文密钥 | FTS 查询转义测试；审计快照与镜像共用 `redactSecrets/redactDeep`，测试覆盖明文密码不落审计 |
| 性能 | `scripts/memory-bench.mjs`；召回 p95：1k 3.97ms、10k 15.4ms、20k 36.2ms、100k 200.5ms（100k 用 `--bulk` 预置，内存库） |
| 浏览器 E2E | A 套件 14/14；A19 召回、A20 质量/来源/编辑生成新版本与 core 同步、A21 镜像冲突处理通过 |
| 双读对比 | `scripts/memory-diff.mjs`：17 项检查 PASS；`scripts/memory-recall-diff.mjs`：重叠率 1.0；`memory-cutover-check.mjs` 无 blocker |
| 观察指标 | `scripts/memory-health.mjs`（JSON 快照，可接监控） |
| API 兼容 | `server/test/memory-core-api.test.ts`（含租户导出/删除/审计） |
| 回归 | 178 文件 / 1562 用例通过；webui `tsc` + `vite build` 通过 |

### M11 切流/回滚——未执行（需要真实窗口）

- runbook 已就绪；迁移/对账/回滚/双读差异/召回对比/健康快照/切流 go-no-go/备份恢复脚本均已实测。
- 观察期指标、双读差异清单需在真实数据上采集。

### M12 清理——未执行

- 切流观察期结束后按 runbook 删除旧表/旧 FTS/过渡代码；当前保留以保证可回滚。

## 3. 关键字段映射

| 旧字段 | 新位置 | 规则 |
|---|---|---|
| workspace_id | scope（scope_key=`workspace:<id>`）+ binding | global→AGENT scope |
| environment_alias/key | long_term.environment_key + identity_key | 归一化后参与身份 |
| kind | long_term.kind / short_term.category | `task_summary`→短期，其余→长期 |
| title | title | 空标题用 `entity · predicate` 兜底 |
| status | status | forgotten→tombstone + suppression |
| confidence | quality_score | `1 + confidence*4`，范围 1–5 |
| source/origin | source_level | manual→user_confirmed；auto+可读证据→tool_verified；其余 auto→assistant_inferred |
| revisions | long_term_memory_revision | 全量保留，current 指针指向旧 current |
| sources | revision.evidence_json | 证据链保留 |
| suppressions | memory_suppression | 规则保留，重复导入幂等 |
| memory_jobs | task_run | pending/running→pending；ready→done；failed→failed |
| embedding | staging + vec | 按 model/dim 分组；不兼容→incompatible |

## 4. 测试命令

```bash
cd node
npm run typecheck
~/.nvm/versions/node/v22.21.1/bin/node ./node_modules/vitest/vitest.mjs run \
  packages/memory-core/test packages/memory-ops-adapter/test \
  packages/server/test/memory-core-api.test.ts packages/worker/test/memory-jobs.test.ts
cd ../webui && ./node_modules/.bin/tsc --noEmit
```

> 注意：本机默认 Node 26 与已编译的 better-sqlite3 ABI 不一致，测试需用 Node 22。

## 5. 已知限制 / 遗留

1. `topic_tree / memory_network` 为轻量重建，未接 evolve 轨迹与 LLM 聚类。
2. 反思仍由旧 `memory_jobs` 驱动；新 `task_run` 仅用于迁移映射/调度/向量回填，未切换反思消费者。
3. 多用户身份来源未接账号体系；`MemoryContext` 与 ACL 已预留。
4. P3 切流、观察、旧表清理未在真实数据执行；回滚依赖备份与旧表保留。
5. 桌面打包与真实模型验收未跑；A 套件使用 stub 模型。
