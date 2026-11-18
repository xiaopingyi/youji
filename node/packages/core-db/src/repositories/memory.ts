/**
 * 项目记忆仓储：memory_entries / memory_revisions / memory_sources / memory_suppressions。
 *
 * 对齐 backend/src/ops_agent/repositories/memory.py：
 * - 事实身份是 (workspace_id, environment_key, entity, predicate)；entity/predicate 归一化为
 *   去空白、小写、空格压缩后的文本，由 uq_memory_entries_identity 兜底唯一；
 * - entry 只保存身份与 current_revision_id，正文和证据都按 revision 不可变追加；
 * - 更新 = 追加 revision、关闭旧版本 valid_to、把 current_revision_id 指向新版本；
 * - 确认 = 把指定（默认当前）版本设为当前并恢复 active；
 * - 遗忘 = status='forgotten' + 关闭版本有效期 + 写 entry 级与证据级 memory_suppressions；
 * - 冲突只做提示（detectMemoryConflict 返回提示对象，不抛错），由调用方决定是否写入。
 *
 * v1 契约没有 confidence 列：confidence 与正文一起写进 revision.content 的 JSON 信封，
 * 对外统一用 value/confidence 读取；纯文本旧数据按原值解码，保证与 Python 写入的数据兼容。
 *
 * 返回 camelCase 行对象；snake_case 的 HTTP 视图映射由上层负责。
 */
import { createHash, randomUUID } from 'node:crypto'
import { and, asc, desc, eq, inArray, isNull, ne, sql, type SQL } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { workspaces } from '../schema'
import {
  memoryEntries,
  memoryRevisions,
  memorySources,
  memorySuppressions,
} from '../schema.generated'
import { sqliteNow } from './runs'

export type MemoryEntryRow = typeof memoryEntries.$inferSelect
export type MemoryRevisionRow = typeof memoryRevisions.$inferSelect
export type MemorySourceRow = typeof memorySources.$inferSelect
export type MemorySuppressionRow = typeof memorySuppressions.$inferSelect

export const MEMORY_STATUS_ACTIVE = 'active'
export const MEMORY_STATUS_CONFLICT = 'conflict'
export const MEMORY_STATUS_FORGOTTEN = 'forgotten'
export const MEMORY_KIND_FACT = 'fact'
export const MEMORY_ORIGIN_MANUAL = 'manual'
export const MEMORY_SOURCE_MANUAL = 'manual'
export const EMBEDDING_STATUS_PENDING = 'pending'
export const EMBEDDING_STATUS_READY = 'ready'
export const EMBEDDING_STATUS_CONFLICT = 'conflict'
export const FORGET_REASON = 'user_forgot'
export const DEFAULT_MEMORY_CONFIDENCE = 0.5

export class MemoryValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MemoryValidationError'
  }
}

/** entry + 当前版本解码后的正文，避免调用方自己解析 content。 */
export interface MemoryEntryView extends MemoryEntryRow {
  value: string | null
  confidence: number | null
  revisionNo: number | null
  usageScenarios: string[]
  keywordList: string[]
}

export interface MemoryRevisionContent {
  value: string
  confidence: number | null
}

export interface MemoryIdentityInput {
  workspaceId: string
  entity: string
  predicate: string
  environmentAlias?: string | null
}

export interface CreateMemoryEntryInput extends MemoryIdentityInput {
  value: string
  confidence: number
  sourceSessionId?: string | null
  kind?: string | null
  title?: string | null
  usageScenario?: string[] | null
  keywords?: string[] | null
  source?: string | null
  origin?: string | null
  sourceType?: string | null
  sourceId?: string | null
  sourceTime?: string | null
  sourceContentHash?: string | null
  status?: string | null
  embedding?: number[] | null
  embeddingModelKey?: string | null
}

export interface ListMemoryEntriesOptions {
  workspaceId: string
  /** 默认 false：不返回 forgotten（归档/失效）条目。 */
  includeArchived?: boolean
  /** 同时返回全局记忆（workspace_id='global'）。 */
  includeGlobal?: boolean
  kind?: string | null
  environmentAlias?: string | null
  /** 关键词过滤：标题/对象/属性/正文/关键词任一命中。 */
  query?: string | null
}

export interface SearchMemoryOptions {
  workspaceId: string
  query: string
  limit?: number
  includeGlobal?: boolean
  environmentAlias?: string | null
  /** 查询向量；为空时仅关键词召回。 */
  embedding?: number[] | null
}

export interface MemorySearchHit extends MemoryEntryView {
  score: number
  keywordScore: number
  vectorScore: number
}

export interface GetMemoryEntryOptions {
  /** 给了工作区时，跨工作区的条目按不存在处理（HTTP 层映射 404）。 */
  workspaceId?: string
}

export interface ReviseMemoryEntryOptions {
  confidence?: number | null
  origin?: string | null
  sourceType?: string | null
  sourceId?: string | null
  sourceTime?: string | null
  sourceContentHash?: string | null
  /** conflict：新增版本但保持当前版本不变，条目标记为冲突。 */
  status?: 'active' | 'conflict'
  embedding?: number[] | null
  embeddingModelKey?: string | null
}

