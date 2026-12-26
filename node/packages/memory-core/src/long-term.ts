import type { SqliteLike } from './db'
import { MemoryCoreError, validation } from './errors'
import {
  clamp,
  collapseText,
  encodeStringList,
  ftsMatchExpression,
  newId,
  normalizeText,
  nowIso,
  parseEmbedding,
  parseStringList,
  sha256,
  shortQueryTokens,
  trigramQueryTokens,
} from './ids'
import { logOperation } from './oplog'
import { isAutoExtractCategory } from './rules'
import { insertLongTermIndex, deleteLongTermIndex } from './long-term-index'
import { accessibleScopes, assertMemoryQuota, assertScopeAccess, getScope } from './scopes'
import type {
  EmbeddingStatus,
  EvidenceRef,
  LongTermMemoryRow,
  LongTermMemoryView,
  LongTermRevisionRow,
  LongTermStatus,
  MemoryContext,
  RememberInput,
  ReviseMemoryInput,
  SourceLevel,
} from './types'
import { isExpired, resolveTimeliness } from './timeliness'
import { removeVector, searchVectors, upsertLongTermVector } from './vector'

export interface LongTermQuery {
  scopeIds?: string[]
  status?: LongTermStatus | 'all'
  category?: string | null
  kind?: string | null
  query?: string | null
  limit?: number
  offset?: number
  sort?: 'updated' | 'created' | 'quality' | 'last_used'
}

export interface LongTermHit {
  memory: LongTermMemoryRow
  ftsScore: number
}

function toRevision(row: Record<string, unknown>): LongTermRevisionRow {
  let evidence: EvidenceRef[] = []
  if (typeof row.evidence_json === 'string' && row.evidence_json) {
    try {
      const parsed = JSON.parse(row.evidence_json) as unknown
      if (Array.isArray(parsed)) evidence = parsed as EvidenceRef[]
    } catch {
      evidence = []
    }
  }
  return {
    id: String(row.id),
    memoryId: String(row.memory_id),
    tenantId: String(row.tenant_id),
    revisionNo: Number(row.revision_no ?? 1),
    content: String(row.content ?? ''),
    contentHash: String(row.content_hash ?? ''),
    evidence,
    embeddingModel: row.embedding_model == null ? null : String(row.embedding_model),
    embeddingStatus: String(row.embedding_status ?? 'pending') as EmbeddingStatus,
    origin: String(row.origin ?? 'manual'),
    sourceLevel: String(row.source_level ?? 'user_confirmed') as SourceLevel,
    opId: row.op_id == null ? null : String(row.op_id),
    validFrom: String(row.valid_from),
    validTo: row.valid_to == null ? null : String(row.valid_to),
  }
}

function toMemory(row: Record<string, unknown>): LongTermMemoryRow {
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    agentId: String(row.agent_id),
    scopeId: String(row.scope_id),
    ownerUserId: String(row.owner_user_id),
    kind: String(row.kind ?? 'fact'),
    category: String(row.category ?? 'fact'),
    title: String(row.title),
    entity: row.entity == null ? null : String(row.entity),
    predicate: row.predicate == null ? null : String(row.predicate),
    environmentKey: row.environment_key == null ? null : String(row.environment_key),
    identityKey: row.identity_key == null ? null : String(row.identity_key),
    status: String(row.status ?? 'active') as LongTermStatus,
    qualityScore: Number(row.quality_score ?? 3),
    timeliness: String(row.timeliness ?? 'CAN_FORGET') as LongTermMemoryRow['timeliness'],
    timelinessTime: row.timeliness_time == null ? null : String(row.timeliness_time),
    retentionScore: Number(row.retention_score ?? 1),
    forgetCount: Number(row.forget_count ?? 0),
    usageScenario: parseStringList(row.usage_scenario),
    keywords: parseStringList(row.keywords),
    source: row.source == null ? null : String(row.source),
    sourceLevel: String(row.source_level ?? 'user_confirmed') as SourceLevel,
    currentRevisionId: row.current_revision_id == null ? null : String(row.current_revision_id),
    contentUpdatedAt: row.content_updated_at == null ? null : String(row.content_updated_at),
    lastUsedAt: row.last_used_at == null ? null : String(row.last_used_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    legacyId: row.legacy_id == null ? null : String(row.legacy_id),
  }
}

export function needsVerification(
  timelinessTime: string | null,
  timeliness: string | null | undefined = 'CAN_FORGET',
  now?: string,
): boolean {
  const current = now ? new Date(now) : new Date()
  return isExpired(timelinessTime, timeliness, current)
}

export function identityKeyOf(input: {
  environment?: string | null
  entity?: string | null
  predicate?: string | null
  title: string
}): string {
  const entity = normalizeText(input.entity)
  const predicate = normalizeText(input.predicate)
  if (entity && predicate) {
    return `${normalizeText(input.environment)}|${entity}|${predicate}`
  }
  return `title:${normalizeText(input.title)}`
}

