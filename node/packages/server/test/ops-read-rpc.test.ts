import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createWorkspace,
  openDatabase,
  readSchemaFile,
  upsertAlert,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const apps: FastifyInstance[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-read-rpc-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

function build(handle: DatabaseHandle): FastifyInstance {
  const app = buildApp({ db: handle.db, apiToken: null })
  apps.push(app)
  return app
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('ops wiki read service via routes', () => {
  it('returns an empty page list for a fresh workspace', async () => {
    const handle = createDatabase()
    const app = build(handle)
    const workspace = createWorkspace(handle.db, { name: '运维项目' })

    const response = await app.inject({
      method: 'GET',
      url: `/api/ops/wiki/pages?workspace_id=${workspace.id}`,
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual([])
  })

  it('lists seeded pages without content and returns detail', async () => {
    const handle = createDatabase()
    const app = build(handle)
    const workspace = createWorkspace(handle.db, { name: '运维项目' })

    const created = await app.inject({
      method: 'POST',
      url: '/api/ops/wiki/pages',
      payload: {
        workspace_id: workspace.id,
        category: 'handbook',
        title: '磁盘排查手册',
        content_md: 'df -h 后看 du -sh',
      },
    })
    expect(created.statusCode).toBe(201)
    const page = created.json()

    const list = await app.inject({
      method: 'GET',
      url: `/api/ops/wiki/pages?workspace_id=${workspace.id}`,
    })
    const pages = list.json() as Array<Record<string, any>>
    expect(pages).toHaveLength(1)
    expect(pages[0]).toMatchObject({ id: page.id, title: '磁盘排查手册' })
    expect(pages[0]).not.toHaveProperty('content_md')

    const detail = await app.inject({ method: 'GET', url: `/api/ops/wiki/pages/${page.id}` })
    expect(detail.json()).toMatchObject({ id: page.id, content_md: 'df -h 后看 du -sh' })
    expect(detail.json().versions).toHaveLength(1)
  })

  it('serves versions and empty notes for a page', async () => {
    const handle = createDatabase()
    const app = build(handle)
    const workspace = createWorkspace(handle.db, { name: '运维项目' })
    const created = await app.inject({
      method: 'POST',
      url: '/api/ops/wiki/pages',
      payload: {
        workspace_id: workspace.id,
        category: 'handbook',
        title: '页面A',
        content_md: '正文',
      },
    })
    const page = created.json()

    const versions = await app.inject({
      method: 'GET',
      url: `/api/ops/wiki/pages/${page.id}/versions`,
    })
    expect(versions.json()).toHaveLength(1)
    expect(versions.json()[0]).toMatchObject({ version: 1, change_kind: 'initial' })

    const notes = await app.inject({ method: 'GET', url: `/api/ops/wiki/pages/${page.id}/notes` })
    expect(notes.json()).toEqual([])
  })

  it('searches pages and returns an empty list for no matches', async () => {
    const handle = createDatabase()
    const app = build(handle)
    const workspace = createWorkspace(handle.db, { name: '运维项目' })
    await app.inject({
      method: 'POST',
      url: '/api/ops/wiki/pages',
      payload: {
        workspace_id: workspace.id,
        category: 'handbook',
        title: '磁盘排查',
        content_md: '证书在 /etc/ssl',
      },
    })

    const hit = await app.inject({
      method: 'GET',
      url: `/api/ops/wiki/search?q=${encodeURIComponent('磁盘')}&workspace_id=${workspace.id}`,
    })
    expect(hit.json()).toHaveLength(1)

    const miss = await app.inject({
      method: 'GET',
      url: `/api/ops/wiki/search?q=${encodeURIComponent('不存在的词')}`,
    })
    expect(miss.json()).toEqual([])
  })

  it('returns 404 for unknown page reads', async () => {
    const handle = createDatabase()
    const app = build(handle)
    const response = await app.inject({ method: 'GET', url: '/api/ops/wiki/pages/missing' })
    expect(response.statusCode).toBe(404)
    expect(response.json()).toEqual({ detail: 'Wiki 页面不存在' })
  })
})

describe('ops health read service via routes', () => {
  it('returns empty check reads and summary on a fresh database', async () => {
    const handle = createDatabase()
    const app = build(handle)

    const builtinRules = (await app.inject({ method: 'GET', url: '/api/ops/check-rules' })).json()
    expect(Array.isArray(builtinRules)).toBe(true)
    expect(builtinRules.length).toBeGreaterThanOrEqual(40)
    expect(builtinRules.every((item: any) => item.builtin === true)).toBe(true)
    expect((await app.inject({ method: 'GET', url: '/api/ops/check-results' })).json()).toEqual([])
    expect((await app.inject({ method: 'GET', url: '/api/ops/findings' })).json()).toEqual([])
    expect(
      (await app.inject({ method: 'GET', url: '/api/ops/finding-exceptions' })).statusCode,
    ).toBe(422)
    expect((await app.inject({ method: 'GET', url: '/api/ops/checks/summary' })).json()).toEqual({
      status: {},
      severity: {},
      openFindings: 0,
    })
  })

  it('lists a seeded check rule', async () => {
    const handle = createDatabase()
    const app = build(handle)
    const created = await app.inject({
      method: 'POST',
      url: '/api/ops/check-rules',
      payload: {
        name: '磁盘检查',
        category: 'security_baseline',
        severity: 'warning',
        check_type: 'ssh_option',
      },
    })
    expect(created.statusCode).toBe(201)

    const list = await app.inject({ method: 'GET', url: '/api/ops/check-rules' })
    const rules = list.json() as Array<Record<string, any>>
    expect(rules.some((item) => item.name === '磁盘检查' && item.severity === 'warning')).toBe(true)

    const filtered = await app.inject({
      method: 'GET',
      url: '/api/ops/check-rules?enabled=false',
    })
    expect(filtered.json()).toEqual([])
  })

  it('returns empty monitoring reads on a fresh database', async () => {
    const handle = createDatabase()
    const app = build(handle)

    expect((await app.inject({ method: 'GET', url: '/api/ops/monitor-sources' })).json()).toEqual(
      [],
    )
    const builtinAlerts = (await app.inject({ method: 'GET', url: '/api/ops/alert-rules' })).json()
    expect(Array.isArray(builtinAlerts)).toBe(true)
    expect(builtinAlerts.length).toBeGreaterThanOrEqual(4)
    expect((await app.inject({ method: 'GET', url: '/api/ops/alerts' })).json()).toEqual([])
    expect((await app.inject({ method: 'GET', url: '/api/ops/alert-escalations' })).json()).toEqual(
      [],
    )
    expect(
      (await app.inject({ method: 'GET', url: '/api/ops/monitoring/summary' })).json(),
    ).toEqual({
      workflow: {},
      severity: {},
    })
  })

  it('lists a seeded monitor source and alert rule', async () => {
    const handle = createDatabase()
    const app = build(handle)
    await app.inject({
      method: 'POST',
      url: '/api/ops/monitor-sources',
      payload: { name: 'Prom', workspace_id: 'w1', base_url: 'http://prom' },
    })
    await app.inject({
      method: 'POST',
      url: '/api/ops/alert-rules',
      payload: { name: 'CPU', metric: 'cpu', threshold: 90 },
    })

    const sources = await app.inject({ method: 'GET', url: '/api/ops/monitor-sources' })
    expect(sources.json()).toHaveLength(1)
    expect(sources.json()[0]).toMatchObject({ name: 'Prom', kind: 'prometheus' })

    const rules = await app.inject({ method: 'GET', url: '/api/ops/alert-rules' })
    expect(rules.json().some((item: any) => item.name === 'CPU' && item.metric === 'cpu')).toBe(
      true,
    )
  })

  it('lists seeded alerts and reports the monitoring summary', async () => {
    const handle = createDatabase()
    upsertAlert(handle.db, {
      workspaceId: 'w1',
      serverId: 'web-1',
      ruleId: 'r1',
      fingerprint: 'cpu',
      metric: 'cpu',
      severity: 'warning',
    })
    const app = build(handle)

    const alerts = await app.inject({ method: 'GET', url: '/api/ops/alerts' })
    const rows = alerts.json() as Array<Record<string, any>>
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ metric: 'cpu', severity: 'warning', workflowState: 'open' })

    const summary = await app.inject({ method: 'GET', url: '/api/ops/monitoring/summary' })
    expect(summary.json()).toEqual({ workflow: { open: 1 }, severity: { warning: 1 } })

    const filtered = await app.inject({ method: 'GET', url: '/api/ops/alerts?status=resolved' })
    expect(filtered.json()).toEqual([])
  })
})
