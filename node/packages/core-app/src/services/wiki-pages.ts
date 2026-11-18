import { createHash, randomUUID } from 'node:crypto'

import { sqliteNow, wikiNotes, wikiPages, wikiVersions, type OpsDatabase } from '@ops-agent/core-db'
import { and, asc, desc, eq, sql } from 'drizzle-orm'

/**
 * 运维 Wiki 页面/版本/备注的数据访问（从 Fastify 路由迁出）。
 *
 * 行为与原 routes/ops-wiki.ts 中的本地实现保持一致：创建页面时同时写
 * 初始版本，正文变化才升版本，备注按页面唯一（存在则覆盖）。
 */

export type WikiPageRow = typeof wikiPages.$inferSelect
export type WikiVersionRow = typeof wikiVersions.$inferSelect
export type WikiNoteRow = typeof wikiNotes.$inferSelect

export interface ListPagesOptions {
  workspaceId: string
  scopeType?: string | null
  scopeId?: string | null
}

export interface CreatePageInput {
  workspaceId: string
  scopeType: string
  scopeId: string
  category: string
  title: string
  contentMd: string
  contentJson?: Record<string, unknown> | null
  sourceJson?: Record<string, unknown> | null
  freshnessAt?: string | null
}

export interface UpdatePageInput {
  title?: string
  category?: string
  contentMd?: string
  contentJson?: Record<string, unknown> | null
  sourceJson?: Record<string, unknown> | null
  freshnessAt?: string | null
}

function statusError(statusCode: number, message: string): Error {
  const error = new Error(message)
  ;(error as { statusCode?: number }).statusCode = statusCode
  return error
}

export function contentHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

export function listPages(db: OpsDatabase, options: ListPagesOptions): WikiPageRow[] {
  const conditions = [eq(wikiPages.workspaceId, options.workspaceId)]
  if (options.scopeType) conditions.push(eq(wikiPages.scopeType, options.scopeType))
  if (options.scopeId) conditions.push(eq(wikiPages.scopeId, options.scopeId))
  return db
    .select()
    .from(wikiPages)
    .where(and(...conditions))
    .orderBy(asc(wikiPages.scopeType), asc(wikiPages.scopeId), asc(wikiPages.category))
    .all() as WikiPageRow[]
}

export function getPage(db: OpsDatabase, pageId: string): WikiPageRow | null {
  return (
    (db.select().from(wikiPages).where(eq(wikiPages.id, pageId)).get() as
      WikiPageRow | undefined) ?? null
  )
}

export function createVersion(
  db: OpsDatabase,
  input: {
    pageId: string
    version: number
    contentMd: string
    contentHash: string
    contentJson?: Record<string, unknown> | null
    sourceJson?: Record<string, unknown> | null
    changeKind: string
  },
): WikiVersionRow {
  const id = randomUUID()
  db.insert(wikiVersions)
    .values({
      id,
      pageId: input.pageId,
      version: input.version,
      contentMd: input.contentMd,
      contentHash: input.contentHash,
      contentJson: input.contentJson ?? null,
      sourceJson: input.sourceJson ?? null,
      changeKind: input.changeKind,
      pinned: false,
      createdAt: sqliteNow(),
    })
    .run()
  return db.select().from(wikiVersions).where(eq(wikiVersions.id, id)).get() as WikiVersionRow
}

export function createPage(db: OpsDatabase, input: CreatePageInput): WikiPageRow {
  const duplicate = db
    .select({ id: wikiPages.id })
    .from(wikiPages)
    .where(
      and(
        eq(wikiPages.workspaceId, input.workspaceId),
        eq(wikiPages.scopeType, input.scopeType),
        eq(wikiPages.scopeId, input.scopeId),
        eq(wikiPages.category, input.category),
      ),
    )
    .get()
  if (duplicate) throw statusError(409, 'Wiki 页面已存在')

  const id = randomUUID()
  const hash = contentHash(input.contentMd)
  const now = sqliteNow()
  db.transaction((tx) => {
    tx.insert(wikiPages)
      .values({
        id,
        workspaceId: input.workspaceId,
        scopeType: input.scopeType,
        scopeId: input.scopeId,
        category: input.category,
        title: input.title,
        contentMd: input.contentMd,
        contentJson: input.contentJson ?? {},
        contentHash: hash,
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
        contentMd: input.contentMd,
        contentHash: hash,
        contentJson: input.contentJson ?? null,
        sourceJson: input.sourceJson ?? null,
        changeKind: 'initial',
        pinned: false,
        createdAt: now,
      })
      .run()
  })
  const created = getPage(db, id)
  if (!created) throw statusError(500, 'Wiki 页面创建失败')
  return created
}