export interface ConfirmMemoryEntryOptions {
  workspaceId?: string
  revisionId?: string | null
}

export interface ForgetMemoryEntryOptions {
  workspaceId?: string
  reason?: string | null
}

export interface AddMemorySourceInput {
  sourceType: string
  sourceId: string
  sourceSessionId?: string | null
  sourceTime?: string | null
  sourceContentHash?: string | null
  readable?: boolean
}

export interface SuppressMemoryInput {
  workspaceId: string
  entryId?: string | null
  sourceType?: string | null
  sourceId?: string | null
  reason?: string | null
}

export interface ListSuppressionsOptions {
  workspaceId: string
  entryId?: string | null
  sourceType?: string | null
  sourceId?: string | null
}

export interface MemoryConflictInput extends MemoryIdentityInput {
  value: string
}

/** 冲突提示：不抛错，由调用方决定继续写入（转 conflict）还是改走 revise。 */
export interface MemoryConflictHint {
  hasConflict: boolean
  entryId: string | null
  existingValue: string | null
  existingStatus: string | null
  message: string | null
}

/** 与 Python `_normalize_identity` 一致：小写、按空白压缩、最多 200 字符。 */
export function normalizeMemoryIdentity(value: string | null | undefined): string {
  return String(value ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .join(' ')
    .slice(0, 200)
}

export function hashMemoryValue(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** revision.content 统一为 JSON 信封；兼容 Python 写入的纯文本 content。 */
export function encodeMemoryRevisionContent(value: string, confidence: number | null): string {
  return JSON.stringify({ value, confidence })
}

export function decodeMemoryRevisionContent(
  content: string | null | undefined,
): MemoryRevisionContent {
  const raw = content ?? ''
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      if (typeof record.value === 'string') {
        const confidence = record.confidence
        return {
          value: record.value,
          confidence:
            typeof confidence === 'number' && Number.isFinite(confidence) ? confidence : null,
        }
      }
    }
  } catch {
    // 旧数据或外部写入的纯文本：按原值返回。
  }
  return { value: raw, confidence: null }
}

export function parseMemoryList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => String(item ?? '').trim()).filter(Boolean).slice(0, 20)
  }
  const raw = String(value ?? '').trim()
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (Array.isArray(parsed)) {
      return parsed.map((item) => String(item ?? '').trim()).filter(Boolean).slice(0, 20)
    }
  } catch {
    // 兼容逗号/换行分隔的历史值
  }
  return raw
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 20)
}

function encodeMemoryList(value: string[] | null | undefined): string | null {
  const items = parseMemoryList(value ?? [])
  return items.length > 0 ? JSON.stringify(items) : null
}

function memorySearchText(entry: MemoryEntryRow, value: string | null): string {
  return [
    entry.title ?? '',
    entry.entity,
    entry.predicate,
    value ?? '',
    ...parseMemoryList(entry.keywords),
    ...parseMemoryList(entry.usageScenario),
  ]
    .join(' ')
    .toLowerCase()
}

function tokenizeQuery(query: string): string[] {
  const normalized = query.toLowerCase()
  const words = normalized
    .split(/[^\p{L}\p{N}_-]+/u)
    .map((item) => item.trim())
    .filter((item) => item.length >= 2)
  const grams: string[] = []
  const compact = normalized.replace(/\s+/g, '')
  for (let index = 0; index + 1 < compact.length; index += 1) {
    grams.push(compact.slice(index, index + 2))
  }
  return [...new Set([...words, ...grams])].slice(0, 60)
}

function keywordScore(text: string, tokens: string[]): number {
  if (!text || tokens.length === 0) return 0
  let score = 0
  for (const token of tokens) {
    if (!token) continue
    let from = 0
    let count = 0
    while (count < 4) {
      const at = text.indexOf(token, from)
      if (at < 0) break
      count += 1
      from = at + token.length
    }
    if (count > 0) score += 1 + Math.log2(count + 1) + Math.min(token.length, 8) / 16
  }
  return score
}

function cosine(a: number[], b: number[]): number {
  const size = Math.min(a.length, b.length)
  if (size === 0) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let index = 0; index < size; index += 1) {
    const x = a[index] ?? 0
    const y = b[index] ?? 0
    dot += x * y
    na += x * x
    nb += y * y
  }
  if (na === 0 || nb === 0) return 0
  return dot / Math.sqrt(na * nb)
}

function parseEmbedding(value: unknown): number[] | null {
  if (Array.isArray(value)) return value.map((item) => Number(item))
  if (typeof value !== 'string' || !value) return null
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed) ? parsed.map((item) => Number(item)) : null
  } catch {
    return null
  }
}

function requireNonEmpty(value: string | null | undefined, message: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) throw new MemoryValidationError(message)
  return text
}

function normalizeConfidence(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new MemoryValidationError('confidence 必须是 0 到 1 之间的数字')
  }
  return value
}

function identityConditions(input: MemoryIdentityInput): SQL[] {
  return [
    eq(memoryEntries.workspaceId, input.workspaceId),
    eq(memoryEntries.environmentKey, normalizeMemoryIdentity(input.environmentAlias)),
    eq(memoryEntries.entity, normalizeMemoryIdentity(input.entity)),
    eq(memoryEntries.predicate, normalizeMemoryIdentity(input.predicate)),
  ]
}

