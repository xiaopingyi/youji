import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createAlertRule,
  createWorkspace,
  listAlertRules,
  listSamples,
  openDatabase,
  projectResources,
  readSchemaFile,
  recordSample,
  upsertAppSettings,
  workspaces,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

import {
  MONITOR_COMMAND,
  evaluateAlerts,
  opsMonitoringEnabled,
  parseMonitorMetrics,
  sampleAllProjects,
  sampleProject,
} from '../src/services/ops-monitoring-sample'
import { createRpcBatchGServices } from '../src/services/rpc-batch-g'
import type { RemoteToolExecutor } from '../src/services/remote-executor'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-sample-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  const db: OpsDatabase = handle.db
  const workspace = createWorkspace(db, { name: '项目', folders: [] })
  for (const [id, serverId] of [
    ['pr-1', 's1'],
    ['pr-2', 's2'],
  ]) {
    db.insert(projectResources)
      .values({
        id: id as string,
        workspaceId: workspace.id,
        resourceType: 'server',
        resourceId: serverId as string,
        enabled: true,
      })
      .run()
  }
  return { db, workspace }
}

function stubExecutor(
  handler: (
    host: string,
    command: string,
  ) => Promise<{ stdout: string; stderr: string; code: number | null }>,
): RemoteToolExecutor {
  return {
    backupFor: async () => ({}) as never,
    resolveServer: () => null,
    exec: (host, command) => handler(host, command),
    run: async () => ({ ok: true, content: '' }),
    close: async () => {},
  }
}

const RAW = [
  '__OPS_CPU__',
  ' 1  0  0 100 0 0 0 0 0 0 0 0 0 0 75 0 0 25 0 0',
  '__OPS_MEM__',
  'MemTotal:        1000 kB',
  'MemFree:          100 kB',
  'MemAvailable:     400 kB',
  '__OPS_LOAD__',
  '1.50 1.20 0.80 1/100 1234',
  '__OPS_DF__',
  '/dev/sda1 ext4 1000 500 500 50% /',
  '/dev/sdb1 ext4 1000 900 100 90% /data',
  'tmpfs tmpfs 100 99 1 99% /run',
  '/dev/sda1 ext4 1000 500 500 50% /var/lib/docker/overlay2',
  '__OPS_FAILED__',
  '2',
].join('\n')

describe('parseMonitorMetrics', () => {
  it('parses CPU, memory, load, disks and failed services', () => {
    const metrics = parseMonitorMetrics(RAW, '2026-11-12 12:00:00')
    const byName = new Map(metrics.map((item) => [item.metric, item]))

    expect(byName.get('cpu.percent')?.value).toBe(25)
    expect(byName.get('memory.percent')?.value).toBe(60)
    expect(byName.get('load.1')?.value).toBe(1.5)
    expect(byName.get('services.failed_count')?.value).toBe(2)
    const disks = metrics.filter((item) => item.metric === 'disk.percent')
    expect(disks.map((item) => item.dimensions.mount).sort()).toEqual(['/', '/data'])
    expect(byName.get('cpu.percent')?.source).toBe('ssh')
    expect(byName.get('cpu.percent')?.observed_at).toBe('2026-11-12 12:00:00')
  })

  it('returns no metrics for empty or malformed output', () => {
    expect(parseMonitorMetrics('', 'now')).toEqual([])
    expect(parseMonitorMetrics('garbage\nlines', 'now')).toEqual([])
  })
})

describe('evaluateAlerts', () => {
  it('fires after consecutive breaches and recovers below the recovery threshold', () => {
    const { db, workspace } = setup()
    expect(listAlertRules(db)).toHaveLength(0)

    const observed = (minute: number) =>
      new Date(Date.UTC(2026, 10, 12, 12, minute, 0))
        .toISOString()
        .replace('T', ' ')
        .replace(/\.\d{3}Z$/, '')
    const insert = (values: number[], startMinute: number) => {
      for (const [index, value] of values.entries()) {
        recordSample(db, {
          workspaceId: workspace.id,
          serverId: 's1',
          metric: 'cpu.percent',
          value,
          observedAt: observed(startMinute + index),
        })
      }
    }

    insert([95, 96, 97], 0)
    const firing = evaluateAlerts(db, {
      workspaceId: workspace.id,
      serverId: 's1',
      now: new Date(Date.UTC(2026, 10, 12, 12, 5)),
    })
    expect(firing).toHaveLength(1)
    expect(firing[0]?.event).toBe('firing')
    expect(listAlertRules(db)).toHaveLength(4)

    const stillFiring = evaluateAlerts(db, {
      workspaceId: workspace.id,
      serverId: 's1',
      now: new Date(Date.UTC(2026, 10, 12, 12, 6)),
    })
    expect(stillFiring).toEqual([])

    insert([80, 80, 80], 6)
    const recovered = evaluateAlerts(db, {
      workspaceId: workspace.id,
      serverId: 's1',
      now: new Date(Date.UTC(2026, 10, 12, 12, 10)),
    })
    expect(recovered).toHaveLength(1)
    expect(recovered[0]?.event).toBe('recovered')
  })

  it('does not fire before the consecutive window is full', () => {
    const { db, workspace } = setup()
    recordSample(db, {
      workspaceId: workspace.id,
      serverId: 's1',
      metric: 'cpu.percent',
      value: 99,
      observedAt: '2026-11-12 12:00:00',
    })
    expect(evaluateAlerts(db, { workspaceId: workspace.id, serverId: 's1' })).toEqual([])
  })
})

