# Memory Core × Qoder 对照测试用例

> 目标：验证 YOUJI Memory Core 是否覆盖 Qoder 本地记忆的结构与行为，同时保留 YOUJI 自己的迁移/多租户/镜像要求。
> 参考：`docs/memory-core-architecture.md` §2（Qoder 参考实现）、`docs/memory-migration-plan.md`、`docs/memory-core-implementation-status.md`
> 原则：Qoder 数据只读对照，不修改、不复制现网数据；行为以 schema/规则为准，不以 Qoder 当前行数为准（实测长期/短期表可能为 0 行）。

## 1. 测试分层与执行入口

| 层级 | 用途 | 命令 |
|---|---|---|
| 单元/集成 | 内核语义、隔离、镜像、迁移、租约 | 见 §2.1 |
| 脚本验证 | 备份、迁移对账、双读、召回对比、切流门禁、健康、性能 | 见 §2.2 |
| 浏览器 E2E | Drawer 展示、编辑版本、镜像冲突处理、自动召回 | 见 §2.3 |
| Qoder 只读对照 | schema/规则/字段/镜像格式 | 见 §6 |

### 2.1 内核测试（Node 22）

> 本机默认 Node 26 与已编译的 better-sqlite3 ABI 不一致，必须用 Node 22。

```bash
cd remote-ops-agent/node
NODE22="$HOME/.nvm/versions/node/v22.21.1/bin/node"

# 全量后端
$NODE22 ./node_modules/vitest/vitest.mjs run

# 只跑 Memory Core 相关
$NODE22 ./node_modules/vitest/vitest.mjs run \
  packages/memory-core/test \
  packages/memory-ops-adapter/test \
  packages/server/test/memory-core-api.test.ts \
  packages/worker/test/memory-jobs.test.ts

# 类型检查
./node_modules/.bin/tsc -p tsconfig.json --noEmit
cd ../webui && ./node_modules/.bin/tsc --noEmit && npm run build
```

当前基线：**178 文件 / 1559 用例通过**；Memory Core 相关 62 用例。

### 2.2 脚本验证

```bash
cd remote-ops-agent/node

# 备份 / 校验 / 恢复（先停写）
$NODE22 --import tsx scripts/memory-backup.mjs --data-dir ~/.ops-agent --out backups/memory-core-$(date +%Y%m%d%H%M%S)
$NODE22 --import tsx scripts/memory-backup.mjs --verify backups/memory-core-<时间戳>

# 基线
$NODE22 --import tsx scripts/memory-baseline.mjs --db ~/.ops-agent/ops-agent.db

# 迁移演练（推荐先复制一份库）
$NODE22 --import tsx scripts/memory-migrate.mjs --source /tmp/mig/ops-agent.db --target /tmp/mig/memory.db --dry-run --export-legacy /tmp/mig/legacy.json
$NODE22 --import tsx scripts/memory-migrate.mjs --source /tmp/mig/ops-agent.db --target /tmp/mig/memory.db --apply --embedding-dim 512

# 对账 / 双读 / 召回对比 / 健康 / 切流门禁
$NODE22 --import tsx scripts/memory-diff.mjs --source /tmp/mig/ops-agent.db --target /tmp/mig/memory.db
$NODE22 --import tsx scripts/memory-recall-diff.mjs --source /tmp/mig/ops-agent.db --target /tmp/mig/memory.db --query '生产数据库'
$NODE22 --import tsx scripts/memory-health.mjs --memory /tmp/mig/memory.db --json
$NODE22 --import tsx scripts/memory-cutover-check.mjs --source /tmp/mig/ops-agent.db --target /tmp/mig/memory.db --report /tmp/mig/memory.db.migration-report.json

# 性能
$NODE22 --import tsx scripts/memory-bench.mjs --count 10000 --queries 100
$NODE22 --import tsx scripts/memory-bench.mjs --count 100000 --queries 100 --bulk
```

### 2.3 浏览器 E2E

```bash
cd remote-ops-agent
export PATH="$HOME/.nvm/versions/node/v22.21.1/bin:$PATH"

node e2e/run.mjs --suite a --case A19   # 自动召回
node e2e/run.mjs --suite a --case A20   # 面板字段 + 编辑生成新版本 + core 同步
node e2e/run.mjs --suite a --case A21   # 镜像冲突 UI 处理
node e2e/run.mjs --suite a              # 全量 A：14/14
```