function revisionRow(sqlite: SqliteLike, id: string | null): LongTermRevisionRow | null {
  if (!id) return null
  const row = sqlite
    .prepare('SELECT * FROM long_term_memory_revision WHERE id = ?')
    .get(id) as Record<string, unknown> | undefined
  return row ? toRevision(row) : null
}

export function getRevision(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  revisionId: string,
): LongTermRevisionRow | null {
  const row = sqlite
    .prepare(
      'SELECT * FROM long_term_memory_revision WHERE id = ? AND tenant_id = ?',
    )
    .get(revisionId, ctx.tenantId) as Record<string, unknown> | undefined
  return row ? toRevision(row) : null
}

export function listRevisions(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  memoryId: string,
): LongTermRevisionRow[] {
  const memory = getMemoryRow(sqlite, ctx, memoryId)
  if (!memory) return []
  if (!canRead(sqlite, ctx, memory.scopeId)) return []
  const rows = sqlite
    .prepare(
      'SELECT * FROM long_term_memory_revision WHERE memory_id = ? AND tenant_id = ? ORDER BY revision_no DESC',
    )
    .all(memoryId, ctx.tenantId) as Array<Record<string, unknown>>
  return rows.map(toRevision)
}

function getMemoryRow(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  id: string,
): LongTermMemoryRow | null {
  const row = sqlite
    .prepare('SELECT * FROM long_term_memory WHERE id = ? AND tenant_id = ? AND agent_id = ?')
    .get(id, ctx.tenantId, ctx.agentId) as Record<string, unknown> | undefined
  return row ? toMemory(row) : null
}

export function getMemoryRecord(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  id: string,
): LongTermMemoryRow | null {
  return getMemoryRow(sqlite, ctx, id)
}

function canRead(sqlite: SqliteLike, ctx: MemoryContext, scopeId: string): boolean {
  const scope = getScope(sqlite, ctx, scopeId)
  if (!scope) return false
  try {
    assertScopeAccess(sqlite, ctx, scopeId, 'read')
    return true
  } catch {
    return false
  }
}

export function buildView(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  memory: LongTermMemoryRow,
  now?: string,
): LongTermMemoryView {
  const current = revisionRow(sqlite, memory.currentRevisionId)
  const revisions = sqlite
    .prepare(
      'SELECT * FROM long_term_memory_revision WHERE memory_id = ? ORDER BY revision_no DESC',
    )
    .all(memory.id) as Array<Record<string, unknown>>
  return {
    ...memory,
    content: current?.content ?? null,
    revisionNo: current?.revisionNo ?? null,
    evidence: current?.evidence ?? [],
    revisions: revisions.map(toRevision),
    needsVerification: needsVerification(memory.timelinessTime, memory.timeliness, now),
  }
}

export function getLongTermMemory(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  id: string,
  options: { now?: string } = {},
): LongTermMemoryView | null {
  const memory = getMemoryRow(sqlite, ctx, id)
  if (!memory) return null
  if (!canRead(sqlite, ctx, memory.scopeId)) {
    throw new MemoryCoreError('forbidden', '无权读取该记忆')
  }
  return buildView(sqlite, ctx, memory, options.now)
}

function indexLongTerm(
  sqlite: SqliteLike,
  memory: LongTermMemoryRow,
  revision: LongTermRevisionRow,
): void {
  insertLongTermIndex(sqlite, {
    id: memory.id,
    title: memory.title,
    content: revision.content,
    keywords: memory.keywords,
    usageScenario: memory.usageScenario,
  })
}

function unindexLongTerm(sqlite: SqliteLike, memoryId: string): void {
  deleteLongTermIndex(sqlite, memoryId)
  removeVector(sqlite, memoryId)
}

function mergeEvidence(existing: EvidenceRef[], incoming: EvidenceRef[]): EvidenceRef[] {
  const map = new Map<string, EvidenceRef>()
  for (const item of [...existing, ...incoming]) {
    if (!item?.sourceType || !item?.sourceId) continue
    map.set(`${item.sourceType}:${item.sourceId}`, item)
  }
  return [...map.values()]
}

