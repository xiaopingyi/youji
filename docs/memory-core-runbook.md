# Memory Core 迁移 / 切流 / 回滚 Runbook

> 配套：`docs/memory-core-architecture.md`、`docs/memory-migration-plan.md`、`docs/memory-schema-v1.sql`
> 适用版本：memory-core v1（P0/P1 已实现；P2 主题树/关系图为轻量版）

## 1. 迁移前检查（M0）

```bash
cd remote-ops-agent/node
git rev-parse HEAD                 # 记录基线 commit
npm run typecheck
npm test                           # 记录后端用例数
```

必须完成：

- [ ] `ops-agent.db` 全量备份（含 `-wal/-shm`）
- [ ] `settings.json`、`settings.key`、Markdown 目录、附件目录备份
- [ ] 备份校验和与恢复演练
- [ ] 记录旧记忆条数 / revision 数 / FTS 行数 / embedding 维度分布
- [ ] 确认默认 `tenant/user/agent`（`OPS_AGENT_TENANT_ID` / `OPS_AGENT_USER_ID` / `OPS_AGENT_MEMORY_AGENT_ID`，默认 `default/local/youji`）

备份（推荐脚本，含校验和与恢复）：

```bash
cd node
tsx scripts/memory-backup.mjs --data-dir ~/.ops-agent --out backups/memory-core-$(date +%Y%m%d%H%M%S)
tsx scripts/memory-backup.mjs --verify backups/memory-core-<时间戳>
# 恢复需显式确认；会先把当前数据移到 data-dir/backups/pre-restore-*
tsx scripts/memory-backup.mjs --data-dir ~/.ops-agent --restore backups/memory-core-<时间戳> --confirm
```

恢复采用非破坏式覆盖：备份之后新增的文件不会被删除；需要完全回到备份时点，先确认这些新增文件可丢弃，再手动清理。

基线指标：

```bash
tsx scripts/memory-baseline.mjs --db ~/.ops-agent/ops-agent.db --out /tmp/memory-baseline.json
```

## 2. Dry-run 与对账（M2/M3）

```bash
cd remote-ops-agent/node
tsx scripts/memory-migrate.mjs \
  --source .data/ops-agent.db \
  --target .data/memory.db \
  --dry-run
```

确认输出：

- 条目：`long_term / short_term / forgotten / skipped`
- revision：`legacy == migrated`，`hashMismatch == 0`
- 来源、抑制、任务条数非零符合预期
- 向量：`ready / incompatible / missing` 与维度分布

`--embedding-dim` 用于把旧向量按目标维度分组；不兼容的会进入 `no_embedding` 人工队列并标记为 `incompatible`，不会被误用于召回。

## 3. 正式迁移

```bash
tsx scripts/memory-migrate.mjs \
  --source .data/ops-agent.db \
  --target .data/memory.db \
  --apply \
  --embedding-dim 512 \
  --mirror ~/.ops-agent/memory
```

脚本行为：

- 旧库以 read-only 打开，不写旧表；
- 若目标已存在，先备份为 `memory.db.backup-<时间戳>`；
- 写入 scope/anchor/binding、短期/长期、revision、来源、抑制、task_run、ID 映射；
- 重建 FTS（trigram）并输出覆盖率；
- 生成 `<target>.migration-report.json`，包含 `reconciliation.checks`；
- 任一对账项失败或存在错误时退出码为 1。

对账门禁（必须全部 ok）：

- 旧条目 / 新条目、revision 数、正文 hash
- scope 归属、来源与抑制条数
- active 长期记忆的 FTS 覆盖率
- 迁移错误为 0

## 3.5 切流窗口与 go/no-go（M11-1/2）

窗口策略：

1. 提前公告维护窗口；停止写入（停 server/worker，或只读模式）。
2. 备份并校验（见第 1 节）。
3. 执行迁移（可带 `--export-legacy` 留存旧数据审计副本）。
4. 对账 + 双读差异 + 召回对比。
5. go/no-go：

```bash
tsx scripts/memory-cutover-check.mjs \
  --source .data/ops-agent.db \
  --target .data/memory.db \
  --report .data/memory.db.migration-report.json \
  --backup backups/memory-core-<时间戳>
```

有 blocker（对账失败、FTS 覆盖不足、镜像冲突、失败 outbox）时退出码 1，禁止切流。
warning（待重嵌、待处理任务、备份未提供）需记录并确认。

旧数据审计副本：

```bash
tsx scripts/memory-migrate.mjs --source .data/ops-agent.db --target .data/memory.db \
  --export-legacy /secure/memory-legacy-export.json --dry-run
# 导出文件权限 0600，含正文，按敏感数据保管
```

## 3.6 语义 v2 升级（自动）

打开 memory.db 时自动执行 v2：