describe('sampleProject', () => {
  it('stores metrics for reachable servers and records sampling failures', async () => {
    const { db, workspace } = setup()
    let calls = 0
    const executor = stubExecutor(async (host, command) => {
      expect(command).toBe(MONITOR_COMMAND)
      calls += 1
      if (host === 's2') throw new Error('ssh: connect refused')
      return { stdout: RAW, stderr: '', code: 0 }
    })

    const result = await sampleProject(db, executor, { workspaceId: workspace.id })

    expect(calls).toBe(2)
    expect(result.servers).toEqual(['s1', 's2'])
    expect(result.sample_count).toBe(7)
    expect(result.errors).toEqual([{ server_id: 's2', error: 'ssh: connect refused' }])
    const s1 = listSamples(db, { workspaceId: workspace.id, serverId: 's1', limit: 100 })
    expect(s1.length).toBe(6)
    const s2 = listSamples(db, { workspaceId: workspace.id, serverId: 's2', limit: 100 })
    expect(s2).toHaveLength(1)
    expect(s2[0]?.metric).toBe('sample.failed')
    expect(s2[0]?.value).toBe(1)
  })

  it('告警状态变化时外发通知并遵守冷却时间', async () => {
    const { db, workspace } = setup()
    createAlertRule(db, {
      workspaceId: workspace.id,
      serverId: 's1',
      name: 'CPU 低阈值',
      metric: 'cpu.percent',
      threshold: 1,
      consecutive: 1,
      severity: 'warning',
    })
    const executor = stubExecutor(async () => ({ stdout: RAW, stderr: '', code: 0 }))
    const calls: Array<Record<string, unknown>> = []
    const notifications = {
      async notify(_event: 'alert', options: Record<string, unknown>) {
        calls.push(options)
        return [{ ok: true }]
      },
    }

    const first = await sampleProject(db, executor, {
      workspaceId: workspace.id,
      notifications,
      cooldownMinutes: 30,
    })
    expect(first.transitions).toBeGreaterThan(0)
    expect(first.notifications).toBe(first.transitions)
    expect(calls[0]?.title).toContain('告警')

    const second = await sampleProject(db, executor, {
      workspaceId: workspace.id,
      notifications,
      cooldownMinutes: 30,
    })
    expect(second.transitions).toBe(0)
    expect(second.notifications).toBe(0)
  })

  it('exposes sampling through the RPC service', async () => {
    const { db, workspace } = setup()
    const executor = stubExecutor(async () => ({ stdout: RAW, stderr: '', code: 0 }))
    const services = createRpcBatchGServices(db, executor)
    const result = (await services['ops.projects.monitoring']!.sample!({
      workspace_id: workspace.id,
    })) as any
    expect(result.workspace_id).toBe(workspace.id)
    expect(result.sample_count).toBe(12)
  })
})

describe('runtime monitoring switch', () => {
  it('enables via app settings and keeps env as an override', () => {
    const { db } = setup()
    expect(opsMonitoringEnabled(db, {})).toBe(false)
    upsertAppSettings(db, { opsMonitoringEnabled: true })
    expect(opsMonitoringEnabled(db, {})).toBe(true)
    upsertAppSettings(db, { opsMonitoringEnabled: false })
    expect(opsMonitoringEnabled(db, { OPS_AGENT_MONITORING_ENABLED: 'yes' })).toBe(true)
  })

  it('samples every enabled workspace and skips disabled ones', async () => {
    const { db } = setup()
    const disabled = createWorkspace(db, { name: '停用项目', folders: [] })
    db.update(workspaces).set({ enabled: false }).where(eq(workspaces.id, disabled.id)).run()
    db.insert(projectResources)
      .values({
        id: 'pr-3',
        workspaceId: disabled.id,
        resourceType: 'server',
        resourceId: 's3',
        enabled: true,
      })
      .run()

    const hosts: string[] = []
    const executor = stubExecutor(async (host) => {
      hosts.push(host)
      return { stdout: RAW, stderr: '', code: 0 }
    })
    const result = await sampleAllProjects(db, executor)
    expect(result.projects).toBe(1)
    expect(result.servers).toBe(2)
    expect(hosts.sort()).toEqual(['s1', 's2'])
  })
})