function insertRevision(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  input: {
    memoryId: string
    content: string
    evidence: EvidenceRef[]
    embedding?: number[] | null
    embeddingModel?: string | null
    origin: string
    sourceLevel: SourceLevel
    opId: string
    validFrom: string
    conflict?: boolean
  },
): LongTermRevisionRow {
  const row = sqlite
    .prepare(
      'SELECT coalesce(max(revision_no), 0) AS n FROM long_term_memory_revision WHERE memory_id = ?',
    )
    .get(input.memoryId) as { n?: number } | undefined
  const revisionNo = Number(row?.n ?? 0) + 1
  const id = newId()
  const status: EmbeddingStatus = input.embedding ? 'ready' : input.conflict ? 'conflict' : 'pending'
  sqlite
    .prepare(
      `INSERT INTO long_term_memory_revision
        (id, memory_id, tenant_id, revision_no, content, content_hash, evidence_json,
         embedding, embedding_model, embedding_status, origin, source_level, op_id,
         valid_from, valid_to)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
    .run(
      id,
      input.memoryId,
      ctx.tenantId,
      revisionNo,
      input.content,
      sha256(input.content),
      input.evidence.length > 0 ? JSON.stringify(input.evidence) : null,
      input.embedding ? JSON.stringify(input.embedding) : null,
      input.embeddingModel ?? null,
      status,
      input.origin,
      input.sourceLevel,
      input.opId,
      input.validFrom,
    )
  return {
    id,
    memoryId: input.memoryId,
    tenantId: ctx.tenantId,
    revisionNo,
    content: input.content,
    contentHash: sha256(input.content),
    evidence: input.evidence,
    embeddingModel: input.embeddingModel ?? null,
    embeddingStatus: status,
    origin: input.origin,
    sourceLevel: input.sourceLevel,
    opId: input.opId,
    validFrom: input.validFrom,
    validTo: null,
  }
}

function closeOpenRevisions(
  sqlite: SqliteLike,
  memoryId: string,
  now: string,
  keepRevisionId: string | null,
): void {
  if (keepRevisionId) {
    sqlite
      .prepare(
        'UPDATE long_term_memory_revision SET valid_to = ? WHERE memory_id = ? AND valid_to IS NULL AND id != ?',
      )
      .run(now, memoryId, keepRevisionId)
    sqlite
      .prepare('UPDATE long_term_memory_revision SET valid_to = NULL WHERE id = ?')
      .run(keepRevisionId)
    return
  }
  sqlite
    .prepare('UPDATE long_term_memory_revision SET valid_to = ? WHERE memory_id = ? AND valid_to IS NULL')
    .run(now, memoryId)
}

function findByIdentity(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  scopeId: string,
  identityKey: string,
): LongTermMemoryRow | null {
  const row = sqlite
    .prepare(
      `SELECT * FROM long_term_memory
       WHERE tenant_id = ? AND agent_id = ? AND scope_id = ? AND identity_key = ?
         AND status != 'forgotten'`,
    )
    .get(ctx.tenantId, ctx.agentId, scopeId, identityKey) as Record<string, unknown> | undefined
  return row ? toMemory(row) : null
}

/** 同一身份存在被用户遗忘且带抑制记录的条目。 */
export function isIdentitySuppressed(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  scopeId: string,
  identityKey: string,
): boolean {
  const row = sqlite
    .prepare(
      `SELECT 1 AS hit FROM long_term_memory m
       JOIN memory_suppression s ON s.memory_id = m.id AND s.tenant_id = m.tenant_id
       WHERE m.tenant_id = ? AND m.agent_id = ? AND m.scope_id = ? AND m.identity_key = ?
         AND m.status = 'forgotten'
       LIMIT 1`,
    )
    .get(ctx.tenantId, ctx.agentId, scopeId, identityKey) as { hit?: number } | undefined
  return Boolean(row?.hit)
}

export function findLongTermByIdentity(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  scopeId: string,
  identityKey: string,
): LongTermMemoryView | null {
  const memory = findByIdentity(sqlite, ctx, scopeId, identityKey)
  if (!memory) return null
  if (!canRead(sqlite, ctx, memory.scopeId)) return null
  return buildView(sqlite, ctx, memory)
}

/** 迁移期兼容：旧 entry id → 新长期记忆。 */
export function getMemoryByLegacyId(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  legacyId: string,
): LongTermMemoryView | null {
  const row = sqlite
    .prepare(
      `SELECT * FROM long_term_memory
       WHERE tenant_id = ? AND agent_id = ? AND legacy_id = ? LIMIT 1`,
    )
    .get(ctx.tenantId, ctx.agentId, String(legacyId)) as Record<string, unknown> | undefined
  if (!row) return null
  const memory = toMemory(row)
  if (!canRead(sqlite, ctx, memory.scopeId)) return null
  return buildView(sqlite, ctx, memory)
}

function normalizeQuality(input: { qualityScore?: number | null; confidence?: number | null }): number {
  if (typeof input.qualityScore === 'number' && Number.isFinite(input.qualityScore)) {
    return Math.round(clamp(input.qualityScore, 1, 5) * 100) / 100
  }
  if (typeof input.confidence === 'number' && Number.isFinite(input.confidence)) {
    return Math.round(clamp(1 + input.confidence * 4, 1, 5) * 100) / 100
  }
  return 3
}

function ensureAutoExtractAllowed(
  sqlite: SqliteLike,
  category: string,
  autoExtracted: boolean | undefined,
): void {
  if (!autoExtracted) return
  if (!isAutoExtractCategory(sqlite, category)) {
    throw new MemoryCoreError('validation', `类目 ${category} 未启用自动抽取`)
  }
}

/** 写入长期记忆；同一身份按 replacesPrevious 决定修订还是转冲突。 */
export function remember(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  input: RememberInput,
): LongTermMemoryView {
  assertScopeAccess(sqlite, ctx, input.scopeId, 'write')
  const content = collapseText(input.content, 12000)
  if (!content) validation('记忆内容不能为空')
  const category = String(input.category ?? 'fact').trim() || 'fact'
  ensureAutoExtractAllowed(sqlite, category, input.autoExtracted)
  const entity = input.entity?.trim() || null
  const predicate = input.predicate?.trim() || null
  const title =
    input.title?.trim().slice(0, 200) ||
    (entity && predicate ? `${entity} · ${predicate}` : content.slice(0, 80))
  const identityKey = identityKeyOf({
    environment: input.environment ?? null,
    entity,
    predicate,
    title,
  })
  const sourceLevel = input.sourceLevel ?? 'user_confirmed'
  const quality = normalizeQuality(input)
  const evidence = (input.evidence ?? []).filter((item) => item?.sourceType && item?.sourceId)
  const resolvedTimeliness = resolveTimeliness({
    timeliness: input.timeliness,
    timelinessTime: input.timelinessTime,
  })

  const run = sqlite.transaction((): LongTermMemoryView => {
    const now = nowIso()
    const existing = findByIdentity(sqlite, ctx, input.scopeId, identityKey)
    if (existing) {
      const current = revisionRow(sqlite, existing.currentRevisionId)
      if (
        existing.status !== 'conflict' &&
        current &&
        current.contentHash === sha256(content) &&
        (!input.replacesPrevious || existing.sourceLevel === sourceLevel)
      ) {
        const merged = mergeEvidence(current.evidence, evidence)
        if (merged.length !== current.evidence.length) {
          sqlite
            .prepare('UPDATE long_term_memory_revision SET evidence_json = ? WHERE id = ?')
            .run(JSON.stringify(merged), current.id)
        }
        sqlite
          .prepare('UPDATE long_term_memory SET updated_at = ? WHERE id = ?')
          .run(now, existing.id)
        logOperation(sqlite, ctx, {
          scopeId: existing.scopeId,
          memoryId: existing.id,
          opType: 'modify',
          opSource: input.opSource ?? 'auto',
          after: { evidence: merged },
          detail: { deduplicated: true },
          now,
        })
        const refreshed = getMemoryRow(sqlite, ctx, existing.id)
        return buildView(sqlite, ctx, refreshed ?? existing, now)
      }
      const conflict = !input.replacesPrevious
      const opId = newId()
      const revision = insertRevision(sqlite, ctx, {
        memoryId: existing.id,
        content,
        evidence: mergeEvidence(current?.evidence ?? [], evidence),
        embedding: input.embedding ?? null,
        embeddingModel: input.embeddingModel ?? null,
        origin: input.origin ?? 'manual',
        sourceLevel,
        opId,
        validFrom: now,
        conflict,
      })
      if (conflict) {
        sqlite
          .prepare("UPDATE long_term_memory SET status = 'conflict', updated_at = ? WHERE id = ?")
          .run(now, existing.id)
        logOperation(sqlite, ctx, {
          id: opId,
          scopeId: existing.scopeId,
          memoryId: existing.id,
          opType: 'conflict',
          opSource: input.opSource ?? 'auto',
          before: current,
          after: revision,
          now,
        })
        const refreshed = getMemoryRow(sqlite, ctx, existing.id)
        return buildView(sqlite, ctx, refreshed ?? existing, now)
      }
      closeOpenRevisions(sqlite, existing.id, now, revision.id)
      sqlite
        .prepare(
          `UPDATE long_term_memory SET
             current_revision_id = ?, status = 'active', quality_score = ?,
             source_level = ?, source = coalesce(?, source), content_updated_at = ?,
             timeliness = ?, timeliness_time = ?,
             keywords = coalesce(?, keywords), usage_scenario = coalesce(?, usage_scenario),
             updated_at = ?
           WHERE id = ?`,
        )
        .run(
          revision.id,
          quality,
          sourceLevel,
          input.source ?? null,
          now,
          resolvedTimeliness.timeliness,
          resolvedTimeliness.timelinessTime,
          encodeStringList(input.keywords ?? []),
          encodeStringList(input.usageScenario ?? []),
          now,
          existing.id,
        )
      const updated = getMemoryRow(sqlite, ctx, existing.id)
      if (!updated) throw new Error('记忆更新失败')
      indexLongTerm(sqlite, updated, revision)
      if (input.embedding) {
        upsertLongTermVector(sqlite, ctx, {
          memoryId: updated.id,
          scopeId: updated.scopeId,
          embedding: input.embedding,
          model: input.embeddingModel ?? null,
          now,
        })
      }
      logOperation(sqlite, ctx, {
        id: opId,
        scopeId: updated.scopeId,
        memoryId: updated.id,
        opType: 'modify',
        opSource: input.opSource ?? 'auto',
        before: current,
        after: revision,
        now,
      })
      return buildView(sqlite, ctx, updated, now)
    }

    // 用户忘掉的事实不能被自动抽取或 Agent 再写回来；只有用户手动写入才算重新确认。
    if ((input.origin ?? 'manual') !== 'manual' && isIdentitySuppressed(sqlite, ctx, input.scopeId, identityKey)) {
      throw new MemoryCoreError('suppressed', '该事实已被用户忘掉，不再自动写入')
    }

    assertMemoryQuota(sqlite, ctx)
    const id = newId()
    const opId = newId()
    sqlite
      .prepare(
        `INSERT INTO long_term_memory
          (id, tenant_id, agent_id, scope_id, owner_user_id, kind, category, title, entity,
           predicate, environment_key, identity_key, status, quality_score, timeliness,
           timeliness_time, retention_score, forget_count, usage_scenario, keywords, source,
           source_level, current_revision_id, content_updated_at, last_used_at, created_at,
           updated_at, legacy_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, NULL, ?,
                 NULL, ?, ?, ?)`,
      )
      .run(
        id,
        ctx.tenantId,
        ctx.agentId,
        input.scopeId,
        ctx.userId,
        input.kind ?? 'fact',
        category,
        title,
        entity,
        predicate,
        normalizeText(input.environment) || null,
        identityKey,
        input.status ?? 'active',
        quality,
        resolvedTimeliness.timeliness,
        resolvedTimeliness.timelinessTime,
        encodeStringList(input.usageScenario ?? []),
        encodeStringList(input.keywords ?? []),
        input.source ?? input.origin ?? 'manual',
        sourceLevel,
        now,
        now,
        now,
        input.legacyId ?? null,
      )
    const revision = insertRevision(sqlite, ctx, {
      memoryId: id,
      content,
      evidence,
      embedding: input.embedding ?? null,
      embeddingModel: input.embeddingModel ?? null,
      origin: input.origin ?? 'manual',
      sourceLevel,
      opId,
      validFrom: now,
    })
    sqlite
      .prepare(
        'UPDATE long_term_memory SET current_revision_id = ?, content_updated_at = ? WHERE id = ?',
      )
      .run(revision.id, now, id)
    const created = getMemoryRow(sqlite, ctx, id)
    if (!created) throw new Error('记忆创建失败')
    indexLongTerm(sqlite, created, revision)
    if (input.embedding) {
      upsertLongTermVector(sqlite, ctx, {
        memoryId: id,
        scopeId: input.scopeId,
        embedding: input.embedding,
        model: input.embeddingModel ?? null,
        now,
      })
    }
    logOperation(sqlite, ctx, {
      id: opId,
      scopeId: input.scopeId,
      memoryId: id,
      opType: 'create',
      opSource: input.opSource ?? 'manual',
      after: { memory: created, revision },
      now,
    })
    return buildView(sqlite, ctx, created, now)
  })
  return run()
}

export function reviseMemory(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  memoryId: string,
  input: ReviseMemoryInput,
): LongTermMemoryView | null {
  const memory = getMemoryRow(sqlite, ctx, memoryId)
  if (!memory) return null
  assertScopeAccess(sqlite, ctx, memory.scopeId, 'write')
  const content = collapseText(input.content, 12000)
  if (!content) validation('记忆内容不能为空')
  const resolvedTimeliness = resolveTimeliness({
    timeliness: input.timeliness ?? memory.timeliness,
    timelinessTime: input.timelinessTime,
  })
  const run = sqlite.transaction((): LongTermMemoryView => {
    const now = nowIso()
    const current = revisionRow(sqlite, memory.currentRevisionId)
    const conflict = input.status === 'conflict'
    const opId = newId()
    const revision = insertRevision(sqlite, ctx, {
      memoryId,
      content,
      evidence: mergeEvidence(current?.evidence ?? [], input.evidence ?? []),
      embedding: input.embedding ?? null,
      embeddingModel: input.embeddingModel ?? null,
      origin: input.origin ?? 'manual',
      sourceLevel: input.sourceLevel ?? memory.sourceLevel,
      opId,
      validFrom: now,
      conflict,
    })
    if (conflict) {
      sqlite
        .prepare("UPDATE long_term_memory SET status = 'conflict', updated_at = ? WHERE id = ?")
        .run(now, memoryId)
      logOperation(sqlite, ctx, {
        id: opId,
        scopeId: memory.scopeId,
        memoryId,
        opType: 'conflict',
        opSource: input.opSource ?? 'manual',
        before: current,
        after: revision,
        now,
      })
      const refreshed = getMemoryRow(sqlite, ctx, memoryId)
      return buildView(sqlite, ctx, refreshed ?? memory, now)
    }
    closeOpenRevisions(sqlite, memoryId, now, revision.id)
    sqlite
      .prepare(
        `UPDATE long_term_memory SET
           current_revision_id = ?, status = 'active', content_updated_at = ?, updated_at = ?,
           quality_score = coalesce(?, quality_score),
           source_level = coalesce(?, source_level),
           timeliness = ?, timeliness_time = ?,
           title = coalesce(?, title),
           keywords = coalesce(?, keywords),
           usage_scenario = coalesce(?, usage_scenario)
         WHERE id = ?`,
      )
      .run(
        revision.id,
        now,
        now,
        input.qualityScore ?? null,
        input.sourceLevel ?? null,
        resolvedTimeliness.timeliness,
        resolvedTimeliness.timelinessTime,
        input.title?.trim().slice(0, 200) || null,
        input.keywords === undefined ? null : encodeStringList(input.keywords),
        input.usageScenario === undefined ? null : encodeStringList(input.usageScenario),
        memoryId,
      )
    const updated = getMemoryRow(sqlite, ctx, memoryId)
    if (!updated) throw new Error('记忆更新失败')
    indexLongTerm(sqlite, updated, revision)
    if (input.embedding) {
      upsertLongTermVector(sqlite, ctx, {
        memoryId,
        scopeId: memory.scopeId,
        embedding: input.embedding,
        model: input.embeddingModel ?? null,
        now,
      })
    }
    logOperation(sqlite, ctx, {
      id: opId,
      scopeId: memory.scopeId,
      memoryId,
      opType: 'modify',
      opSource: input.opSource ?? 'manual',
      before: current,
      after: revision,
      now,
    })
    return buildView(sqlite, ctx, updated, now)
  })
  return run()
}

export function confirmMemory(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  memoryId: string,
  revisionId?: string | null,
): LongTermMemoryView | null {
  const memory = getMemoryRow(sqlite, ctx, memoryId)
  if (!memory) return null
  assertScopeAccess(sqlite, ctx, memory.scopeId, 'write')
  const targetId = revisionId ?? memory.currentRevisionId
  if (!targetId) return null
  const target = revisionRow(sqlite, targetId)
  if (!target || target.memoryId !== memoryId) return null
  const run = sqlite.transaction((): LongTermMemoryView => {
    const now = nowIso()
    closeOpenRevisions(sqlite, memoryId, now, targetId)
    sqlite
      .prepare(
        `UPDATE long_term_memory_revision SET embedding_status = 'ready'
         WHERE id = ? AND embedding_status = 'conflict'`,
      )
      .run(targetId)
    const confirmedExpiry = resolveTimeliness({ timeliness: memory.timeliness }).timelinessTime
    sqlite
      .prepare(
        `UPDATE long_term_memory SET current_revision_id = ?, status = 'active',
           source_level = ?, content_updated_at = ?, timeliness_time = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(targetId, target.sourceLevel, now, confirmedExpiry, now, memoryId)
    const updated = getMemoryRow(sqlite, ctx, memoryId)
    if (!updated) throw new Error('记忆确认失败')
    const confirmed = revisionRow(sqlite, targetId)
    if (confirmed) {
      indexLongTerm(sqlite, updated, confirmed)
      const embeddingRow = sqlite
        .prepare('SELECT embedding, embedding_model FROM long_term_memory_revision WHERE id = ?')
        .get(targetId) as { embedding?: string; embedding_model?: string } | undefined
      const embedding = parseEmbedding(embeddingRow?.embedding)
      if (embedding) {
        upsertLongTermVector(sqlite, ctx, {
          memoryId,
          scopeId: memory.scopeId,
          embedding,
          model: embeddingRow?.embedding_model ?? null,
          now,
        })
      }
    }
    logOperation(sqlite, ctx, {
      scopeId: memory.scopeId,
      memoryId,
      opType: 'modify',
      opSource: 'user',
      before: memory,
      after: updated,
      detail: { confirmedRevisionId: targetId },
      now,
    })
    return buildView(sqlite, ctx, updated, now)
  })
  return run()
}

