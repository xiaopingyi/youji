import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createWorkspace,
  openDatabase,
  readSchemaFile,
  recordSample,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-report-route-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  const workspace = createWorkspace(handle.db, { name: '项目', folders: [] })
  recordSample(handle.db, {
    workspaceId: workspace.id,
    serverId: 's1',
    metric: 'cpu.percent',
    value: 12,
    observedAt: new Date()
      .toISOString()
      .replace('T', ' ')
      .replace(/\.\d{3}Z$/, ''),
  })
  return { db: handle.db, workspace }
}

describe('GET /api/ops/projects/:workspaceId/reports/export', () => {
  it('returns a markdown attachment instead of a JSON envelope', async () => {
    const { db, workspace } = setup()
    const app = buildApp({ db, apiToken: null, logger: false })
    await app.ready()
    const response = await app.inject({
      method: 'GET',
      url: `/api/ops/projects/${workspace.id}/reports/export?period=daily&format=markdown`,
    })
    expect(response.statusCode).toBe(200)
    expect(response.headers['content-type']).toContain('text/markdown')
    expect(response.headers['content-disposition']).toBe(
      'attachment; filename="ops-report-daily.md"',
    )
    expect(response.body.startsWith('# 运维日报')).toBe(true)
    await app.close()
  })

  it('returns csv with the expected header', async () => {
    const { db, workspace } = setup()
    const app = buildApp({ db, apiToken: null, logger: false })
    await app.ready()
    const response = await app.inject({
      method: 'GET',
      url: `/api/ops/projects/${workspace.id}/reports/export?period=weekly&format=csv`,
    })
    expect(response.statusCode).toBe(200)
    expect(response.headers['content-type']).toContain('text/csv')
    expect(response.headers['content-disposition']).toBe(
      'attachment; filename="ops-report-weekly.csv"',
    )
    expect(response.body.startsWith('server_id,sample_count')).toBe(true)
    await app.close()
  })

  it('returns 404 for unknown workspaces and 400 for bad parameters', async () => {
    const { db, workspace } = setup()
    const app = buildApp({ db, apiToken: null, logger: false })
    await app.ready()
    const missing = await app.inject({
      method: 'GET',
      url: '/api/ops/projects/missing/reports/export',
    })
    expect(missing.statusCode).toBe(404)

    const bad = await app.inject({
      method: 'GET',
      url: `/api/ops/projects/${workspace.id}/reports/export?period=yearly`,
    })
    expect(bad.statusCode).toBe(400)
    await app.close()
  })
})
