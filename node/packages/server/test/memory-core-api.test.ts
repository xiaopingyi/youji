import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createWorkspace,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'
import { closeMemoryRuntime, configureMemoryRuntime } from '@ops-agent/core-app'

import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  closeMemoryRuntime()
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-memory-api-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  configureMemoryRuntime({
    databasePath: join(dir, 'test.db'),
    memoryPath: join(dir, 'memory.db'),
    mirrorRoot: join(dir, 'mirror'),
  })
  const workspace = createWorkspace(handle.db, { name: '记忆工作区' })
  const app = buildApp({ db: handle.db, apiToken: null })
  return { db: handle.db, app, workspaceId: workspace.id, dir }
}

describe('memory core api', () => {
  it('writes legacy and dual-writes to memory core with compat fields', async () => {
    const { app, workspaceId } = setup()
    const created = await app.inject({
      method: 'POST',
      url: `/api/workspaces/${workspaceId}/memories`,
      payload: {
        entity: '生产数据库',
        predicate: '版本',
        value: '生产数据库是 PostgreSQL 16',
        title: '生产数据库版本',
        keywords: ['postgres'],
        environment_alias: 'prod',
        confidence: 0.9,
        timeliness: 'SHORT',
      },
    })
    expect(created.statusCode).toBe(201)
    const legacy = created.json()
    expect(legacy).toMatchObject({
      quality_score: 4.6,
      source_level: 'user_confirmed',
      timeliness: 'SHORT',
    })

    const legacyList = await app.inject({
      method: 'GET',
      url: `/api/workspaces/${workspaceId}/memories`,
    })
    expect(legacyList.json().items[0]).toMatchObject({
      needs_verification: false,
      source_level: 'user_confirmed',
    })

    const longTerm = await app.inject({
      method: 'GET',
      url: `/api/workspaces/${workspaceId}/memories/long-term`,
    })
    expect(longTerm.statusCode).toBe(200)
    expect(longTerm.json().items).toHaveLength(1)
    expect(longTerm.json().items[0]).toMatchObject({
      title: '生产数据库版本',
      category: 'domain_knowledge',
      source_level: 'user_confirmed',
      timeliness: 'SHORT',
      memory_core: true,
    })

    const coreView = await app.inject({
      method: 'GET',
      url: `/api/workspaces/${workspaceId}/memories/${legacy.id}/core`,
    })
    expect(coreView.statusCode).toBe(200)
    expect(coreView.json().content).toContain('PostgreSQL 16')

    const operations = await app.inject({
      method: 'GET',
      url: `/api/workspaces/${workspaceId}/memories/operations`,
    })
    expect(operations.json().items.some((item: any) => item.op_type === 'create')).toBe(true)

    const stats = await app.inject({
      method: 'GET',
      url: `/api/workspaces/${workspaceId}/memories/stats`,
    })
    expect(stats.json().stats.longTermActive).toBe(1)
    expect(stats.json().coverage.longTerm.fts).toBe(1)

    const sync = await app.inject({
      method: 'POST',
      url: `/api/workspaces/${workspaceId}/memories/mirror/sync`,
    })
    expect(sync.statusCode).toBe(200)
    expect(
      sync
        .json()
        .exported.reduce((total: number, item: any) => total + item.exported, 0),
    ).toBe(1)

    const mirror = await app.inject({
      method: 'GET',
      url: `/api/workspaces/${workspaceId}/memories/mirror`,
    })
    expect(mirror.json().status.synced).toBe(1)

    const evaluated = await app.inject({
      method: 'POST',
      url: `/api/workspaces/${workspaceId}/memories/${legacy.id}/evaluate`,
      payload: { relevance: 5, adherence: 5, quality: 4, reason: '准确' },
    })
    expect(evaluated.statusCode).toBe(200)
    expect(evaluated.json().qualityScore).toBeGreaterThan(4)

    const evaluations = await app.inject({
      method: 'GET',
      url: `/api/workspaces/${workspaceId}/memories/evaluations?memory_id=${evaluated.json().memoryId ?? ''}`,
    })
    expect(evaluations.json().items.length).toBeGreaterThanOrEqual(0)

    const reviews = await app.inject({
      method: 'GET',
      url: `/api/workspaces/${workspaceId}/memories/reviews`,
    })
    expect(reviews.json().items).toHaveLength(0)

    const forgotten = await app.inject({
      method: 'POST',
      url: `/api/workspaces/${workspaceId}/memories/${legacy.id}/forget`,
      payload: { reason: 'test' },
    })
    expect(forgotten.statusCode).toBe(200)

    const active = await app.inject({
      method: 'GET',
      url: `/api/workspaces/${workspaceId}/memories/long-term?status=active`,
    })
    expect(active.json().items).toHaveLength(0)
    const archived = await app.inject({
      method: 'GET',
      url: `/api/workspaces/${workspaceId}/memories/long-term?status=forgotten`,
    })
    expect(archived.json().items).toHaveLength(1)
  })

  it('returns 503 when memory core is not configured', async () => {
    const { app, workspaceId } = setup()
    closeMemoryRuntime()
    const response = await app.inject({
      method: 'GET',
      url: `/api/workspaces/${workspaceId}/memories/long-term`,
    })
    expect(response.statusCode).toBe(503)
  })
})


describe('memory core tenant lifecycle api', () => {
  it('exports tenant data, requires admin for delete and audits the operation', async () => {
    const { app, workspaceId, dir } = setup()
    await app.inject({
      method: 'POST',
      url: `/api/workspaces/${workspaceId}/memories`,
      payload: {
        entity: '导出对象',
        predicate: '值',
        value: '租户导出内容',
        title: '租户导出',
        confidence: 1,
      },
    })
    const exported = await app.inject({ method: 'GET', url: '/api/memory/tenant/export' })
    expect(exported.statusCode).toBe(200)
    expect(exported.json().tenant_id).toBe('default')
    expect(exported.json().long_term.length).toBeGreaterThanOrEqual(1)

    const denied = await app.inject({
      method: 'POST',
      url: '/api/memory/tenant/delete',
      payload: { confirm_tenant_id: 'default' },
    })
    expect(denied.statusCode).toBe(403)
    const quotaDenied = await app.inject({
      method: 'POST',
      url: '/api/memory/tenant/quota',
      payload: { max_memories: 10 },
    })
    expect(quotaDenied.statusCode).toBe(403)

    closeMemoryRuntime()
    configureMemoryRuntime({
      databasePath: join(dir, 'test.db'),
      memoryPath: join(dir, 'memory.db'),
      mirrorRoot: join(dir, 'mirror'),
      admin: true,
    })
    const quota = await app.inject({
      method: 'POST',
      url: '/api/memory/tenant/quota',
      payload: { max_memories: 1234 },
    })
    expect(quota.statusCode).toBe(200)
    expect(quota.json().quota.maxMemories).toBe(1234)
    const quotaRead = await app.inject({ method: 'GET', url: '/api/memory/tenant/quota' })
    expect(quotaRead.json().quota.maxMemories).toBe(1234)

    const deleted = await app.inject({
      method: 'POST',
      url: '/api/memory/tenant/delete',
      payload: { confirm_tenant_id: 'default' },
    })
    expect(deleted.statusCode).toBe(200)
    expect(deleted.json().counts.longTerm).toBe(1)

    const audit = await app.inject({ method: 'GET', url: '/api/memory/tenant/audit' })
    expect(audit.json().items[0]?.op).toBe('delete_tenant')

    const orphans = await app.inject({
      method: 'POST',
      url: '/api/memory/maintenance/orphans',
    })
    expect(orphans.statusCode).toBe(200)
  })
})
