import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  evalResults,
  evalRuns,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-agents-'))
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

describe('agents api', () => {
  it('creates, lists, updates and deletes an agent', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({
      method: 'POST',
      url: '/api/agents',
      payload: { name: '巡检专家', draft_config: { prompt: '巡检' } },
    })
    expect(created.statusCode).toBe(201)
    const agent = created.json()
    expect(agent).toMatchObject({ name: '巡检专家', draft_config: { prompt: '巡检' } })

    const listed = await app.inject({ method: 'GET', url: '/api/agents' })
    expect(listed.json()).toHaveLength(1)

    const updated = await app.inject({
      method: 'PUT',
      url: `/api/agents/${agent.id}`,
      payload: { description: '说明' },
    })
    expect(updated.json()).toMatchObject({ description: '说明' })

    const deleted = await app.inject({ method: 'DELETE', url: `/api/agents/${agent.id}` })
    expect(deleted.json()).toEqual({ id: agent.id, deleted: true })
    await app.close()
  })

  it('publishes versions and lists them', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const agent = (
      await app.inject({ method: 'POST', url: '/api/agents', payload: { name: '专家' } })
    ).json()
    const first = await app.inject({ method: 'POST', url: `/api/agents/${agent.id}/publish` })
    expect(first.statusCode).toBe(201)
    expect(first.json()).toMatchObject({ version: 1 })
    const second = await app.inject({ method: 'POST', url: `/api/agents/${agent.id}/publish` })
    expect(second.json()).toMatchObject({ version: 2 })
    const versions = await app.inject({ method: 'GET', url: `/api/agents/${agent.id}/versions` })
    expect(versions.json().map((row: any) => row.version)).toEqual([2, 1])
    await app.close()
  })

  it('validates and 404s', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const invalid = await app.inject({ method: 'POST', url: '/api/agents', payload: {} })
    expect(invalid.statusCode).toBe(422)
    const missing = await app.inject({ method: 'GET', url: '/api/agents/missing/versions' })
    expect(missing.statusCode).toBe(404)
    await app.close()
  })
})

describe('evaluations api', () => {
  it('lists runs and returns results', async () => {
    const { db } = createDatabase()
    db.insert(evalRuns)
      .values({
        id: 'eval-1',
        name: '对比',
        variantA: 'A',
        variantB: 'B',
        summary: { a: 1, b: 2 },
      })
      .run()
    db.insert(evalResults)
      .values({
        evalRunId: 'eval-1',
        caseName: 'case-1',
        variant: 'A',
        hit: true,
        latencyMs: 10,
        totalTokens: 20,
      })
      .run()
    const app = buildApp({ db, apiToken: null })
    const listed = await app.inject({ method: 'GET', url: '/api/evaluations' })
    expect(listed.json()).toHaveLength(1)
    const detail = await app.inject({ method: 'GET', url: '/api/evaluations/eval-1' })
    expect(detail.json()).toMatchObject({ id: 'eval-1', name: '对比' })
    expect(detail.json().results).toHaveLength(1)
    const missing = await app.inject({ method: 'GET', url: '/api/evaluations/missing' })
    expect(missing.statusCode).toBe(404)
    await app.close()
  })

  it('returns the built-in extension manifests', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({ method: 'GET', url: '/api/extensions' })
    const payload = response.json() as { extensions: Array<{ id: string }> }
    expect(payload.extensions.map((item) => item.id)).toEqual(['ops', 'workspace'])
    await app.close()
  })
})
