import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  acknowledgeAlert,
  applySchema,
  createAlertRule,
  createEscalationRule,
  createSource,
  deleteAlertRule,
  deleteEscalationRule,
  deleteSource,
  getAlert,
  latestSample,
  listAlertRules,
  listAlerts,
  listEscalationRules,
  listSamples,
  listSources,
  monitoringSummary,
  openDatabase,
  readSchemaFile,
  recordRollup,
  recordSample,
  resolveAlert,
  updateAlertRule,
  updateSource,
  upsertAlert,
  type DatabaseHandle,
  type OpsDatabase,
} from '../src'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-monitor-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const source = { name: 'Prom', workspaceId: 'w1', baseUrl: 'http://prom' }

describe('monitor sources', () => {
  it('creates a source with defaults', () => {
    const db = createDatabase()
    expect(createSource(db, source)).toMatchObject({
      name: 'Prom',
      kind: 'prometheus',
      enabled: true,
      queries: [],
      instanceMap: {},
    })
  })

  it('lists, updates and deletes sources', () => {
    const db = createDatabase()
    const row = createSource(db, source)
    expect(listSources(db, { workspaceId: 'w1' })).toHaveLength(1)
    expect(updateSource(db, row.id, { enabled: false, lastStatus: 'ok' })).toMatchObject({
      enabled: false,
      lastStatus: 'ok',
    })
    expect(deleteSource(db, row.id)).toBe(true)
    expect(deleteSource(db, row.id)).toBe(false)
  })
})

describe('metrics', () => {
  it('records samples and finds the latest', () => {
    const db = createDatabase()
    recordSample(db, {
      workspaceId: 'w1',
      serverId: 'web-1',
      metric: 'cpu',
      value: 10,
      observedAt: '2026-01-01 00:00:00',
    })
    recordSample(db, {
      workspaceId: 'w1',
      serverId: 'web-1',
      metric: 'cpu',
      value: 20,
      observedAt: '2026-01-01 00:01:00',
    })
    expect(listSamples(db, { metric: 'cpu' })).toHaveLength(2)
    expect(latestSample(db, { workspaceId: 'w1', serverId: 'web-1', metric: 'cpu' })?.value).toBe(
      20,
    )
  })

  it('limits sample queries', () => {
    const db = createDatabase()
    for (let index = 0; index < 5; index += 1) {
      recordSample(db, { workspaceId: 'w1', serverId: 'web-1', metric: 'cpu', value: index })
    }
    expect(listSamples(db, { limit: 2 })).toHaveLength(2)
  })

  it('records a rollup', () => {
    const db = createDatabase()
    recordRollup(db, {
      workspaceId: 'w1',
      serverId: 'web-1',
      metric: 'cpu',
      dimensionsKey: '',
      bucket: '1m',
      bucketStart: '2026-01-01 00:00:00',
      valueAvg: 15,
      valueMin: 10,
      valueMax: 20,
      sampleCount: 2,
    })
    expect(listSamples(db)).toHaveLength(0)
  })
})

describe('alert rules', () => {
  it('creates and updates a rule', () => {
    const db = createDatabase()
    const rule = createAlertRule(db, { name: 'CPU', metric: 'cpu', threshold: 90 })
    expect(rule).toMatchObject({ comparator: '>', severity: 'warning', enabled: true })
    expect(updateAlertRule(db, rule.id, { threshold: 95 })).toMatchObject({ threshold: 95 })
    expect(updateAlertRule(db, 'missing', { threshold: 1 })).toBeNull()
    expect(deleteAlertRule(db, rule.id)).toBe(true)
  })

  it('lists rules', () => {
    const db = createDatabase()
    createAlertRule(db, { name: 'a', metric: 'cpu' })
    createAlertRule(db, { name: 'b', metric: 'mem' })
    expect(listAlertRules(db)).toHaveLength(2)
  })
})

describe('alerts', () => {
  const input = {
    workspaceId: 'w1',
    serverId: 'web-1',
    ruleId: 'r1',
    fingerprint: 'cpu-web-1',
    metric: 'cpu',
    value: 95,
    threshold: 90,
  }

  it('upserts one alert per fingerprint', () => {
    const db = createDatabase()
    const first = upsertAlert(db, input)
    const second = upsertAlert(db, { ...input, value: 99 })
    expect(second.id).toBe(first.id)
    expect(second.value).toBe(99)
    expect(listAlerts(db)).toHaveLength(1)
  })

  it('acknowledges and resolves alerts', () => {
    const db = createDatabase()
    const alert = upsertAlert(db, input)
    expect(acknowledgeAlert(db, alert.id)?.workflowState).toBe('acknowledged')
    expect(resolveAlert(db, alert.id)?.workflowState).toBe('resolved')
    expect(getAlert(db, 'missing')).toBeNull()
  })

  it('filters alerts by status and severity', () => {
    const db = createDatabase()
    upsertAlert(db, { ...input, fingerprint: 'a', severity: 'critical' })
    upsertAlert(db, { ...input, fingerprint: 'b', severity: 'warning' })
    expect(listAlerts(db, { severity: 'critical' })).toHaveLength(1)
    expect(listAlerts(db, { status: 'open' })).toHaveLength(2)
  })
})

describe('escalation and summary', () => {
  it('creates and deletes escalation rules', () => {
    const db = createDatabase()
    const rule = createEscalationRule(db, { name: '15m', afterMinutes: 15, channelIds: ['c1'] })
    expect(listEscalationRules(db)).toHaveLength(1)
    expect(deleteEscalationRule(db, rule.id)).toBe(true)
  })

  it('summarises alerts', () => {
    const db = createDatabase()
    upsertAlert(db, {
      workspaceId: 'w1',
      serverId: 'web-1',
      ruleId: 'r1',
      fingerprint: 'a',
      metric: 'cpu',
      severity: 'critical',
    })
    expect(monitoringSummary(db)).toEqual({
      workflow: { open: 1 },
      severity: { critical: 1 },
    })
  })
})