export function forgetMemory(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  memoryId: string,
  reason = 'user_forgot',
): LongTermMemoryView | null {
  const memory = getMemoryRow(sqlite, ctx, memoryId)
  if (!memory) return null
  assertScopeAccess(sqlite, ctx, memory.scopeId, 'write')
  const run = sqlite.transaction((): LongTermMemoryView => {
    const now = nowIso()
    sqlite
      .prepare(
        `UPDATE long_term_memory SET status = 'forgotten', forget_count = forget_count + 1,
           updated_at = ? WHERE id = ?`,
      )
      .run(now, memoryId)
    closeOpenRevisions(sqlite, memoryId, now, null)
    unindexLongTerm(sqlite, memoryId)
    sqlite
      .prepare(
        `INSERT INTO memory_suppression
          (id, tenant_id, scope_id, memory_id, source_type, source_id, reason, created_at)
         VALUES (?, ?, ?, ?, 'memory', ?, ?, ?)`,
      )
      .run(newId(), ctx.tenantId, memory.scopeId, memoryId, memoryId, reason, now)
    logOperation(sqlite, ctx, {
      scopeId: memory.scopeId,
      memoryId,
      opType: 'delete',
      opSource: 'user',
      before: memory,
      detail: { reason },
      now,
    })
    const updated = getMemoryRow(sqlite, ctx, memoryId)
    return buildView(sqlite, ctx, updated ?? memory, now)
  })
  return run()
}