- 短期新增 `completeness_state`，旧数值回填；
- 长期新增 `timeliness`，`timeliness_time` 解释为**到期时间**；
- 已有类目 profile 切为 fact-only 自动抽取。

升级前必须备份。升级后：

```sql
SELECT timeliness, count(*) FROM long_term_memory GROUP BY 1;
SELECT completeness_state, count(*) FROM short_term_memory GROUP BY 1;
SELECT group_code, sum(auto_extract) FROM memory_category_profile GROUP BY 1;
```

历史记忆若到期时间已过，会显示“需核实”，这是预期语义；需要长期有效请编辑为 FOREVER。详见 `docs/memory-semantic-v2.md`。

## 4. 双读 / 双写窗口（M11）

服务端启动时自动初始化 `memory.db`：

```bash
OPS_AGENT_DB=.data/ops-agent.db \
OPS_AGENT_MEMORY_DB=.data/memory.db \
OPS_AGENT_MEMORY_MIRROR_DIR=~/.ops-agent/memory \
npm run dev:server
```

迁移期行为：

- 旧 REST/RPC 写路径：先写旧表，再双写 memory.db（`legacyId` 关联）；
- 旧列表/检索返回旧字段，并附加 `quality_score / source_level / timeliness_time / needs_verification / category`；
- 运行时召回优先使用新库；新库无命中时回退旧表；
- 任务结束反思：旧 `memory_jobs` 仍负责抽取，同一任务同步写入新内核（短期总结 + 来源准入后的长期事实）。

观察项：

```sql
-- memory.db
SELECT count(*) FROM long_term_memory WHERE status='active';
SELECT count(*) FROM long_term_memory_fts;
SELECT count(*) FROM long_term_memory_vec;
SELECT embedding_status, count(*) FROM long_term_memory_revision GROUP BY 1;
SELECT conflict_state, count(*) FROM memory_mirror_state GROUP BY 1;
SELECT kind, count(*) FROM memory_review_queue WHERE status='open' GROUP BY 1;
SELECT state, count(*) FROM task_run GROUP BY 1;
SELECT state, count(*) FROM memory_outbox GROUP BY 1;
```

双读差异与健康快照：

```bash
tsx scripts/memory-diff.mjs --source .data/ops-agent.db --target .data/memory.db
tsx scripts/memory-health.mjs --memory .data/memory.db --json
tsx scripts/memory-recall-diff.mjs --source .data/ops-agent.db --target .data/memory.db \
  --workspace <id> --limit 5 --queries-file /tmp/queries.txt
```

API 检查：

```bash
curl -s localhost:8787/api/workspaces/<id>/memories/stats | jq
curl -s localhost:8787/api/workspaces/<id>/memories/long-term | jq '.items|length'
curl -s localhost:8787/api/workspaces/<id>/memories/short-term | jq '.items|length'
curl -s localhost:8787/api/workspaces/<id>/memories/mirror | jq '.status'
```

## 5. 回滚

触发条件：对账失败、召回明显退化、镜像冲突激增、写入错误率上升。

```bash
# 1) 停写（停 server/worker）
# 2) 回滚 memory.db 到迁移前备份
tsx scripts/memory-migrate.mjs \
  --target .data/memory.db \
  --rollback .data/memory.db.backup-<时间戳>

# 3) 验证
sqlite3 .data/memory.db "PRAGMA integrity_check; SELECT count(*) FROM memory_schema_migrations;"
```

旧表在观察期内保持可写/只读保留，回滚后旧接口无需迁移即可工作。回滚会先把当前 `memory.db` 另存为 `memory.db.pre-rollback-<时间戳>`，不会覆盖唯一备份。

## 6. 清理（观察期后）

- [ ] 归档旧 `memory_entry_fts`、旧记忆表（先备份，再 rename 或 drop）
- [ ] 删除迁移过渡代码：双写、旧召回回退、旧字段附加
- [ ] 删除 `memory_entry_fts` 触发器
- [ ] 删除未使用的 `legacy_id` 索引前确认 API 不再按旧 ID 查询
- [ ] 更新 README / AGENTS / 架构文档
- [ ] 输出迁移复盘与遗留问题清单

## 7. 已知限制与后续

- 向量回填由后台 `organize/reembed:*` 任务驱动；不兼容维度仍保留 `no_embedding` 人工队列。
- `topic_tree / memory_network` 为按类目/关键词的轻量重建，尚未接 evolve 轨迹。
- 镜像监听默认关闭；`OPS_AGENT_MEMORY_WATCH=1` 开启 debounce 同步，也可通过 API/CLI 手动同步。
- 镜像冲突在记忆面板“镜像待处理”中处理；也可调用 `POST /api/workspaces/:id/memories/:memoryId/mirror/resolve`。
- 多用户身份来源仍为接口注入，未接账号体系（`MemoryContext` 已预留）。
