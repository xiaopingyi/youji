import type { SqliteLike } from './db'
import {
  estimateTokens,
  newId,
  nowIso,
  sha256,
  truncateToTokens,
} from './ids'
import { buildView, getMemoryRecord, searchLongTermFts, searchLongTermVectors } from './long-term'
import { logOperation } from './oplog'
import { accessibleScopes } from './scopes'
import { getShortTermRecord, searchShortTermFts } from './short-term'
import type {
  MemoryContext,
  RetrievalHit,
  RetrieveInput,
  RetrieveResult,
  SourceLevel,
} from './types'
import { searchVectors } from './vector'

export interface RetrievalCacheEntry {
  at: number
  result: RetrieveResult
}

export interface RetrieveOptions {
  cache?: Map<string, RetrievalCacheEntry>
  cacheTtlMs?: number
  now?: string
}

const RRF_K = 60
const DEFAULT_LIMIT = 5
const DEFAULT_TOKEN_BUDGET = 1200

function citationOf(kind: 'short_term' | 'long_term', id: string): string {
  return `memory://${kind}/${id}`
}

function snippetOf(text: string, limit: number): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, limit)
}

function cacheKey(
  ctx: MemoryContext,
  scopeIds: string[],
  query: string,
  embedding: number[] | null | undefined,
): string {
  const vectorPart = embedding && embedding.length > 0 ? sha256(embedding.slice(0, 8).join(',')) : 'none'
  return sha256(
    [ctx.tenantId, ctx.agentId, ctx.userId, [...scopeIds].sort().join(','), query, vectorPart].join(
      '|',
    ),
  )
}

/**
 * 混合召回：长期/短期各走 FTS trigram + 向量，RRF 融合后按 token 预算截断。
 * 返回结果即召回结果（可直接拼进 system 附件），同时写 retrieve 日志与 trace。
 */