export function listLongTermMemories(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  options: LongTermQuery = {},
): LongTermMemoryView[] {
  const scopes = accessibleScopes(sqlite, ctx, options.scopeIds ?? [])
  if (scopes.length === 0) return []
  const scopeIds = scopes.map((scope) => scope.id)
  const conditions = [
    'm.tenant_id = ?',
    'm.agent_id = ?',
    `m.scope_id IN (${scopeIds.map(() => '?').join(',')})`,
  ]
  const params: unknown[] = [ctx.tenantId, ctx.agentId, ...scopeIds]
  const status = options.status ?? 'active'
  if (status !== 'all') {
    conditions.push('m.status = ?')
    params.push(status)
  }
  if (options.category) {
    conditions.push('m.category = ?')
    params.push(options.category)
  }
  if (options.kind) {
    conditions.push('m.kind = ?')
    params.push(options.kind)
  }
  const limit = Math.max(1, Math.min(Number(options.limit ?? 50), 500))
  const offset = Math.max(0, Number(options.offset ?? 0))
  const order =
    options.sort === 'quality'
      ? 'm.quality_score DESC, m.updated_at DESC'
      : options.sort === 'created'
        ? 'm.created_at DESC'
        : options.sort === 'last_used'
          ? 'm.last_used_at DESC'
          : 'm.updated_at DESC'
  const query = String(options.query ?? '').trim()
  if (query) {
    const match = ftsMatchExpression(trigramQueryTokens(query))
    if (match) {
      const rows = sqlite
        .prepare(
          `SELECT m.* FROM long_term_memory_fts f
           JOIN long_term_memory m ON m.id = f.memory_id
           WHERE long_term_memory_fts MATCH ? AND ${conditions.join(' AND ')}
           ORDER BY bm25(long_term_memory_fts) LIMIT ? OFFSET ?`,
        )
        .all(match, ...params, limit, offset) as Array<Record<string, unknown>>
      return rows.map((row) => buildView(sqlite, ctx, toMemory(row)))
    }
  }
  const rows = sqlite
    .prepare(
      `SELECT m.* FROM long_term_memory m WHERE ${conditions.join(' AND ')}
       ORDER BY ${order} LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as Array<Record<string, unknown>>
  return rows.map((row) => buildView(sqlite, ctx, toMemory(row)))
}

export function searchLongTermFts(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  scopeIds: string[],
  query: string,
  limit = 50,
): LongTermHit[] {
  if (scopeIds.length === 0) return []
  const maxRows = Math.max(1, limit)
  const placeholders = scopeIds.map(() => '?').join(',')
  const match = ftsMatchExpression(trigramQueryTokens(query))
  const seen = new Set<string>()
  const hits: LongTermHit[] = []

  if (match) {
    const rows = sqlite
      .prepare(
        `SELECT m.*, bm25(long_term_memory_fts) AS fts_score
         FROM long_term_memory_fts f
         JOIN long_term_memory m ON m.id = f.memory_id
         WHERE long_term_memory_fts MATCH ?
           AND m.tenant_id = ? AND m.agent_id = ? AND m.status IN ('active', 'conflict')
           AND m.scope_id IN (${placeholders})
         ORDER BY fts_score LIMIT ?`,
      )
      .all(match, ctx.tenantId, ctx.agentId, ...scopeIds, maxRows) as Array<
      Record<string, unknown>
    >
    for (const row of rows) {
      const memory = toMemory(row)
      seen.add(memory.id)
      hits.push({ memory, ftsScore: Number(row.fts_score ?? 0) })
    }
  }

  // SQLite trigram 分词器无法索引 2 字中文（磁盘/内存/端口/日志）和 2 字符英文（db/ip）；
  // 当 trigram 无命中时，用短词 LIKE 回退检索 FTS 文本列兜底召回。
  if (hits.length === 0) {
    const shortTerms = shortQueryTokens(query, 8)
    if (shortTerms.length > 0) {
      const likeClauses = shortTerms
        .map(() => "(lower(f.title) LIKE ? ESCAPE '\\' OR lower(f.content) LIKE ? ESCAPE '\\' OR lower(f.keywords) LIKE ? ESCAPE '\\')")
        .join(' OR ')
      const likeParams = shortTerms.flatMap((term) => {
        const escaped = `%${term.replace(/[\\%_]/g, '\\$&')}%`
        return [escaped, escaped, escaped]
      })
      const fallbackRows = sqlite
        .prepare(
          `SELECT m.*
           FROM long_term_memory_fts f
           JOIN long_term_memory m ON m.id = f.memory_id
           WHERE (${likeClauses})
             AND m.tenant_id = ? AND m.agent_id = ? AND m.status IN ('active', 'conflict')
             AND m.scope_id IN (${placeholders})
           ORDER BY m.updated_at DESC LIMIT ?`,
        )
        .all(...likeParams, ctx.tenantId, ctx.agentId, ...scopeIds, maxRows) as Array<
        Record<string, unknown>
      >
      for (const row of fallbackRows) {
        const memory = toMemory(row)
        if (seen.has(memory.id)) continue
        seen.add(memory.id)
        hits.push({ memory, ftsScore: -0.5 })
        if (hits.length >= maxRows) break
      }
    }
  }
  return hits
}

export function searchLongTermVectors(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  scopeIds: string[],
  embedding: number[],
  limit = 50,
): Array<{ memoryId: string; score: number }> {
  return searchVectors(sqlite, 'long_term_memory_vec', ctx, scopeIds, embedding, limit)
}

export function markMemoriesUsed(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  ids: string[],
  now = nowIso(),
): number {
  const unique = [...new Set(ids.filter(Boolean))]
  if (unique.length === 0) return 0
  let changed = 0
  const statement = sqlite.prepare(
    'UPDATE long_term_memory SET last_used_at = ? WHERE id = ? AND tenant_id = ? AND agent_id = ?',
  )
  for (const id of unique) {
    changed += Number(statement.run(now, id, ctx.tenantId, ctx.agentId).changes ?? 0)
  }
  return changed
}

export function addRevisionEvidence(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  memoryId: string,
  evidence: EvidenceRef[],
): LongTermMemoryView | null {
  const memory = getMemoryRow(sqlite, ctx, memoryId)
  if (!memory) return null
  assertScopeAccess(sqlite, ctx, memory.scopeId, 'write')
  const current = revisionRow(sqlite, memory.currentRevisionId)
  if (!current) return buildView(sqlite, ctx, memory)
  const merged = mergeEvidence(current.evidence, evidence)
  sqlite
    .prepare('UPDATE long_term_memory_revision SET evidence_json = ? WHERE id = ?')
    .run(JSON.stringify(merged), current.id)
  const refreshed = getMemoryRow(sqlite, ctx, memoryId)
  return buildView(sqlite, ctx, refreshed ?? memory)
}

export function countLongTermByStatus(
  sqlite: SqliteLike,
  ctx: MemoryContext,
): Record<LongTermStatus, number> {
  const rows = sqlite
    .prepare(
      `SELECT status, count(*) AS n FROM long_term_memory
       WHERE tenant_id = ? AND agent_id = ? GROUP BY status`,
    )
    .all(ctx.tenantId, ctx.agentId) as Array<{ status: string; n: number }>
  const out: Record<LongTermStatus, number> = { active: 0, conflict: 0, forgotten: 0 }
  for (const row of rows) {
    out[String(row.status) as LongTermStatus] = Number(row.n)
  }
  return out
}

export function vectorRowsForMemory(
  sqlite: SqliteLike,
  memoryId: string,
): Array<{ type: string; model: string | null; dim: number }> {
  const rows = sqlite
    .prepare(
      'SELECT embedding_type, embedding_model, dim FROM long_term_memory_vec WHERE memory_id = ?',
    )
    .all(memoryId) as Array<{ embedding_type: string; embedding_model: string | null; dim: number }>
  return rows.map((row) => ({
    type: row.embedding_type,
    model: row.embedding_model,
    dim: Number(row.dim),
  }))
}

export function setRevisionEmbeddingStatus(
  sqlite: SqliteLike,
  revisionId: string,
  status: EmbeddingStatus,
): void {
  sqlite
    .prepare('UPDATE long_term_memory_revision SET embedding_status = ? WHERE id = ?')
    .run(status, revisionId)
}


/** 向量回填：当前 revision 置 ready 并写入向量表。 */
export function applyMemoryEmbedding(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  memoryId: string,
  embedding: number[],
  model: string | null,
): LongTermMemoryView | null {
  const memory = getMemoryRow(sqlite, ctx, memoryId)
  if (!memory) return null
  assertScopeAccess(sqlite, ctx, memory.scopeId, 'write')
  const current = revisionRow(sqlite, memory.currentRevisionId)
  if (!current) return null
  const now = nowIso()
  sqlite
    .prepare("UPDATE long_term_memory_revision SET embedding_status = 'ready', embedding_model = ? WHERE id = ?")
    .run(model, current.id)
  upsertLongTermVector(sqlite, ctx, {
    memoryId,
    scopeId: memory.scopeId,
    embedding,
    model,
    now,
  })
  logOperation(sqlite, ctx, {
    scopeId: memory.scopeId,
    memoryId,
    opType: 'modify',
    opSource: 'reembed',
    detail: { embeddingModel: model, dim: embedding.length },
    now,
  })
  return buildView(sqlite, ctx, memory, now)
}
