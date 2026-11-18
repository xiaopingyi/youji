import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  openDatabase,
  readSchemaFile,
  upsertAlert,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-health-api-'))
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

describe('ops checks api', () => {
  it('creates, lists, updates and deletes a check rule', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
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
    const rule = created.json()
    expect(rule).toMatchObject({ name: '磁盘检查', severity: 'warning', enabled: true })

    const listed = await app.inject({ method: 'GET', url: '/api/ops/check-rules' })
    expect(listed.json().some((item: any) => item.id === rule.id)).toBe(true)

    const updated = await app.inject({
      method: 'PUT',
      url: `/api/ops/check-rules/${rule.id}`,
      payload: { severity: 'critical' },
    })
    expect(updated.json()).toMatchObject({ severity: 'critical' })

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/ops/check-rules/${rule.id}`,
    })
    expect(deleted.json()).toEqual({ rule_id: rule.id, deleted: true })
    await app.close()
  })

  it('validates required fields', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({ method: 'POST', url: '/api/ops/check-rules', payload: {} })
    expect(response.statusCode).toBe(422)
    expect(response.json()).toEqual({ detail: 'name 不能为空' })
    const badType = await app.inject({
      method: 'POST',
      url: '/api/ops/check-rules',
      payload: { name: 'x', category: 'security_baseline', check_type: 'nope' },
    })
    expect(badType.statusCode).toBe(400)
    expect(badType.json()).toEqual({ detail: '不支持的检查类型' })
    await app.close()
  })

  it('supports finding exceptions', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({
      method: 'POST',
      url: '/api/ops/finding-exceptions',
      payload: {
        workspace_id: 'w1',
        server_id: 'web-1',
        rule_id: 'r1',
        fingerprint: 'fp',
        reason: '已知问题',
      },
    })
    expect(created.statusCode).toBe(201)
    const exception = created.json()
    const listed = await app.inject({
      method: 'GET',
      url: '/api/ops/finding-exceptions?workspace_id=w1',
    })
    expect(listed.json()).toHaveLength(1)
    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/ops/finding-exceptions/${exception.id}`,
    })
    expect(deleted.json()).toEqual({ id: exception.id, deleted: true })
    await app.close()
  })

  it('returns a checks summary', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({ method: 'GET', url: '/api/ops/checks/summary' })
    expect(response.json()).toEqual({ status: {}, severity: {}, openFindings: 0 })
    await app.close()
  })
})

describe('ops monitoring api', () => {
  it('manages monitor sources', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({
      method: 'POST',
      url: '/api/ops/monitor-sources',
      payload: { name: 'Prom', workspace_id: 'w1', base_url: 'http://prom' },
    })
    expect(created.statusCode).toBe(201)
    const source = created.json()
    expect(source).toMatchObject({ name: 'Prom', kind: 'prometheus' })

    const listed = await app.inject({ method: 'GET', url: '/api/ops/monitor-sources' })
    expect(listed.json()).toHaveLength(1)

    const updated = await app.inject({
      method: 'PUT',
      url: `/api/ops/monitor-sources/${source.id}`,
      payload: { enabled: false },
    })
    expect(updated.json()).toMatchObject({ enabled: false })

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/ops/monitor-sources/${source.id}`,
    })
    expect(deleted.json()).toEqual({ id: source.id, deleted: true })
    await app.close()
  })

  it('manages alert rules', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({
      method: 'POST',
      url: '/api/ops/alert-rules',
      payload: { name: 'CPU', metric: 'cpu', threshold: 90 },
    })
    expect(created.statusCode).toBe(201)
    const rule = created.json()
    const listed = await app.inject({ method: 'GET', url: '/api/ops/alert-rules' })
    expect(listed.json().some((item: any) => item.id === rule.id)).toBe(true)
    const updated = await app.inject({
      method: 'PUT',
      url: `/api/ops/alert-rules/${rule.id}`,
      payload: { threshold: 95 },
    })
    expect(updated.json()).toMatchObject({ threshold: 95 })
    await app.close()
  })

  it('lists, acknowledges and resolves alerts', async () => {
    const { db } = createDatabase()
    const alert = upsertAlert(db, {
      workspaceId: 'w1',
      serverId: 'web-1',
      ruleId: 'r1',
      fingerprint: 'cpu',
      metric: 'cpu',
      severity: 'critical',
    })
    const app = buildApp({ db, apiToken: null })
    const listed = await app.inject({ method: 'GET', url: '/api/ops/alerts' })
    expect(listed.json()).toHaveLength(1)
    const ack = await app.inject({ method: 'POST', url: `/api/ops/alerts/${alert.id}/ack` })
    expect(ack.json()).toMatchObject({ workflowState: 'acknowledged' })
    const resolved = await app.inject({
      method: 'POST',
      url: `/api/ops/alerts/${alert.id}/resolve`,
    })
    expect(resolved.json()).toMatchObject({ workflowState: 'resolved' })
    await app.close()
  })

  it('returns 404 for a missing alert', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({ method: 'GET', url: '/api/ops/alerts/missing' })
    expect(response.statusCode).toBe(404)
    expect(response.json()).toEqual({ detail: '告警不存在' })
    await app.close()
  })

  it('manages escalation rules', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({
      method: 'POST',
      url: '/api/ops/alert-escalations',
      payload: { name: '15m', after_minutes: 15, channel_ids: ['c1'] },
    })
    expect(created.statusCode).toBe(201)
    const rule = created.json()
    const listed = await app.inject({ method: 'GET', url: '/api/ops/alert-escalations' })
    expect(listed.json()).toHaveLength(1)
    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/ops/alert-escalations/${rule.id}`,
    })
    expect(deleted.json()).toEqual({ id: rule.id, deleted: true })
    await app.close()
  })

  it('returns a monitoring summary', async () => {
    const { db } = createDatabase()
    upsertAlert(db, {
      workspaceId: 'w1',
      serverId: 'web-1',
      ruleId: 'r1',
      fingerprint: 'a',
      metric: 'cpu',
      severity: 'warning',
    })
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({ method: 'GET', url: '/api/ops/monitoring/summary' })
    expect(response.json()).toEqual({ workflow: { open: 1 }, severity: { warning: 1 } })
    await app.close()
  })
})