## 3. 对照维度（Qoder → YOUJI）

| Qoder 行为 | YOUJI 预期 | 主要用例 |
|---|---|---|
| 长期记忆独立表 + 质量/时效/留存/遗忘计数 | 同字段语义，revision 不可变追加 | LT-01/03 |
| FTS5 trigram，索引 title/content/keywords/usage | 同 tokenizer，中文/路径/术语可命中 | FTS-01/02 |
| 向量 512 维 vec0 | 不写死维度，记录 model/dim，JS cosine 可替换 | VEC-01/02 |
| 短期记忆八段 summary + digest + transcript 指针 | 同结构，支持 run_events 区间回读 | ST-01/02 |
| AGENT/DIR/URL 等 anchor → scope binding | AGENT + workspace CUSTOM anchor，mirror_path | SC-01/02 |
| 29 类目、auto_extract 规则 | 29 类目，仅 fact 10 类自动抽取 | CAT-01/02 |
| chat_session / task_run / agent_trace | scope 内 run_ref + task_run + trace | RT-01/02 |
| operation_log create/modify/delete/evaluate/retrieve | 同类型，before/after 脱敏 | AUD-01/02 |
| 每轮 pre_route + inter_turn 召回，命中才注入 | 初始 + 每 6 次工具调用，0 命中不注入、缓存去重 | RC-01/02/03 |
| 任务结束反思：短期摘要 + 事实提升 | 同链路，工具输出未验证不得提升 | RF-01/02/03 |
| 质量评估/去重/淘汰候选 | evaluate、dedupe、stale review | MT-01/02 |
| Markdown 镜像，DB 为真相，冲突不静默 | 一条一文件、frontmatter、冲突 UI、_trash | MI-01~06 |
| 知识库与记忆是两套系统 | 独立 FTS/通道，引用格式可区分 | KB-01 |
| 多用户/租户预留 | tenant/user/agent + visibility/ACL | MTen-01~04 |

## 4. 对照测试用例

图例：✅ 自动化（vitest）· 🌐 浏览器 E2E · 🧪 脚本 · 👁 Qoder 只读人工核对

### A. 环境与基线

| ID | 对照点 | 步骤 | 预期 | 覆盖 |
|---|---|---|---|---|
| ENV-01 | 运行环境 | `node -v` + 跑内核测试 | Node 22；better-sqlite3 可加载；全绿 | ✅ |
| ENV-02 | 备份可恢复 | 备份 → 改 settings → `--restore --confirm` | 恢复原 settings；当前数据移到 pre-restore | 🧪 |
| ENV-03 | 基线指标 | `memory-baseline.mjs` | 输出旧/新库条数、FTS、embedding 模型/维度、队列 | 🧪 |
| ENV-04 | Qoder 只读 | 见 §6 | 不修改 Qoder 数据；记录 schema 与计数 | 👁 |

### B. Schema / Scope

| ID | 对照点 | 步骤 | 预期 | 覆盖 |
|---|---|---|---|---|
| SC-01 | 29 类目 | `listCategoryProfiles` | 29 个唯一 code；10–12 个 auto_extract | ✅ `core.test.ts` |
| SC-02 | workspace → scope | 创建两个工作区 + global | global 为 AGENT anchor；工作区为 CUSTOM anchor；mirror_path 按 tenant/user/agent/scope | ✅ `adapter.test.ts` |
| SC-03 | 查询计划 | `EXPLAIN QUERY PLAN` scope 查询 + FTS 查询 | scope 走 `idx_long_term_scope`；FTS 走 `VIRTUAL TABLE INDEX` | ✅ `core.test.ts` |
| SC-04 | 表集合一致 | 测试比对内嵌 DDL 与 `docs/memory-schema-v1.sql` | 表集合一致 | ✅ `core.test.ts` |

### C. 短期记忆

