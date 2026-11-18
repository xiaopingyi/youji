# Memory Core 语义 v2：auto_extract / completeness / timeliness

> 目标：修掉与 Qoder 的三处核心语义差距，并提供自动迁移与回归用例。
> 相关：`docs/memory-schema-v2.sql`、`node/packages/memory-core/src/timeliness.ts`

## 1. 变更总览

| 项 | v1 | v2（对齐 Qoder） |
|---|---|---|
| auto_extract | 12 类：fact 8 + behavior/quality/diagnosis/decision | 仅 fact 10 类自动；specification/experience/user_preference/others 显式触发 |
| 短期完成度 | `completeness REAL 0–1` | 新增 `completeness_state`：`completed/partial/failed/unknown`；数值保留为派生展示 |
| 长期时效 | `timeliness_time` 文本 + 固定 180 天判断 | `timeliness` 档位 + `timeliness_time` 到期时间；到期不删除，只提醒核实 |
| 默认时效 | 无 | `CAN_FORGET` → 默认 7 天；内容变更重新起算 |
| 内容变更 | 保留旧时间 | 重新计算到期时间 |

## 2. auto_extract

Qoder 实测策略：

| group | 唯一类目 | auto_extract |
|---|---:|---:|
| fact | 10 | 10 |
| specification | 9 | 0 |
| experience_lessons | 5 | 0 |
| user_preference | 3 | 0 |
| task_summary | 1 | 1（短期链路） |
| others | 1 | 0 |

YOUJI v2：

- `fact` 10 类全部自动（含 `goal`、`relationship`）；
- `behavior/quality/diagnosis/decision` 等规范/经验类改为显式触发；
- `task_summary` 仍只走短期记忆，不参与长期自动提升；
- 新库 seed 与已有库 v2 迁移都会更新 `memory_category_profile`，避免只改新库。

行为：`reflect` 对非 fact 类目返回 skipped，不写长期；显式 `remember`（用户确认）仍可写任意类目。

## 3. completeness_state

枚举与 Qoder 对齐：

| 状态 | 含义 |
|---|---|
| completed | 任务完成 |
| partial | 部分完成/中断 |
| failed | 失败 |
| unknown | 未判定（legacy/缺省） |

写入规则：

- `ReflectSummaryInput.completenessState` 显式优先；
- 否则由数值派生：`>=0.99 → completed`、`>0 → partial`、否则 `unknown`；
- Worker 反思按 run 状态映射：succeeded→completed、failed→failed、cancelled/其它→partial；
- Legacy 迁移的 task_summary 显式写 `unknown`，不伪造完成度。

API/UI：

- 短期记忆视图新增 `completeness_state`；数值 `completeness` 保留；
- Drawer 最近任务记忆显示“已完成/部分完成/失败/未判定”。

## 4. timeliness（到期语义）

`timeliness_time` 从“信息有效时间”改为 **到期时间**：

| timeliness | TTL |
|---|---:|
| SHORT | 1 天 |
| MEDIUM | 7 天 |
| LONG | 30 天 |
| CAN_FORGET | 默认 7 天 |
| FOREVER | 不过期（时间为 NULL） |

规则：

- 写入只给档位：`now + TTL`；
- 写入显式给 `timeliness_time`：按到期时间使用（兼容 Qoder 的 Unix 秒/ISO 文本）；
- 都不给：`CAN_FORGET` + 7 天；
- 内容修订/确认：按当前档位重新起算；
- 到期不删除，也不降低质量分；召回时 `needs_verification=true`；
- `FOREVER` 永不过期。

API/UI：

- 长期记忆视图新增 `timeliness`；`timeliness_time` 为到期时间；
- 创建/编辑支持 `timeliness`（默认 7 天/1 天/7 天/30 天/永久）；
- 卡片对非默认档位显示“时效 SHORT/MEDIUM/LONG/FOREVER”，过期显示“需核实”。

## 5. 迁移

打开 memory.db 时自动执行，幂等：

1. `memory_schema_migrations` 增加 version=2；
2. `short_term_memory` 补 `completeness_state`；旧行按数值回填（>=0.99 completed、>0 partial、其余 unknown）；
3. `long_term_memory` 补 `timeliness`，旧行默认 `CAN_FORGET`；
4. `memory_category_profile` 统一切换为 fact-only 自动抽取；
5. 不删除任何旧列；`completeness` 数值与旧 `timeliness_time` 保留。

旧业务数据迁移（`memory-migrate`）：

| 旧数据 | v2 去向 |
|---|---|
| task_summary | short-term，`completeness_state=unknown`，数值 0.5 仅展示 |
| fact 等长期 | `timeliness=CAN_FORGET`，`timeliness_time` 取 current revision 的 valid_from（作为到期时间，旧记忆可能立即“需核实”） |
| 无 revision 历史 | 不存在 |

注意：

- 升级后历史记忆可能因为到期时间在过去而显示“需核实”，这是预期语义，不是数据损坏；
- 需要保留旧语义时，使用迁移前备份回滚；v2 是加列迁移，回滚前建议先备份；
- 新写入默认 7 天后提醒核实；如不希望过期，选择“永久”。

## 6. 测试

| 用例 | 位置 |
|---|---|
| 自动抽取仅 fact 10 类 | `memory-core/test/core.test.ts` |
| reflect 跳过 decision/behavior、提升 goal | 同上 |
| completeness_state 派生与 legacy unknown | core / migrate / worker 测试 |
| timeliness SHORT/FOREVER/显式过期 | `core.test.ts` |
| 内容修订重算到期 | `core.test.ts` |
| v1→v2 加列、数值回填、profile 策略更新 | `core.test.ts` |
| 迁移 task_summary unknown、长期 CAN_FORGET | `migrate.test.ts` |
| REST timeliness 透传 | `server/test/memory-core-api.test.ts` |
| Worker succeeded→completed | `worker/test/memory-jobs.test.ts` |

## 7. 回归基线

- 后端：178 文件 / 1562 用例（以最后一次全量运行结果为准）
- A 套件：14/14
- webui：`tsc --noEmit` + `vite build` 通过
