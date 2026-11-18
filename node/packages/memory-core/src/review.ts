import type { SqliteLike } from './db'
import { newId, nowIso } from './ids'
import type { MemoryContext, ReviewKind, ReviewQueueItem } from './types'

export interface EnqueueReviewInput {
  scopeId?: string | null
  kind: ReviewKind
  payload: Record<string, unknown>
}

function toReview(row: Record<string, unknown>): ReviewQueueItem {
  const parse = (value: unknown): Record<string, unknown> | null => {
    if (typeof value !== 'string' || !value) return null
    try {
      const parsed = JSON.parse(value) as unknown
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null
    } catch {
      return null
    }
  }
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    agentId: String(row.agent_id),
    scopeId: row.scope_id == null ? null : String(row.scope_id),
    kind: String(row.kind) as ReviewKind,
    payload: parse(row.payload_json) ?? {},
    status: String(row.status) as ReviewQueueItem['status'],
    resolution: parse(row.resolution_json),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

/** 人工处理队列：相同 kind + payload 的未结项幂等，避免反复入队。 */
export function enqueueReview(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  input: EnqueueReviewInput,
): string {
  const payloadJson = JSON.stringify(input.payload)
  const existing = sqlite
    .prepare(
      `SELECT id FROM memory_review_queue
       WHERE tenant_id = ? AND agent_id = ? AND kind = ? AND status = 'open' AND payload_json = ?`,
    )
    .get(ctx.tenantId, ctx.agentId, input.kind, payloadJson) as { id?: string } | undefined
  if (existing?.id) return String(existing.id)
  const id = newId()
  const now = nowIso()
  sqlite
    .prepare(
      `INSERT INTO memory_review_queue
        (id, tenant_id, agent_id, scope_id, kind, payload_json, status, resolution_json,
         created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'open', NULL, ?, ?)`,
    )
    .run(id, ctx.tenantId, ctx.agentId, input.scopeId ?? null, input.kind, payloadJson, now, now)
  return id
}

export function listReviewQueue(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  options: { status?: ReviewQueueItem['status'] | 'all'; kind?: ReviewKind; limit?: number } = {},
): ReviewQueueItem[] {
  const status = options.status ?? 'open'
  const conditions = ['tenant_id = ?', 'agent_id = ?']
  const params: unknown[] = [ctx.tenantId, ctx.agentId]
  if (status !== 'all') {
    conditions.push('status = ?')
    params.push(status)
  }
  if (options.kind) {
    conditions.push('kind = ?')
    params.push(options.kind)
  }
  const limit = Math.max(1, Math.min(Number(options.limit ?? 100), 500))
  const rows = sqlite
    .prepare(
      `SELECT * FROM memory_review_queue WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC LIMIT ?`,
    )
    .all(...params, limit) as Array<Record<string, unknown>>
  return rows.map(toReview)
}

export function resolveReview(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  id: string,
  resolution: Record<string, unknown>,
  status: 'resolved' | 'ignored' = 'resolved',
): ReviewQueueItem | null {
  const row = sqlite
    .prepare('SELECT * FROM memory_review_queue WHERE id = ? AND tenant_id = ? AND agent_id = ?')
    .get(id, ctx.tenantId, ctx.agentId) as Record<string, unknown> | undefined
  if (!row) return null
  sqlite
    .prepare(
      'UPDATE memory_review_queue SET status = ?, resolution_json = ?, updated_at = ? WHERE id = ?',
    )
    .run(status, JSON.stringify(resolution), nowIso(), id)
  const updated = sqlite
    .prepare('SELECT * FROM memory_review_queue WHERE id = ?')
    .get(id) as Record<string, unknown>
  return toReview(updated)
}

export function countOpenReviews(sqlite: SqliteLike, ctx: MemoryContext): number {
  const row = sqlite
    .prepare(
      "SELECT count(*) AS n FROM memory_review_queue WHERE tenant_id = ? AND agent_id = ? AND status = 'open'",
    )
    .get(ctx.tenantId, ctx.agentId) as { n?: number } | undefined
  return Number(row?.n ?? 0)
}
