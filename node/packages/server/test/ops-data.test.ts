import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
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
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-data-api-'))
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

const source = {
  name: '业务库',
  workspace_id: 'w1',
  kind: 'postgres',
  endpoint: 'db.example',
  port: 5432,
  database: 'app',
  username: 'reader',
}

describe('data source api', () => {
  it('creates, lists, reads, patches and deletes a source', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({
      method: 'POST',
      url: '/api/ops/data-sources',
      payload: source,
    })
    expect(created.statusCode).toBe(201)
    const row = created.json()
    expect(row).toMatchObject({ name: '业务库', read_only: true, enabled: true, kind_label: 'PostgreSQL' })

    const listed = await app.inject({ method: 'GET', url: '/api/ops/data-sources?workspace_id=w1' })
    expect(listed.json()).toHaveLength(1)

    const detail = await app.inject({ method: 'GET', url: `/api/ops/data-sources/${row.id}` })
    expect(detail.json()).toMatchObject({ id: row.id })

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/ops/data-sources/${row.id}`,
      payload: { enabled: false, read_only: false },
    })
    expect(patched.json()).toMatchObject({ enabled: false, read_only: false })

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/ops/data-sources/${row.id}`,
    })
    expect(deleted.json()).toEqual({ id: row.id, deleted: true })
    await app.close()
  })

  it('validates required fields and 404s', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const invalid = await app.inject({ method: 'POST', url: '/api/ops/data-sources', payload: {} })
    expect(invalid.statusCode).toBe(422)
    const missing = await app.inject({ method: 'GET', url: '/api/ops/data-sources/missing' })
    expect(missing.statusCode).toBe(404)
    await app.close()
  })

  it('lists query executions', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const row = (
      await app.inject({ method: 'POST', url: '/api/ops/data-sources', payload: source })
    ).json()
    recordQueryExecution(db, {
      dataSourceId: row.id,
      workspaceId: 'w1',
      statement: 'select 1',
      status: 'succeeded',
      rowCount: 1,
    })
    const executions = await app.inject({
      method: 'GET',
      url: `/api/ops/data-sources/${row.id}/executions`,
    })
    expect(executions.json()).toHaveLength(1)
    expect(executions.json()[0]).toMatchObject({ statement: 'select 1', rowCount: 1 })
    await app.close()
  })
})

describe('auto remediation api', () => {
  const policy = {
    workspace_id: 'w1',
    name: '磁盘清理',
    tool_name: 'run_command',
    arguments: { command: 'df -h' },
  }

  it('creates, lists, reads, patches and deletes a policy', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({
      method: 'POST',
      url: '/api/ops/auto-remediation',
      payload: policy,
    })
    expect(created.statusCode).toBe(201)
    const row = created.json()
    expect(row).toMatchObject({ dryRun: true, autoApprove: false, consecutiveFailures: 0 })

    const listed = await app.inject({ method: 'GET', url: '/api/ops/auto-remediation' })
    expect(listed.json()).toHaveLength(1)

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/ops/auto-remediation/${row.id}`,
      payload: { dry_run: false, max_attempts_per_hour: 5 },
    })
    expect(patched.json()).toMatchObject({ dryRun: false, maxAttemptsPerHour: 5 })

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/ops/auto-remediation/${row.id}`,
    })
    expect(deleted.json()).toEqual({ id: row.id, deleted: true })
    await app.close()
  })

  it('resets a policy', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const row = (
      await app.inject({ method: 'POST', url: '/api/ops/auto-remediation', payload: policy })
    ).json()
    const reset = await app.inject({
      method: 'POST',
      url: `/api/ops/auto-remediation/${row.id}/reset`,
    })
    expect(reset.json()).toMatchObject({ consecutiveFailures: 0, disabledReason: null })
    await app.close()
  })

  it('validates policy fields and 404s', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/ops/auto-remediation',
      payload: { workspace_id: 'w1' },
    })
    expect(invalid.statusCode).toBe(422)
    const missing = await app.inject({
      method: 'POST',
      url: '/api/ops/auto-remediation/missing/reset',
    })
    expect(missing.statusCode).toBe(404)
    await app.close()
  })
})
