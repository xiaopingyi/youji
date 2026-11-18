import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createWorkspace,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { registerKnowledgeRoutes } from '../src/routes/knowledge'
import { HttpError } from '../src/views'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const apps: FastifyInstance[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-knowledge-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

function buildTestApp(db: DatabaseHandle['db']): FastifyInstance {
  const app = Fastify({ logger: false })
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HttpError) {
      return reply.code(error.statusCode).send({ detail: error.message })
    }
    const statusCode =
      typeof (error as { statusCode?: unknown }).statusCode === 'number'
        ? (error as { statusCode: number }).statusCode
        : 500
    return reply.code(statusCode).send({
      detail: statusCode >= 500 ? 'Internal Server Error' : String((error as Error).message),
    })
  })
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ detail: 'Not Found' }))
  registerKnowledgeRoutes(app, db)
  apps.push(app)
  return app
}

function setup(): { handle: DatabaseHandle; app: FastifyInstance } {
  const handle = createDatabase()
  return { handle, app: buildTestApp(handle.db) }
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function createDoc(app: FastifyInstance, payload: Record<string, unknown>) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/knowledge/documents',
    payload,
  })
  expect(response.statusCode).toBe(201)
  return response.json() as Record<string, any>
}

async function search(app: FastifyInstance, payload: Record<string, unknown>) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/knowledge/search',
    payload,
  })
  expect(response.statusCode).toBe(200)
  return response.json() as Array<Record<string, any>>
}

function chunkCount(handle: DatabaseHandle, documentId: string): number {
  const row = handle.sqlite
    .prepare('SELECT COUNT(*) AS count FROM document_chunks WHERE document_id = ?')
    .get(documentId) as { count: number }
  return row.count
}