| ID | 对照点 | 步骤 | 预期 | 覆盖 |
|---|---|---|---|---|
| ST-01 | 八段 summary | `reflect` 写 summary | summary_json 含非空段；completeness 0–1 | ✅ `core.test.ts` |
| ST-02 | transcript 指针 | 构造 run_events → `buildTranscriptRef` → `sliceRunEvents` | 按 event id/call_id 回读 [1,2,3]，不依赖 JSONL | ✅ `adapter.test.ts` |
| ST-03 | 跨会话召回 | session-a 写、session-b 查 “upstream 502” | 命中 short_term 且标题正确 | ✅ `recall-quality.test.ts` |
| ST-04 | 同 run 幂等 | 同一 runRef 反射两次 | 只有一条短期记忆 | ✅ `core.test.ts` |
| ST-05 | 遗忘 | `forgetShortTerm` | status=forgotten；FTS/向量删除 | ✅ `core.test.ts` |
| ST-06 | completeness 枚举 | 写 summary 指定 failed/partial/unknown | `completeness_state` 正确；legacy 为 unknown | ✅ core/migrate/worker |
| LT-08 | 时效档位 | timeliness=SHORT/FOREVER/显式到期 | 到期标记、永久不过期、修订重算 | ✅ `core.test.ts` |
| LT-09 | 自动抽取边界 | reflect decision/behavior + goal | 规范/经验 skipped，fact 提升 | ✅ `core.test.ts` |

### D. 长期记忆 / FTS / 向量

| ID | 对照点 | 步骤 | 预期 | 覆盖 |
|---|---|---|---|---|
| LT-01 | 字段语义 | 写 memory 后查 view | quality 1–5、source_level、timeliness、retention、forget_count、last_used | ✅ `core.test.ts` |
| LT-02 | 中文 trigram | 查询“生产数据库”/`waiting_approval`/`nginx.conf` | 中文、术语、路径命中；无关词不命中 | ✅ `core.test.ts` |
| LT-03 | revision | 编辑一次 | revision_no+1；旧 revision valid_to 关闭；current 指针正确 | ✅ `core.test.ts` / A20 |
| LT-04 | 冲突不覆盖 | 同身份写不同值（不替换） | status=conflict；内容仍为旧值；确认后切新版本 | ✅ `core.test.ts` |
| LT-05 | 遗忘 | `forget` | status=forgotten；FTS/向量清零；suppression 写入 | ✅ `core.test.ts` |
| LT-06 | 过期标 | timeliness=2024 | 可召回但 needs_verification=true | ✅ `core.test.ts` |
| LT-07 | 去重 | 同内容同身份写两次 | 同一 id、1 个 revision、证据合并 | ✅ `core.test.ts` |
| VEC-01 | 维度/model | 写 3 维向量 | coverage 记录 dim=3、model；不写死 512 | ✅ `core.test.ts` |
| VEC-02 | 缺失回填 | 无向量记忆 → `queueMissingEmbeddings` → `applyEmbedding` | 生成 reembed 任务；补后 vector=1、revision=ready | ✅ `jobs-outbox.test.ts` |
| VEC-03 | 不兼容 | 迁移 `--embedding-dim 512`，旧向量 3 维 | 标 incompatible；进 no_embedding 队列；不参与向量召回 | ✅ `migrate.test.ts` |

### E. 召回

| ID | 对照点 | 步骤 | 预期 | 覆盖 |
|---|---|---|---|---|
| RC-01 | 初始召回 | 运行开始 | system 附件含“相关记忆（自动召回）” | 🌐 A19 |
| RC-02 | 0 命中不注入 | 无相关记忆时运行 | 不出现召回附件 | 🌐 A19 反例/手工 |
| RC-03 | 偏好固定 | `retrieveWithPreferences` 查无关词 | 仍带 communication_style/behavior | ✅ `adapter.test.ts` |
| RC-04 | 预算 | tokenBudget=200、20 条候选 | 返回 ≤5 条，估算 token ≤260 | ✅ `jobs-outbox.test.ts` |
| RC-05 | 检索审计 | 召回后查 operations | op_type=retrieve；cross_refs 含 citation；last_used 更新 | ✅ `core.test.ts` / A19 |
| RC-06 | 缓存去重 | 同一 run 多轮相同内容 | 不重复注入（recallCache） | 🌐 A18/A19 手工观察 |
| RC-07 | 审批恢复 | A15/A16 | 召回不破坏审批前消息/最近 trace | 🌐 A15/A16 |