function getEntryRow(db: OpsDatabase, entryId: string): MemoryEntryRow | null {
  return (
    (db.select().from(memoryEntries).where(eq(memoryEntries.id, entryId)).get() as
      MemoryEntryRow | undefined) ?? null
  )
}

function getRevisionRow(tx: any, revisionId: string): MemoryRevisionRow | null {
  return (
    (tx.select().from(memoryRevisions).where(eq(memoryRevisions.id, revisionId)).get() as
      MemoryRevisionRow | undefined) ?? null
  )
}

function nextRevisionNo(tx: any, entryId: string): number {
  const row = tx
    .select({ value: sql<number>`coalesce(max(${memoryRevisions.revisionNo}), 0)` })
    .from(memoryRevisions)
    .where(eq(memoryRevisions.entryId, entryId))
    .get() as { value: number } | undefined
  return Number(row?.value ?? 0) + 1
}

function insertRevisionTx(
  tx: any,
  entryId: string,
  input: {
    value: string
    confidence: number | null
    origin: string
    validFrom: string
    embeddingStatus?: string
    embedding?: number[] | null
    embeddingModelKey?: string | null
  },
): MemoryRevisionRow {
  const revisionId = randomUUID()
  tx.insert(memoryRevisions)
    .values({
      id: revisionId,
      entryId,
      revisionNo: nextRevisionNo(tx, entryId),
      content: encodeMemoryRevisionContent(input.value, input.confidence),
      contentHash: hashMemoryValue(input.value),
      origin: input.origin,
      validFrom: input.validFrom,
      validTo: null,
      embedding: input.embedding ?? null,
      embeddingModelKey: input.embeddingModelKey ?? '',
      embeddingStatus:
        input.embeddingStatus ??
        (input.embedding ? EMBEDDING_STATUS_READY : EMBEDDING_STATUS_PENDING),
    })
    .run()
  return getRevisionRow(tx, revisionId) as MemoryRevisionRow
}

/** 关闭 entry 下所有未结束版本；newRevisionId 传 null 表示全部关闭（遗忘场景）。 */
function closeOpenRevisionsTx(
  tx: any,
  entryId: string,
  now: string,
  keepRevisionId: string | null,
): void {
  const conditions: SQL[] = [eq(memoryRevisions.entryId, entryId), isNull(memoryRevisions.validTo)]
  if (keepRevisionId !== null) {
    conditions.push(ne(memoryRevisions.id, keepRevisionId))
  }
  tx.update(memoryRevisions)
    .set({ validTo: now })
    .where(and(...conditions))
    .run()
}

function insertSourceTx(
  tx: any,
  revisionId: string,
  input: {
    sourceType: string
    sourceId: string
    sourceSessionId: string | null
    sourceTime: string | null
    sourceContentHash: string | null
    readable: boolean
  },
): MemorySourceRow {
  const existing = tx
    .select()
    .from(memorySources)
    .where(
      and(
        eq(memorySources.revisionId, revisionId),
        eq(memorySources.sourceType, input.sourceType),
        eq(memorySources.sourceId, input.sourceId),
      ),
    )
    .get() as MemorySourceRow | undefined
  if (existing !== undefined) {
    if (input.readable && !existing.readable) {
      tx.update(memorySources)
        .set({ readable: true })
        .where(eq(memorySources.id, existing.id))
        .run()
      return { ...existing, readable: true }
    }
    return existing
  }
  const inserted = tx
    .insert(memorySources)
    .values({
      revisionId,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      sourceSessionId: input.sourceSessionId,
      sourceTime: input.sourceTime,
      sourceContentHash: input.sourceContentHash,
      readable: input.readable,
    })
    .run()
  return tx
    .select()
    .from(memorySources)
    .where(eq(memorySources.id, Number(inserted.lastInsertRowid)))
    .get() as MemorySourceRow
}

function insertSuppressionTx(
  tx: any,
  input: {
    workspaceId: string
    entryId: string | null
    sourceType: string | null
    sourceId: string | null
    reason: string | null
  },
): MemorySuppressionRow {
  const conditions: SQL[] = [eq(memorySuppressions.workspaceId, input.workspaceId)]
  conditions.push(
    input.entryId === null
      ? isNull(memorySuppressions.entryId)
      : eq(memorySuppressions.entryId, input.entryId),
  )
  conditions.push(
    input.sourceType === null
      ? isNull(memorySuppressions.sourceType)
      : eq(memorySuppressions.sourceType, input.sourceType),
  )
  conditions.push(
    input.sourceId === null
      ? isNull(memorySuppressions.sourceId)
      : eq(memorySuppressions.sourceId, input.sourceId),
  )
  if (input.reason === null) {
    conditions.push(isNull(memorySuppressions.reason))
  } else {
    conditions.push(eq(memorySuppressions.reason, input.reason))
  }
  const existing = tx
    .select()
    .from(memorySuppressions)
    .where(and(...conditions))
    .get() as MemorySuppressionRow | undefined
  if (existing !== undefined) return existing
  const inserted = tx
    .insert(memorySuppressions)
    .values({
      workspaceId: input.workspaceId,
      entryId: input.entryId,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      reason: input.reason,
    })
    .run()
  return tx
    .select()
    .from(memorySuppressions)
    .where(eq(memorySuppressions.id, Number(inserted.lastInsertRowid)))
    .get() as MemorySuppressionRow
}

