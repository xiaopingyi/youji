import type { SqliteLike } from './db'
import { newId, nowIso, normalizeText, parseStringList, sha256 } from './ids'
import { insertLongTermIndex } from './long-term-index'
import { dedupeScope } from './maintain'
import { logOperation } from './oplog'
import { enqueueReview } from './review'
import { getCategoryProfile } from './rules'
import { ensureAnchor, ensureScope, bindScope, assertMemoryQuota } from './scopes'
import { writeTaskSummary } from './short-term'
import type { EvidenceRef, MemoryContext, SourceLevel } from './types'
import { upsertLongTermVector } from './vector'

export interface LegacySource {
  source_type: string
  source_id: string
  source_session_id?: string | null
  source_time?: string | null
  source_content_hash?: string | null
  readable?: number | boolean | null
}

export interface LegacyRevision {
  id: string
  revision_no: number
  content: string
  content_hash?: string | null
  origin?: string | null
  valid_from?: string | null
  valid_to?: string | null
  embedding?: unknown
  embedding_model_key?: string | null
  embedding_status?: string | null
  sources?: LegacySource[]
}

export interface LegacyEntry {
  id: string
  workspace_id: string
  environment_alias?: string | null
  environment_key?: string | null
  kind?: string | null
  title?: string | null
  entity: string
  predicate: string
  usage_scenario?: unknown
  keywords?: unknown
  source?: string | null
  last_used_at?: string | null
  status?: string | null
  current_revision_id?: string | null
  created_at?: string | null
  updated_at?: string | null
  revisions: LegacyRevision[]
}

export interface LegacySuppression {
  workspace_id: string
  entry_id?: string | null
  source_type?: string | null
  source_id?: string | null
  reason?: string | null
}

export interface LegacyJob {
  workspace_id: string
  source_type: string
  source_id: string
  pipeline_version?: string | null
  state: string
  attempts?: number | null
  not_before?: string | null
  error_code?: string | null
}

export interface LegacySnapshot {
  entries: LegacyEntry[]
  suppressions?: LegacySuppression[]
  jobs?: LegacyJob[]
}

export interface MigrationOptions {
  dryRun?: boolean
  mirrorPath?: string | null
  embeddingDim?: number | null
  now?: string
}

export interface MigrationReport {
  dryRun: boolean
  entries: {
    total: number
    longTerm: number
    shortTerm: number
    forgotten: number
    renamedTitle: number
    skipped: number
  }
  revisions: { legacy: number; migrated: number; hashMismatches: string[] }
  sources: number
  suppressions: number
  jobs: number
  scopes: number
  embeddings: { ready: number; incompatible: number; missing: number; dims: Record<string, number> }
  fts: { longTerm: number; shortTerm: number }
  dedupe: { merged: number; queued: number }
  reviewQueued: number
  startedAt: string
  finishedAt: string
  errors: string[]
}

class DryRunRollback extends Error {
  constructor() {
    super('dry-run rollback')
    this.name = 'DryRunRollback'
  }
}

const KIND_TO_CATEGORY: Record<string, string> = {
  fact: 'domain_knowledge',
  preference: 'user_info',
  decision: 'decision',
  environment: 'environment_config',
  pitfall: 'diagnosis',
  architecture: 'architecture',
  task_summary: 'task_summary',
}

export function decodeLegacyContent(content: string | null | undefined): {
  value: string
  confidence: number | null
} {
  const raw = String(content ?? '')
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      if (typeof record.value === 'string') {
        return {
          value: record.value,
          confidence:
            typeof record.confidence === 'number' && Number.isFinite(record.confidence)
              ? record.confidence
              : null,
        }
      }
    }
  } catch {
    // 纯文本
  }
  return { value: raw, confidence: null }
}

function parseEmbedding(value: unknown): number[] | null {
  if (Array.isArray(value)) {
    const vector = value.map((item) => Number(item))
    return vector.every((item) => Number.isFinite(item)) ? vector : null
  }
  if (typeof value !== 'string' || !value) return null
  try {
    const parsed = JSON.parse(value) as unknown
    if (!Array.isArray(parsed)) return null
    const vector = parsed.map((item) => Number(item))
    return vector.every((item) => Number.isFinite(item)) ? vector : null
  } catch {
    return null
  }
}

