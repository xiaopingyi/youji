import type { SqliteLike } from './db'
import { validation } from './errors'
import {
  clamp,
  collapseText,
  encodeStringList,
  ftsMatchExpression,
  newId,
  normalizeText,
  nowIso,
  parseStringList,
  shortQueryTokens,
  trigramQueryTokens,
} from './ids'
import { logOperation } from './oplog'
import { assertMemoryQuota, assertScopeAccess } from './scopes'
import type {
  CompletenessState,
  MemoryContext,
  ReflectSummaryInput,
  ShortTermMemoryRow,
  ShortTermStatus,
  TranscriptRef,
} from './types'
import { removeVector, upsertShortTermVector } from './vector'

export const SUMMARY_SECTIONS = [
  'task',
  'background',
  'process',
  'result',
  'verification',
  'pitfalls',
  'next_steps',
  'notes',
] as const

export interface WriteTaskSummaryInput {
  scopeId: string
  sessionRef?: string | null
  runRef?: string | null
  summary: ReflectSummaryInput
  opSource?: string
}

export interface ShortTermQuery {
  scopeId?: string | null
  limit?: number
  offset?: number
  query?: string | null
  includeForgotten?: boolean
}

export interface ShortTermHit {
  memory: ShortTermMemoryRow
  ftsScore: number
}

function parseSummaryJson(value: unknown): Record<string, string> {
  if (typeof value !== 'string' || !value) return {}
  try {
    const parsed = JSON.parse(value) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [key, item] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof item === 'string' && item.trim()) out[key] = item.trim()
    }
    return out
  } catch {
    return {}
  }
}

export function normalizeSummary(
  summary: Record<string, string> | string,
): Record<string, string> {
  if (typeof summary === 'string') {
    const text = collapseText(summary, 12000)
    return text ? { task: text } : {}
  }
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(summary ?? {})) {
    const text = collapseText(String(value ?? ''), 6000)
    if (text) out[key] = text
  }
  return out
}

export function flattenSummary(summary: Record<string, string>): string {
  return SUMMARY_SECTIONS.map((key) => summary[key] ?? '')
    .filter(Boolean)
    .join('\n')
}

function computeCompleteness(summary: Record<string, string>): number {
  const filled = SUMMARY_SECTIONS.filter((key) => (summary[key] ?? '').trim().length > 0).length
  return Math.round((filled / SUMMARY_SECTIONS.length) * 100) / 100
}

export function normalizeCompletenessState(
  value: unknown,
  percent: number,
): CompletenessState {
  const raw = String(value ?? '').trim()
  if (['completed', 'partial', 'failed', 'unknown'].includes(raw)) {
    return raw as CompletenessState
  }
  if (percent >= 0.99) return 'completed'
  if (percent > 0) return 'partial'
  return 'unknown'
}

function toShortTerm(row: Record<string, unknown>): ShortTermMemoryRow {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    agentId: String(row.agent_id),
    scopeId: String(row.scope_id),
    ownerUserId: String(row.owner_user_id),
    sessionRef: row.session_ref == null ? null : String(row.session_ref),
    runRef: row.run_ref == null ? null : String(row.run_ref),
    category: String(row.category),
    title: String(row.title),
    digest: String(row.digest),
    summary: parseSummaryJson(row.summary_json),
    completeness: Number(row.completeness ?? 0),
    completenessState: String(row.completeness_state ?? 'unknown') as CompletenessState,
    keywords: parseStringList(row.keywords),
    transcriptRef: row.transcript_ref == null ? null : String(row.transcript_ref),
    transcriptStartRef: row.transcript_start_ref == null ? null : String(row.transcript_start_ref),
    transcriptEndRef: row.transcript_end_ref == null ? null : String(row.transcript_end_ref),
    eventStart: row.event_start == null ? null : Number(row.event_start),
    eventEnd: row.event_end == null ? null : Number(row.event_end),
    taskStartedAt: row.task_started_at == null ? null : String(row.task_started_at),
    taskFinishedAt: row.task_finished_at == null ? null : String(row.task_finished_at),
    status: String(row.status) as ShortTermStatus,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    legacyId: row.legacy_id == null ? null : String(row.legacy_id),
  }
}