### F. 反思与来源准入

| ID | 对照点 | 步骤 | 预期 | 覆盖 |
|---|---|---|---|---|
| RF-01 | 终态入队 | 成功/失败/取消 run | memory_jobs 入队；reflect task_run 同步 done/failed | ✅ `worker/memory-jobs.test.ts` |
| RF-02 | 总结只进短期 | reflect 带 summary | 长期表无 task_summary；短期 1 条 | ✅ `core.test.ts` |
| RF-03 | 类目门槛 | 事实 category=style | skipped；不写长期 | ✅ `core.test.ts` |
| RF-04 | 工具输出门槛 | evidenceKind=tool + verified=false | skipped；不写长期 | ✅ `core.test.ts` |
| RF-05 | 已验证工具输出 | verified=true | 写长期，source_level=tool_verified | ✅ `core.test.ts` |
| RF-06 | 空抽取 | summary/facts 均为空 | reflect task 标 skipped，不悬挂 | ✅ `worker/memory-jobs.test.ts` |

### G. 评估与维护

| ID | 对照点 | 步骤 | 预期 | 覆盖 |
|---|---|---|---|---|
| MT-01 | 低分评估 | evaluate quality=1 | quality 下降；low_quality review | ✅ `core.test.ts` |
| MT-02 | 去重合并 | 同 title/内容两条 | merged=1；重复条 forgotten；证据合并 | ✅ `migrate.test.ts`（迁移路径） |
| MT-03 | 过期复核 | stale + queueStale | 生成 stale review | ✅ 手工/API |
| MT-04 | 重建索引 | rebuildIndexes 两次 | 两次覆盖一致；FTS 不重复 | ✅ `jobs-outbox.test.ts` |
| MT-05 | 主题树/图 | rebuildTopics | topic 节点按类目；共享关键词≥2 生成边 | ✅ 手工/API |
| MT-06 | 配额 | maxMemories=1 再写 | 第二条被拒 | ✅ `tenant.test.ts` |

### H. Markdown 镜像

| ID | 对照点 | 步骤 | 预期 | 覆盖 |
|---|---|---|---|---|
| MI-01 | 导出 | sync/export | 一条一文件；frontmatter 含 memory_id/scope/category/version/hash/source_level；目录 tenant/user/agent/scope | ✅ `mirror.test.ts` / A21 |
| MI-02 | 脱敏 | 内容含 password | 文件不含明文，含 `[REDACTED]` | ✅ `mirror.test.ts` |
| MI-03 | md-only | 改正文 → import | 生成新 revision；文件内容入 DB | ✅ `mirror.test.ts` |
| MI-04 | DB-only | 改 DB → import | 跳过；sync 阶段导出 | ✅ `mirror.test.ts` 逻辑 |
| MI-05 | 双方修改 | 改 DB + 改文件 → import | conflicts=1；DB 不被覆盖；review=mirror_conflict | ✅ `mirror.test.ts` / A21 |
| MI-06 | 冲突解决 | UI/接口选 db 或 md | 选 db 覆盖文件并清冲突；选 md 生成 revision | ✅ `mirror.test.ts` / A21 |
| MI-07 | 遗忘 | forget + sync | 文件移入 `_trash`；state=tombstone | ✅ `mirror.test.ts` |
| MI-08 | 文件缺失 | 删除文件 → import | missing=1；DB 保留；review 入队 | ✅ `mirror.test.ts` |
| MI-09 | 手工 md | 新建无 memory_id 文件 | 导入为新记忆 | ✅ `mirror.test.ts` |
| MI-10 | 监听 | `OPS_AGENT_MEMORY_WATCH=1` | debounce 自动同步（默认关闭） | 🧪 手工 |

### I. API / RPC / UI

