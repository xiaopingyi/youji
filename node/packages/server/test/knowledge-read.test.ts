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
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-knowledge-read-'))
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

async function listDocs(app: FastifyInstance, queryString = '') {
  const response = await app.inject({
    method: 'GET',
    url: `/api/knowledge/documents${queryString}`,
  })
  expect(response.statusCode).toBe(200)
  return response.json() as Array<Record<string, any>>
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

describe('knowledge service read paths', () => {
  it('lists created documents through the service', async () => {
    const { app } = setup()
    const a = await createDoc(app, { title: '磁盘排查', content: '磁盘空间不足时先看 df -h。' })
    const b = await createDoc(app, { title: '内存排查', content: '内存过高时先看 top。' })

    const rows = await listDocs(app)
    const ids = rows.map((item) => item.id)
    expect(ids).toHaveLength(2)
    expect(ids).toEqual(expect.arrayContaining([a.id, b.id]))
    expect(rows[0]).toHaveProperty('chunk_count')
    expect(rows[0]).not.toHaveProperty('content')
  })

  it('filters the list by workspace', async () => {
    const { handle, app } = setup()
    const alpha = createWorkspace(handle.db, { name: '项目 A' })
    const beta = createWorkspace(handle.db, { name: '项目 B' })
    const global = await createDoc(app, { title: '全局', content: '磁盘 全局' })
    const inAlpha = await createDoc(app, {
      title: 'A 文档',
      content: '磁盘 A',
      workspace_id: alpha.id,
    })
    await createDoc(app, { title: 'B 文档', content: '磁盘 B', workspace_id: beta.id })

    const all = await listDocs(app)
    expect(all.map((item) => item.id)).toEqual(expect.arrayContaining([global.id, inAlpha.id]))

    const scoped = await listDocs(app, `?workspace_id=${encodeURIComponent(alpha.id)}`)
    expect(scoped.map((item) => item.id)).toEqual([inAlpha.id])
  })

  it('gets a document detail and returns 404 when missing', async () => {
    const { app } = setup()
    const created = await createDoc(app, { title: '详情文档', content: '磁盘 详情' })

    const detail = await app.inject({
      method: 'GET',
      url: `/api/knowledge/documents/${created.id}`,
    })
    expect(detail.statusCode).toBe(200)
    expect(detail.json()).toMatchObject({ id: created.id, title: '详情文档' })

    const missing = await app.inject({
      method: 'GET',
      url: '/api/knowledge/documents/missing',
    })
    expect(missing.statusCode).toBe(404)
    expect(missing.json()).toEqual({ detail: '文档不存在' })
  })

  it('searches and hits the matching chunk through the service', async () => {
    const { app } = setup()
    const created = await createDoc(app, {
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
      document_id: created.id,
      title: '磁盘排查',
      chunk_index: 0,
    })
    expect(hits[0]?.text).toContain('磁盘')
    expect(hits[0]?.score).toBeGreaterThan(0)
  })

  it('returns no hits for a non-matching query and validates unknown workspace', async () => {
    const { app } = setup()
    await createDoc(app, { title: '磁盘排查', content: '磁盘空间不足时先看 df -h。' })

    expect(await search(app, { query: '完全不相关' })).toEqual([])

    const scoped = await app.inject({
      method: 'POST',
      url: '/api/knowledge/search',
      payload: { query: '磁盘', workspace_id: 'missing' },
    })
    expect(scoped.statusCode).toBe(400)
    expect(scoped.json()).toEqual({ detail: '工作区不存在' })
  })
})