function indexShortTerm(sqlite: SqliteLike, memory: ShortTermMemoryRow): void {
  sqlite.prepare('DELETE FROM short_term_memory_fts WHERE memory_id = ?').run(memory.id)
  sqlite
    .prepare(
      `INSERT INTO short_term_memory_fts (memory_id, title, keywords, digest, summary)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(
      memory.id,
      memory.title,
      memory.keywords.join(' '),
      memory.digest,
      flattenSummary(memory.summary),
    )
}

function getShortTermRow(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  id: string,
): ShortTermMemoryRow | null {
  const row = sqlite
    .prepare(
      'SELECT * FROM short_term_memory WHERE id = ? AND tenant_id = ? AND agent_id = ?',
    )
    .get(id, ctx.tenantId, ctx.agentId) as Record<string, unknown> | undefined
  return row ? toShortTerm(row) : null
}

export function getShortTermRecord(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  id: string,
): ShortTermMemoryRow | null {
  return getShortTermRow(sqlite, ctx, id)
}

export function getShortTermMemory(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  id: string,
): ShortTermMemoryRow | null {
  const memory = getShortTermRow(sqlite, ctx, id)
  if (!memory) return null
  assertScopeAccess(sqlite, ctx, memory.scopeId, 'read')
  return memory
}

export function writeTaskSummary(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  input: WriteTaskSummaryInput,
): ShortTermMemoryRow {
  assertScopeAccess(sqlite, ctx, input.scopeId, 'write')
  const title = collapseText(input.summary.title, 200)
  if (!title) validation('任务总结标题不能为空')
  const summary = normalizeSummary(input.summary.summary)
  const digest = collapseText(
    input.summary.digest || summary.result || summary.task || title,
    2000,
  )
  const transaction = sqlite.transaction((): ShortTermMemoryRow => {
    const now = nowIso()
    const runRef = input.runRef?.trim() || null
    const existing = runRef
      ? (sqlite
          .prepare(
            `SELECT * FROM short_term_memory
             WHERE tenant_id = ? AND agent_id = ? AND scope_id = ? AND run_ref = ?`,
          )
          .get(ctx.tenantId, ctx.agentId, input.scopeId, runRef) as
          | Record<string, unknown>
          | undefined)
      : undefined
    const transcript = input.summary.transcript
    const keywords = encodeStringList(input.summary.keywords ?? [])
    const completeness =
      input.summary.completeness === undefined
        ? computeCompleteness(summary)
        : clamp(Number(input.summary.completeness), 0, 1)
    const completenessState = normalizeCompletenessState(
      input.summary.completenessState,
      completeness,
    )
    if (existing) {
      sqlite
        .prepare(
          `UPDATE short_term_memory SET
             session_ref = ?, category = 'task_summary', title = ?, digest = ?, summary_json = ?,
             completeness = ?, completeness_state = ?, keywords = ?, transcript_ref = ?,
             transcript_start_ref = ?,
             transcript_end_ref = ?, event_start = ?, event_end = ?, task_started_at = ?,
             task_finished_at = ?, status = 'active', updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.sessionRef ?? null,
          title,
          digest,
          JSON.stringify(summary),
          completeness,
          completenessState,
          keywords,
          transcript?.path ?? null,
          transcript?.startRef ?? null,
          transcript?.endRef ?? null,
          transcript?.eventStart ?? null,
          transcript?.eventEnd ?? null,
          input.summary.taskStartedAt ?? null,
          input.summary.taskFinishedAt ?? null,
          now,
          String(existing.id),
        )
      const updated = getShortTermRow(sqlite, ctx, String(existing.id))
      if (!updated) throw new Error('任务总结更新失败')
      indexShortTerm(sqlite, updated)
      if (input.summary.embedding) {
        upsertShortTermVector(sqlite, ctx, {
          memoryId: updated.id,
          scopeId: updated.scopeId,
          embedding: input.summary.embedding,
          model: input.summary.embeddingModel ?? null,
          now,
        })
      }
      logOperation(sqlite, ctx, {
        scopeId: updated.scopeId,
        memoryId: updated.id,
        opType: 'modify',
        opSource: input.opSource ?? 'reflect',
        before: existing,
        after: updated,
        now,
      })
      return updated
    }
    assertMemoryQuota(sqlite, ctx)
    const id = newId()
    sqlite
      .prepare(
        `INSERT INTO short_term_memory
          (id, tenant_id, agent_id, scope_id, owner_user_id, session_ref, run_ref, category,
           title, digest, summary_json, completeness, completeness_state, keywords,
           transcript_ref, transcript_start_ref, transcript_end_ref, event_start, event_end,
           task_started_at, task_finished_at, status, created_at, updated_at, legacy_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'task_summary', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                 'active', ?, ?, ?)`,
      )
      .run(
        id,
        ctx.tenantId,
        ctx.agentId,
        input.scopeId,
        ctx.userId,
        input.sessionRef ?? null,
        runRef,
        title,
        digest,
        JSON.stringify(summary),
        completeness,
        completenessState,
        keywords,
        transcript?.path ?? null,
        transcript?.startRef ?? null,
        transcript?.endRef ?? null,
        transcript?.eventStart ?? null,
        transcript?.eventEnd ?? null,
        input.summary.taskStartedAt ?? null,
        input.summary.taskFinishedAt ?? null,
        now,
        now,
        null,
      )
    const created: ShortTermMemoryRow = {
      id,
      tenantId: ctx.tenantId,
      agentId: ctx.agentId,
      scopeId: input.scopeId,
      ownerUserId: ctx.userId,
      sessionRef: input.sessionRef ?? null,
      runRef,
      category: 'task_summary',
      title,
      digest,
      summary,
      completeness,
      completenessState,
      keywords: parseStringList(keywords),
      transcriptRef: transcript?.path ?? null,
      transcriptStartRef: transcript?.startRef ?? null,
      transcriptEndRef: transcript?.endRef ?? null,
      eventStart: transcript?.eventStart ?? null,
      eventEnd: transcript?.eventEnd ?? null,
      taskStartedAt: input.summary.taskStartedAt ?? null,
      taskFinishedAt: input.summary.taskFinishedAt ?? null,
      status: 'active',
      createdAt: now,
      updatedAt: now,
      legacyId: null,
    }
    indexShortTerm(sqlite, created)
    if (input.summary.embedding) {
      upsertShortTermVector(sqlite, ctx, {
        memoryId: id,
        scopeId: input.scopeId,
        embedding: input.summary.embedding,
        model: input.summary.embeddingModel ?? null,
        now,
      })
    }
    logOperation(sqlite, ctx, {
      scopeId: input.scopeId,
      memoryId: id,
      opType: 'create',
      opSource: input.opSource ?? 'reflect',
      after: created,
      now,
    })
    return created
  })
  return transaction()
}