| ID | 对照点 | 步骤 | 预期 | 覆盖 |
|---|---|---|---|---|
| API-01 | 旧接口兼容 | GET/POST/PUT/confirm/forget | 不 404；附加 quality/source/timeliness/needs_verification | ✅ `memory-core-api.test.ts` |
| API-02 | 双写 | 旧 POST/PUT/forget | memory.db 同步；legacy_id 可回查 | ✅ `memory-core-api.test.ts` / A20 |
| API-03 | RPC | `workspaces.memories.list` + `store=short_term/long_term` | 返回对应列表；旧调用不变 | ✅ RPC parity 套件 |
| API-04 | 状态码 | 无 runtime / 非 admin / 不存在 | 503 / 403 / 404 / 422 | ✅ `memory-core-api.test.ts` |
| API-05 | 租户生命周期 | export/delete/audit/quota | 导出校验和；admin+确认删除；审计保留 | ✅ `memory-core-api.test.ts` |
| UI-01 | 面板字段 | 打开记忆 Tab | 质量/来源/需核实/内核统计/短期区 | 🌐 A20 |
| UI-02 | 编辑版本 | 编辑并写入 | revision≥2；core 内容同步 | 🌐 A20 |
| UI-03 | 镜像冲突 | “镜像待处理” → 选数据库 | 冲突清零；DB 内容保留 | 🌐 A21 |

### J. 迁移与切流

| ID | 对照点 | 步骤 | 预期 | 覆盖 |
|---|---|---|---|---|
| MG-01 | dry-run | `--dry-run` | 报告条数/hash/FTS/向量；库无写入 | ✅ `migrate.test.ts` / 🧪 |
| MG-02 | apply | `--apply` | 条目/revision/来源/抑制/任务/ID 映射齐全 | ✅ `migrate.test.ts` |
| MG-03 | 幂等 | 重跑 apply | 不重复条目/revision/任务/抑制 | ✅ `migrate.test.ts` |
| MG-04 | 对账 | reconcile | 6 项全 ok；退出码 0 | ✅ / 🧪 |
| MG-05 | 双读差异 | `memory-diff` | 17 项检查无差异 | 🧪 |
| MG-06 | 召回对比 | `memory-recall-diff` | 重叠率≥0.8（当前 1.0） | 🧪 |
| MG-07 | 回滚 | `--rollback <backup>` | 恢复备份；当前库另存 pre-rollback | 🧪 |
| MG-08 | 切流门禁 | `memory-cutover-check` | 无 blocker 才可切流 | 🧪 |
| MG-09 | 审计副本 | `--export-legacy` | 文件 0600；含条数/revisions | 🧪 |

### K. 多租户 / ACL

| ID | 对照点 | 步骤 | 预期 | 覆盖 |
|---|---|---|---|---|
| MTen-01 | 跨租户 | tenant-2 查 tenant-1 | 0 scope / 0 命中 / 404 | ✅ `tenant.test.ts` |
| MTen-02 | 私有 scope | 同租户其他 user | 不可读；不可写 | ✅ `tenant.test.ts` |
| MTen-03 | tenant 可见 | 同租户其他 user | 可读；跨租户不可读 | ✅ `tenant.test.ts` |
| MTen-04 | ACL | 授权 user-2 read | 可读不可写 | ✅ `tenant.test.ts` |
| MTen-05 | 公平调度 | 3 任务 A + 1 任务 B | 两租户各领到 1 条 | ✅ `jobs-outbox.test.ts` |
| MTen-06 | 删除隔离 | 删除 tenant A | tenant B 数据不变 | ✅ `tenant.test.ts` |

### L. 韧性 / 性能 / 安全

| ID | 对照点 | 步骤 | 预期 | 覆盖 |
|---|---|---|---|---|
| RES-01 | 租约 | claim → 改旧 lease → reset | 回到 pending | ✅ `jobs-outbox.test.ts` |
| RES-02 | outbox 卡住 | processing → 改旧时间 → reset | 回 pending 可再拉取 | ✅ `jobs-outbox.test.ts` |
| RES-03 | 完整性 | `PRAGMA integrity_check` | ok | 🧪 health/cutover |
| PERF-01 | 1k/10k | bench | p95 < 50ms（内存库） | 🧪 |
| PERF-02 | 100k | `--bulk` | p95 ≈ 200ms；不全表扫描 | 🧪 |
| SEC-01 | SQL 注入 | 查询含 `" OR 1=1 --` | 不抛错、不绕过过滤 | ✅ `tenant.test.ts` |
| SEC-02 | 明文密钥 | 写含 password 的记忆 | 审计快照与镜像均 `[REDACTED]` | ✅ `core.test.ts` / `mirror.test.ts` |
| SEC-03 | 越权 | 跨 scope 写/读 | 403/空结果 | ✅ `tenant.test.ts` |

