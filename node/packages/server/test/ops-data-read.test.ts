import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createChange,
  createDataSource,
  openDatabase,
  readSchemaFile,
  recordQueryExecution,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-read-api-'))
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

function seedChange(db: DatabaseHandle['db'], overrides: Record<string, any> = {}) {
  return createChange(db, {
    workspaceId: 'w1',
    title: '升级 nginx',
    steps: [
      { toolName: 'run_command', summary: '备份配置', host: 'web-1' },
      { toolName: 'restart_service', summary: '重启 nginx', host: 'web-1' },
    ],
    ...overrides,
  })
}

function seedDataSource(db: DatabaseHandle['db'], overrides: Record<string, any> = {}) {
  return createDataSource(db, {
    name: 'pg-prod',
    workspaceId: 'w1',
    kind: 'postgres',
    ...overrides,
  })
}

describe('ops data read services', () => {
  it('returns empty change and data source lists', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })

    const changes = await app.inject({ method: 'GET', url: '/api/ops/changes' })
    expect(changes.statusCode).toBe(200)
    expect(changes.json()).toEqual([])

    const sources = await app.inject({ method: 'GET', url: '/api/ops/data-sources' })
    expect(sources.statusCode).toBe(200)
    expect(sources.json()).toEqual([])

    await app.close()
  })

  it('lists changes with their ordered steps', async () => {
    const { db } = createDatabase()
    seedChange(db)
    const app = buildApp({ db, apiToken: null })

    const response = await app.inject({ method: 'GET', url: '/api/ops/changes' })
    expect(response.statusCode).toBe(200)
    const rows = response.json()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ title: '升级 nginx', status: 'draft' })
    expect(rows[0].steps.map((step: any) => step.sequence)).toEqual([1, 2])

    await app.close()
  })

  it('filters changes by workspace and status', async () => {
    const { db } = createDatabase()
    seedChange(db, { title: 'A', workspaceId: 'w1' })
    seedChange(db, { title: 'B', workspaceId: 'w2' })
    seedChange(db, { title: 'C', workspaceId: 'w1', status: 'submitted' })
    const app = buildApp({ db, apiToken: null })

    const all = await app.inject({ method: 'GET', url: '/api/ops/changes' })
    expect(all.json()).toHaveLength(3)

    const byWorkspace = await app.inject({
      method: 'GET',
      url: '/api/ops/changes?workspace_id=w1',
    })
    expect(byWorkspace.json()).toHaveLength(2)

    const byStatus = await app.inject({
      method: 'GET',
      url: '/api/ops/changes?workspace_id=w1&status=submitted',
    })
    expect(byStatus.json()).toHaveLength(1)
    expect(byStatus.json()[0].title).toBe('C')

    await app.close()
  })

  it('returns a change detail and 404 for a missing change', async () => {
    const { db } = createDatabase()
    const change = seedChange(db)
    const app = buildApp({ db, apiToken: null })

    const detail = await app.inject({ method: 'GET', url: `/api/ops/changes/${change.id}` })
    expect(detail.statusCode).toBe(200)
    expect(detail.json()).toMatchObject({ id: change.id, title: '升级 nginx' })
    expect(detail.json().steps).toHaveLength(2)

    const missing = await app.inject({ method: 'GET', url: '/api/ops/changes/does-not-exist' })
    expect(missing.statusCode).toBe(404)

    await app.close()
  })

  it('lists and filters data sources, with detail and 404', async () => {
    const { db } = createDatabase()
    const first = seedDataSource(db, { name: 'pg-prod', workspaceId: 'w1' })
    seedDataSource(db, { name: 'mysql-staging', workspaceId: 'w2', kind: 'mysql' })
    const app = buildApp({ db, apiToken: null })

    const all = await app.inject({ method: 'GET', url: '/api/ops/data-sources' })
    expect(all.json()).toHaveLength(2)

    const byWorkspace = await app.inject({
      method: 'GET',
      url: '/api/ops/data-sources?workspace_id=w2',
    })
    expect(byWorkspace.json()).toHaveLength(1)
    expect(byWorkspace.json()[0].name).toBe('mysql-staging')

    const detail = await app.inject({ method: 'GET', url: `/api/ops/data-sources/${first.id}` })
    expect(detail.statusCode).toBe(200)
    expect(detail.json()).toMatchObject({ id: first.id, name: 'pg-prod' })

    const missing = await app.inject({ method: 'GET', url: '/api/ops/data-sources/nope' })
    expect(missing.statusCode).toBe(404)

    await app.close()
  })

  it('lists query executions for a source and 404 for a missing source', async () => {
    const { db } = createDatabase()
    const source = seedDataSource(db)
    recordQueryExecution(db, {
      dataSourceId: source.id,
      workspaceId: 'w1',
      statement: 'select 1',
      status: 'succeeded',
      rowCount: 1,
    })
    recordQueryExecution(db, {
      dataSourceId: source.id,
      workspaceId: 'w1',
      statement: 'select 2',
      status: 'failed',
      error: 'boom',
    })
    const app = buildApp({ db, apiToken: null })

    const executions = await app.inject({
      method: 'GET',
      url: `/api/ops/data-sources/${source.id}/executions`,
    })
    expect(executions.statusCode).toBe(200)
    expect(executions.json()).toHaveLength(2)

    const missing = await app.inject({
      method: 'GET',
      url: '/api/ops/data-sources/missing/executions',
    })
    expect(missing.statusCode).toBe(404)

    await app.close()
  })
})
