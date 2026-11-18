import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { applySchema, openDatabase, readSchemaFile, type DatabaseHandle } from '@ops-agent/core-db'

import { closeMemoryRuntime, configureMemoryRuntime } from '@ops-agent/core-app'

import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-ws-api-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('workspace api', () => {
  it('creates, lists, updates and deletes a workspace', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const folder = mkdtempSync(join(tmpdir(), 'ops-ws-folder-'))
    dirs.push(folder)
    const created = await app.inject({
      method: 'POST',
      url: '/api/workspaces',
      payload: { name: '项目一', folders: [folder] },
    })
    expect(created.statusCode).toBe(201)
    const row = created.json()
    expect(row).toMatchObject({ name: '项目一', folders: [folder] })

    const listed = await app.inject({ method: 'GET', url: '/api/workspaces' })
    expect(listed.json()).toHaveLength(1)

    const updated = await app.inject({
      method: 'PUT',
      url: `/api/workspaces/${row.id}`,
      payload: { description: '说明' },
    })
    expect(updated.json()).toMatchObject({ description: '说明' })

    const deleted = await app.inject({ method: 'DELETE', url: `/api/workspaces/${row.id}` })
    expect(deleted.json()).toMatchObject({
      id: row.id,
      archived: true,
      deleted: false,
      workspace: { id: row.id, enabled: false, archived_at: expect.any(String) },
    })
    await app.close()
  })

  it('restores an archived workspace', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const row = (
      await app.inject({ method: 'POST', url: '/api/workspaces', payload: { name: '项目' } })
    ).json()
    const { archiveWorkspace } = await import('@ops-agent/core-db')
    archiveWorkspace(db, row.id)
    const restored = await app.inject({
      method: 'POST',
      url: `/api/workspaces/${row.id}/restore`,
    })
    expect(restored.json().archived_at).toBeNull()
    await app.close()
  })

  it('reorders workspaces', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const first = (
      await app.inject({ method: 'POST', url: '/api/workspaces', payload: { name: 'A' } })
    ).json()
    const second = (
      await app.inject({ method: 'POST', url: '/api/workspaces', payload: { name: 'B' } })
    ).json()
    await app.inject({
      method: 'POST',
      url: '/api/workspaces/reorder',
      payload: { ids: [second.id, first.id] },
    })
    const listed = await app.inject({ method: 'GET', url: '/api/workspaces' })
    expect(listed.json().map((row: any) => row.id)).toEqual([second.id, first.id])
    await app.close()
  })

  it('browses directories without reading files', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const root = mkdtempSync(join(tmpdir(), 'ops-browse-'))
    dirs.push(root)
    mkdirSync(join(root, 'alpha'))
    mkdirSync(join(root, 'beta'))
    mkdirSync(join(root, '.hidden'))
    const previousRoots = process.env.OPS_AGENT_BROWSE_ROOTS
    process.env.OPS_AGENT_BROWSE_ROOTS = root
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/api/workspaces/browse?path=${encodeURIComponent(root)}`,
      })
      expect(response.json().entries.map((entry: any) => entry.name)).toEqual([
        'alpha',
        'beta',
        '.hidden',
      ])
      const missing = await app.inject({
        method: 'GET',
        url: '/api/workspaces/browse?path=/definitely/missing',
      })
      expect(missing.statusCode).toBe(400)
    } finally {
      if (previousRoots === undefined) delete process.env.OPS_AGENT_BROWSE_ROOTS
      else process.env.OPS_AGENT_BROWSE_ROOTS = previousRoots
    }
    await app.close()
  })

  it('validates workspace names', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({
      method: 'POST',
      url: '/api/workspaces',
      payload: { name: '' },
    })
    expect(response.statusCode).toBe(422)
    await app.close()
  })
})

describe('workspace memory api', () => {
  afterEach(() => closeMemoryRuntime())

  function createDatabase(): DatabaseHandle {
    const dir = mkdtempSync(join(tmpdir(), 'ops-agent-ws-memory-'))
    dirs.push(dir)
    const handle = openDatabase(join(dir, 'test.db'))
    applySchema(handle.sqlite, readSchemaFile(schemaPath))
    handles.push(handle)
    configureMemoryRuntime({ databasePath: join(dir, 'test.db'), mirrorRoot: null })
    return handle
  }

  async function workspace(app: any) {
    return (
      await app.inject({ method: 'POST', url: '/api/workspaces', payload: { name: '项目' } })
    ).json()
  }

  it('creates, lists, confirms and forgets memories', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const ws = await workspace(app)
    const created = await app.inject({
      method: 'POST',
      url: `/api/workspaces/${ws.id}/memories`,
      payload: { entity: 'db', predicate: 'version', value: 'PG15' },
    })
    expect(created.statusCode).toBe(201)
    const memory = created.json()
    expect(memory).toMatchObject({ workspace_id: ws.id, value: 'PG15' })

    const listed = await app.inject({ method: 'GET', url: `/api/workspaces/${ws.id}/memories` })
    expect(listed.json().workspace_id).toBe(ws.id)
    expect(listed.json().items).toHaveLength(1)

    const duplicate = await app.inject({
      method: 'POST',
      url: `/api/workspaces/${ws.id}/memories`,
      payload: { entity: 'db', predicate: 'version', value: 'PG16' },
    })
    expect(duplicate.statusCode).toBe(409)

    const otherWs = await app.inject({ method: 'POST', url: '/api/workspaces', payload: { name: '别的项目' } })
    const crossForget = await app.inject({
      method: 'POST',
      url: `/api/workspaces/${otherWs.json().id}/memories/${memory.id}/forget`,
    })
    expect(crossForget.statusCode).toBe(404)

    const confirmed = await app.inject({
      method: 'POST',
      url: `/api/workspaces/${ws.id}/memories/${memory.id}/confirm`,
    })
    expect(confirmed.statusCode).toBe(200)

    const forgotten = await app.inject({
      method: 'POST',
      url: `/api/workspaces/${ws.id}/memories/${memory.id}/forget`,
      payload: { reason: '过期' },
    })
    expect(forgotten.json()).toMatchObject({ status: 'forgotten' })
    await app.close()
  })

  it('reports memory status counts', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const ws = await workspace(app)
    await app.inject({
      method: 'POST',
      url: `/api/workspaces/${ws.id}/memories`,
      payload: { entity: 'db', predicate: 'version', value: 'PG15' },
    })
    const status = await app.inject({
      method: 'GET',
      url: `/api/workspaces/${ws.id}/memory-status`,
    })
    expect(status.json()).toMatchObject({
      workspace_id: ws.id,
      archived_at: null,
      active: 1,
      conflict: 0,
      forgotten: 0,
      jobs_pending: 0,
      jobs_failed: 0,
    })
    await app.close()
  })

  it('validates memory fields and 404s', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const ws = await workspace(app)
    const invalid = await app.inject({
      method: 'POST',
      url: `/api/workspaces/${ws.id}/memories`,
      payload: { entity: 'db' },
    })
    expect(invalid.statusCode).toBe(422)
    const missing = await app.inject({
      method: 'GET',
      url: '/api/workspaces/missing/memories',
    })
    expect(missing.statusCode).toBe(404)
    await app.close()
  })
})
