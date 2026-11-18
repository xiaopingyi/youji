import type { SqliteLike } from './db'
import { clamp, newId, normalizeText, nowIso } from './ids'
import {
  addRevisionEvidence,
  buildView,
  forgetMemory,
  getLongTermMemory,
  listLongTermMemories,
} from './long-term'
import { requeueTask } from './jobs'
import { logOperation } from './oplog'
import { enqueueReview } from './review'
import { assertScopeAccess } from './scopes'
import type { MemoryContext, MemoryStats } from './types'

export interface EvaluationInput {
  memoryId: string
  agentTraceId?: string | null
  relevance?: number | null
  adherence?: number | null
  quality?: number | null
  reason?: string | null
}

export function evaluateMemory(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  input: EvaluationInput,
): { id: string; qualityScore: number } {
  const view = getLongTermMemory(sqlite, ctx, input.memoryId)
  if (!view) throw new Error('记忆不存在')
  const provided = [input.relevance, input.adherence, input.quality].filter(
    (value): value is number => typeof value === 'number' && Number.isFinite(value),
  )
  if (provided.length === 0) throw new Error('评估至少需要一个分数')
  const average = provided.reduce((sum, value) => sum + value, 0) / provided.length
  const qualityScore = Math.round(
    clamp(view.qualityScore * 0.7 + clamp(average, 0, 5) * 0.3, 1, 5) * 100,
  ) / 100
  const now = nowIso()
  const id = newId()
  const transaction = sqlite.transaction(() => {
    sqlite
      .prepare(
        `INSERT INTO memory_evaluation
          (id, tenant_id, memory_id, agent_trace_id, relevance, adherence, quality, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        ctx.tenantId,
        input.memoryId,
        input.agentTraceId ?? null,
        input.relevance ?? null,
        input.adherence ?? null,
        input.quality ?? null,
        input.reason ?? null,
        now,
      )
    sqlite
      .prepare('UPDATE long_term_memory SET quality_score = ?, updated_at = ? WHERE id = ?')
      .run(qualityScore, now, input.memoryId)
    logOperation(sqlite, ctx, {
      scopeId: view.scopeId,
      memoryId: input.memoryId,
      opType: 'evaluate',
      opSource: 'reflect',
      before: { qualityScore: view.qualityScore },
      after: { qualityScore },
      detail: { evaluationId: id, average },
      now,
    })
    if (average < 2) {
      enqueueReview(sqlite, ctx, {
        scopeId: view.scopeId,
        kind: 'low_quality',
        payload: { memoryId: input.memoryId, average, evaluationId: id },
      })
    }
  })
  transaction()
  return { id, qualityScore }
}

export function listEvaluations(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  options: { memoryId?: string | null; limit?: number } = {},
): Array<Record<string, unknown>> {
  const conditions = ['tenant_id = ?']
  const params: unknown[] = [ctx.tenantId]
  if (options.memoryId) {
    conditions.push('memory_id = ?')
    params.push(options.memoryId)
  }
  return sqlite
    .prepare(
      `SELECT * FROM memory_evaluation WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC LIMIT ?`,
    )
    .all(...params, Math.max(1, Math.min(Number(options.limit ?? 100), 500))) as Array<
    Record<string, unknown>
  >
}

/** 同 scope 同标题：内容一致自动合并且留 operation_log；不一致进人工队列。 */
export function dedupeScope(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  scopeId: string,
): { groups: number; merged: number; queued: number } {
  assertScopeAccess(sqlite, ctx, scopeId, 'write')
  const views = listLongTermMemories(sqlite, ctx, {
    scopeIds: [scopeId],
    status: 'active',
    limit: 500,
  })
  const groups = new Map<string, typeof views>()
  for (const view of views) {
    const key = normalizeText(view.title) || view.identityKey || view.id
    const bucket = groups.get(key) ?? []
    bucket.push(view)
    groups.set(key, bucket)
  }
  let merged = 0
  let queued = 0
  for (const bucket of groups.values()) {
    if (bucket.length < 2) continue
    const hashes = new Set(bucket.map((item) => item.revisions[0]?.contentHash ?? item.content))
    if (hashes.size === 1) {
      const keeper = [...bucket].sort((a, b) => b.qualityScore - a.qualityScore)[0]
      if (!keeper) continue
      const evidence = bucket.flatMap((item) => item.evidence)
      addRevisionEvidence(sqlite, ctx, keeper.id, evidence)
      for (const item of bucket) {
        if (item.id === keeper.id) continue
        forgetMemory(sqlite, ctx, item.id, 'duplicate')
        merged += 1
      }
      continue
    }
    queued += 1
    enqueueReview(sqlite, ctx, {
      scopeId,
      kind: 'duplicate',
      payload: {
        title: bucket[0]?.title ?? '',
        memoryIds: bucket.map((item) => item.id),
        contents: bucket.map((item) => (item.content ?? '').slice(0, 500)),
      },
    })
  }
  return { groups: groups.size, merged, queued }
}

export function staleMemories(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  limit = 50,
): ReturnType<typeof listLongTermMemories> {
  const views = listLongTermMemories(sqlite, ctx, { status: 'active', limit: 500 })
  return views.filter((view) => view.needsVerification).slice(0, limit)
}

export function queueStaleReviews(sqlite: SqliteLike, ctx: MemoryContext): number {
  let queued = 0
  for (const view of staleMemories(sqlite, ctx)) {
    enqueueReview(sqlite, ctx, {
      scopeId: view.scopeId,
      kind: 'stale',
      payload: { memoryId: view.id, title: view.title, timelinessTime: view.timelinessTime },
    })
    queued += 1
  }
  return queued
}

function countRows(sqlite: SqliteLike, sql: string, ...params: unknown[]): number {
  const row = sqlite.prepare(sql).get(...params) as { n?: number } | undefined
  return Number(row?.n ?? 0)
}

export interface CoverageReport {
  longTerm: { total: number; fts: number; vectors: number; pendingEmbeddings: number }
  shortTerm: { total: number; fts: number; vectors: number }
  dimensions: Record<string, number>
  models: Record<string, number>
}

export function coverageReport(sqlite: SqliteLike, ctx: MemoryContext): CoverageReport {
  const longTotal = countRows(
    sqlite,
    "SELECT count(*) AS n FROM long_term_memory WHERE tenant_id = ? AND agent_id = ? AND status = 'active'",
    ctx.tenantId,
    ctx.agentId,
  )
  const longFts = countRows(
    sqlite,
    'SELECT count(*) AS n FROM long_term_memory_fts f JOIN long_term_memory m ON m.id = f.memory_id WHERE m.tenant_id = ? AND m.agent_id = ? AND m.status = ?',
    ctx.tenantId,
    ctx.agentId,
    'active',
  )
  const longVectors = countRows(
    sqlite,
    'SELECT count(*) AS n FROM long_term_memory_vec WHERE tenant_id = ? AND agent_id = ?',
    ctx.tenantId,
    ctx.agentId,
  )
  const pending = countRows(
    sqlite,
    `SELECT count(*) AS n FROM long_term_memory_revision r
     JOIN long_term_memory m ON m.id = r.memory_id
     WHERE r.tenant_id = ? AND m.agent_id = ? AND r.embedding_status IN ('pending','failed','incompatible')`,
    ctx.tenantId,
    ctx.agentId,
  )
  const shortTotal = countRows(
    sqlite,
    "SELECT count(*) AS n FROM short_term_memory WHERE tenant_id = ? AND agent_id = ? AND status = 'active'",
    ctx.tenantId,
    ctx.agentId,
  )
  const shortFts = countRows(
    sqlite,
    'SELECT count(*) AS n FROM short_term_memory_fts f JOIN short_term_memory m ON m.id = f.memory_id WHERE m.tenant_id = ? AND m.agent_id = ?',
    ctx.tenantId,
    ctx.agentId,
  )
  const shortVectors = countRows(
    sqlite,
    'SELECT count(*) AS n FROM short_term_memory_vec WHERE tenant_id = ? AND agent_id = ?',
    ctx.tenantId,
    ctx.agentId,
  )
  const dimensions: Record<string, number> = {}
  const dimRows = sqlite
    .prepare(
      `SELECT dim, count(*) AS n FROM (
         SELECT dim FROM long_term_memory_vec WHERE tenant_id = ? AND agent_id = ?
         UNION ALL
         SELECT dim FROM short_term_memory_vec WHERE tenant_id = ? AND agent_id = ?
       ) GROUP BY dim`,
    )
    .all(ctx.tenantId, ctx.agentId, ctx.tenantId, ctx.agentId) as Array<{ dim: number; n: number }>
  for (const row of dimRows) dimensions[String(row.dim)] = Number(row.n)
  const models: Record<string, number> = {}
  const modelRows = sqlite
    .prepare(
      `SELECT coalesce(embedding_model, 'unknown') AS model, count(*) AS n
       FROM long_term_memory_vec WHERE tenant_id = ? AND agent_id = ?
       GROUP BY embedding_model`,
    )
    .all(ctx.tenantId, ctx.agentId) as Array<{ model: string; n: number }>
  for (const row of modelRows) models[row.model] = Number(row.n)
  return {
    longTerm: { total: longTotal, fts: longFts, vectors: longVectors, pendingEmbeddings: pending },
    shortTerm: { total: shortTotal, fts: shortFts, vectors: shortVectors },
    dimensions,
    models,
  }
}

/** 幂等重建 FTS：可重复执行，不产生重复行。 */
export function rebuildIndexes(
  sqlite: SqliteLike,
  ctx: MemoryContext,
): { longTerm: number; shortTerm: number } {
  const longRows = sqlite
    .prepare(
      `SELECT m.id, m.title, m.keywords, m.usage_scenario, r.content
       FROM long_term_memory m
       JOIN long_term_memory_revision r ON r.id = m.current_revision_id
       WHERE m.tenant_id = ? AND m.agent_id = ? AND m.status = 'active'`,
    )
    .all(ctx.tenantId, ctx.agentId) as Array<Record<string, unknown>>
  const shortRows = sqlite
    .prepare(
      `SELECT id, title, keywords, digest, summary_json
       FROM short_term_memory WHERE tenant_id = ? AND agent_id = ? AND status = 'active'`,
    )
    .all(ctx.tenantId, ctx.agentId) as Array<Record<string, unknown>>
  const transaction = sqlite.transaction(() => {
    for (const row of longRows) {
      sqlite.prepare('DELETE FROM long_term_memory_fts WHERE memory_id = ?').run(String(row.id))
      sqlite
        .prepare(
          `INSERT INTO long_term_memory_fts (memory_id, title, content, keywords, usage_scenario)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          String(row.id),
          String(row.title ?? ''),
          String(row.content ?? ''),
          String(row.keywords ?? ''),
          String(row.usage_scenario ?? ''),
        )
    }
    for (const row of shortRows) {
      let summary = ''
      try {
        const parsed = JSON.parse(String(row.summary_json ?? '{}')) as Record<string, unknown>
        summary = Object.values(parsed)
          .filter((value) => typeof value === 'string')
          .join('\n')
      } catch {
        summary = ''
      }
      sqlite.prepare('DELETE FROM short_term_memory_fts WHERE memory_id = ?').run(String(row.id))
      sqlite
        .prepare(
          `INSERT INTO short_term_memory_fts (memory_id, title, keywords, digest, summary)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          String(row.id),
          String(row.title ?? ''),
          String(row.keywords ?? ''),
          String(row.digest ?? ''),
          summary,
        )
    }
  })
  transaction()
  return { longTerm: longRows.length, shortTerm: shortRows.length }
}

export function memoryStats(sqlite: SqliteLike, ctx: MemoryContext): MemoryStats {
  const coverage = coverageReport(sqlite, ctx)
  const statusRows = sqlite
    .prepare(
      'SELECT status, count(*) AS n FROM long_term_memory WHERE tenant_id = ? AND agent_id = ? GROUP BY status',
    )
    .all(ctx.tenantId, ctx.agentId) as Array<{ status: string; n: number }>
  const status: Record<string, number> = {}
  for (const row of statusRows) status[row.status] = Number(row.n)
  return {
    scopes: countRows(
      sqlite,
      'SELECT count(*) AS n FROM memory_scope WHERE tenant_id = ? AND agent_id = ?',
      ctx.tenantId,
      ctx.agentId,
    ),
    shortTerm: coverage.shortTerm.total,
    longTermActive: status.active ?? 0,
    longTermConflict: status.conflict ?? 0,
    longTermForgotten: status.forgotten ?? 0,
    revisions: countRows(
      sqlite,
      'SELECT count(*) AS n FROM long_term_memory_revision WHERE tenant_id = ?',
      ctx.tenantId,
    ),
    longTermFtsRows: coverage.longTerm.fts,
    shortTermFtsRows: coverage.shortTerm.fts,
    longTermVectors: coverage.longTerm.vectors,
    shortTermVectors: coverage.shortTerm.vectors,
    pendingVectors: coverage.longTerm.pendingEmbeddings,
    operationLogs: countRows(
      sqlite,
      'SELECT count(*) AS n FROM memory_operation_log WHERE tenant_id = ? AND agent_id = ?',
      ctx.tenantId,
      ctx.agentId,
    ),
    evaluations: countRows(
      sqlite,
      'SELECT count(*) AS n FROM memory_evaluation WHERE tenant_id = ?',
      ctx.tenantId,
    ),
    openReviews: countRows(
      sqlite,
      "SELECT count(*) AS n FROM memory_review_queue WHERE tenant_id = ? AND agent_id = ? AND status = 'open'",
      ctx.tenantId,
      ctx.agentId,
    ),
    pendingOutbox: countRows(
      sqlite,
      "SELECT count(*) AS n FROM memory_outbox WHERE state IN ('pending','processing')",
    ),
  }
}

/** 召回命中后写 trace + 可选评估的辅助：仅构建 view，不改变数据。 */
export function viewOf(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  memoryId: string,
  now?: string,
) {
  const view = getLongTermMemory(sqlite, ctx, memoryId)
  if (!view) return null
  return buildView(sqlite, ctx, view, now)
}


/** 缺失/不兼容向量的回填队列：按 scope 生成 organize 任务，可重试、可公平调度。 */
export function queueMissingEmbeddings(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  limit = 100,
): number {
  const rows = sqlite
    .prepare(
      `SELECT m.id, m.scope_id
       FROM long_term_memory m
       LEFT JOIN long_term_memory_vec v ON v.memory_id = m.id
       WHERE m.tenant_id = ? AND m.agent_id = ? AND m.status = 'active' AND v.memory_id IS NULL
       ORDER BY m.updated_at ASC LIMIT ?`,
    )
    .all(ctx.tenantId, ctx.agentId, Math.max(1, limit)) as Array<{
    id: string
    scope_id: string
  }>
  for (const row of rows) {
    requeueTask(sqlite, ctx, {
      taskType: 'organize',
      taskId: `reembed:${row.id}`,
      scopeId: row.scope_id,
    })
  }
  return rows.length
}