### M. 知识库边界

| ID | 对照点 | 步骤 | 预期 | 覆盖 |
|---|---|---|---|---|
| KB-01 | 独立通道 | 同一查询返回 memory + document | 标签分别为“长期/短期”和“文档”；citation 可区分 | 🌐 A19/手工 |
| KB-02 | 不混索引 | 写知识文档 | memory FTS 行数不变 | ✅ 手工 SQL |

## 5. 端到端验收入口

| 场景 | 命令/用例 | 通过标准 |
|---|---|---|
| 自动召回 | A19 | 无工具调用也能回答；system 含记忆；last_used 更新 |
| 面板与编辑 | A20 | 质量/来源/统计可见；编辑后 revision≥2 且 core 同步 |
| 镜像冲突 | A21 | 双方修改可见；选择数据库为准后冲突清零 |
| 全量回归 | `e2e/run.mjs --suite a` | 14/14 |

## 6. Qoder 只读对照清单

> 路径以 Qoder CN 为例；国际版可能不同。只读，不修改。

```bash
QDB=~/.qoder-cn/memories/db/memory.db

sqlite3 -readonly "$QDB" ".tables"
sqlite3 -readonly "$QDB" ".schema long_term_memory"
sqlite3 -readonly "$QDB" ".schema long_term_memory_fts"
sqlite3 -readonly "$QDB" ".schema short_term_memory"
sqlite3 -readonly "$QDB" ".schema memory_scope_binding"
sqlite3 -readonly "$QDB" ".schema system_category"
sqlite3 -readonly "$QDB" ".schema system_rule"
sqlite3 -readonly "$QDB" ".schema operation_log"
sqlite3 -readonly "$QDB" "select count(*) from long_term_memory;"
sqlite3 -readonly "$QDB" "select count(*) from short_term_memory;"
sqlite3 -readonly "$QDB" "select count(*) from system_category;"
```

核对项：

| 对照点 | Qoder 侧看什么 | YOUJI 对应 |
|---|---|---|
| 长期字段 | title/content/keywords/category/source/scope/status/quality_score/timeliness_time/retention_score/forget_count | 同语义（`long_term_memory`） |
| FTS | `tokenize='trigram'`，索引 title/content/keywords/usage_scenario | `long_term_memory_fts` 同结构 |
| 短期 | 八段 summary/digest/completeness/transcript 起止 | `short_term_memory` + `summary_json` |
| 类目规则 | `system_category` 行数/唯一 code/auto_extract | 29 唯一类目、12 自动 |
| scope | anchor 类型 + binding.mirror_path | AGENT/CUSTOM + tenant/user/agent/scope 目录 |
| 审计 | operation_log 的 op_type 集合 | create/modify/delete/evaluate/retrieve/import/promote/conflict/mirror |
| 镜像 | frontmatter 字段、目录层级 | memory_id/scope/category/version/hash/source_level |
| 召回日志 | `getRelevantMemoriesAttachments` 出现阶段与 count | pre_route + 每 6 次工具调用；0 命中不注入 |

注意：Qoder 侧长期/短期表可能为 0 行、Markdown 已有文件；对照以 schema/规则为主，不把空数据视为差异。

## 7. 结果记录模板

| 用例 ID | 执行时间 | 环境 | 结果 | 证据（命令/截图/报告） | 备注 |
|---|---|---|---|---|---|
|  |  | Node 22 / macOS | PASS/FAIL |  |  |

通过标准：

- P0/P1 用例全部 PASS；
- 内核测试、A 套件、webui 构建全绿；
- 迁移演练对账/双读/召回对比无 blocker；
- Qoder 对照项逐条有结论（一致 / 有意差异 / 不适用）。

## 8. 已知不适用/不覆盖

- Qoder 现网数据不迁移、不修改。
- P3 真实切流、观察期、旧表清理需要维护窗口，按 runbook 由你执行。
- 桌面打包、真实模型验收未在本用例集内（A 套件使用 stub 模型）。
- Postgres/pgvector、topic/network 的 LLM 演化属 P2，不在本轮对照门禁。

