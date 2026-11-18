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
  wikiVersions,
  type DatabaseHandle,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

import { registerOpsWikiRoutes } from '../src/routes/ops-wiki'
import { HttpError } from '../src/views'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const apps: FastifyInstance[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-wiki-'))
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
  registerOpsWikiRoutes(app, db)
  apps.push(app)
  return app
}

function setup(): { handle: DatabaseHandle; app: FastifyInstance; workspaceId: string } {
  const handle = createDatabase()
  const workspace = createWorkspace(handle.db, { name: '运维项目' })
  return { handle, app: buildTestApp(handle.db), workspaceId: workspace.id }
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function createPage(
  app: FastifyInstance,
  payload: Record<string, unknown>,
): Promise<Record<string, any>> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/ops/wiki/pages',
    payload,
  })
  expect(response.statusCode).toBe(201)
  return response.json() as Record<string, any>
}

function basePage(workspaceId: string, overrides: Record<string, unknown> = {}) {
  return {
    workspace_id: workspaceId,
    category: 'handbook',
    title: '磁盘排查手册',
    content_md: '磁盘不足时先看 df -h，再看 du -sh /var/log。',
    ...overrides,
  }
}

describe('ops wiki pages', () => {
  it('creates a page with 201 and echoes submitted fields', async () => {
    const { handle, app, workspaceId } = setup()
    const page = await createPage(app, basePage(workspaceId, { content_json: { source: 'scan' } }))

    expect(page).toMatchObject({
      workspace_id: workspaceId,
      scope_type: 'workspace',
      scope_id: workspaceId,
      category: 'handbook',
      title: '磁盘排查手册',
      content_md: '磁盘不足时先看 df -h，再看 du -sh /var/log。',
      content_json: { source: 'scan' },
      current_version: 1,
      freshness_at: null,
    })
    expect(page.id).toMatch(/[0-9a-f-]{36}/)
    expect(page.updated_at).toMatch(/\+00:00$/)

    const versions = handle.db
      .select()
      .from(wikiVersions)
      .where(eq(wikiVersions.pageId, page.id))
      .all()
    expect(versions).toHaveLength(1)
    expect(versions[0]).toMatchObject({ version: 1, changeKind: 'initial' })
    expect(versions[0]?.contentHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('rejects invalid create bodies with 422 and a detail field', async () => {
    const { app, workspaceId } = setup()
    const invalidBodies: Array<Record<string, unknown>> = [
      {},
      { workspace_id: workspaceId, title: '只有标题' },
      { workspace_id: workspaceId, category: 'handbook', title: '   ' },
      { workspace_id: workspaceId, category: '', title: '标题' },
      { workspace_id: workspaceId, category: 'handbook', title: 42 },
      { workspace_id: '', category: 'handbook', title: '标题' },
    ]
    for (const payload of invalidBodies) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/ops/wiki/pages',
        payload,
      })
      expect(response.statusCode).toBe(422)
      expect(typeof response.json().detail).toBe('string')
    }
  })

  it('returns 404 when the workspace does not exist', async () => {
    const { app } = setup()
    const listResponse = await app.inject({
      method: 'GET',
      url: '/api/ops/wiki/pages?workspace_id=missing',
    })
    expect(listResponse.statusCode).toBe(404)
    expect(listResponse.json()).toEqual({ detail: '工作区不存在' })

    const createResponse = await app.inject({
      method: 'POST',
      url: '/api/ops/wiki/pages',
      payload: basePage('missing'),
    })
    expect(createResponse.statusCode).toBe(404)
  })

  it('lists pages filtered by workspace without content', async () => {
    const { handle, app, workspaceId } = setup()
    const other = createWorkspace(handle.db, { name: '另一个项目' })
    await createPage(app, basePage(workspaceId))
    await createPage(app, basePage(other.id, { title: '证书续期' }))

    const response = await app.inject({
      method: 'GET',
      url: `/api/ops/wiki/pages?workspace_id=${workspaceId}`,
    })
    expect(response.statusCode).toBe(200)
    const pages = response.json() as Array<Record<string, any>>
    expect(pages).toHaveLength(1)
    expect(pages[0]).toMatchObject({ title: '磁盘排查手册', workspace_id: workspaceId })
    expect(pages[0]).not.toHaveProperty('content_md')
  })

  it('filters lists by scope and validates the workspace query', async () => {
    const { app, workspaceId } = setup()
    await createPage(app, basePage(workspaceId, { scope_type: 'server', scope_id: 'srv-1' }))
    await createPage(
      app,
      basePage(workspaceId, { scope_type: 'server', scope_id: 'srv-2', title: '第二台' }),
    )

    const response = await app.inject({
      method: 'GET',
      url: `/api/ops/wiki/pages?workspace_id=${workspaceId}&scope_type=server&scope_id=srv-1`,
    })
    expect(response.statusCode).toBe(200)
    const pages = response.json() as Array<Record<string, any>>
    expect(pages).toHaveLength(1)
    expect(pages[0]?.scope_id).toBe('srv-1')

    const missing = await app.inject({ method: 'GET', url: '/api/ops/wiki/pages' })
    expect(missing.statusCode).toBe(422)
    expect(typeof missing.json().detail).toBe('string')
  })

  it('gets page detail with note and versions', async () => {
    const { app, workspaceId } = setup()
    const created = await createPage(app, basePage(workspaceId))

    const response = await app.inject({
      method: 'GET',
      url: `/api/ops/wiki/pages/${created.id}`,
    })
    expect(response.statusCode).toBe(200)
    const page = response.json() as Record<string, any>
    expect(page).toMatchObject({ id: created.id, content_md: created.content_md, note_md: '' })
    expect(page.versions).toHaveLength(1)
    expect(page.versions[0]).toMatchObject({ page_id: created.id, version: 1 })
  })

  it('returns 404 for unknown page ids', async () => {
    const { app } = setup()
    const paths = [
      '/api/ops/wiki/pages/does-not-exist',
      '/api/ops/wiki/pages/does-not-exist/versions',
      '/api/ops/wiki/pages/does-not-exist/notes',
    ]
    for (const url of paths) {
      const response = await app.inject({ method: 'GET', url })
      expect(response.statusCode).toBe(404)
      expect(response.json()).toEqual({ detail: 'Wiki 页面不存在' })
    }
    const put = await app.inject({
      method: 'PUT',
      url: '/api/ops/wiki/pages/does-not-exist',
      payload: { title: '新标题' },
    })
    expect(put.statusCode).toBe(404)
  })

  it('updates page content and appends a manual version', async () => {
    const { app, workspaceId } = setup()
    const created = await createPage(app, basePage(workspaceId))

    const response = await app.inject({
      method: 'PUT',
      url: `/api/ops/wiki/pages/${created.id}`,
      payload: { title: '磁盘排查手册 v2', content_md: '先 df -h，再 iostat -x 1。' },
    })
    expect(response.statusCode).toBe(200)
    const updated = response.json() as Record<string, any>
    expect(updated).toMatchObject({
      id: created.id,
      title: '磁盘排查手册 v2',
      content_md: '先 df -h，再 iostat -x 1。',
      current_version: 2,
    })

    const versionsResponse = await app.inject({
      method: 'GET',
      url: `/api/ops/wiki/pages/${created.id}/versions`,
    })
    expect(versionsResponse.statusCode).toBe(200)
    const versions = versionsResponse.json() as Array<Record<string, any>>
    expect(versions.map((item) => item.version)).toEqual([2, 1])
    expect(versions[0]).toMatchObject({ change_kind: 'manual', pinned: false })
    expect(versions[0]?.content_hash).not.toBe(versions[1]?.content_hash)

    const detail = await app.inject({
      method: 'GET',
      url: `/api/ops/wiki/pages/${created.id}`,
    })
    expect(detail.json().versions).toHaveLength(2)
  })

  it('keeps the version when only the title changes and rejects empty updates', async () => {
    const { app, workspaceId } = setup()
    const created = await createPage(app, basePage(workspaceId))

    const rename = await app.inject({
      method: 'PUT',
      url: `/api/ops/wiki/pages/${created.id}`,
      payload: { title: '新标题' },
    })
    expect(rename.statusCode).toBe(200)
    expect(rename.json()).toMatchObject({ title: '新标题', current_version: 1 })

    const empty = await app.inject({
      method: 'PUT',
      url: `/api/ops/wiki/pages/${created.id}`,
      payload: {},
    })
    expect(empty.statusCode).toBe(422)
    expect(typeof empty.json().detail).toBe('string')
  })

  it('creates notes once and updates the existing note on repeat posts', async () => {
    const { app, workspaceId } = setup()
    const created = await createPage(app, basePage(workspaceId))

    const empty = await app.inject({
      method: 'GET',
      url: `/api/ops/wiki/pages/${created.id}/notes`,
    })
    expect(empty.statusCode).toBe(200)
    expect(empty.json()).toEqual([])

    const first = await app.inject({
      method: 'POST',
      url: `/api/ops/wiki/pages/${created.id}/notes`,
      payload: { content_md: '人工备注：这台机器没开 swap。', updated_by: 'alice' },
    })
    expect(first.statusCode).toBe(201)
    const note = first.json() as Record<string, any>
    expect(note).toMatchObject({
      page_id: created.id,
      content_md: '人工备注：这台机器没开 swap。',
      updated_by: 'alice',
    })
    expect(note.updated_at).toMatch(/\+00:00$/)

    const second = await app.inject({
      method: 'POST',
      url: `/api/ops/wiki/pages/${created.id}/notes`,
      payload: { content_md: '补充：swap 由云厂商关闭。' },
    })
    expect(second.statusCode).toBe(201)
    expect(second.json().id).toBe(note.id)
    expect(second.json().updated_by).toBe('user')

    const listed = await app.inject({
      method: 'GET',
      url: `/api/ops/wiki/pages/${created.id}/notes`,
    })
    expect(listed.statusCode).toBe(200)
    const notes = listed.json() as Array<Record<string, any>>
    expect(notes).toHaveLength(1)
    expect(notes[0]?.content_md).toBe('补充：swap 由云厂商关闭。')

    const detail = await app.inject({
      method: 'GET',
      url: `/api/ops/wiki/pages/${created.id}`,
    })
    expect(detail.json().note_md).toBe('补充：swap 由云厂商关闭。')
  })

  it('rejects invalid note bodies with 422', async () => {
    const { app, workspaceId } = setup()
    const created = await createPage(app, basePage(workspaceId))
    for (const payload of [{}, { content_md: '' }, { content_md: 42 }]) {
      const response = await app.inject({
        method: 'POST',
        url: `/api/ops/wiki/pages/${created.id}/notes`,
        payload,
      })
      expect(response.statusCode).toBe(422)
      expect(typeof response.json().detail).toBe('string')
    }
    const missing = await app.inject({
      method: 'POST',
      url: '/api/ops/wiki/pages/does-not-exist/notes',
      payload: { content_md: '备注' },
    })
    expect(missing.statusCode).toBe(404)
  })

  it('searches by title and content and scopes results to a workspace', async () => {
    const { handle, app, workspaceId } = setup()
    const other = createWorkspace(handle.db, { name: '另一个项目' })
    await createPage(
      app,
      basePage(workspaceId, {
        title: '磁盘排查',
        content_md: 'df -h 看空间',
        scope_id: 'srv-a',
        category: 'handbook',
      }),
    )
    await createPage(
      app,
      basePage(workspaceId, {
        title: '证书续期',
        content_md: '磁盘证书放在 /etc/ssl',
        scope_id: 'srv-a',
        category: 'architecture',
      }),
    )
    await createPage(app, basePage(other.id, { title: '磁盘其他项目', content_md: 'df -h 看空间' }))

    const all = await app.inject({
      method: 'GET',
      url: '/api/ops/wiki/search?q=%E7%A3%81%E7%9B%98',
    })
    expect(all.statusCode).toBe(200)
    expect((all.json() as unknown[]).length).toBe(3)

    const scoped = await app.inject({
      method: 'GET',
      url: `/api/ops/wiki/search?q=${encodeURIComponent('磁盘')}&workspace_id=${workspaceId}`,
    })
    expect(scoped.statusCode).toBe(200)
    const results = scoped.json() as Array<Record<string, any>>
    expect(results).toHaveLength(2)
    expect(results.every((item) => item.workspace_id === workspaceId)).toBe(true)
    expect(results[0]).not.toHaveProperty('content_md')

    const byContent = await app.inject({
      method: 'GET',
      url: `/api/ops/wiki/search?q=${encodeURIComponent('/etc/ssl')}`,
    })
    expect(byContent.statusCode).toBe(200)
    expect(byContent.json().map((item: Record<string, any>) => item.title)).toEqual(['证书续期'])
  })

  it('returns 422 for blank search and an empty list for no matches', async () => {
    const { app, workspaceId } = setup()
    await createPage(app, basePage(workspaceId))
    for (const url of [
      '/api/ops/wiki/search',
      '/api/ops/wiki/search?q=',
      `/api/ops/wiki/search?q=${encodeURIComponent('   ')}`,
    ]) {
      const response = await app.inject({ method: 'GET', url })
      expect(response.statusCode).toBe(422)
      expect(typeof response.json().detail).toBe('string')
    }

    const none = await app.inject({
      method: 'GET',
      url: `/api/ops/wiki/search?q=${encodeURIComponent('不存在的关键词')}`,
    })
    expect(none.statusCode).toBe(200)
    expect(none.json()).toEqual([])
  })

  it('rejects duplicate pages for the same scope and category', async () => {
    const { app, workspaceId } = setup()
    await createPage(app, basePage(workspaceId))
    const response = await app.inject({
      method: 'POST',
      url: '/api/ops/wiki/pages',
      payload: basePage(workspaceId, { title: '重复页面' }),
    })
    expect(response.statusCode).toBe(409)
    expect(typeof response.json().detail).toBe('string')
  })
})