export function listShortTermMemories(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  options: ShortTermQuery = {},
): ShortTermMemoryRow[] {
  const conditions = ['tenant_id = ?', 'agent_id = ?']
  const params: unknown[] = [ctx.tenantId, ctx.agentId]
  let scopes: string[] = []
  if (options.scopeId) {
    assertScopeAccess(sqlite, ctx, options.scopeId, 'read')
    conditions.push('scope_id = ?')
    params.push(options.scopeId)
  } else {
    scopes = ctx.scopes ?? []
    if (scopes.length > 0) {
      conditions.push(`scope_id IN (${scopes.map(() => '?').join(',')})`)
      params.push(...scopes)
    }
  }
  if (!options.includeForgotten) conditions.push("status = 'active'")
  const limit = Math.max(1, Math.min(Number(options.limit ?? 50), 200))
  const offset = Math.max(0, Number(options.offset ?? 0))
  const query = String(options.query ?? '').trim()
  if (query) {
    const match = ftsMatchExpression(trigramQueryTokens(query))
    if (match) {
      const rows = sqlite
        .prepare(
          `SELECT s.*, bm25(short_term_memory_fts, 1.0, 2.0, 4.0, 2.0) AS fts_score
           FROM short_term_memory_fts f
           JOIN short_term_memory s ON s.id = f.memory_id
           WHERE short_term_memory_fts MATCH ? AND ${conditions.join(' AND ')}
           ORDER BY fts_score LIMIT ? OFFSET ?`,
        )
        .all(match, ...params, limit, offset) as Array<Record<string, unknown>>
      return rows.map(toShortTerm)
    }
  }
  const rows = sqlite
    .prepare(
      `SELECT * FROM short_term_memory WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as Array<Record<string, unknown>>
  return rows.map(toShortTerm)
}

export function searchShortTermFts(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  scopeIds: string[],
  query: string,
  limit = 50,
): ShortTermHit[] {
  if (scopeIds.length === 0) return []
  const maxRows = Math.max(1, limit)
  const placeholders = scopeIds.map(() => '?').join(',')
  const match = ftsMatchExpression(trigramQueryTokens(query))
  const seen = new Set<string>()
  const hits: ShortTermHit[] = []

  if (match) {
    const rows = sqlite
      .prepare(
        `SELECT s.*, bm25(short_term_memory_fts, 2.0, 2.0, 4.0, 2.0) AS fts_score
         FROM short_term_memory_fts f
         JOIN short_term_memory s ON s.id = f.memory_id
         WHERE short_term_memory_fts MATCH ?
           AND s.tenant_id = ? AND s.agent_id = ? AND s.status = 'active'
           AND s.scope_id IN (${placeholders})
         ORDER BY fts_score LIMIT ?`,
      )
      .all(match, ctx.tenantId, ctx.agentId, ...scopeIds, maxRows) as Array<
      Record<string, unknown>
    >
    for (const row of rows) {
      const memory = toShortTerm(row)
      seen.add(memory.id)
      hits.push({ memory, ftsScore: Number(row.fts_score ?? 0) })
    }
  }

  if (hits.length === 0) {
    const shortTerms = shortQueryTokens(query, 8)
    if (shortTerms.length > 0) {
      const likeClauses = shortTerms
        .map(
          () =>
            "(lower(f.title) LIKE ? ESCAPE '\\' OR lower(f.keywords) LIKE ? ESCAPE '\\' OR lower(f.digest) LIKE ? ESCAPE '\\' OR lower(f.summary) LIKE ? ESCAPE '\\')",
        )
        .join(' OR ')
      const likeParams = shortTerms.flatMap((term) => {
        const escaped = `%${term.replace(/[\\%_]/g, '\\$&')}%`
        return [escaped, escaped, escaped, escaped]
      })
      const fallbackRows = sqlite
        .prepare(
          `SELECT s.*
           FROM short_term_memory_fts f
           JOIN short_term_memory s ON s.id = f.memory_id
           WHERE (${likeClauses})
             AND s.tenant_id = ? AND s.agent_id = ? AND s.status = 'active'
             AND s.scope_id IN (${placeholders})
           ORDER BY s.updated_at DESC LIMIT ?`,
        )
        .all(...likeParams, ctx.tenantId, ctx.agentId, ...scopeIds, maxRows) as Array<
        Record<string, unknown>
      >
      for (const row of fallbackRows) {
        const memory = toShortTerm(row)
        if (seen.has(memory.id)) continue
        seen.add(memory.id)
        hits.push({ memory, ftsScore: -0.5 })
        if (hits.length >= maxRows) break
      }
    }
  }
  return hits
}

export function forgetShortTermMemory(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  id: string,
  reason = 'user_forgot',
): ShortTermMemoryRow | null {
  const memory = getShortTermRow(sqlite, ctx, id)
  if (!memory) return null
  assertScopeAccess(sqlite, ctx, memory.scopeId, 'write')
  const now = nowIso()
  sqlite
    .prepare("UPDATE short_term_memory SET status = 'forgotten', updated_at = ? WHERE id = ?")
    .run(now, id)
  sqlite.prepare('DELETE FROM short_term_memory_fts WHERE memory_id = ?').run(id)
  removeVector(sqlite, id)
  logOperation(sqlite, ctx, {
    scopeId: memory.scopeId,
    memoryId: id,
    opType: 'delete',
    opSource: 'user',
    before: memory,
    detail: { reason },
    now,
  })
  return getShortTermRow(sqlite, ctx, id)
}

export function updateShortTermLegacyId(
  sqlite: SqliteLike,
  id: string,
  legacyId: string,
): void {
  sqlite.prepare('UPDATE short_term_memory SET legacy_id = ? WHERE id = ?').run(legacyId, id)
}

export function transcriptText(summary: Record<string, string>): string {
  return normalizeText(flattenSummary(summary).slice(0, 3000))
}

export function buildTranscriptRef(ref: TranscriptRef | undefined): TranscriptRef {
  return {
    path: ref?.path ?? null,
    startRef: ref?.startRef ?? null,
    endRef: ref?.endRef ?? null,
    eventStart: ref?.eventStart ?? null,
    eventEnd: ref?.eventEnd ?? null,
  }
}