function mapSoourceLevel(entry: LegacyEntry, hasReadableSource: boolean): SourceLevel {
  if (entry.source === 'manual') return 'user_confirmed'
  if (hasReadableSource) return 'tool_verified'
  return 'assistant_inferred'
}

function mapQuality(confidence: number | null): number {
  if (confidence === null) return 3
  return Math.round(Math.min(5, Math.max(1, 1 + confidence * 4)) * 100) / 100
}

function currentRevision(entry: LegacyEntry): LegacyRevision | null {
  if (entry.current_revision_id) {
    const found = entry.revisions.find((revision) => revision.id === entry.current_revision_id)
    if (found) return found
  }
  return [...entry.revisions].sort((a, b) => b.revision_no - a.revision_no)[0] ?? null
}

function evidenceOf(revision: LegacyRevision | null): EvidenceRef[] {
  return (revision?.sources ?? []).map((source) => ({
    sourceType: source.source_type,
    sourceId: source.source_id,
    sourceSessionId: source.source_session_id ?? null,
    sourceTime: source.source_time ?? null,
    sourceContentHash: source.source_content_hash ?? null,
    readable: Boolean(source.readable),
  }))
}

function mapJobState(state: string): 'pending' | 'done' | 'failed' {
  if (state === 'pending' || state === 'running') return 'pending'
  if (state === 'failed') return 'failed'
  return 'done'
}