describe('knowledge documents', () => {
  it('creates a document, chunks its content and echoes submitted fields', async () => {
    const { handle, app } = setup()
    const workspace = createWorkspace(handle.db, { name: '运维项目' })
    const content = '磁盘空间不足时先看 df -h。\n\n再看 du -sh /var/log。'
    const document = await createDoc(app, {
      title: '磁盘排查手册',
      content,
      visibility: 'restricted',
      workspace_id: workspace.id,
    })

    expect(document).toMatchObject({
      title: '磁盘排查手册',
      visibility: 'restricted',
      workspace_id: workspace.id,
      chunk_count: 1,
      archived_at: null,
    })
    expect(document.id).toMatch(/[0-9a-f-]{36}/)
    expect(document.created_at).toMatch(/\+00:00$/)
    expect(chunkCount(handle, document.id)).toBe(1)
  })

  it('rejects invalid create bodies with 422 and a detail field', async () => {
    const { app } = setup()
    const invalidBodies: Array<Record<string, unknown>> = [
      {},
      { content: '只有正文' },
      { title: '只有标题' },
      { title: '   ', content: '正文' },
      { title: '标题', content: '' },
      { title: 42, content: '正文' },
    ]
    for (const payload of invalidBodies) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/knowledge/documents',
        payload,
      })
      expect(response.statusCode).toBe(422)
      expect(typeof response.json().detail).toBe('string')
    }
  })

  it('rejects documents attached to an unknown workspace', async () => {
    const { app } = setup()
    const response = await app.inject({
      method: 'POST',
      url: '/api/knowledge/documents',
      payload: { title: '标题', content: '正文', workspace_id: 'missing' },
    })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ detail: '工作区不存在' })
  })

  it('lists documents and filters them by workspace', async () => {
    const { handle, app } = setup()
    const alpha = createWorkspace(handle.db, { name: '项目 A' })
    const beta = createWorkspace(handle.db, { name: '项目 B' })
    const global = await createDoc(app, { title: '全局', content: '磁盘 全局 提示' })
    const inAlpha = await createDoc(app, {
      title: 'A 文档',
      content: '磁盘 A 项目',
      workspace_id: alpha.id,
    })
    const inBeta = await createDoc(app, {
      title: 'B 文档',
      content: '磁盘 B 项目',
      workspace_id: beta.id,
    })

    const all = await app.inject({ method: 'GET', url: '/api/knowledge/documents' })
    expect(all.statusCode).toBe(200)
    const allIds = all.json().map((item: { id: string }) => item.id)
    expect(allIds).toHaveLength(3)
    expect(allIds).toEqual(expect.arrayContaining([global.id, inAlpha.id, inBeta.id]))

    const scoped = await app.inject({
      method: 'GET',
      url: `/api/knowledge/documents?workspace_id=${encodeURIComponent(alpha.id)}`,
    })
    expect(scoped.statusCode).toBe(200)
    expect(scoped.json().map((item: { id: string }) => item.id)).toEqual([inAlpha.id])
  })

  it('returns 404 for an unknown document', async () => {
    const { app } = setup()
    const response = await app.inject({
      method: 'GET',
      url: '/api/knowledge/documents/missing',
    })
    expect(response.statusCode).toBe(404)
    expect(response.json()).toEqual({ detail: '文档不存在' })
  })

  it('deletes a document together with its chunks', async () => {
    const { handle, app } = setup()
    const document = await createDoc(app, { title: '待删除', content: '磁盘 清理 日志' })
    expect(chunkCount(handle, document.id)).toBe(1)

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/knowledge/documents/${document.id}`,
    })
    expect(deleted.statusCode).toBe(200)
    expect(deleted.json()).toEqual({ id: document.id, deleted: true })
    expect(chunkCount(handle, document.id)).toBe(0)

    const again = await app.inject({
      method: 'DELETE',
      url: `/api/knowledge/documents/${document.id}`,
    })
    expect(again.statusCode).toBe(404)
    expect(again.json()).toEqual({ detail: '文档不存在' })
  })

  it('hides archived documents unless include_archived is set', async () => {
    const { handle, app } = setup()
    const document = await createDoc(app, { title: '归档文档', content: '磁盘 旧 记录' })
    handle.sqlite
      .prepare('UPDATE documents SET archived_at = ? WHERE id = ?')
      .run('2026-01-01 00:00:00', document.id)

    const visible = await app.inject({ method: 'GET', url: '/api/knowledge/documents' })
    expect(visible.json()).toEqual([])

    const archived = await app.inject({
      method: 'GET',
      url: '/api/knowledge/documents?include_archived=true',
    })
    expect(archived.statusCode).toBe(200)
    expect(archived.json()).toHaveLength(1)
    expect(archived.json()[0]).toMatchObject({
      id: document.id,
      archived_at: '2026-01-01T00:00:00+00:00',
    })
  })

  it('rejects an invalid include_archived flag with 422', async () => {
    const { app } = setup()
    const response = await app.inject({
      method: 'GET',
      url: '/api/knowledge/documents?include_archived=maybe',
    })
    expect(response.statusCode).toBe(422)
    expect(typeof response.json().detail).toBe('string')
  })
})

describe('knowledge search', () => {
  it('returns the matching chunk with the documented shape', async () => {
    const { app } = setup()
    const document = await createDoc(app, {
      title: '磁盘排查',
      content: '磁盘空间不足时先看 df -h。',
    })

    const hits = await search(app, { query: '磁盘' })
    expect(hits).toHaveLength(1)
    expect(Object.keys(hits[0] ?? {}).sort()).toEqual([
      'chunk_index',
      'document_id',
      'score',
      'text',
      'title',
    ])
    expect(hits[0]).toMatchObject({
      document_id: document.id,
      title: '磁盘排查',
      chunk_index: 0,
    })
    expect(hits[0]?.text).toContain('磁盘')
    expect(hits[0]?.score).toBeGreaterThan(0)
  })

  it('respects top_k and validates its range', async () => {
    const { app } = setup()
    for (const title of ['redis-a', 'redis-b', 'redis-c']) {
      await createDoc(app, { title, content: 'redis 连接数 过高' })
    }

    const two = await search(app, { query: 'redis', top_k: 2 })
    expect(two).toHaveLength(2)
    const all = await search(app, { query: 'redis', top_k: 10 })
    expect(all).toHaveLength(3)

    for (const topK of [0, 11]) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/knowledge/search',
        payload: { query: 'redis', top_k: topK },
      })
      expect(response.statusCode).toBe(422)
      expect(typeof response.json().detail).toBe('string')
    }
  })

  it('excludes archived documents from search results', async () => {
    const { handle, app } = setup()
    const document = await createDoc(app, { title: '归档文档', content: '磁盘 旧 记录' })
    expect(await search(app, { query: '磁盘' })).toHaveLength(1)

    handle.sqlite
      .prepare('UPDATE documents SET archived_at = ? WHERE id = ?')
      .run('2026-01-01 00:00:00', document.id)
    expect(await search(app, { query: '磁盘' })).toEqual([])
  })

  it('filters search results by project (workspace)', async () => {
    const { handle, app } = setup()
    const workspace = createWorkspace(handle.db, { name: '项目 A' })
    const other = createWorkspace(handle.db, { name: '项目 B' })
    const inScope = await createDoc(app, {
      title: '范围内',
      content: '磁盘 检查',
      workspace_id: workspace.id,
    })
    const otherScope = await createDoc(app, {
      title: '范围外',
      content: '磁盘 检查',
      workspace_id: other.id,
    })
    const global = await createDoc(app, { title: '全局', content: '磁盘 检查' })

    const hits = await search(app, { query: '磁盘', workspace_id: workspace.id })
    expect(hits.map((hit) => hit.document_id).sort()).toEqual([inScope.id, global.id].sort())
    expect(hits.map((hit) => hit.document_id)).not.toContain(otherScope.id)
  })

  it('returns an empty list when the library has no documents', async () => {
    const { app } = setup()
    const hits = await search(app, { query: '磁盘' })
    expect(hits).toEqual([])
  })

  it('rejects an empty query but returns [] for a whitespace query', async () => {
    const { app } = setup()

    const empty = await app.inject({
      method: 'POST',
      url: '/api/knowledge/search',
      payload: { query: '' },
    })
    expect(empty.statusCode).toBe(422)
    expect(typeof empty.json().detail).toBe('string')

    const missing = await app.inject({
      method: 'POST',
      url: '/api/knowledge/search',
      payload: {},
    })
    expect(missing.statusCode).toBe(422)

    const whitespace = await search(app, { query: '   ' })
    expect(whitespace).toEqual([])
  })

  it('rejects a search scoped to an unknown workspace', async () => {
    const { app } = setup()
    const response = await app.inject({
      method: 'POST',
      url: '/api/knowledge/search',
      payload: { query: '磁盘', workspace_id: 'missing' },
    })
    expect(response.statusCode).toBe(400)
    expect(response.json()).toEqual({ detail: '工作区不存在' })
  })
})

describe('knowledge document update', () => {
  it('returns content, updates fields and rebuilds chunks', async () => {
    const { app } = setup()
    const created = await app.inject({
      method: 'POST',
      url: '/api/knowledge/documents',
      payload: { title: '原始标题', content: '第一段内容。\n\n第二段内容。' },
    })
    expect(created.statusCode).toBe(201)
    const documentId = created.json().id as string
    const detail = await app.inject({
      method: 'GET',
      url: `/api/knowledge/documents/${documentId}`,
    })
    expect(detail.json().content).toContain('第一段内容')

    const updated = await app.inject({
      method: 'PUT',
      url: `/api/knowledge/documents/${documentId}`,
      payload: {
        title: '更新后的标题',
        content: '新的正文段落。\n\n补充一段排查结论。',
        visibility: 'restricted',
      },
    })
    expect(updated.statusCode).toBe(200)
    expect(updated.json()).toMatchObject({
      title: '更新后的标题',
      visibility: 'restricted',
    })
    expect(updated.json().content).toContain('补充一段排查结论')
    expect(updated.json().chunk_count).toBeGreaterThan(0)

    const fetched = await app.inject({
      method: 'GET',
      url: `/api/knowledge/documents/${documentId}`,
    })
    expect(fetched.json()).toMatchObject({
      title: '更新后的标题',
      visibility: 'restricted',
    })
    expect(fetched.json().content).toContain('新的正文段落')
  })

  it('rejects whitespace-only content without changing the document', async () => {
    const { app } = setup()
    const created = await app.inject({
      method: 'POST',
      url: '/api/knowledge/documents',
      payload: { title: '保留标题', content: '原始正文。' },
    })
    const documentId = created.json().id as string
    const rejected = await app.inject({
      method: 'PUT',
      url: `/api/knowledge/documents/${documentId}`,
      payload: { content: '   ' },
    })
    expect(rejected.statusCode).toBe(422)
    const fetched = await app.inject({
      method: 'GET',
      url: `/api/knowledge/documents/${documentId}`,
    })
    expect(fetched.json().content).toBe('原始正文。')
  })
})
