import type { SqliteLike } from './db'
import { deleteLongTermIndex, insertLongTermIndex } from './long-term-index'
import { searchLongTermFts, type LongTermHit, type LongTermQuery } from './long-term'
import type { MemoryContext, MemoryStats } from './types'
import {
  removeVector,
  searchVectors,
  upsertLongTermVector,
  vectorCoverage,
  type VectorHit,
} from './vector'

/** 存储抽象：SQLite 实现之外，P2 可接 sqlite-vec / pgvector / Postgres FTS。 */

export interface FtsStore {
  index(input: {
    id: string
    title: string
    content: string
    keywords: string[]
    usageScenario: string[]
  }): void
  remove(memoryId: string): void
  search(scopeIds: string[], query: string, limit?: number): LongTermHit[]
}

export interface VectorStore {
  upsert(input: {
    memoryId: string
    scopeId: string
    embedding: number[]
    model?: string | null
  }): void
  remove(memoryId: string): void
  search(scopeIds: string[], embedding: number[], limit?: number): VectorHit[]
  coverage(): { total: number; dimensions: Record<string, number> }
}

export interface MemoryStore {
  get(memoryId: string): unknown
  list(options: LongTermQuery): unknown[]
  stats(): MemoryStats
}

export function createSqliteFtsStore(sqlite: SqliteLike, ctx: MemoryContext): FtsStore {
  return {
    index: (input) => insertLongTermIndex(sqlite, input),
    remove: (memoryId) => deleteLongTermIndex(sqlite, memoryId),
    search: (scopeIds, query, limit) => searchLongTermFts(sqlite, ctx, scopeIds, query, limit),
  }
}

export function createSqliteVectorStore(sqlite: SqliteLike, ctx: MemoryContext): VectorStore {
  return {
    upsert: (input) =>
      upsertLongTermVector(sqlite, ctx, {
        memoryId: input.memoryId,
        scopeId: input.scopeId,
        embedding: input.embedding,
        model: input.model ?? null,
      }),
    remove: (memoryId) => removeVector(sqlite, memoryId),
    search: (scopeIds, embedding, limit) =>
      searchVectors(sqlite, 'long_term_memory_vec', ctx, scopeIds, embedding, limit),
    coverage: () => vectorCoverage(sqlite, ctx, 'long_term_memory_vec'),
  }
}
