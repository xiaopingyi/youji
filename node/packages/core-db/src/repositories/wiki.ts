import { createHash, randomUUID } from 'node:crypto'
import { and, asc, desc, eq, isNull, or, sql, type SQL } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { wikiChunks, wikiNotes, wikiPages, wikiVersions } from '../schema.generated'
import { sqliteNow } from './runs'

export type WikiPageRow = typeof wikiPages.$inferSelect
export type WikiVersionRow = typeof wikiVersions.$inferSelect
export type WikiChunkRow = typeof wikiChunks.$inferSelect
export type WikiNoteRow = typeof wikiNotes.$inferSelect

/**
 * wiki_pages 没有 archived_at 列（契约冻结，不能改 schema），归档状态寄存在
 * content_json 的保留键上：`archivedAt` 非空即视为归档，`lastAuthor` 记录最近编辑者。
 * 业务 JSON 与保留键共处一列，写入时只覆盖保留键，其余字段原样保留。
 */
export const WIKI_META_ARCHIVED_AT = 'archivedAt'
export const WIKI_META_LAST_AUTHOR = 'lastAuthor'

export const DEFAULT_SCOPE_TYPE = 'server'
export const DEFAULT_CATEGORY = 'overview'
export const DEFAULT_NOTE_AUTHOR = 'local-user'

export class WikiValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WikiValidationError'
  }
}

export interface ListPagesOptions {
  workspaceId?: string | null
  includeArchived?: boolean
}

export interface SearchPagesOptions {
  workspaceId?: string | null
  includeArchived?: boolean
  limit?: number
}

export interface CreateWikiPageInput {
  workspaceId: string
  scopeType?: string
  scopeId?: string
  category?: string
  title: string
  content?: string
  contentJson?: Record<string, unknown>
  sourceJson?: Record<string, unknown>
  freshnessAt?: string | null
}

export interface UpdateWikiPagePatch {
  title?: string
  content?: string
  category?: string
  contentJson?: Record<string, unknown>
  sourceJson?: Record<string, unknown>
  freshnessAt?: string | null
}

export interface CreateWikiVersionInput {
  title: string
  content: string
  contentJson?: Record<string, unknown>
  sourceJson?: Record<string, unknown>
  /** wiki_versions 无作者列，作者写入页面 content_json 的 lastAuthor。 */
  author?: string
  changeKind?: string
}

export interface ListVersionsOptions {
  limit?: number
}

export interface WikiChunkInput {
  heading?: string
  content: string
  contentHash?: string
  embedding?: number[] | null
  embeddingModelKey?: string | null
}

export interface AddWikiNoteInput {
  content: string
  updatedBy?: string
}

export function wikiContentHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

function requireText(value: unknown, field: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) throw new WikiValidationError(`${field}不能为空`)
  return text
}

function asMeta(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return { ...(value as Record<string, unknown>) }
}

export function pageMeta(page: WikiPageRow): Record<string, unknown> {
  return asMeta(page.contentJson)
}

export function pageArchivedAt(page: WikiPageRow): string | null {
  const value = pageMeta(page)[WIKI_META_ARCHIVED_AT]
  return typeof value === 'string' && value ? value : null
}

export function isPageArchived(page: WikiPageRow): boolean {
  return pageArchivedAt(page) !== null
}

/** content_json 可能是历史脏数据，先 json_valid 兜底再取归档标记。 */
function archivedFlag(): SQL {
  return sql`case when json_valid(${wikiPages.contentJson}) then json_extract(${wikiPages.contentJson}, '$.${sql.raw(WIKI_META_ARCHIVED_AT)}') end`
}

function notArchived(): SQL {
  return isNull(archivedFlag())
}