## 9. 本机 Qoder 只读核对快照（2026-11-16）

```text
库：~/.qoder-cn/memories/db/memory.db（880KB）
另：~/.qoder/memories/db/memory.db（4KB，空库）
```

| 项 | 实测 |
|---|---|
| long_term_memory | 0 行 |
| short_term_memory | 0 行 |
| system_category | 49 行 / 29 个唯一 code（两个 system_id：29 + 20） |
| system_rule | 18 行 |
| memory_anchor / memory_scope_binding | 13 / 13 |
| operation_log | 0 行 |
| chat_session / task_run | 0 / 0 |
| Markdown | 94 个 `.md`（`~/.qoder-cn/memory/` 平铺） |
| 长期 FTS | `tokenize='trigram'`，memory_id UNINDEXED，title/content/keywords/usage_scenario |
| 长期向量 | `vec0`，`embedding FLOAT[512] distance_metric=cosine`，按 memory_id/embedding_type/scope |
| 短期字段 | summary/digest/completeness/transcript_path/message_start_uuid/message_end_uuid/event_start/event_end |
| 镜像 frontmatter | `name`、`description`、`metadata`（无 memory_id/scope/category） |

结论：Qoder 当前是 **Markdown 镜像为主、检索表为空** 的状态；对照应以 schema、规则和镜像格式为准，不能以行数判定行为。

### 9.1 Schema 差异与处理

| 项 | Qoder | YOUJI | 处理 |
|---|---|---|---|
| 长期正文 | `long_term_memory.content` 直接存 | `long_term_memory_revision.content` + `current_revision_id` | 有意增强：不可变 revision、冲突/确认/审计可回放 |
| 时效 | `timeliness` + `timeliness_time` | `timeliness_time` | P0 只用时间判断 `needs_verification`；枚举字段列为后续可选 |
| 短期 summary | `summary` 文本 | `summary_json` 八段 + digest | 结构化更强，便于 digest/完整度与预算 |
| transcript | `transcript_path` + 消息 UUID | `transcript_ref` + event/call id + 区间 | 不依赖 JSONL；`sliceRunEvents` 可回读 |
| 类目 | 49 行/两个 system_id | 29 唯一类目/profile/version | 迁移计划要求按 profile+version 去重 |
| 规则 | `system_rule.content`，无 kind | `system_rule.kind` = reflect/organize/evolve | 便于调度；规则文本仍按 agent_type/version 加载 |
| scope | binding 内直接 `scope` 字符串 | anchor + scope + binding 分离 | 支持多 anchor 指向同 scope、租户隔离 |
| 向量 | 原生 vec0 512 维 | JS cosine + 可配 dim/model | 接口已留 `VectorStore`，P2 可切 sqlite-vec/pgvector |
| 镜像路径 | 全局/工作区平铺 | `tenant/user/agent/scope` 分层 | 多租户前置设计，避免跨用户混放 |

### 9.2 对照时不要做的事

- 不要修改 Qoder 的 `memory.db` 或 Markdown；
- 不要把 Qoder 现网数据复制进 YOUJI；
- 不要因为 Qoder 长期/短期表为 0 行就判定“无差异”；按 schema/规则核对；
- vec0 表需要 Qoder 自带 sqlite 扩展才能查询，系统 `sqlite3` 会报 `no such module: vec0`，只看 `sqlite_master` 里的 DDL 即可。

## 10. Playwright 双客户端实际对照

Qoder CN 与 YOUJI 的 UI 级对照使用独立套件：

```bash
# 退出 Qoder CN 后带调试端口重启
open -a "Qoder CN" --args --remote-debugging-port=9333
curl -sf http://127.0.0.1:9333/json/version

cd remote-ops-agent
export PATH="$HOME/.nvm/versions/node/v22.21.1/bin:$PATH"
node e2e/run.mjs --suite q
```

详见 [memory-qoder-playwright-comparison.md](./memory-qoder-playwright-comparison.md)。该套件对 Qoder 只读（不点开关/不同步/不导入/不清空），并用记忆表计数 + Markdown 哈希做安全断言；YOUJI 侧使用隔离环境和合成记忆。
