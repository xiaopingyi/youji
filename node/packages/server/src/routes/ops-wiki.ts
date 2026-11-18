import type { FastifyInstance } from 'fastify'
/**
 * 运维 Wiki 路由（Python → Node 迁移）。
 *
 * 数据访问已迁到 core-app 的 wiki-pages Service；本文件只保留视图映射、
 * 入参校验和 HTTP 协议适配。
 */
import {
  addNote,
  contentHash,
  createPage,
  createVersion,
  getPage,
  listNotes,
  listPages,
  listVersions,
  searchPages,
  updatePage,
  type CreatePageInput,
  type ListPagesOptions,
  type UpdatePageInput,
  type WikiNoteRow,
  type WikiPageRow,
  type WikiVersionRow,
} from '@ops-agent/core-app'
import type { OpsDatabase } from '@ops-agent/core-db'
import { getWorkspace } from '@ops-agent/core-db'
import { createOpsWikiService } from '@ops-agent/core-app'
import { z } from 'zod'

import { HttpError, iso } from '../views'

export type { WikiNoteRow, WikiPageRow, WikiVersionRow }

/* ------------------------------------------------------------------ */
/* 视图与校验                                                          */
/* ------------------------------------------------------------------ */

export function pageView(row: WikiPageRow, includeContent = true): Record<string, unknown> {
  return {
    id: row.id,
    workspace_id: row.workspaceId,
    scope_type: row.scopeType,
    scope_id: row.scopeId,
    category: row.category,
    title: row.title,
    current_version: row.currentVersion,
    freshness_at: iso(row.freshnessAt),
    updated_at: iso(row.updatedAt),
    content_json: row.contentJson ?? {},
    ...(includeContent ? { content_md: row.contentMd } : {}),
  }
}

export function versionView(row: WikiVersionRow): Record<string, unknown> {
  return {
    page_id: row.pageId,
    version: row.version,
    content_hash: row.contentHash,
    content_json: row.contentJson ?? null,
    source_json: row.sourceJson ?? null,
    change_kind: row.changeKind,
    pinned: row.pinned,
    created_at: iso(row.createdAt),
  }
}

export function noteView(row: WikiNoteRow): Record<string, unknown> {
  return {
    id: row.id,
    page_id: row.pageId,
    content_md: row.contentMd,
    updated_by: row.updatedBy,
    updated_at: iso(row.updatedAt),
  }
}

function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value ?? {})
  if (!result.success) {
    throw new HttpError(422, result.error.issues.map((issue) => issue.message).join('; '))
  }
  return result.data
}

function requireWorkspace(db: OpsDatabase, workspaceId: string): string {
  if (!getWorkspace(db, workspaceId)) throw new HttpError(404, '工作区不存在')
  return workspaceId
}

function requirePage(db: OpsDatabase, pageId: string): WikiPageRow {
  const row = getPage(db, pageId)
  if (!row) throw new HttpError(404, 'Wiki 页面不存在')
  return row
}

const contentJson = z.record(z.string(), z.unknown())

const listQuery = z.object({
  workspace_id: z.string().trim().min(1).max(36),
  scope_type: z.string().trim().min(1).max(16).optional(),
  scope_id: z.string().trim().min(1).max(64).optional(),
})

const createPageBody = z.object({
  workspace_id: z.string().trim().min(1).max(36),
  scope_type: z.string().trim().min(1).max(16).default('workspace'),
  scope_id: z.string().trim().min(1).max(64).optional(),
  category: z.string().trim().min(1).max(32),
  title: z.string().trim().min(1).max(200),
  content_md: z.string().max(200_000).default(''),
  content_json: contentJson.nullish(),
  freshness_at: z.string().max(64).nullish(),
})

const updatePageBody = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    category: z.string().trim().min(1).max(32).optional(),
    content_md: z.string().max(200_000).optional(),
    content_json: contentJson.nullish(),
    freshness_at: z.string().max(64).nullish(),
  })
  .refine(
    (value) =>
      value.title !== undefined ||
      value.category !== undefined ||
      value.content_md !== undefined ||
      value.content_json !== undefined ||
      value.freshness_at !== undefined,
    { message: '至少需要提供一个可更新字段' },
  )

const searchQuery = z.object({
  q: z.string().trim().min(1).max(200),
  workspace_id: z.string().trim().min(1).max(36).optional(),
})

const createNoteBody = z.object({
  content_md: z.string().min(1).max(200_000),
  updated_by: z.string().trim().min(1).max(64).default('user'),
})

/* ------------------------------------------------------------------ */
/* 路由                                                                */
/* ------------------------------------------------------------------ */

export function registerOpsWikiRoutes(app: FastifyInstance, db: OpsDatabase): void {
  const service = createOpsWikiService(db)

  app.get('/api/ops/wiki/pages', async (request: any) => {
    const query = parse(listQuery, request.query)
    return service.pages
      .list({
        workspaceId: query.workspace_id,
        scopeType: query.scope_type ?? null,
        scopeId: query.scope_id ?? null,
      })
      .map((row) => pageView(row, false))
  })

  app.post('/api/ops/wiki/pages', async (request: any, reply: any) => {
    const body = parse(createPageBody, request.body)
    requireWorkspace(db, body.workspace_id)
    const page = createPage(db, {
      workspaceId: body.workspace_id,
      scopeType: body.scope_type,
      scopeId: body.scope_id ?? body.workspace_id,
      category: body.category,
      title: body.title,
      contentMd: body.content_md,
      contentJson: body.content_json ?? null,
      freshnessAt: body.freshness_at ?? null,
    })
    reply.code(201)
    return pageView(page)
  })

  app.get('/api/ops/wiki/pages/:pageId', async (request: any) => {
    const page = service.pages.get(String(request.params.pageId))
    const notes = service.notes.list(page.id)
    return {
      ...pageView(page),
      note_md: notes.length > 0 ? (notes[notes.length - 1]?.contentMd ?? '') : '',
      versions: service.versions.list(page.id).map(versionView),
    }
  })

  app.put('/api/ops/wiki/pages/:pageId', async (request: any) => {
    const body = parse(updatePageBody, request.body)
    const page = updatePage(db, String(request.params.pageId), {
      ...(body.title === undefined ? {} : { title: body.title }),
      ...(body.category === undefined ? {} : { category: body.category }),
      ...(body.content_md === undefined ? {} : { contentMd: body.content_md }),
      ...(body.content_json === undefined ? {} : { contentJson: body.content_json }),
      ...(body.freshness_at === undefined ? {} : { freshnessAt: body.freshness_at }),
    })
    if (!page) throw new HttpError(404, 'Wiki 页面不存在')
    return pageView(page)
  })

  app.get('/api/ops/wiki/pages/:pageId/versions', async (request: any) => {
    return service.versions.list(String(request.params.pageId)).map(versionView)
  })

  app.get('/api/ops/wiki/pages/:pageId/notes', async (request: any) => {
    return service.notes.list(String(request.params.pageId)).map(noteView)
  })

  app.post('/api/ops/wiki/pages/:pageId/notes', async (request: any, reply: any) => {
    const page = requirePage(db, String(request.params.pageId))
    const body = parse(createNoteBody, request.body)
    const note = addNote(db, page.id, body.content_md, body.updated_by)
    reply.code(201)
    return noteView(note)
  })

  app.get('/api/ops/wiki/search', async (request: any) => {
    const query = parse(searchQuery, request.query)
    return service.search(query.q, query.workspace_id ?? null).map((row) => pageView(row, false))
  })
}
