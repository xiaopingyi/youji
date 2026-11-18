import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { applySchema, openDatabase, readSchemaFile, type DatabaseHandle } from '@ops-agent/core-db'

import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-presets-'))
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

describe('skill presets api', () => {
  it('lists the frozen preset catalog', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({ method: 'GET', url: '/api/skill-presets' })
    expect(response.statusCode).toBe(200)
    const presets = response.json()
    expect(presets).toHaveLength(14)
    expect(presets[0]).toMatchObject({ id: 'log-triage', installed: false })
    await app.close()
  })

  it('installs a preset into the library and publishes v1', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const installed = await app.inject({
      method: 'POST',
      url: '/api/skill-presets/log-triage/install',
    })
    expect(installed.statusCode).toBe(201)
    expect(installed.json()).toMatchObject({
      kind: 'skill',
      catalogKey: 'log-triage',
      version: { version: 1 },
    })
    const presets = await app.inject({ method: 'GET', url: '/api/skill-presets' })
    expect(presets.json().find((item: any) => item.id === 'log-triage').installed).toBe(true)
    const library = await app.inject({ method: 'GET', url: '/api/library?kind=skill' })
    expect(library.json()).toHaveLength(1)
    await app.close()
  })

  it('is idempotent and 404s for unknown presets', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    await app.inject({ method: 'POST', url: '/api/skill-presets/disk-cleanup/install' })
    const again = await app.inject({
      method: 'POST',
      url: '/api/skill-presets/disk-cleanup/install',
    })
    expect(again.statusCode).toBe(200)
    const missing = await app.inject({ method: 'POST', url: '/api/skill-presets/nope/install' })
    expect(missing.statusCode).toBe(404)
    await app.close()
  })
})