export function retrieve(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  input: RetrieveInput,
  options: RetrieveOptions = {},
): RetrieveResult {
  const query = String(input.query ?? '').trim()
  const now = options.now ?? nowIso()
  if (!query) return { hits: [], traceId: '', estimatedTokens: 0 }
  const scopes = accessibleScopes(sqlite, ctx, input.scopeIds ?? [])
  if (scopes.length === 0) return { hits: [], traceId: '', estimatedTokens: 0 }
  const scopeIds = scopes.map((scope) => scope.id)
  const limit = Math.max(1, Math.min(Number(input.limit ?? DEFAULT_LIMIT), 20))
  const tokenBudget = Math.max(80, Number(input.tokenBudget ?? DEFAULT_TOKEN_BUDGET))
  const includeShort = input.includeShortTerm !== false
  const includeLong = input.includeLongTerm !== false

  const key = cacheKey(ctx, scopeIds, query, input.embedding)
  const ttl = options.cacheTtlMs ?? 45_000
  const cached = options.cache?.get(key)
  if (cached && Date.now() - cached.at <= ttl) {
    return cached.result
  }

  const traceId = newId()
  sqlite
    .prepare(
      `INSERT INTO agent_trace
        (id, tenant_id, agent_id, type, chat_session_ref, scope_id, triggered_at, created_at,
         completed_at, status, detail_json)
       VALUES (?, ?, ?, 'retrieve', NULL, NULL, ?, ?, NULL, 'running', NULL)`,
    )
    .run(traceId, ctx.tenantId, ctx.agentId, now, now)

  const fused = new Map<
    string,
    { kind: 'short_term' | 'long_term'; id: string; score: number; ftsScore: number; vectorScore: number }
  >()
  const fuse = (
    kind: 'short_term' | 'long_term',
    id: string,
    rank: number,
    ftsScore: number,
    vectorScore: number,
  ) => {
    const mapKey = `${kind}:${id}`
    const existing = fused.get(mapKey)
    const add = 1 / (RRF_K + rank + 1)
    if (existing) {
      existing.score += add
      existing.ftsScore = Math.max(existing.ftsScore, ftsScore)
      existing.vectorScore = Math.max(existing.vectorScore, vectorScore)
      return
    }
    fused.set(mapKey, { kind, id, score: add, ftsScore, vectorScore })
  }

  if (includeLong) {
    const fts = searchLongTermFts(sqlite, ctx, scopeIds, query, 40)
    fts.forEach((hit, rank) => fuse('long_term', hit.memory.id, rank, -hit.ftsScore, 0))
    if (input.embedding && input.embedding.length > 0) {
      const vectors = searchLongTermVectors(sqlite, ctx, scopeIds, input.embedding, 40)
      vectors.forEach((hit, rank) => fuse('long_term', hit.memoryId, rank, 0, hit.score))
    }
  }
  if (includeShort) {
    const fts = searchShortTermFts(sqlite, ctx, scopeIds, query, 40)
    fts.forEach((hit, rank) => fuse('short_term', hit.memory.id, rank, -hit.ftsScore, 0))
    // 短期记忆只索引标题向量。
    if (input.embedding && input.embedding.length > 0) {
      const vectors = searchVectors(
        sqlite,
        'short_term_memory_vec',
        ctx,
        scopeIds,
        input.embedding,
        40,
      )
      vectors.forEach((hit, rank) => fuse('short_term', hit.memoryId, rank, 0, hit.score))
    }
  }

  // 过期/需核实的长期记忆降权（0.5×），保证新鲜活跃记忆优先排在前面。
  for (const item of fused.values()) {
    if (item.kind !== 'long_term') continue
    const memory = getMemoryRecord(sqlite, ctx, item.id)
    if (!memory) continue
    const view = buildView(sqlite, ctx, memory, now)
    if (view.needsVerification) item.score *= 0.5
  }

  const ranked = [...fused.values()].sort((a, b) => b.score - a.score)
  const hits: RetrievalHit[] = []
  let usedTokens = 0
  for (const item of ranked) {
    if (hits.length >= limit) break
    if (item.kind === 'long_term') {
      const memory = getMemoryRecord(sqlite, ctx, item.id)
      if (!memory || (memory.status !== 'active' && memory.status !== 'conflict')) continue
      const view = buildView(sqlite, ctx, memory, now)
      // 冲突期间仍召回当前（旧）值，但提示需要核实。
      const verify = view.needsVerification || memory.status === 'conflict'
      const snippetLimit = 420
      const snippet = snippetOf(view.content ?? '', snippetLimit)
      const tokens = estimateTokens(view.title) + estimateTokens(snippet)
      if (hits.length > 0 && usedTokens + tokens > tokenBudget) {
        const remaining = tokenBudget - usedTokens - estimateTokens(view.title)
        if (remaining < 60) continue
        hits.push({
          id: memory.id,
          kind: 'long_term',
          scopeId: memory.scopeId,
          title: memory.title,
          snippet: truncateToTokens(snippet, remaining),
          score: item.score,
          ftsScore: item.ftsScore,
          vectorScore: item.vectorScore,
          category: memory.category,
          status: memory.status,
          sourceLevel: memory.sourceLevel,
          qualityScore: memory.qualityScore,
          updatedAt: memory.updatedAt,
          needsVerification: verify,
          citation: citationOf('long_term', memory.id),
        })
        usedTokens += tokens
        continue
      }
      hits.push({
        id: memory.id,
        kind: 'long_term',
        scopeId: memory.scopeId,
        title: memory.title,
        snippet,
        score: item.score,
        ftsScore: item.ftsScore,
        vectorScore: item.vectorScore,
        category: memory.category,
        status: memory.status,
        sourceLevel: memory.sourceLevel as SourceLevel,
        qualityScore: memory.qualityScore,
        updatedAt: memory.updatedAt,
        needsVerification: verify,
        citation: citationOf('long_term', memory.id),
      })
      usedTokens += tokens
      continue
    }
    const memory = getShortTermRecord(sqlite, ctx, item.id)
    if (!memory || memory.status !== 'active') continue
    const snippet = snippetOf(memory.digest || memory.summary.task || memory.title, 420)
    const tokens = estimateTokens(memory.title) + estimateTokens(snippet)
    if (hits.length > 0 && usedTokens + tokens > tokenBudget) continue
    hits.push({
      id: memory.id,
      kind: 'short_term',
      scopeId: memory.scopeId,
      title: memory.title,
      snippet,
      score: item.score,
      ftsScore: item.ftsScore,
      vectorScore: item.vectorScore,
      category: memory.category,
      status: memory.status,
      sourceLevel: null,
      qualityScore: null,
      updatedAt: memory.updatedAt,
      needsVerification: false,
      citation: citationOf('short_term', memory.id),
    })
    usedTokens += tokens
  }

  const longIds = hits.filter((hit) => hit.kind === 'long_term').map((hit) => hit.id)
  if (longIds.length > 0) {
    const statement = sqlite.prepare(
      'UPDATE long_term_memory SET last_used_at = ? WHERE id = ? AND tenant_id = ? AND agent_id = ?',
    )
    for (const id of longIds) statement.run(now, id, ctx.tenantId, ctx.agentId)
  }

  logOperation(sqlite, ctx, {
    scopeId: scopes.length === 1 ? scopes[0]?.id ?? null : null,
    opType: 'retrieve',
    opSource: 'runtime',
    detail: {
      query: query.slice(0, 500),
      hitIds: hits.map((hit) => hit.id),
      hitKinds: hits.map((hit) => hit.kind),
      scores: hits.map((hit) => Number(hit.score.toFixed(6))),
      scopeIds,
      tokenBudget,
    },
    crossRefs: hits.map((hit) => hit.citation),
    now,
  })
  const result: RetrieveResult = { hits, traceId, estimatedTokens: usedTokens }
  sqlite
    .prepare(
      `UPDATE agent_trace SET status = 'done', completed_at = ?, detail_json = ? WHERE id = ?`,
    )
    .run(
      now,
      JSON.stringify({
        query: query.slice(0, 500),
        hits: hits.length,
        estimatedTokens: usedTokens,
        scopes: scopeIds.length,
      }),
      traceId,
    )
  options.cache?.set(key, { at: Date.now(), result })
  return result
}