export function updatePage(
  db: OpsDatabase,
  pageId: string,
  input: UpdatePageInput,
): WikiPageRow | null {
  const current = getPage(db, pageId)
  if (!current) return null

  const nextContent = input.contentMd
  const hash = nextContent === undefined ? null : contentHash(nextContent)
  const versionBump = hash !== null && hash !== current.contentHash

  db.transaction((tx) => {
    tx.update(wikiPages)
      .set({
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.category === undefined ? {} : { category: input.category }),
        ...(hash === null ? {} : { contentMd: nextContent, contentHash: hash }),
        ...(input.contentJson === undefined ? {} : { contentJson: input.contentJson }),
        ...(input.freshnessAt === undefined ? {} : { freshnessAt: input.freshnessAt }),
        ...(versionBump ? { currentVersion: current.currentVersion + 1 } : {}),
        updatedAt: sqliteNow(),
      })
      .where(eq(wikiPages.id, pageId))
      .run()

    if (versionBump) {
      tx.insert(wikiVersions)
        .values({
          id: randomUUID(),
          pageId,
          version: current.currentVersion + 1,
          contentMd: nextContent as string,
          contentHash: hash as string,
          contentJson:
            input.contentJson === undefined
              ? (current.contentJson as Record<string, unknown> | null)
              : input.contentJson,
          sourceJson: input.sourceJson ?? null,
          changeKind: 'manual',
          pinned: false,
          createdAt: sqliteNow(),
        })
        .run()
    }
  })
  return getPage(db, pageId)
}

export function listVersions(db: OpsDatabase, pageId: string): WikiVersionRow[] {
  return db
    .select()
    .from(wikiVersions)
    .where(eq(wikiVersions.pageId, pageId))
    .orderBy(desc(wikiVersions.version))
    .all() as WikiVersionRow[]
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`)
}

export function searchPages(
  db: OpsDatabase,
  query: string,
  workspaceId?: string | null,
): WikiPageRow[] {
  const pattern = `%${escapeLike(query.trim().toLowerCase())}%`
  const match = sql`(lower(${wikiPages.title}) LIKE ${pattern} ESCAPE ${'\\'} OR lower(${wikiPages.contentMd}) LIKE ${pattern} ESCAPE ${'\\'})`
  const where = workspaceId ? and(eq(wikiPages.workspaceId, workspaceId), match) : match
  return db
    .select()
    .from(wikiPages)
    .where(where)
    .orderBy(desc(wikiPages.updatedAt))
    .all() as WikiPageRow[]
}

export function listNotes(db: OpsDatabase, pageId: string): WikiNoteRow[] {
  return db
    .select()
    .from(wikiNotes)
    .where(eq(wikiNotes.pageId, pageId))
    .orderBy(asc(wikiNotes.updatedAt))
    .all() as WikiNoteRow[]
}

export function addNote(
  db: OpsDatabase,
  pageId: string,
  contentMd: string,
  updatedBy = 'user',
): WikiNoteRow {
  const existing = db.select().from(wikiNotes).where(eq(wikiNotes.pageId, pageId)).get() as
    WikiNoteRow | undefined
  const now = sqliteNow()
  if (existing) {
    db.update(wikiNotes)
      .set({ contentMd, updatedBy, updatedAt: now })
      .where(eq(wikiNotes.id, existing.id))
      .run()
    return db.select().from(wikiNotes).where(eq(wikiNotes.id, existing.id)).get() as WikiNoteRow
  }
  const id = randomUUID()
  db.insert(wikiNotes).values({ id, pageId, contentMd, updatedBy, updatedAt: now }).run()
  return db.select().from(wikiNotes).where(eq(wikiNotes.id, id)).get() as WikiNoteRow
}