export function listPages(db: OpsDatabase, options: ListPagesOptions = {}): WikiPageRow[] {
  const conditions: SQL[] = []
  if (!options.includeArchived) conditions.push(notArchived())
  if (options.workspaceId) conditions.push(eq(wikiPages.workspaceId, options.workspaceId))
  const base = db.select().from(wikiPages)
  const query = conditions.length > 0 ? base.where(and(...conditions)) : base
  return query.orderBy(desc(wikiPages.updatedAt), asc(wikiPages.title)).all() as WikiPageRow[]
}

export function getPage(db: OpsDatabase, pageId: string): WikiPageRow | null {
  if (!pageId) return null
  return (
    (db.select().from(wikiPages).where(eq(wikiPages.id, pageId)).get() as
      WikiPageRow | undefined) ?? null
  )
}

export function createPage(db: OpsDatabase, input: CreateWikiPageInput): WikiPageRow {
  const workspaceId = requireText(input.workspaceId, '工作区 ID')
  const title = requireText(input.title, '标题')
  const content = typeof input.content === 'string' ? input.content : ''
  const contentHash = wikiContentHash(content)
  const id = randomUUID()
  const now = sqliteNow()

  return db.transaction((tx) => {
    tx.insert(wikiPages)
      .values({
        id,
        workspaceId,
        scopeType: input.scopeType?.trim() || DEFAULT_SCOPE_TYPE,
        scopeId: input.scopeId?.trim() || workspaceId,
        category: input.category?.trim() || DEFAULT_CATEGORY,
        title,
        contentMd: content,
        contentJson: asMeta(input.contentJson),
        contentHash,
        currentVersion: 1,
        freshnessAt: input.freshnessAt ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .run()
    tx.insert(wikiVersions)
      .values({
        id: randomUUID(),
        pageId: id,
        version: 1,
        contentMd: content,
        contentHash,
        contentJson: input.contentJson ?? null,
        sourceJson: input.sourceJson ?? null,
        changeKind: 'initial',
        pinned: false,
        createdAt: now,
      })
      .run()
    return tx.select().from(wikiPages).where(eq(wikiPages.id, id)).get() as WikiPageRow
  }) as WikiPageRow
}

/** 内容或标题变更时更新页面；内容变化同步写版本并递增 current_version。 */
export function updatePage(
  db: OpsDatabase,
  pageId: string,
  patch: UpdateWikiPagePatch,
): WikiPageRow | null {
  const existing = getPage(db, pageId)
  if (!existing) return null

  const now = sqliteNow()
  const nextTitle = patch.title === undefined ? existing.title : requireText(patch.title, '标题')
  const nextContent = patch.content === undefined ? existing.contentMd : (patch.content as string)
  const contentChanged = nextContent !== existing.contentMd
  const nextHash = contentChanged ? wikiContentHash(nextContent) : existing.contentHash
  const nextVersion = contentChanged ? existing.currentVersion + 1 : existing.currentVersion
  const nextJson =
    patch.contentJson === undefined ? asMeta(existing.contentJson) : asMeta(patch.contentJson)

  return db.transaction((tx) => {
    tx.update(wikiPages)
      .set({
        title: nextTitle,
        contentMd: nextContent,
        contentHash: nextHash,
        currentVersion: nextVersion,
        category:
          patch.category === undefined ? existing.category : requireText(patch.category, '分类'),
        contentJson: nextJson,
        freshnessAt: patch.freshnessAt === undefined ? existing.freshnessAt : patch.freshnessAt,
        updatedAt: now,
      })
      .where(eq(wikiPages.id, pageId))
      .run()
    if (contentChanged) {
      tx.insert(wikiVersions)
        .values({
          id: randomUUID(),
          pageId,
          version: nextVersion,
          contentMd: nextContent,
          contentHash: nextHash,
          contentJson:
            patch.contentJson === undefined ? asMeta(existing.contentJson) : asMeta(patch.contentJson),
          sourceJson: patch.sourceJson ?? null,
          changeKind: 'manual',
          pinned: false,
          createdAt: now,
        })
        .run()
    }
    return tx.select().from(wikiPages).where(eq(wikiPages.id, pageId)).get() as WikiPageRow
  }) as WikiPageRow
}

/** 归档：content_json.archivedAt 打标记，页面与版本保留。 */
export function archivePage(db: OpsDatabase, pageId: string): WikiPageRow | null {
  const existing = getPage(db, pageId)
  if (!existing) return null
  const now = sqliteNow()
  const meta = pageMeta(existing)
  meta[WIKI_META_ARCHIVED_AT] = now
  db.update(wikiPages)
    .set({ contentJson: meta, updatedAt: now })
    .where(eq(wikiPages.id, pageId))
    .run()
  return getPage(db, pageId)
}

export function createVersion(
  db: OpsDatabase,
  pageId: string,
  input: CreateWikiVersionInput,
): WikiVersionRow | null {
  const existing = getPage(db, pageId)
  if (!existing) return null

  const title = requireText(input.title, '标题')
  const content = typeof input.content === 'string' ? input.content : ''
  const contentHash = wikiContentHash(content)
  const now = sqliteNow()
  const nextVersion = existing.currentVersion + 1
  const meta = pageMeta(existing)
  const author = input.author?.trim()
  if (author) meta[WIKI_META_LAST_AUTHOR] = author

  return db.transaction((tx) => {
    const versionId = randomUUID()
    tx.insert(wikiVersions)
      .values({
        id: versionId,
        pageId,
        version: nextVersion,
        contentMd: content,
        contentHash,
        contentJson: input.contentJson ?? null,
        sourceJson: input.sourceJson ?? null,
        changeKind: input.changeKind?.trim() || 'manual',
        pinned: false,
        createdAt: now,
      })
      .run()
    tx.update(wikiPages)
      .set({
        title,
        contentMd: content,
        contentHash,
        currentVersion: nextVersion,
        contentJson: meta,
        updatedAt: now,
      })
      .where(eq(wikiPages.id, pageId))
      .run()
    return tx.select().from(wikiVersions).where(eq(wikiVersions.id, versionId)).get() as
      WikiVersionRow | undefined
  }) as WikiVersionRow
}

export function listVersions(
  db: OpsDatabase,
  pageId: string,
  options: ListVersionsOptions = {},
): WikiVersionRow[] {
  const base = db
    .select()
    .from(wikiVersions)
    .where(eq(wikiVersions.pageId, pageId))
    .orderBy(desc(wikiVersions.version))
  const limit = options.limit
  if (limit !== undefined && Number.isFinite(limit) && limit > 0) {
    return base.limit(Math.floor(limit)).all() as WikiVersionRow[]
  }
  return base.all() as WikiVersionRow[]
}

export function getVersion(
  db: OpsDatabase,
  pageId: string,
  version: number,
): WikiVersionRow | null {
  if (!pageId || !Number.isFinite(version)) return null
  return (
    (db
      .select()
      .from(wikiVersions)
      .where(and(eq(wikiVersions.pageId, pageId), eq(wikiVersions.version, version)))
      .get() as WikiVersionRow | undefined) ?? null
  )
}

export function listWikiChunks(db: OpsDatabase, pageId: string): WikiChunkRow[] {
  return db
    .select()
    .from(wikiChunks)
    .where(eq(wikiChunks.pageId, pageId))
    .orderBy(asc(wikiChunks.seq))
    .all() as WikiChunkRow[]
}

/**
 * 事务内整体替换页面分块：seq 从 0 重排，workspace_id 继承页面，
 * 新块 embedding 缺省为 pending，有向量时直接置 ready。
 */
export function replaceWikiChunks(
  db: OpsDatabase,
  pageId: string,
  chunks: WikiChunkInput[],
): WikiChunkRow[] {
  const page = getPage(db, pageId)
  if (!page) return []
  const now = sqliteNow()
  return db.transaction((tx) => {
    tx.delete(wikiChunks).where(eq(wikiChunks.pageId, pageId)).run()
    chunks.forEach((chunk, seq) => {
      const embedding = chunk.embedding ?? null
      tx.insert(wikiChunks)
        .values({
          pageId,
          workspaceId: page.workspaceId,
          seq,
          heading: chunk.heading?.trim() ? chunk.heading.trim() : '',
          content: typeof chunk.content === 'string' ? chunk.content : '',
          contentHash: chunk.contentHash ?? wikiContentHash(chunk.content ?? ''),
          embedding,
          embeddingModelKey: chunk.embeddingModelKey ?? null,
          embeddingStatus: embedding && embedding.length > 0 ? 'ready' : 'pending',
          embeddingAttempts: 0,
          updatedAt: now,
        })
        .run()
    })
    return tx
      .select()
      .from(wikiChunks)
      .where(eq(wikiChunks.pageId, pageId))
      .orderBy(asc(wikiChunks.seq))
      .all() as WikiChunkRow[]
  }) as WikiChunkRow[]
}

/** 每页最多一条人工备注（uq_wiki_notes_page），重复写入即覆盖。 */
export function addNote(
  db: OpsDatabase,
  pageId: string,
  input: AddWikiNoteInput,
): WikiNoteRow | null {
  const page = getPage(db, pageId)
  if (!page) return null
  const content = typeof input.content === 'string' ? input.content : ''
  const updatedBy = input.updatedBy?.trim() || DEFAULT_NOTE_AUTHOR
  const now = sqliteNow()
  return db.transaction((tx) => {
    const existing = tx.select().from(wikiNotes).where(eq(wikiNotes.pageId, pageId)).get() as
      WikiNoteRow | undefined
    if (existing) {
      tx.update(wikiNotes)
        .set({ contentMd: content, updatedBy, updatedAt: now })
        .where(eq(wikiNotes.id, existing.id))
        .run()
      return tx.select().from(wikiNotes).where(eq(wikiNotes.id, existing.id)).get() as WikiNoteRow
    }
    const id = randomUUID()
    tx.insert(wikiNotes).values({ id, pageId, contentMd: content, updatedBy, updatedAt: now }).run()
    return tx.select().from(wikiNotes).where(eq(wikiNotes.id, id)).get() as WikiNoteRow
  }) as WikiNoteRow
}

export function listNotes(db: OpsDatabase, pageId: string): WikiNoteRow[] {
  return db
    .select()
    .from(wikiNotes)
    .where(eq(wikiNotes.pageId, pageId))
    .orderBy(desc(wikiNotes.updatedAt))
    .all() as WikiNoteRow[]
}

function escapeLike(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
}

/**
 * 关键词粗筛：标题或正文命中全部 term 即返回页面。
 * 打分与排序由上层混合检索负责，这里只做 SQL LIKE 过滤。
 */
export function searchPages(
  db: OpsDatabase,
  query: string,
  options: SearchPagesOptions = {},
): WikiPageRow[] {
  const terms = String(query ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((term) => term.trim())
    .filter((term) => term.length > 0)
  if (terms.length === 0) return []

  const conditions: SQL[] = []
  if (!options.includeArchived) conditions.push(notArchived())
  if (options.workspaceId) conditions.push(eq(wikiPages.workspaceId, options.workspaceId))
  for (const term of terms) {
    const pattern = `%${escapeLike(term)}%`
    conditions.push(
      or(
        sql`lower(${wikiPages.title}) like ${pattern} escape '\\'`,
        sql`lower(${wikiPages.contentMd}) like ${pattern} escape '\\'`,
      ) as SQL,
    )
  }

  const limit = Math.max(1, Math.min(Math.floor(options.limit ?? 50), 200))
  return db
    .select()
    .from(wikiPages)
    .where(and(...conditions))
    .orderBy(desc(wikiPages.updatedAt), asc(wikiPages.title))
    .limit(limit)
    .all() as WikiPageRow[]
}