/** 记忆变更会让检索缓存失效，沿用 Python 的 workspace.retrieval_revision 口径。 */
function bumpWorkspaceRevisionTx(tx: any, workspaceId: string): void {
  tx.update(workspaces)
    .set({ retrievalRevision: sql`${workspaces.retrievalRevision} + 1` })
    .where(eq(workspaces.id, workspaceId))
    .run()
}

function manualSourceId(value: string): string {
  return `${MEMORY_SOURCE_MANUAL}:${hashMemoryValue(value).slice(0, 16)}`
}

function toView(entry: MemoryEntryRow, revision: MemoryRevisionRow | null): MemoryEntryView {
  if (revision === null) {
    return {
      ...entry,
      value: null,
      confidence: null,
      revisionNo: null,
      usageScenarios: parseMemoryList(entry.usageScenario),
      keywordList: parseMemoryList(entry.keywords),
    }
  }
  const decoded = decodeMemoryRevisionContent(revision.content)
  return {
    ...entry,
    value: decoded.value,
    confidence: decoded.confidence,
    revisionNo: revision.revisionNo,
    usageScenarios: parseMemoryList(entry.usageScenario),
    keywordList: parseMemoryList(entry.keywords),
  }
}

function loadView(
  db: OpsDatabase,
  entryId: string,
  options: GetMemoryEntryOptions = {},
): MemoryEntryView | null {
  const rows = db
    .select({ entry: memoryEntries, revision: memoryRevisions })
    .from(memoryEntries)
    .leftJoin(memoryRevisions, eq(memoryRevisions.id, memoryEntries.currentRevisionId))
    .where(eq(memoryEntries.id, entryId))
    .all()
  const row = rows[0]
  if (row === undefined) return null
  if (options.workspaceId !== undefined && row.entry.workspaceId !== options.workspaceId) {
    return null
  }
  return toView(row.entry, row.revision ?? null)
}

/** 按事实身份查条目（环境、实体、谓词都做归一化）。 */
export function findMemoryEntry(
  db: OpsDatabase,
  input: MemoryIdentityInput,
): MemoryEntryRow | null {
  return (
    (db
      .select()
      .from(memoryEntries)
      .where(and(...identityConditions(input)))
      .get() as MemoryEntryRow | undefined) ?? null
  )
}

export function getMemoryEntry(
  db: OpsDatabase,
  entryId: string,
  options: GetMemoryEntryOptions = {},
): MemoryEntryView | null {
  return loadView(db, entryId, options)
}

