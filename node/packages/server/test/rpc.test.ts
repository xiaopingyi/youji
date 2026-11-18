import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  openDatabase,
  readSchemaFile,
  sessions,
  type DatabaseHandle,
} from '@ops-agent/core-db'
import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-rpc-http-'))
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

describe('rpc adapter', () => {
  it('dispatches sessions.list through the shared service', async () => {
    const { db } = createDatabase()
    db.insert(sessions)
      .values({
        id: 's-1',
        title: '会话',
        permissionMode: 'auto',
        planApproval: false,
        goalMode: false,
        goalMaxRounds: 5,
        shareMemory: true,
        pinned: false,
        unread: false,
      })
      .run()
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({
      method: 'POST',
      url: '/api/rpc',
      payload: { method: 'sessions.list', payload: {} },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ ok: true, result: [{ id: 's-1' }] })
    await app.close()
  })

  it('serves runs.active.list through the run service', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({
      method: 'POST',
      url: '/api/rpc',
      payload: { method: 'runs.active.list', payload: {} },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ ok: true, result: [] })
    await app.close()
  })

  it('returns not_found for a missing run', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({
      method: 'POST',
      url: '/api/rpc',
      payload: { method: 'runs.get', payload: { run_id: 'missing' } },
    })
    expect(response.statusCode).toBe(404)
    await app.close()
  })

  it('maps rpc errors to HTTP status', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const unknown = await app.inject({
      method: 'POST',
      url: '/api/rpc',
      payload: { method: 'nope.list', payload: {} },
    })
    expect(unknown.statusCode).toBe(404)
    const unavailable = await app.inject({
      method: 'POST',
      url: '/api/rpc',
      payload: { method: 'settings.local.pick-folder.create', payload: {} },
    })
    expect(unavailable.statusCode).toBe(503)
    await app.close()
  })
})
