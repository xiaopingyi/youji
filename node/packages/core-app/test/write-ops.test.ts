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
  type OpsDatabase,
} from '@ops-agent/core-db'

import { createWriteOpsService, type WriteOpsService } from '../src/services/write-ops'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function setup(): { db: OpsDatabase; ops: WriteOpsService } {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-write-ops-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return { db: handle.db, ops: createWriteOpsService(handle.db) }
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('write ops service', () => {
  it('creates a change and submits it', () => {
    const { ops } = setup()
    const change = ops.changes.create({
      workspaceId: 'w1',
      title: '升级 nginx',
      steps: [{ toolName: 'run_command', summary: '备份配置', host: 'web-1' }],
    })
    expect(change).toMatchObject({ title: '升级 nginx', status: 'draft', riskLevel: 'medium' })

    const submitted = ops.changes.submit(change.id)
    expect(submitted?.status).toBe('submitted')
  })

  it('applies execute, rollback and cancel transitions and rejects invalid ones', () => {
    const { ops } = setup()
    const change = ops.changes.create({ workspaceId: 'w1', title: '变更 A' })

    expect(() => ops.changes.execute(change.id)).toThrow()

    ops.changes.submit(change.id)
    const executing = ops.changes.execute(change.id)
    expect(executing?.status).toBe('executing')

    const done = ops.changes.update(change.id, { status: 'executed' })
    expect(done?.status).toBe('executed')
    const rolling = ops.changes.rollback(change.id)
    expect(rolling?.status).toBe('rolling_back')

    const another = ops.changes.create({ workspaceId: 'w1', title: '变更 B' })
    expect(ops.changes.cancel(another.id)?.status).toBe('cancelled')
    expect(ops.changes.remove(another.id)).toBe(true)
  })

  it('creates, updates and removes a data source', () => {
    const { ops } = setup()
    const source = ops.dataSources.create({ name: '主库', workspaceId: 'w1', endpoint: 'db.local' })
    expect(source).toMatchObject({ name: '主库', kind: 'postgres', readOnly: true })

    const updated = ops.dataSources.update(source.id, { name: '主库-只读', readOnly: true })
    expect(updated?.name).toBe('主库-只读')

    expect(ops.dataSources.remove(source.id)).toBe(true)
    expect(ops.dataSources.update(source.id, { name: 'x' })).toBeNull()
  })

  it('creates, updates and removes a check rule', () => {
    const { ops } = setup()
    const rule = ops.checks.createRule({ name: '磁盘使用率', workspaceId: 'w1', category: 'disk' })
    expect(rule).toMatchObject({ name: '磁盘使用率', severity: 'medium', enabled: true })

    const updated = ops.checks.updateRule(rule.id, { severity: 'high', enabled: false })
    expect(updated).toMatchObject({ severity: 'high', enabled: false })

    expect(ops.checks.removeRule(rule.id)).toBe(true)
    expect(ops.checks.updateRule(rule.id, { name: 'x' })).toBeNull()
  })

  it('creates, updates and removes a monitor source', () => {
    const { ops } = setup()
    const source = ops.monitoring.createSource({
      name: 'prom-prod',
      workspaceId: 'w1',
      baseUrl: 'http://prom.local',
    })
    expect(source).toMatchObject({ name: 'prom-prod', kind: 'prometheus', enabled: true })

    const updated = ops.monitoring.updateSource(source.id, { enabled: false })
    expect(updated?.enabled).toBe(false)

    expect(ops.monitoring.removeSource(source.id)).toBe(true)
    expect(ops.monitoring.updateSource(source.id, { name: 'x' })).toBeNull()
  })

  it('creates, updates and removes an alert rule', () => {
    const { ops } = setup()
    const rule = ops.monitoring.createAlertRule({
      name: 'CPU 过高',
      metric: 'cpu_usage',
      threshold: 90,
    })
    expect(rule).toMatchObject({ name: 'CPU 过高', metric: 'cpu_usage', threshold: 90 })

    const updated = ops.monitoring.updateAlertRule(rule.id, { threshold: 95, severity: 'critical' })
    expect(updated).toMatchObject({ threshold: 95, severity: 'critical' })

    expect(ops.monitoring.removeAlertRule(rule.id)).toBe(true)
    expect(ops.monitoring.updateAlertRule(rule.id, { name: 'x' })).toBeNull()
  })

  it('acknowledges and resolves an alert', () => {
    const { db, ops } = setup()
    const alert = upsertAlert(db, {
      workspaceId: 'w1',
      serverId: 'srv-1',
      ruleId: 'rule-1',
      fingerprint: 'cpu_usage:host=web-1',
      metric: 'cpu_usage',
      severity: 'warning',
    })
    expect(alert.workflowState).toBe('open')

    const acknowledged = ops.alerts.acknowledge(alert.id)
    expect(acknowledged?.workflowState).toBe('acknowledged')

    const resolved = ops.alerts.resolve(alert.id)
    expect(resolved?.workflowState).toBe('resolved')
    expect(resolved?.conditionState).toBe('recovered')

    expect(ops.alerts.acknowledge('missing')).toBeNull()
  })
})
