import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  alertEscalationRules,
  alertInstances,
  applySchema,
  createNotificationChannel,
  createWorkspace,
  getAlert,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { createAlertEscalationService, escalateAlerts } from '../src/services/ops-alert-escalation'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const servers: Server[] = []

afterEach(async () => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  for (const server of servers.splice(0)) {
    await new Promise<void>((done) => server.close(() => done()))
  }
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-escalation-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  const db: OpsDatabase = handle.db
  const workspace = createWorkspace(db, { name: '项目', folders: [] })
  return { db, workspace }
}

async function webhookServer(status = 200): Promise<{ url: string; bodies: string[] }> {
  const bodies: string[] = []
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => (raw += chunk))
    request.on('end', () => {
      bodies.push(raw)
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end('{}')
    })
  })
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('无法获取端口')
  return { url: `http://127.0.0.1:${address.port}/hook`, bodies }
}

function channel(db: OpsDatabase, url: string) {
  return createNotificationChannel(db, {
    name: '值班群',
    kind: 'webhook',
    configCiphertext: JSON.stringify({ url }),
    events: ['alert'],
    enabled: true,
  })
}

function addRule(
  db: OpsDatabase,
  input: { workspaceId?: string | null; afterMinutes: number; channelIds: string[]; name?: string },
) {
  return db
    .insert(alertEscalationRules)
    .values({
      id: `rule-${Math.random().toString(36).slice(2)}`,
      name: input.name ?? `第 ${input.afterMinutes} 分钟升级`,
      workspaceId: input.workspaceId ?? null,
      afterMinutes: input.afterMinutes,
      channelIds: input.channelIds,
      enabled: true,
    })
    .run()
}

function addAlert(
  db: OpsDatabase,
  workspaceId: string,
  input: { firedAt: Date; level?: number; condition?: string; workflow?: string },
) {
  const id = `alert-${Math.random().toString(36).slice(2)}`
  db.insert(alertInstances)
    .values({
      id,
      workspaceId,
      serverId: 's1',
      ruleId: 'r1',
      fingerprint: `fp-${id}`,
      metric: 'cpu.percent',
      dimensions: { mount: '/' },
      severity: 'warning',
      conditionState: input.condition ?? 'firing',
      workflowState: input.workflow ?? 'open',
      value: 95,
      threshold: 90,
      firstFiredAt: input.firedAt
        .toISOString()
        .replace('T', ' ')
        .replace(/\.\d{3}Z$/, ''),
      lastFiredAt: input.firedAt
        .toISOString()
        .replace('T', ' ')
        .replace(/\.\d{3}Z$/, ''),
      notificationCount: 0,
      escalationLevel: input.level ?? 0,
    })
    .run()
  return id
}

const NOW = new Date('2026-11-12T12:00:00Z')
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000)

describe('escalateAlerts', () => {
  it('sends the next level when after_minutes has elapsed and records the level', async () => {
    const { db, workspace } = setup()
    const hook = await webhookServer()
    const target = channel(db, hook.url)
    addRule(db, { afterMinutes: 10, channelIds: [target.id] })
    const alertId = addAlert(db, workspace.id, { firedAt: minutesAgo(30) })

    const result = await escalateAlerts(db, { decrypt: (value) => value }, { now: NOW })

    expect(result.escalated).toBe(1)
    expect(result.errors).toEqual([])
    expect(getAlert(db, alertId)?.escalationLevel).toBe(1)
    expect(getAlert(db, alertId)?.lastEscalatedAt).toBeTruthy()
    expect(hook.bodies).toHaveLength(1)
    expect(hook.bodies[0]).toContain('告警升级（第 1 级）')
    expect(hook.bodies[0]).toContain('已持续 30 分钟仍未确认')
  })

  it('does not escalate again beyond the configured levels', async () => {
    const { db, workspace } = setup()
    const hook = await webhookServer()
    const target = channel(db, hook.url)
    addRule(db, { afterMinutes: 10, channelIds: [target.id] })
    const alertId = addAlert(db, workspace.id, { firedAt: minutesAgo(30), level: 1 })

    const result = await escalateAlerts(db, { decrypt: (value) => value }, { now: NOW })

    expect(result.escalated).toBe(0)
    expect(hook.bodies).toHaveLength(0)
    expect(getAlert(db, alertId)?.escalationLevel).toBe(1)
  })

  it('waits until after_minutes and ignores non-firing or acknowledged alerts', async () => {
    const { db, workspace } = setup()
    const hook = await webhookServer()
    const target = channel(db, hook.url)
    addRule(db, { afterMinutes: 60, channelIds: [target.id] })
    addAlert(db, workspace.id, { firedAt: minutesAgo(5) })
    addAlert(db, workspace.id, { firedAt: minutesAgo(120), condition: 'resolved' })
    addAlert(db, workspace.id, { firedAt: minutesAgo(120), workflow: 'acknowledged' })

    const result = await escalateAlerts(db, { decrypt: (value) => value }, { now: NOW })

    expect(result.escalated).toBe(0)
    expect(hook.bodies).toHaveLength(0)
  })

  it('prefers project rules over global rules and filters by workspace', async () => {
    const { db, workspace } = setup()
    const globalHook = await webhookServer()
    const projectHook = await webhookServer()
    const globalChannel = channel(db, globalHook.url)
    const projectChannel = channel(db, projectHook.url)
    addRule(db, { afterMinutes: 5, channelIds: [globalChannel.id] })
    addRule(db, {
      workspaceId: workspace.id,
      afterMinutes: 20,
      channelIds: [projectChannel.id],
      name: '项目升级',
    })
    addAlert(db, workspace.id, { firedAt: minutesAgo(30) })

    const result = await escalateAlerts(db, { decrypt: (value) => value }, { now: NOW })

    expect(result.escalated).toBe(1)
    expect(projectHook.bodies).toHaveLength(1)
    expect(globalHook.bodies).toHaveLength(0)
    expect(projectHook.bodies[0]).toContain('项目升级')
  })

  it('reports delivery failures without advancing the level', async () => {
    const { db, workspace } = setup()
    const hook = await webhookServer(500)
    const target = channel(db, hook.url)
    addRule(db, { afterMinutes: 5, channelIds: [target.id] })
    const alertId = addAlert(db, workspace.id, { firedAt: minutesAgo(30) })

    const result = await escalateAlerts(db, { decrypt: (value) => value }, { now: NOW })

    expect(result.escalated).toBe(0)
    expect(result.errors[0]).toMatchObject({ alert_id: alertId })
    expect(getAlert(db, alertId)?.escalationLevel).toBe(0)
  })
})

describe('ops.projects.monitoring.escalate RPC', () => {
  it('escalates only the requested workspace', async () => {
    const { db, workspace } = setup()
    const other = createWorkspace(db, { name: '其他项目', folders: [] })
    const hook = await webhookServer()
    const target = channel(db, hook.url)
    addRule(db, { afterMinutes: 5, channelIds: [target.id] })
    addAlert(db, other.id, { firedAt: minutesAgo(30) })
    const mine = addAlert(db, workspace.id, { firedAt: minutesAgo(30) })

    const services = createAlertEscalationService(db, { decrypt: (value) => value })
    const result = (await services['ops.projects.monitoring'].escalate({
      workspace_id: workspace.id,
    })) as { escalated: number }

    expect(result.escalated).toBe(1)
    expect(getAlert(db, mine)?.escalationLevel).toBe(1)
  })
})
