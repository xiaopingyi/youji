import type { SqliteLike } from './db'
import { cosine, nowIso, parseEmbedding } from './ids'
import type { MemoryContext } from './types'

export type VectorTable = 'long_term_memory_vec' | 'short_term_memory_vec'

export interface VectorRow {
  memoryId: string
  scopeId: string
  embedding: number[]
  model: string | null
  dim: number
}

export interface VectorHit {
  memoryId: string
  scopeId: string
  score: number
}

export function upsertLongTermVector(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  input: {
    memoryId: string
    scopeId: string
    embedding: number[]
    model?: string | null
    embeddingType?: string
    now?: string
  },
): void {
  if (input.embedding.length === 0) return
  sqlite
    .prepare(
      `INSERT INTO long_term_memory_vec
        (memory_id, embedding_type, tenant_id, agent_id, scope_id, embedding,
         embedding_model, dim, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (memory_id, embedding_type) DO UPDATE SET
         embedding = excluded.embedding,
         embedding_model = excluded.embedding_model,
         dim = excluded.dim,
         updated_at = excluded.updated_at`,
    )
    .run(
      input.memoryId,
      input.embeddingType ?? 'content',
      ctx.tenantId,
      ctx.agentId,
      input.scopeId,
      JSON.stringify(input.embedding),
      input.model ?? null,
      input.embedding.length,
      input.now ?? nowIso(),
    )
}

export function upsertShortTermVector(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  input: {
    memoryId: string
    scopeId: string
    embedding: number[]
    model?: string | null
    now?: string
  },
): void {
  if (input.embedding.length === 0) return
  sqlite
    .prepare(
      `INSERT INTO short_term_memory_vec
        (memory_id, tenant_id, agent_id, scope_id, embedding, embedding_model, dim, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (memory_id) DO UPDATE SET
         embedding = excluded.embedding,
         embedding_model = excluded.embedding_model,
         dim = excluded.dim,
         updated_at = excluded.updated_at`,
    )
    .run(
      input.memoryId,
      ctx.tenantId,
      ctx.agentId,
      input.scopeId,
      JSON.stringify(input.embedding),
      input.model ?? null,
      input.embedding.length,
      input.now ?? nowIso(),
    )
}

export function removeVector(sqlite: SqliteLike, memoryId: string): void {
  sqlite.prepare('DELETE FROM long_term_memory_vec WHERE memory_id = ?').run(memoryId)
  sqlite.prepare('DELETE FROM short_term_memory_vec WHERE memory_id = ?').run(memoryId)
}

function queryVectors(
  sqlite: SqliteLike,
  table: VectorTable,
  ctx: MemoryContext,
  scopeIds: string[],
): VectorRow[] {
  if (scopeIds.length === 0) return []
  const placeholders = scopeIds.map(() => '?').join(',')
  const rows = sqlite
    .prepare(
      `SELECT * FROM ${table}
       WHERE tenant_id = ? AND agent_id = ? AND scope_id IN (${placeholders})`,
    )
    .all(ctx.tenantId, ctx.agentId, ...scopeIds) as Array<Record<string, unknown>>
  return rows
    .map((row) => {
      const embedding = parseEmbedding(row.embedding)
      if (!embedding) return null
      return {
        memoryId: String(row.memory_id),
        scopeId: String(row.scope_id),
        embedding,
        model: row.embedding_model == null ? null : String(row.embedding_model),
        dim: Number(row.dim ?? embedding.length),
      }
    })
    .filter((row): row is VectorRow => row !== null)
}

/** JS cosine 向量检索（P0/P1）；P2 可替换为 sqlite-vec/pgvector。 */
export function searchVectors(
  sqlite: SqliteLike,
  table: VectorTable,
  ctx: MemoryContext,
  scopeIds: string[],
  queryEmbedding: number[],
  limit = 50,
): VectorHit[] {
  if (queryEmbedding.length === 0) return []
  const hits = queryVectors(sqlite, table, ctx, scopeIds).map((row) => ({
    memoryId: row.memoryId,
    scopeId: row.scopeId,
    score: cosine(queryEmbedding, row.embedding),
  }))
  return hits
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, limit))
}

export function vectorCoverage(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  table: VectorTable,
): { total: number; dimensions: Record<string, number> } {
  const rows = sqlite
    .prepare(
      `SELECT dim, count(*) AS n FROM ${table} WHERE tenant_id = ? AND agent_id = ?
       GROUP BY dim`,
    )
    .all(ctx.tenantId, ctx.agentId) as Array<{ dim: number; n: number }>
  const dimensions: Record<string, number> = {}
  let total = 0
  for (const row of rows) {
    dimensions[String(row.dim)] = Number(row.n)
    total += Number(row.n)
  }
  return { total, dimensions }
}