export function listMemoryEntries(
  db: OpsDatabase,
  options: ListMemoryEntriesOptions,
): MemoryEntryView[] {
  const workspaceId = requireNonEmpty(options.workspaceId, 'workspaceId 不能为空')
  const conditions: SQL[] = [eq(memoryEntries.workspaceId, workspaceId)]
  if (!options.includeArchived) {
    conditions.push(ne(memoryEntries.status, MEMORY_STATUS_FORGOTTEN))
  }
  if (options.includeGlobal) {
    const scoped = conditions[0]
    if (scoped) {
      conditions[0] = sql`(${scoped} OR ${memoryEntries.workspaceId} = 'global')`
    }
  }
  if (options.kind) {
    conditions.push(eq(memoryEntries.kind, options.kind))
  }
  if (options.environmentAlias?.trim()) {
    conditions.push(
      eq(memoryEntries.environmentKey, normalizeMemoryIdentity(options.environmentAlias)),
    )
  }
  const query = options.query?.trim().toLowerCase() ?? ''
  const rows = db
    .select({ entry: memoryEntries, revision: memoryRevisions })
    .from(memoryEntries)
    .leftJoin(memoryRevisions, eq(memoryRevisions.id, memoryEntries.currentRevisionId))
    .where(and(...conditions))
    .orderBy(desc(memoryEntries.updatedAt), asc(memoryEntries.id))
    .all()
  const views = rows.map((row) => toView(row.entry, row.revision ?? null))
  if (!query) return views
  const tokens = tokenizeQuery(query)
  return views
    .map((item) => ({
      item,
      score: keywordScore(memorySearchText(item, item.value), tokens),
    }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((row) => row.item)
}

/** 关键词 + 向量 RRF(k=60) 召回；用于运行前后自动注入相关记忆。 */
export function searchMemoryEntries(
  db: OpsDatabase,
  options: SearchMemoryOptions,
): MemorySearchHit[] {
  const workspaceId = requireNonEmpty(options.workspaceId, 'workspaceId 不能为空')
  const query = options.query.trim()
  if (!query) return []
  const limit = Math.max(1, Math.min(Number(options.limit ?? 5), 20))
  const conditions: SQL[] = [eq(memoryEntries.status, MEMORY_STATUS_ACTIVE)]
  conditions.push(
    options.includeGlobal === false
      ? eq(memoryEntries.workspaceId, workspaceId)
      : sql`(${memoryEntries.workspaceId} = ${workspaceId} OR ${memoryEntries.workspaceId} = 'global')`,
  )
  if (options.environmentAlias?.trim()) {
    const env = normalizeMemoryIdentity(options.environmentAlias)
    conditions.push(
      sql`(${memoryEntries.environmentKey} = ${env} OR ${memoryEntries.environmentKey} = '')`,
    )
  }
  const rows = db
    .select({ entry: memoryEntries, revision: memoryRevisions })
    .from(memoryEntries)
    .leftJoin(memoryRevisions, eq(memoryRevisions.id, memoryEntries.currentRevisionId))
    .where(and(...conditions))
    .all()
  const tokens = tokenizeQuery(query)
  const scored = rows.map((row) => {
    const view = toView(row.entry, row.revision ?? null)
    const keyword = keywordScore(memorySearchText(row.entry, view.value), tokens)
    const embedding = options.embedding
      ? cosine(options.embedding, parseEmbedding(row.revision?.embedding) ?? [])
      : 0
    return { view, keyword, vector: embedding }
  })
  const keywordRanked = [...scored]
    .filter((row) => row.keyword > 0)
    .sort((a, b) => b.keyword - a.keyword)
  const vectorRanked = [...scored]
    .filter((row) => row.vector > 0)
    .sort((a, b) => b.vector - a.vector)
  let ftsRanked: Array<{ entryId: string; score: number }> = []
  const match = tokens
    .filter((token) => token.length >= 2)
    .slice(0, 24)
    .map((token) => `"${token.replace(/"/g, '""')}"`)
    .join(' OR ')
  if (match) {
    try {
      const rows = (db as any).all(
        sql`SELECT entry_id AS entryId, bm25(memory_entry_fts) AS score
            FROM memory_entry_fts
            WHERE memory_entry_fts MATCH ${match}
            ORDER BY score
            LIMIT 50`,
      ) as Array<{ entryId: string; score: number }>
      ftsRanked = rows.map((row) => ({ entryId: String(row.entryId), score: Number(row.score) }))
    } catch {
      // 旧库尚未建 FTS 表时退回关键词排序。
      ftsRanked = []
    }
  }
  const fused = new Map<string, MemorySearchHit>()
  ftsRanked.forEach((row, rank) => {
    const view = scored.find((item) => item.view.id === row.entryId)?.view
    if (!view) return
    fused.set(row.entryId, {
      ...view,
      score: 1 / (60 + rank + 1),
      keywordScore: 0,
      vectorScore: 0,
    })
  })
  keywordRanked.slice(0, 50).forEach((row, rank) => {
    const existing = fused.get(row.view.id)
    const add = 1 / (60 + rank + 1)
    if (existing) {
      existing.score += add
      existing.keywordScore = row.keyword
      existing.vectorScore = row.vector
      return
    }
    fused.set(row.view.id, {
      ...row.view,
      score: add,
      keywordScore: row.keyword,
      vectorScore: row.vector,
    })
  })
  vectorRanked.slice(0, 50).forEach((row, rank) => {
    const existing = fused.get(row.view.id)
    const add = 1 / (60 + rank + 1)
    if (existing) {
      existing.score += add
      existing.vectorScore = row.vector
      return
    }
    fused.set(row.view.id, {
      ...row.view,
      score: add,
      keywordScore: row.keyword,
      vectorScore: row.vector,
    })
  })
  return [...fused.values()].sort((a, b) => b.score - a.score).slice(0, limit)
}

export function markMemoriesUsed(
  db: OpsDatabase,
  entryIds: string[],
  now: string = sqliteNow(),
): number {
  const ids = [...new Set(entryIds.filter(Boolean))]
  if (ids.length === 0) return 0
  const result = db
    .update(memoryEntries)
    .set({ lastUsedAt: now })
    .where(inArray(memoryEntries.id, ids))
    .run()
  return Number(result.changes ?? 0)
}

/** 管理界面编辑：只改标题/场景/关键词/来源，正文仍走版本修订。 */
export function updateMemoryMetadata(
  db: OpsDatabase,
  entryId: string,
  patch: {
    title?: string | null
    usageScenario?: string[] | null
    keywords?: string[] | null
    source?: string | null
  },
): MemoryEntryView | null {
  const entry = getEntryRow(db, entryId)
  if (!entry) return null
  const values: Record<string, unknown> = {}
  if (patch.title !== undefined) values.title = patch.title?.trim().slice(0, 200) || null
  if (patch.usageScenario !== undefined) {
    values.usageScenario = encodeMemoryList(patch.usageScenario)
  }
  if (patch.keywords !== undefined) values.keywords = encodeMemoryList(patch.keywords)
  if (patch.source !== undefined) values.source = patch.source?.trim().slice(0, 16) || null
  if (Object.keys(values).length === 0) return getMemoryEntry(db, entryId)
  values.updatedAt = sqliteNow()
  db.update(memoryEntries).set(values).where(eq(memoryEntries.id, entryId)).run()
  return getMemoryEntry(db, entryId)
}

export function getMemoryRevision(db: OpsDatabase, revisionId: string): MemoryRevisionRow | null {
  return (
    (db.select().from(memoryRevisions).where(eq(memoryRevisions.id, revisionId)).get() as
      MemoryRevisionRow | undefined) ?? null
  )
}

export function listMemoryRevisions(db: OpsDatabase, entryId: string): MemoryRevisionRow[] {
  return db
    .select()
    .from(memoryRevisions)
    .where(eq(memoryRevisions.entryId, entryId))
    .orderBy(desc(memoryRevisions.revisionNo))
    .all() as MemoryRevisionRow[]
}

/**
 * 同一 workspace+environment+entity+predicate 已有不同 value 时给出冲突提示。
 * 只读、不抛错；条目已遗忘或值一致视为无冲突。
 */
export function detectMemoryConflict(
  db: OpsDatabase,
  input: MemoryConflictInput,
): MemoryConflictHint {
  const empty: MemoryConflictHint = {
    hasConflict: false,
    entryId: null,
    existingValue: null,
    existingStatus: null,
    message: null,
  }
  const entry = findMemoryEntry(db, input)
  if (entry === null || entry.status === MEMORY_STATUS_FORGOTTEN) return empty
  const revision =
    entry.currentRevisionId === null ? null : getRevisionRow(db, entry.currentRevisionId)
  if (revision === null) return empty
  const existingValue = decodeMemoryRevisionContent(revision.content).value
  if (existingValue.trim() === String(input.value ?? '').trim()) return empty
  return {
    hasConflict: true,
    entryId: entry.id,
    existingValue,
    existingStatus: entry.status,
    message: `同一事实已有不同取值：${existingValue}`,
  }
}

export function createMemoryEntry(db: OpsDatabase, input: CreateMemoryEntryInput): MemoryEntryView {
  const workspaceId = requireNonEmpty(input.workspaceId, 'workspaceId 不能为空')
  const entity = normalizeMemoryIdentity(requireNonEmpty(input.entity, 'entity 不能为空'))
  const predicate = normalizeMemoryIdentity(requireNonEmpty(input.predicate, 'predicate 不能为空'))
  const value = requireNonEmpty(input.value, '记忆内容不能为空')
  const confidence = normalizeConfidence(input.confidence)
  const environmentAlias =
    typeof input.environmentAlias === 'string' && input.environmentAlias.trim()
      ? input.environmentAlias.trim()
      : null
  const environmentKey = normalizeMemoryIdentity(environmentAlias)
  const kind = requireNonEmpty(input.kind ?? MEMORY_KIND_FACT, 'kind 不能为空')
  const entryId = randomUUID()

  return db.transaction((tx) => {
    const existing = tx
      .select({ id: memoryEntries.id })
      .from(memoryEntries)
      .where(
        and(
          eq(memoryEntries.workspaceId, workspaceId),
          eq(memoryEntries.environmentKey, environmentKey),
          eq(memoryEntries.entity, entity),
          eq(memoryEntries.predicate, predicate),
        ),
      )
      .get() as { id: string } | undefined
    if (existing !== undefined) {
      throw new MemoryValidationError(
        '同一 workspace/entity/predicate 的记忆已存在，请使用 reviseMemoryEntry',
      )
    }

    const now = sqliteNow()
    tx.insert(memoryEntries)
      .values({
        id: entryId,
        workspaceId,
        environmentAlias,
        environmentKey,
        kind,
        title: input.title?.trim().slice(0, 200) || null,
        entity,
        predicate,
        usageScenario: encodeMemoryList(input.usageScenario ?? null),
        keywords: encodeMemoryList(input.keywords ?? null),
        source: input.source?.trim().slice(0, 16) || input.origin || MEMORY_ORIGIN_MANUAL,
        status: input.status ?? MEMORY_STATUS_ACTIVE,
        currentRevisionId: null,
      })
      .run()
    const revision = insertRevisionTx(tx, entryId, {
      value,
      confidence,
      origin: input.origin ?? MEMORY_ORIGIN_MANUAL,
      validFrom: now,
      embedding: input.embedding ?? null,
      embeddingModelKey: input.embeddingModelKey ?? null,
    })
    tx.update(memoryEntries)
      .set({ currentRevisionId: revision.id, updatedAt: now })
      .where(eq(memoryEntries.id, entryId))
      .run()
    if (input.sourceType && input.sourceId) {
      insertSourceTx(tx, revision.id, {
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        sourceSessionId: input.sourceSessionId ?? null,
        sourceTime: input.sourceTime ?? now,
        sourceContentHash: input.sourceContentHash ?? hashMemoryValue(value),
        readable: true,
      })
    } else if (input.sourceSessionId) {
      insertSourceTx(tx, revision.id, {
        sourceType: MEMORY_SOURCE_MANUAL,
        sourceId: manualSourceId(value),
        sourceSessionId: input.sourceSessionId,
        sourceTime: now,
        sourceContentHash: hashMemoryValue(value),
        readable: true,
      })
    }
    bumpWorkspaceRevisionTx(tx, workspaceId)
    return loadViewTx(tx, entryId)
  }) as MemoryEntryView
}

/** 事务内读取视图（entry + current revision）。 */
function loadViewTx(tx: any, entryId: string): MemoryEntryView | null {
  const entry = tx.select().from(memoryEntries).where(eq(memoryEntries.id, entryId)).get() as
    MemoryEntryRow | undefined
  if (entry === undefined) return null
  const revision =
    entry.currentRevisionId === null ? null : getRevisionRow(tx, entry.currentRevisionId)
  return toView(entry, revision)
}

/** 追加版本并切换当前版本；entry 不存在返回 null（HTTP 层映射 404）。 */
export function reviseMemoryEntry(
  db: OpsDatabase,
  entryId: string,
  value: string,
  sourceSessionId?: string | null,
  options: ReviseMemoryEntryOptions = {},
): MemoryEntryView | null {
  const entry = getEntryRow(db, entryId)
  if (entry === null) return null
  const text = requireNonEmpty(value, '记忆内容不能为空')
  const origin = requireNonEmpty(options.origin ?? MEMORY_ORIGIN_MANUAL, 'origin 不能为空')

  return db.transaction((tx) => {
    const current =
      entry.currentRevisionId === null ? null : getRevisionRow(tx, entry.currentRevisionId)
    const confidence =
      options.confidence === undefined
        ? current === null
          ? DEFAULT_MEMORY_CONFIDENCE
          : decodeMemoryRevisionContent(current.content).confidence
        : options.confidence === null
          ? null
          : normalizeConfidence(options.confidence)
    const now = sqliteNow()
    const revision = insertRevisionTx(tx, entryId, {
      value: text,
      confidence,
      origin,
      validFrom: now,
      ...(options.status === 'conflict' ? { embeddingStatus: EMBEDDING_STATUS_CONFLICT } : {}),
      embedding: options.embedding ?? null,
      embeddingModelKey: options.embeddingModelKey ?? null,
    })
    if (options.status === 'conflict') {
      // 冲突候选：保留当前版本，只把条目标记为待确认。
      if (options.sourceType && options.sourceId) {
        insertSourceTx(tx, revision.id, {
          sourceType: options.sourceType,
          sourceId: options.sourceId,
          sourceSessionId: sourceSessionId ?? null,
          sourceTime: options.sourceTime ?? now,
          sourceContentHash: options.sourceContentHash ?? hashMemoryValue(text),
          readable: true,
        })
      }
      tx.update(memoryEntries)
        .set({ status: MEMORY_STATUS_CONFLICT, updatedAt: now })
        .where(eq(memoryEntries.id, entryId))
        .run()
      bumpWorkspaceRevisionTx(tx, entry.workspaceId)
      return loadViewTx(tx, entryId)
    }
    closeOpenRevisionsTx(tx, entryId, now, revision.id)
    tx.update(memoryEntries)
      .set({
        currentRevisionId: revision.id,
        status: MEMORY_STATUS_ACTIVE,
        updatedAt: now,
      })
      .where(eq(memoryEntries.id, entryId))
      .run()
    if (options.sourceType && options.sourceId) {
      insertSourceTx(tx, revision.id, {
        sourceType: options.sourceType,
        sourceId: options.sourceId,
        sourceSessionId: sourceSessionId ?? null,
        sourceTime: options.sourceTime ?? now,
        sourceContentHash: options.sourceContentHash ?? hashMemoryValue(text),
        readable: true,
      })
    } else if (sourceSessionId) {
      insertSourceTx(tx, revision.id, {
        sourceType: MEMORY_SOURCE_MANUAL,
        sourceId: manualSourceId(text),
        sourceSessionId,
        sourceTime: now,
        sourceContentHash: hashMemoryValue(text),
        readable: true,
      })
    }
    bumpWorkspaceRevisionTx(tx, entry.workspaceId)
    return loadViewTx(tx, entryId)
  }) as MemoryEntryView | null
}

/** 确认版本：设为当前版本、恢复 active，并清掉 entry 级抑制。 */
export function confirmMemoryEntry(
  db: OpsDatabase,
  entryId: string,
  options: ConfirmMemoryEntryOptions = {},
): MemoryEntryView | null {
  const entry = getEntryRow(db, entryId)
  if (entry === null) return null
  if (options.workspaceId !== undefined && entry.workspaceId !== options.workspaceId) {
    return null
  }
  const targetId = options.revisionId ?? entry.currentRevisionId
  if (!targetId) return null

  return db.transaction((tx) => {
    const revision = getRevisionRow(tx, targetId)
    if (revision === null || revision.entryId !== entryId) return null
    const now = sqliteNow()
    closeOpenRevisionsTx(tx, entryId, now, revision.id)
    tx.update(memoryRevisions)
      .set({
        validTo: null,
        ...(revision.embeddingStatus === EMBEDDING_STATUS_CONFLICT
          ? { embeddingStatus: EMBEDDING_STATUS_READY }
          : {}),
      })
      .where(eq(memoryRevisions.id, revision.id))
      .run()
    tx.update(memoryEntries)
      .set({
        currentRevisionId: revision.id,
        status: MEMORY_STATUS_ACTIVE,
        updatedAt: now,
      })
      .where(eq(memoryEntries.id, entryId))
      .run()
    tx.delete(memorySuppressions)
      .where(
        and(
          eq(memorySuppressions.workspaceId, entry.workspaceId),
          eq(memorySuppressions.entryId, entryId),
        ),
      )
      .run()
    bumpWorkspaceRevisionTx(tx, entry.workspaceId)
    return loadViewTx(tx, entryId)
  }) as MemoryEntryView | null
}

/**
 * 遗忘：status='forgotten'、关闭所有未结束版本，并为 entry 与其全部证据写抑制，
 * 保证后续抽取不会再写回同一条事实。
 */
export function forgetMemoryEntry(
  db: OpsDatabase,
  entryId: string,
  options: ForgetMemoryEntryOptions = {},
): MemoryEntryView | null {
  const entry = getEntryRow(db, entryId)
  if (entry === null) return null
  if (options.workspaceId !== undefined && entry.workspaceId !== options.workspaceId) {
    return null
  }
  const reason = options.reason ?? FORGET_REASON

  return db.transaction((tx) => {
    const now = sqliteNow()
    tx.update(memoryEntries)
      .set({ status: MEMORY_STATUS_FORGOTTEN, updatedAt: now })
      .where(eq(memoryEntries.id, entryId))
      .run()
    closeOpenRevisionsTx(tx, entryId, now, null)
    insertSuppressionTx(tx, {
      workspaceId: entry.workspaceId,
      entryId,
      sourceType: null,
      sourceId: null,
      reason,
    })
    const revisions = tx
      .select({ id: memoryRevisions.id })
      .from(memoryRevisions)
      .where(eq(memoryRevisions.entryId, entryId))
      .all() as Array<{ id: string }>
    if (revisions.length > 0) {
      const sources = tx
        .select({
          sourceType: memorySources.sourceType,
          sourceId: memorySources.sourceId,
        })
        .from(memorySources)
        .where(
          inArray(
            memorySources.revisionId,
            revisions.map((item) => item.id),
          ),
        )
        .all() as Array<{ sourceType: string; sourceId: string }>
      for (const source of sources) {
        insertSuppressionTx(tx, {
          workspaceId: entry.workspaceId,
          entryId: null,
          sourceType: source.sourceType,
          sourceId: source.sourceId,
          reason,
        })
      }
    }
    bumpWorkspaceRevisionTx(tx, entry.workspaceId)
    return loadViewTx(tx, entryId)
  }) as MemoryEntryView | null
}

/** 版本证据；(revision, source_type, source_id) 幂等，重复写入返回已有行。 */
export function addMemorySource(
  db: OpsDatabase,
  revisionId: string,
  input: AddMemorySourceInput,
): MemorySourceRow | null {
  const sourceType = requireNonEmpty(input.sourceType, 'sourceType 不能为空')
  const sourceId = requireNonEmpty(input.sourceId, 'sourceId 不能为空')
  return db.transaction((tx) => {
    const revision = getRevisionRow(tx, revisionId)
    if (revision === null) return null
    return insertSourceTx(tx, revisionId, {
      sourceType,
      sourceId,
      sourceSessionId: input.sourceSessionId ?? null,
      sourceTime: input.sourceTime ?? null,
      sourceContentHash: input.sourceContentHash ?? null,
      readable: input.readable ?? true,
    })
  }) as MemorySourceRow | null
}

export function listMemorySources(db: OpsDatabase, revisionId: string): MemorySourceRow[] {
  return db
    .select()
    .from(memorySources)
    .where(eq(memorySources.revisionId, revisionId))
    .orderBy(asc(memorySources.id))
    .all() as MemorySourceRow[]
}

/** 抑制记忆：entry 级（忘却某条）或证据级（忽略某段来源），重复写入幂等。 */
export function suppressMemory(db: OpsDatabase, input: SuppressMemoryInput): MemorySuppressionRow {
  const workspaceId = requireNonEmpty(input.workspaceId, 'workspaceId 不能为空')
  const entryId = input.entryId?.trim() ? input.entryId.trim() : null
  const sourceType = input.sourceType?.trim() ? input.sourceType.trim() : null
  const sourceId = input.sourceId?.trim() ? input.sourceId.trim() : null
  if (entryId === null && (sourceType === null || sourceId === null)) {
    throw new MemoryValidationError('抑制记忆需要 entryId，或成对的 sourceType/sourceId')
  }
  const reason = input.reason?.trim() ? input.reason.trim() : null
  return db.transaction((tx) =>
    insertSuppressionTx(tx, { workspaceId, entryId, sourceType, sourceId, reason }),
  ) as MemorySuppressionRow
}

export function listSuppressions(
  db: OpsDatabase,
  options: ListSuppressionsOptions,
): MemorySuppressionRow[] {
  const workspaceId = requireNonEmpty(options.workspaceId, 'workspaceId 不能为空')
  const conditions: SQL[] = [eq(memorySuppressions.workspaceId, workspaceId)]
  if (options.entryId) {
    conditions.push(eq(memorySuppressions.entryId, options.entryId))
  }
  if (options.sourceType) {
    conditions.push(eq(memorySuppressions.sourceType, options.sourceType))
  }
  if (options.sourceId) {
    conditions.push(eq(memorySuppressions.sourceId, options.sourceId))
  }
  return db
    .select()
    .from(memorySuppressions)
    .where(and(...conditions))
    .orderBy(asc(memorySuppressions.id))
    .all() as MemorySuppressionRow[]
}
