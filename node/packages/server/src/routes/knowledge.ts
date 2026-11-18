import type { FastifyInstance } from 'fastify'
/**
 * 知识库文档与检索路由。
 *
 * 对齐 backend/src/ops_agent/api_routers/knowledge.py：
 * - GET/POST/DELETE documents，POST search；
 * - 响应字段 snake_case，错误统一 `{detail}`，请求体校验失败 422；
 * - 检索复用 core-knowledge 的 chunkText / retrieve；启用 embedding 时走向量检索，失败回退 BM25。
 * - 持久化复用 core-db 知识仓储的 listDocuments/getDocument/createDocument/
 *   deleteDocument/replaceChunks（仓储尚未从包入口导出，先按源码路径引入）。
 */
import { getWorkspace, type OpsDatabase } from '@ops-agent/core-db'
import { chunkText } from '@ops-agent/core-knowledge'
import { z } from 'zod'

import { createKnowledgeService } from '@ops-agent/core-app'
import { embedTexts, resolveEmbeddingConfig } from '@ops-agent/core-app'

import {
  createDocument,
  deleteDocument,
  getDocument,
  replaceChunks,
  updateDocument,
  type DocumentRow,
} from '../../../core-db/src/repositories/knowledge'
import { HttpError, iso } from '../views'

const visibility = z.enum(['public', 'restricted'])

const createDocumentBody = z.object({
  title: z.string().trim().min(1).max(200),
  content: z.string().min(1).max(200_000),
  visibility: visibility.default('public'),
  workspace_id: z.string().max(36).nullish(),
})

const updateDocumentBody = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  content: z.string().min(1).max(200_000).optional(),
  visibility: visibility.optional(),
})

const searchBody = z.object({
  query: z.string().min(1).max(2000),
  top_k: z.number().int().min(1).max(10).default(5),
  workspace_id: z.string().max(36).nullish(),
})

const booleanQuery = z.preprocess((value) => {
  if (typeof value !== 'string') return value
  const normalized = value.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
  if (['0', 'false', 'no', 'off', ''].includes(normalized)) return false
  return value
}, z.boolean().optional())

const listQuery = z.object({
  workspace_id: z.string().max(36).optional(),
  include_archived: booleanQuery,
})

export function documentView(row: DocumentRow): Record<string, unknown> {
  return {
    id: row.id,
    title: row.title,
    visibility: row.visibility,
    workspace_id: row.workspaceId,
    chunk_count: row.chunkCount,
    archived_at: iso(row.archivedAt),
    created_at: iso(row.createdAt),
  }
}

function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value ?? {})
  if (!result.success) {
    throw new HttpError(422, result.error.issues.map((issue) => issue.message).join('; '))
  }
  return result.data
}

function optionalRef(value: string | null | undefined): string | null {
  return (value ?? '').trim() || null
}

/** 与 Python 一致：显式带工作区时必须已存在（400），否则不做归属校验。 */
function requireWorkspace(db: OpsDatabase, workspaceId: string | null): string | null {
  if (workspaceId && !getWorkspace(db, workspaceId)) {
    throw new HttpError(400, '工作区不存在')
  }
  return workspaceId
}

export function registerKnowledgeRoutes(app: FastifyInstance, db: OpsDatabase): void {
  const knowledge = createKnowledgeService(db)

  app.get('/api/knowledge/documents', async (request: any) => {
    const query = parse(listQuery, request.query)
    const rows = knowledge.list({
      workspaceId: optionalRef(query.workspace_id),
      includeArchived: query.include_archived ?? false,
    })
    return rows.map(documentView)
  })

  app.post('/api/knowledge/documents', async (request: any, reply: any) => {
    const body = parse(createDocumentBody, request.body)
    const chunks = chunkText(body.content)
    if (chunks.length === 0) throw new HttpError(422, '文档内容为空')
    const created = createDocument(db, {
      title: body.title,
      content: body.content,
      visibility: body.visibility,
      workspaceId: requireWorkspace(db, optionalRef(body.workspace_id)),
    })
    const vectors: Array<number[] | null> = chunks.map(() => null)
    const config = resolveEmbeddingConfig(db)
    if (config) {
      try {
        const embedded = await embedTexts(config, chunks)
        embedded.forEach((vector, index) => {
          vectors[index] = vector
        })
      } catch {
        // embedding 不可用时保持关键词检索（与 Python 降级口径一致）。
      }
    }
    replaceChunks(
      db,
      created.id,
      chunks.map((text, index) => ({
        index,
        text,
        ...(vectors[index] ? { embedding: vectors[index] as number[] } : {}),
      })),
    )
    reply.code(201)
    return documentView(getDocument(db, created.id) ?? created)
  })

  app.get('/api/knowledge/documents/:documentId', async (request: any) => {
    const row = knowledge.get(String(request.params.documentId))
    if (!row) throw new HttpError(404, '文档不存在')
    return { ...documentView(row), content: row.content }
  })

  app.put('/api/knowledge/documents/:documentId', async (request: any) => {
    const documentId = String(request.params.documentId)
    const body = parse(updateDocumentBody, request.body)
    const existing = getDocument(db, documentId)
    if (!existing) throw new HttpError(404, '文档不存在')
    const contentChanged = body.content !== undefined && body.content !== existing.content
    let prepared: Array<{ index: number; text: string; embedding?: number[] }> | null = null
    if (contentChanged) {
      const chunks = chunkText(body.content as string)
      if (chunks.length === 0) throw new HttpError(422, '文档内容为空')
      const vectors: Array<number[] | null> = chunks.map(() => null)
      const config = resolveEmbeddingConfig(db)
      if (config) {
        try {
          const embedded = await embedTexts(config, chunks)
          embedded.forEach((vector, index) => {
            vectors[index] = vector
          })
        } catch {
          // embedding 不可用时保持关键词检索。
        }
      }
      prepared = chunks.map((text, index) => ({
        index,
        text,
        ...(vectors[index] ? { embedding: vectors[index] as number[] } : {}),
      }))
    }
    const updated = updateDocument(db, documentId, {
      ...(body.title !== undefined ? { title: body.title } : {}),
      ...(body.content !== undefined ? { content: body.content } : {}),
      ...(body.visibility !== undefined ? { visibility: body.visibility } : {}),
    })
    if (!updated) throw new HttpError(404, '文档不存在')
    if (prepared) replaceChunks(db, documentId, prepared)
    return { ...documentView(updated), content: updated.content }
  })

  app.delete('/api/knowledge/documents/:documentId', async (request: any) => {
    const documentId = String(request.params.documentId)
    if (!deleteDocument(db, documentId)) throw new HttpError(404, '文档不存在')
    return { id: documentId, deleted: true }
  })

  app.post('/api/knowledge/search', async (request: any) => {
    const body = parse(searchBody, request.body)
    const query = body.query.trim()
    // Python 语义：只含空白的查询通过长度校验但检索为空。
    if (!query) return []

    const hits = await knowledge.search({
      query,
      topK: body.top_k,
      workspaceId: optionalRef(body.workspace_id),
    })

    return hits.map((hit) => ({
      document_id: hit.documentId,
      title: hit.title,
      chunk_index: hit.chunkIndex,
      text: hit.text,
      score: Math.round(hit.score * 1e6) / 1e6,
    }))
  })
}
