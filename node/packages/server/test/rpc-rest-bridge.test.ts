import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import manifest from '../../../../contracts/rpc-manifest.json'
import { applySchema, openDatabase, readSchemaFile, type DatabaseHandle } from '@ops-agent/core-db'

import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-bridge-'))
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

interface Entry {
  rpc: string
  streaming: boolean
  http: { method: string; path: string }
}

describe('rpc rest bridge', () => {
  it('registers every non-streaming manifest route', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null, logger: false })
    await app.ready()
    const missing: string[] = []
    for (const entry of (manifest as { methods: Entry[] }).methods) {
      if (entry.streaming) continue
      const url = entry.http.path.replace(/\{([A-Za-z0-9_]+)\}/g, ':$1')
      if (!app.hasRoute({ method: entry.http.method as 'GET', url })) {
        missing.push(`${entry.http.method} ${entry.http.path}`)
      }
    }
    expect(missing).toEqual([])
    await app.close()
  })

  it('rejects a non-object JSON body with 422', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null, logger: false })
    await app.ready()
    const response = await app.inject({
      method: 'POST',
      url: '/api/runs/any-run/interject',
      payload: [1, 2, 3] as unknown as Record<string, unknown>,
    })
    expect(response.statusCode).toBe(422)
    expect(JSON.parse(response.body).code).toBe('invalid_argument')
    await app.close()
  })

  it('applies per-route body schemas to bridged writes', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null, logger: false })
    await app.ready()
    const edit = await app.inject({
      method: 'POST',
      url: '/api/sessions/s1/messages/m1/edit',
      payload: {},
    })
    expect(edit.statusCode).toBe(422)
    expect(JSON.parse(edit.body).code).toBe('invalid_argument')
    expect(String(JSON.parse(edit.body).detail).length).toBeGreaterThan(0)

    const ssh = await app.inject({
      method: 'POST',
      url: '/api/settings/ssh-config/import',
      payload: {},
    })
    expect(ssh.statusCode).toBe(422)
    expect(JSON.parse(ssh.body).code).toBe('invalid_argument')
    await app.close()
  })

  it('serves a bridged endpoint with the same payload as RPC', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null, logger: false })
    await app.ready()
    const rest = await app.inject({ method: 'GET', url: '/api/tools/catalog' })
    const rpc = await app.inject({
      method: 'POST',
      url: '/api/rpc',
      payload: { method: 'tools.catalog.list', payload: {} },
    })
    expect(rest.statusCode).toBe(200)
    expect(JSON.parse(rpc.body).result).toEqual(JSON.parse(rest.body))
    await app.close()
  })
})
