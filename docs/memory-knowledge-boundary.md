# 记忆召回与知识库 / Repo Wiki 的边界（M8 决策）

> 状态：已决策（不合并数据库、不混用 FTS）
> 配套：`docs/memory-core-architecture.md`、`docs/memory-migration-plan.md`

## 1. 决策

**记忆召回不并入知识库 / Repo Wiki 的索引。** 两套系统保持独立存储与独立召回通道：

| 维度 | Memory Core | 知识库 / Repo Wiki |
|---|---|---|
| 数据来源 | 对话、任务执行、用户明确记忆 | 代码快照、模块文档、Wiki 页面 |
| 存储 | 独立 `memory.db` | 现有 knowledge / wiki 表与向量 |
| 索引 | `long_term_memory_fts`（trigram）、`short_term_memory_fts` | 现有 FTS / 向量通道 |
| 生命周期 | status/质量/时效/遗忘/抑制 | commit/snapshot 增量重建 |
| 引用格式 | `memory://long_term/<id>`、`memory://short_term/<id>` | `knowledge://<document>/<chunk>` |

原因：

1. 记忆带来源等级、质量分、时效与人工确认，直接混入代码知识会让“需核实”语义丢失；
2. Repo Wiki 按 commit 重建，记忆按运行反思增量写入，生命周期完全不同；
3. 迁移计划明确禁止“默认混入记忆 FTS”。

## 2. 现有实现

- 运行时召回先取 Memory Core；命中 0 时才回退旧记忆表。知识库仍由 `createKnowledgeService(...).search` 独立召回。
- 二者在同一个 system 附件中并列展示，但标签不同：
  - `[长期｜environment_config｜标题]`
  - `[短期｜任务摘要｜标题]`
  - `[文档｜标题]`
- `KnowledgePage` 中“项目记忆/全局记忆”与“知识文档”属于不同 Tab 与索引，不共享列表与编辑入口。

## 2.1 更新时机

- **ReAct 过程中**：Agent 在系统提示引导下，确认到稳定事实时调用 `remember_fact` 立即写入（legacy 表 + memory-core 双写）。内部低风险写入在 auto/full 模式免审批，always_ask 仍询问；无人值守/只读运行不提供该工具。
- **每个模型回合**：由模型自行判断是否调用 `remember_fact` 做轻量反思，不额外发起第二次模型调用。
- **任务结束**：Worker 的 memory job 对终态运行（含 budget_exceeded）做完整抽取、任务总结、冲突与来源处理。
- **知识页**：按服务器聚合展示最新事实；中途写入后，下次打开/刷新即可看到，不做页面级实时推送。

## 3. 将来若要融合（不默认执行）

新增 `KnowledgeSource` 接口，在召回层融合，而不是在存储层合并：

```ts
export interface KnowledgeSource {
  id: 'memory' | 'knowledge' | 'wiki'
  search(input: {
    ctx: MemoryContext
    query: string
    scopeIds: string[]
    embedding?: number[] | null
    limit: number
  }): Promise<KnowledgeHit[]>
}

export interface KnowledgeHit {
  source: KnowledgeSource['id']
  ref: string
  title: string
  snippet: string
  score: number
  metadata: {
    updatedAt?: string | null
    needsVerification?: boolean
    sourceLevel?: string | null
    commit?: string | null
  }
}
```

融合规则（若启用）：

- 每路先各自过滤权限/状态，再做 RRF；
- 引用格式保持可区分；
- 不把知识库内容写入 memory FTS，也不把记忆写入 wiki 索引；
- 评测时按来源分层统计 hit@k，避免知识库掩盖记忆退化。
