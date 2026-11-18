# Memory Core API / RPC / UI 兼容报告

> 状态：迁移期双读/双写已实现；旧接口不 404、不崩，新字段可读写。
> 配套：`docs/memory-core-implementation-status.md`、`docs/memory-core-runbook.md`

## 1. 旧接口兼容

以下路径保持原语义，返回旧字段，并附加新内核字段：

| 路径 | 变更 |
|---|---|
| `GET /api/workspaces/:id/memories` | 附加 `quality_score`、`source_level`、`timeliness`、`timeliness_time`（到期）、`retention_score`、`needs_verification`、`category`、`memory_core_id` |
| `GET /api/workspaces/:id/memories/search` | 同上 |
| `POST /api/workspaces/:id/memories` | 先写旧表，再双写 memory.db（`legacy_id` 关联） |
| `PUT /api/workspaces/:id/memories/:memoryId` | 旧表新版本 + 新内核 revision |
| `POST .../confirm` | 旧表恢复 active + 新内核确认 |
| `POST .../forget` | 旧表 forgotten + 新内核遗忘/FTS/向量清理 |
| `GET /api/workspaces/:id/memory-status` | 不变 |

RPC：

- `workspaces.memories.list` 增加可选 `store: 'short_term' | 'long_term'` 分支；不传时行为不变。
- `workspaces.memories.create/confirm/forget` 与 REST 一样双写新内核。
- `input.additionalProperties = true`，新增字段不破坏旧客户端。

## 2. 新增 REST

| 路径 | 用途 |
|---|---|
| `GET /memories/long-term` | 状态/类目/kind/query/sort/分页 |
| `GET /memories/short-term`、`GET .../:shortTermId` | 短期任务记忆列表/详情；含 `completeness_state` 枚举与派生 `completeness` |
| `POST .../short-term/:id/forget` | 遗忘短期记忆 |
| `GET /memories/operations` | 操作审计（已脱敏） |
| `GET /memories/evaluations` | 召回评估 |
| `POST /memories/:id/evaluate` | 写入 relevance/adherence/quality |
| `GET /memories/mirror` | 镜像状态与文件列表 |
| `POST /memories/mirror/sync` | 先导入 md，再导出 DB |
| `POST /memories/mirror/import` | `dry_run` / `allow_create` |
| `POST /memories/:id/mirror/resolve` | `choose=db|md` |
| `GET /memories/reviews`、`POST .../:id/resolve` | 人工队列 |
| `GET /memories/stats` | 内核统计 + 覆盖率 + 配额 |
| `GET /memories/:memoryId/core` | 旧 ID 可解析 |
| `GET /api/memory/tenant/export` | 租户导出（含校验和） |
| `GET /api/memory/tenant/audit` | 租户级审计 |
| `POST /api/memory/tenant/delete` | admin + 确认 tenant，级联删除 |
| `GET/POST /api/memory/tenant/quota` | 配额读取/admin 写入 |
| `POST /api/memory/maintenance/orphans` | 孤儿清理 |

## 3. 错误码

| 场景 | HTTP |
|---|---|
| 参数缺失/非法、租户确认不匹配 | 422 |
| 无 scope 权限、跨租户、非 admin 删除/改配额 | 403 |
| 记忆/短期/待处理项不存在 | 404 |
| memory.db 未配置（旧接口仍可用） | 503 |

## 4. UI

- 记忆面板新增：内核统计行、最近任务记忆、质量/来源/需核实标签。
- 编辑保存后生成新版本，并验证 memory.db 同步（A20）。
- 镜像待处理弹窗：查看双方修改，选择以数据库/文件为准（A21）。
- 知识库/文档与记忆仍为独立 Tab 与独立召回通道。

## 5. 验证

- REST：`packages/server/test/memory-core-api.test.ts`（双写、兼容字段、租户导出/删除/审计/配额、503）。
- RPC：现有 RPC parity/availability 套件全绿；`store` 为附加分支。
- 浏览器：A19 召回、A20 编辑/字段、A21 镜像冲突；A 套件 14/14。
- 未在旧客户端实测的项：新增 REST 未同步到 Python 生成的 RPC manifest（仅附加 `store` 分支），桌面端打包未跑。
