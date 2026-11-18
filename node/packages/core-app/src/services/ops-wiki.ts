import {
  getWorkspace,
  isPageArchived,
  wikiNotes,
  wikiPages,
  wikiVersions,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { and, asc, desc, eq, sql } from 'drizzle-orm'

/**
 * 运维 Wiki 读 Service。
 *
 * 只承担读路径（列表/详情/版本/备注/检索），返回仓储行，视图映射留在路由层。
 * 写路由（create/update/note）保持原逻辑，不经过本 Service。
 */

export type WikiPageRow = typeof wikiPages.$inferSelect
export type WikiVersionRow = typeof wikiVersions.$inferSelect
export type WikiNoteRow = typeof wikiNotes.$inferSelect

export interface ListPagesOptions {
  workspaceId: string
  scopeType?: string | null
  scopeId?: string | null
}

export interface OpsWikiService {
  pages: {
    list(options: ListPagesOptions): WikiPageRow[]
    get(pageId: string): WikiPageRow
  }
  versions: {
    list(pageId: string): WikiVersionRow[]
  }
  notes: {
    list(pageId: string): WikiNoteRow[]
  }
  search(query: string, workspaceId?: string | null): WikiPageRow[]
}

function notFound(message: string): Error {
  const error = new Error(message)
  ;(error as { statusCode?: number }).statusCode = 404
  return error
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`)
}

function requireWorkspace(db: OpsDatabase, workspaceId: string): string {
  if (!getWorkspace(db, workspaceId)) throw notFound('工作区不存在')
  return workspaceId
}

function queryPages(db: OpsDatabase, options: ListPagesOptions): WikiPageRow[] {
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

function findPage(db: OpsDatabase, pageId: string): WikiPageRow | null {
  return (
    (db.select().from(wikiPages).where(eq(wikiPages.id, pageId)).get() as
      WikiPageRow | undefined) ?? null
  )
}

function requirePage(db: OpsDatabase, pageId: string): WikiPageRow {
  const row = findPage(db, pageId)
  if (!row) throw notFound('Wiki 页面不存在')
  return row
}

function queryVersions(db: OpsDatabase, pageId: string): WikiVersionRow[] {
  return db
    .select()
    .from(wikiVersions)
    .where(eq(wikiVersions.pageId, pageId))
    .orderBy(desc(wikiVersions.version))
    .all() as WikiVersionRow[]
}

function queryNotes(db: OpsDatabase, pageId: string): WikiNoteRow[] {
  return db
    .select()
    .from(wikiNotes)
    .where(eq(wikiNotes.pageId, pageId))
    .orderBy(asc(wikiNotes.updatedAt))
    .all() as WikiNoteRow[]
}

function querySearch(db: OpsDatabase, query: string, workspaceId?: string | null): WikiPageRow[] {
  const pattern = `%${escapeLike(query.trim().toLowerCase())}%`
  const match = sql`(lower(${wikiPages.title}) LIKE ${pattern} ESCAPE ${'\\'} OR lower(${wikiPages.contentMd}) LIKE ${pattern} ESCAPE ${'\\'})`
  const where = workspaceId ? and(eq(wikiPages.workspaceId, workspaceId), match) : match
  return (
    db
      .select()
      .from(wikiPages)
      .where(where)
      .orderBy(desc(wikiPages.updatedAt))
      .all() as WikiPageRow[]
  ).filter((row) => !isPageArchived(row))
}

export function createOpsWikiService(db: OpsDatabase): OpsWikiService {
  return {
    pages: {
      list(options) {
        requireWorkspace(db, options.workspaceId)
        return queryPages(db, options)
      },
      get(pageId) {
        return requirePage(db, pageId)
      },
    },
    versions: {
      list(pageId) {
        requirePage(db, pageId)
        return queryVersions(db, pageId)
      },
    },
    notes: {
      list(pageId) {
        requirePage(db, pageId)
        return queryNotes(db, pageId)
      },
    },
    search(query, workspaceId) {
      const scoped = workspaceId ? requireWorkspace(db, workspaceId) : null
      return querySearch(db, query, scoped)
    },
  }
}