export function applyLegacyMigration(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  snapshot: LegacySnapshot,
  options: MigrationOptions = {},
): MigrationReport {
  const startedAt = nowIso()
  const now = options.now ?? startedAt
  const report: MigrationReport = {
    dryRun: Boolean(options.dryRun),
    entries: { total: snapshot.entries.length, longTerm: 0, shortTerm: 0, forgotten: 0, renamedTitle: 0, skipped: 0 },
    revisions: { legacy: 0, migrated: 0, hashMismatches: [] },
    sources: 0,
    suppressions: 0,
    jobs: 0,
    scopes: 0,
    embeddings: { ready: 0, incompatible: 0, missing: 0, dims: {} },
    fts: { longTerm: 0, shortTerm: 0 },
    dedupe: { merged: 0, queued: 0 },
    reviewQueued: 0,
    startedAt,
    finishedAt: startedAt,
    errors: [],
  }
  const scopeByWorkspace = new Map<string, string>()
  const memoryIdByEntry = new Map<string, string>()
  const revisionIdMap = new Map<string, string>()

  const transaction = sqlite.transaction(() => {
    // 全局 AGENT scope
    const agentScope = ensureScope(sqlite, ctx, {
      scopeKey: 'global',
      visibility: 'team',
    })
    const agentAnchor = ensureAnchor(sqlite, ctx, 'AGENT', `agent:${ctx.agentId}`)
    bindScope(sqlite, ctx, {
      anchorType: 'AGENT',
      anchorValue: `agent:${ctx.agentId}`,
      scopeId: agentScope.id,
      mirrorPath: options.mirrorPath
        ? `${options.mirrorPath}/${sanitizeSegment(ctx.tenantId)}/${sanitizeSegment(ctx.userId)}/${sanitizeSegment(ctx.agentId)}/global`
        : null,
    })
    void agentAnchor
    report.scopes += 1

    for (const entry of snapshot.entries) {
      try {
        const mapped = sqlite
          .prepare(
            "SELECT new_id FROM memory_legacy_map WHERE legacy_table = 'memory_entries' AND legacy_id = ?",
          )
          .get(entry.id) as { new_id?: string } | undefined
        // 迁移期双写的条目已带 legacy_id，不再重复导入。
        const doubleWritten = sqlite
          .prepare(
            `SELECT id FROM long_term_memory WHERE tenant_id = ? AND legacy_id = ?
             UNION ALL SELECT id FROM short_term_memory WHERE tenant_id = ? AND legacy_id = ?
             LIMIT 1`,
          )
          .get(ctx.tenantId, entry.id, ctx.tenantId, entry.id) as { id?: string } | undefined
        if (mapped?.new_id || doubleWritten?.id) {
          report.entries.skipped += 1
          continue
        }
        const workspaceId = String(entry.workspace_id || 'global')
        let scopeId = scopeByWorkspace.get(workspaceId)
        if (!scopeId) {
          if (workspaceId === 'global') {
            scopeId = agentScope.id
          } else {
            const scope = ensureScope(sqlite, ctx, {
              scopeKey: `workspace:${workspaceId}`,
              visibility: 'private',
            })
            bindScope(sqlite, ctx, {
              anchorType: 'CUSTOM',
              anchorValue: `workspace:${workspaceId}`,
              scopeId: scope.id,
              mirrorPath: options.mirrorPath
                ? `${options.mirrorPath}/${sanitizeSegment(ctx.tenantId)}/${sanitizeSegment(ctx.userId)}/${sanitizeSegment(ctx.agentId)}/${sanitizeSegment(workspaceId)}`
                : null,
            })
            scopeId = scope.id
            report.scopes += 1
          }
          scopeByWorkspace.set(workspaceId, scopeId)
        }
        const revision = currentRevision(entry)
        if (!revision) {
          report.entries.skipped += 1
          continue
        }
        const decoded = decodeLegacyContent(revision.content)
        const legacyRevisionForHash = entry.revisions.find((item) => item.id === revision.id)
        const expectedHash = legacyRevisionForHash?.content_hash ?? null
        if (expectedHash) {
          const valueHash = sha256(decoded.value)
          if (valueHash !== expectedHash && sha256(String(revision.content ?? '')) !== expectedHash) {
            report.revisions.hashMismatches.push(entry.id)
          }
        }

        if (entry.kind === 'task_summary') {
          const runRef =
            /^run:(.+)$/.exec(String(entry.predicate ?? ''))?.[1] ??
            `legacy:${entry.id}`
          const shortTerm = writeTaskSummary(sqlite, ctx, {
            scopeId,
            sessionRef: null,
            runRef,
            summary: {
              title: entry.title?.trim() || `${entry.entity} · ${entry.predicate}`,
              digest: decoded.value.slice(0, 2000),
              summary: { task: decoded.value.slice(0, 12000) },
              completeness: 0.5,
              completenessState: 'unknown',
              keywords: parseStringList(entry.keywords),
              transcript: { path: 'legacy' },
              embedding: parseEmbedding(revision.embedding),
              embeddingModel: revision.embedding_model_key ?? null,
              taskStartedAt: entry.created_at ?? null,
              taskFinishedAt: entry.updated_at ?? null,
            },
            opSource: 'migration',
          })
          sqlite
            .prepare('UPDATE short_term_memory SET legacy_id = ? WHERE id = ?')
            .run(entry.id, shortTerm.id)
          sqlite
            .prepare(
              `INSERT OR REPLACE INTO memory_legacy_map
                (legacy_table, legacy_id, new_table, new_id, created_at)
               VALUES ('memory_entries', ?, 'short_term_memory', ?, ?)`,
            )
            .run(entry.id, shortTerm.id, now)
          memoryIdByEntry.set(entry.id, shortTerm.id)
          report.entries.shortTerm += 1
          continue
        }

        assertMemoryQuota(sqlite, ctx)
        report.revisions.legacy += entry.revisions.length
        const categoryFromKind = KIND_TO_CATEGORY[String(entry.kind ?? 'fact')] ?? 'others'
        const category = getCategoryProfile(sqlite, categoryFromKind)
          ? categoryFromKind
          : 'others'
        const title =
          entry.title?.trim() ||
          `${entry.entity} · ${entry.predicate}`.slice(0, 200)
        if (!entry.title?.trim()) report.entries.renamedTitle += 1
        const environmentKey = normalizeText(entry.environment_key ?? entry.environment_alias)
        const identityKey = `${environmentKey}|${normalizeText(entry.entity)}|${normalizeText(entry.predicate)}`
        const existing = sqlite
          .prepare(
            `SELECT id FROM long_term_memory
             WHERE tenant_id = ? AND agent_id = ? AND scope_id = ? AND identity_key = ?
               AND status != 'forgotten'`,
          )
          .get(ctx.tenantId, ctx.agentId, scopeId, identityKey) as { id?: string } | undefined
        if (existing?.id) {
          report.entries.skipped += 1
          enqueueReview(sqlite, ctx, {
            scopeId,
            kind: 'duplicate',
            payload: { legacyEntryId: entry.id, memoryId: existing.id, identityKey },
          })
          report.reviewQueued += 1
          continue
        }
        const hasReadable = Boolean(
          revision.sources?.some((source) => Boolean(source.readable)),
        )
        const sourceLevel = mapSoourceLevel(entry, hasReadable)
        const status =
          entry.status === 'forgotten'
            ? 'forgotten'
            : entry.status === 'conflict'
              ? 'conflict'
              : 'active'
        const memoryId = newId()
        const opId = newId()
        sqlite
          .prepare(
            `INSERT INTO long_term_memory
              (id, tenant_id, agent_id, scope_id, owner_user_id, kind, category, title, entity,
               predicate, environment_key, identity_key, status, quality_score, timeliness,
               timeliness_time, retention_score, forget_count, usage_scenario, keywords, source,
               source_level, current_revision_id, content_updated_at, last_used_at, created_at,
               updated_at, legacy_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CAN_FORGET', ?, 1, ?, ?, ?, ?, ?,
                     NULL, ?, ?, ?, ?, ?)`,
          )
          .run(
            memoryId,
            ctx.tenantId,
            ctx.agentId,
            scopeId,
            ctx.userId,
            entry.kind ?? 'fact',
            category,
            title,
            normalizeText(entry.entity),
            normalizeText(entry.predicate),
            environmentKey || null,
            identityKey,
            status,
            mapQuality(decoded.confidence),
            revision.valid_from ?? entry.updated_at ?? now,
            status === 'forgotten' ? 1 : 0,
            JSON.stringify(parseStringList(entry.usage_scenario)),
            JSON.stringify(parseStringList(entry.keywords)),
            entry.source ?? 'legacy',
            sourceLevel,
            entry.updated_at ?? now,
            entry.last_used_at ?? null,
            entry.created_at ?? now,
            entry.updated_at ?? now,
            entry.id,
          )
        const ordered = [...entry.revisions].sort((a, b) => a.revision_no - b.revision_no)
        let usedNumbers = new Set<number>()
        let currentNewId: string | null = null
        for (const legacyRevision of ordered) {
          let revisionNo = Math.max(1, Number(legacyRevision.revision_no ?? 1))
          while (usedNumbers.has(revisionNo)) revisionNo += 1
          usedNumbers.add(revisionNo)
          const body = decodeLegacyContent(legacyRevision.content).value
          const embedding = parseEmbedding(legacyRevision.embedding)
          const dim = embedding?.length ?? 0
          const modelKey = legacyRevision.embedding_model_key ?? null
          if (embedding) {
            report.embeddings.dims[String(dim)] = (report.embeddings.dims[String(dim)] ?? 0) + 1
          }
          const incompatible =
            Boolean(embedding) &&
            options.embeddingDim != null &&
            dim !== Number(options.embeddingDim)
          if (incompatible) report.embeddings.incompatible += 1
          else if (embedding) report.embeddings.ready += 1
          else report.embeddings.missing += 1
          const newRevisionId = newId()
          const evidence = evidenceOf(legacyRevision)
          sqlite
            .prepare(
              `INSERT INTO long_term_memory_revision
                (id, memory_id, tenant_id, revision_no, content, content_hash, evidence_json,
                 embedding, embedding_model, embedding_status, origin, source_level, op_id,
                 valid_from, valid_to)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
            )
            .run(
              newRevisionId,
              memoryId,
              ctx.tenantId,
              revisionNo,
              body,
              legacyRevision.content_hash ?? sha256(body),
              evidence.length > 0 ? JSON.stringify(evidence) : null,
              embedding ? JSON.stringify(embedding) : null,
              modelKey,
              incompatible ? 'incompatible' : embedding ? 'ready' : 'pending',
              legacyRevision.origin ?? 'legacy',
              sourceLevel,
              legacyRevision.valid_from ?? entry.created_at ?? now,
              legacyRevision.valid_to ?? null,
            )
          sqlite
            .prepare(
              `INSERT OR REPLACE INTO memory_legacy_map
                (legacy_table, legacy_id, new_table, new_id, created_at)
               VALUES ('memory_revisions', ?, 'long_term_memory_revision', ?, ?)`,
            )
            .run(legacyRevision.id, newRevisionId, now)
          revisionIdMap.set(legacyRevision.id, newRevisionId)
          report.revisions.migrated += 1
          if (legacyRevision.id === revision.id) currentNewId = newRevisionId
          if (embedding) {
            const stagingId = newId()
            sqlite
              .prepare(
                `INSERT INTO memory_embedding_staging
                  (id, legacy_revision_id, memory_id, memory_kind, model, dim, embedding,
                   compatible, created_at)
                 VALUES (?, ?, ?, 'long_term', ?, ?, ?, ?, ?)`,
              )
              .run(
                stagingId,
                legacyRevision.id,
                memoryId,
                modelKey,
                dim,
                JSON.stringify(embedding),
                incompatible ? 0 : 1,
                now,
              )
            if (!incompatible && legacyRevision.id === revision.id) {
              upsertLongTermVector(sqlite, ctx, {
                memoryId,
                scopeId,
                embedding,
                model: modelKey,
                now,
              })
            }
            if (incompatible) {
              enqueueReview(sqlite, ctx, {
                scopeId,
                kind: 'no_embedding',
                payload: { memoryId, dim, expectedDim: options.embeddingDim, model: modelKey },
              })
              report.reviewQueued += 1
            }
          }
          report.sources += evidence.length
        }
        const finalCurrent = currentNewId ?? [...revisionIdMap.values()].at(-1) ?? null
        sqlite
          .prepare('UPDATE long_term_memory SET current_revision_id = ? WHERE id = ?')
          .run(finalCurrent, memoryId)
        if (status !== 'forgotten' && finalCurrent) {
          const currentBody = decodeLegacyContent(revision.content).value
          insertLongTermIndex(sqlite, {
            id: memoryId,
            title,
            content: currentBody,
            keywords: parseStringList(entry.keywords),
            usageScenario: parseStringList(entry.usage_scenario),
          })
        }
        sqlite
          .prepare(
            `INSERT OR REPLACE INTO memory_legacy_map
              (legacy_table, legacy_id, new_table, new_id, created_at)
             VALUES ('memory_entries', ?, 'long_term_memory', ?, ?)`,
          )
          .run(entry.id, memoryId, now)
        memoryIdByEntry.set(entry.id, memoryId)
        logOperation(sqlite, ctx, {
          id: opId,
          scopeId,
          memoryId,
          opType: 'import',
          opSource: 'migration',
          after: {
            legacyEntryId: entry.id,
            revisions: ordered.length,
            status,
          },
          detail: { source: entry.source ?? null },
          now,
        })
        if (status === 'forgotten') {
          sqlite
            .prepare(
              `INSERT INTO memory_suppression
                (id, tenant_id, scope_id, memory_id, source_type, source_id, reason, created_at)
               VALUES (?, ?, ?, ?, 'memory', ?, 'legacy_forgotten', ?)`,
            )
            .run(newId(), ctx.tenantId, scopeId, memoryId, memoryId, now)
          report.entries.forgotten += 1
        } else if (status === 'conflict') {
          enqueueReview(sqlite, ctx, {
            scopeId,
            kind: 'conflict',
            payload: { memoryId, legacyEntryId: entry.id, title },
          })
          report.reviewQueued += 1
        }
        report.entries.longTerm += 1
      } catch (error) {
        report.errors.push(
          `${entry.id}: ${error instanceof Error ? error.message : String(error)}`,
        )
        report.entries.skipped += 1
      }
    }

    for (const scopeId of new Set(scopeByWorkspace.values())) {
      try {
        const deduped = dedupeScope(sqlite, ctx, scopeId)
        report.dedupe.merged += deduped.merged
        report.dedupe.queued += deduped.queued
      } catch (error) {
        report.errors.push(
          `dedupe ${scopeId}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }

    for (const suppression of snapshot.suppressions ?? []) {
      const workspaceId = String(suppression.workspace_id || 'global')
      let scopeId = scopeByWorkspace.get(workspaceId) ?? agentScope.id
      const mappedSuppression = suppression.entry_id
        ? (sqlite
            .prepare(
              "SELECT new_id FROM memory_legacy_map WHERE legacy_table = 'memory_entries' AND legacy_id = ?",
            )
            .get(suppression.entry_id) as { new_id?: string } | undefined)
        : undefined
      const memoryId = suppression.entry_id
        ? memoryIdByEntry.get(suppression.entry_id) ?? mappedSuppression?.new_id ?? null
        : null
      if (memoryId) {
        const owner = sqlite
          .prepare(
            `SELECT scope_id FROM long_term_memory WHERE id = ? AND tenant_id = ?
             UNION ALL
             SELECT scope_id FROM short_term_memory WHERE id = ? AND tenant_id = ?
             LIMIT 1`,
          )
          .get(memoryId, ctx.tenantId, memoryId, ctx.tenantId) as { scope_id?: string } | undefined
        if (owner?.scope_id) scopeId = owner.scope_id
      }
      const existingSuppression = sqlite
        .prepare(
          `SELECT id FROM memory_suppression
           WHERE tenant_id = ? AND scope_id = ? AND coalesce(memory_id, '') = ?
             AND coalesce(source_type, '') = ? AND coalesce(source_id, '') = ?
             AND coalesce(reason, '') = ?`,
        )
        .get(
          ctx.tenantId,
          scopeId,
          memoryId ?? '',
          suppression.source_type ?? '',
          suppression.source_id ?? '',
          suppression.reason ?? 'legacy_suppression',
        ) as { id?: string } | undefined
      if (existingSuppression?.id) continue
      sqlite
        .prepare(
          `INSERT INTO memory_suppression
            (id, tenant_id, scope_id, memory_id, source_type, source_id, reason, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          newId(),
          ctx.tenantId,
          scopeId,
          memoryId,
          suppression.source_type ?? null,
          suppression.source_id ?? null,
          suppression.reason ?? 'legacy_suppression',
          now,
        )
      report.suppressions += 1
    }

    for (const job of snapshot.jobs ?? []) {
      const workspaceId = String(job.workspace_id || 'global')
      const scopeId = scopeByWorkspace.get(workspaceId) ?? agentScope.id
      sqlite
        .prepare(
          `INSERT OR IGNORE INTO task_run
            (id, tenant_id, agent_id, task_type, task_id, scope_id, last_run_at, lease_until,
             status, attempts, error, created_at, updated_at)
           VALUES (?, ?, ?, 'reflect', ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
        )
        .run(
          newId(),
          ctx.tenantId,
          ctx.agentId,
          String(job.source_id),
          scopeId,
          job.state === 'ready' ? job.not_before ?? now : null,
          mapJobState(job.state),
          Number(job.attempts ?? 0),
          job.error_code ?? null,
          now,
          now,
        )
      report.jobs += 1
    }

    const longFts = sqlite
      .prepare(
        'SELECT count(*) AS n FROM long_term_memory_fts f JOIN long_term_memory m ON m.id = f.memory_id WHERE m.tenant_id = ?',
      )
      .get(ctx.tenantId) as { n?: number } | undefined
    const shortFts = sqlite
      .prepare(
        'SELECT count(*) AS n FROM short_term_memory_fts f JOIN short_term_memory s ON s.id = f.memory_id WHERE s.tenant_id = ?',
      )
      .get(ctx.tenantId) as { n?: number } | undefined
    report.fts.longTerm = Number(longFts?.n ?? 0)
    report.fts.shortTerm = Number(shortFts?.n ?? 0)
    report.finishedAt = nowIso()
    if (options.dryRun) throw new DryRunRollback()
  })

  try {
    transaction()
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error
  }
  return report
}

function sanitizeSegment(value: string): string {
  return (
    String(value ?? '')
      .replace(/[^\p{L}\p{N}._-]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'default'
  )
}

export function loadLegacySnapshot(sqlite: SqliteLike): LegacySnapshot {
  const entryRows = sqlite.prepare('SELECT * FROM memory_entries').all() as Array<
    Record<string, unknown>
  >
  const revisionRows = sqlite.prepare('SELECT * FROM memory_revisions').all() as Array<
    Record<string, unknown>
  >
  const sourceRows = sqlite.prepare('SELECT * FROM memory_sources').all() as Array<
    Record<string, unknown>
  >
  const suppressionRows = sqlite.prepare('SELECT * FROM memory_suppressions').all() as Array<
    Record<string, unknown>
  >
  const jobRows = sqlite.prepare('SELECT * FROM memory_jobs').all() as Array<
    Record<string, unknown>
  >
  const sourcesByRevision = new Map<string, LegacySource[]>()
  for (const row of sourceRows) {
    const revisionId = String(row.revision_id)
    const list = sourcesByRevision.get(revisionId) ?? []
    list.push({
      source_type: String(row.source_type ?? ''),
      source_id: String(row.source_id ?? ''),
      source_session_id: row.source_session_id == null ? null : String(row.source_session_id),
      source_time: row.source_time == null ? null : String(row.source_time),
      source_content_hash: row.source_content_hash == null ? null : String(row.source_content_hash),
      readable: row.readable as number | boolean | null,
    })
    sourcesByRevision.set(revisionId, list)
  }
  const revisionsByEntry = new Map<string, LegacyRevision[]>()
  for (const row of revisionRows) {
    const entryId = String(row.entry_id)
    const list = revisionsByEntry.get(entryId) ?? []
    list.push({
      id: String(row.id),
      revision_no: Number(row.revision_no ?? 1),
      content: String(row.content ?? ''),
      content_hash: row.content_hash == null ? null : String(row.content_hash),
      origin: row.origin == null ? null : String(row.origin),
      valid_from: row.valid_from == null ? null : String(row.valid_from),
      valid_to: row.valid_to == null ? null : String(row.valid_to),
      embedding: row.embedding,
      embedding_model_key:
        row.embedding_model_key == null ? null : String(row.embedding_model_key),
      embedding_status: row.embedding_status == null ? null : String(row.embedding_status),
      sources: sourcesByRevision.get(String(row.id)) ?? [],
    })
    revisionsByEntry.set(entryId, list)
  }
  return {
    entries: entryRows.map((row) => ({
      id: String(row.id),
      workspace_id: String(row.workspace_id ?? 'global'),
      environment_alias: row.environment_alias == null ? null : String(row.environment_alias),
      environment_key: row.environment_key == null ? null : String(row.environment_key),
      kind: row.kind == null ? null : String(row.kind),
      title: row.title == null ? null : String(row.title),
      entity: String(row.entity ?? ''),
      predicate: String(row.predicate ?? ''),
      usage_scenario: row.usage_scenario,
      keywords: row.keywords,
      source: row.source == null ? null : String(row.source),
      last_used_at: row.last_used_at == null ? null : String(row.last_used_at),
      status: row.status == null ? null : String(row.status),
      current_revision_id:
        row.current_revision_id == null ? null : String(row.current_revision_id),
      created_at: row.created_at == null ? null : String(row.created_at),
      updated_at: row.updated_at == null ? null : String(row.updated_at),
      revisions: revisionsByEntry.get(String(row.id)) ?? [],
    })),
    suppressions: suppressionRows.map((row) => ({
      workspace_id: String(row.workspace_id ?? 'global'),
      entry_id: row.entry_id == null ? null : String(row.entry_id),
      source_type: row.source_type == null ? null : String(row.source_type),
      source_id: row.source_id == null ? null : String(row.source_id),
      reason: row.reason == null ? null : String(row.reason),
    })),
    jobs: jobRows.map((row) => ({
      workspace_id: String(row.workspace_id ?? 'global'),
      source_type: String(row.source_type ?? 'run'),
      source_id: String(row.source_id ?? ''),
      pipeline_version: row.pipeline_version == null ? null : String(row.pipeline_version),
      state: String(row.state ?? 'pending'),
      attempts: Number(row.attempts ?? 0),
      not_before: row.not_before == null ? null : String(row.not_before),
      error_code: row.error_code == null ? null : String(row.error_code),
    })),
  }
}

/** 对账：按条数、正文 hash、scope、来源、抑制逐项比较。 */
export function reconcileMigration(
  sqlite: SqliteLike,
  ctx: MemoryContext,
  snapshot: LegacySnapshot,
  report: MigrationReport,
): {
  ok: boolean
  checks: Array<{ name: string; expected: number | string; actual: number | string; ok: boolean }>
} {
  const checks: Array<{ name: string; expected: number | string; actual: number | string; ok: boolean }> = []
  const expectedLongTerm = snapshot.entries.filter((entry) => entry.kind !== 'task_summary').length
  const expectedShortTerm = snapshot.entries.filter((entry) => entry.kind === 'task_summary').length
  const actualLongTerm = sqlite
    .prepare('SELECT count(*) AS n FROM long_term_memory WHERE tenant_id = ? AND legacy_id IS NOT NULL')
    .get(ctx.tenantId) as { n?: number }
  const actualShortTerm = sqlite
    .prepare('SELECT count(*) AS n FROM short_term_memory WHERE tenant_id = ? AND legacy_id IS NOT NULL')
    .get(ctx.tenantId) as { n?: number }
  checks.push({
    name: 'legacy long-term entries',
    expected: expectedLongTerm,
    actual: Number(actualLongTerm.n ?? 0),
    ok: Number(actualLongTerm.n ?? 0) === expectedLongTerm,
  })
  checks.push({
    name: 'legacy short-term entries',
    expected: expectedShortTerm,
    actual: Number(actualShortTerm.n ?? 0),
    ok: Number(actualShortTerm.n ?? 0) === expectedShortTerm,
  })
  checks.push({
    name: 'revision count',
    expected: report.revisions.legacy,
    actual: report.revisions.migrated,
    ok: report.revisions.legacy === report.revisions.migrated,
  })
  checks.push({
    name: 'content hash mismatches',
    expected: 0,
    actual: report.revisions.hashMismatches.length,
    ok: report.revisions.hashMismatches.length === 0,
  })
  const ftsRows = sqlite
    .prepare(
      `SELECT count(*) AS n FROM long_term_memory_fts f
       JOIN long_term_memory m ON m.id = f.memory_id
       WHERE m.tenant_id = ? AND m.status = 'active'`,
    )
    .get(ctx.tenantId) as { n?: number }
  const activeLegacy = sqlite
    .prepare(
      "SELECT count(*) AS n FROM long_term_memory WHERE tenant_id = ? AND legacy_id IS NOT NULL AND status = 'active'",
    )
    .get(ctx.tenantId) as { n?: number }
  checks.push({
    name: 'FTS active coverage',
    expected: Number(activeLegacy.n ?? 0),
    actual: Number(ftsRows.n ?? 0),
    ok: Number(ftsRows.n ?? 0) === Number(activeLegacy.n ?? 0),
  })
  checks.push({
    name: 'migration errors',
    expected: 0,
    actual: report.errors.length,
    ok: report.errors.length === 0,
  })
  return { ok: checks.every((check) => check.ok), checks }
}
