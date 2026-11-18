import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'

import {
  alertInstances,
  applySchema,
  createWorkspace,
  fileBackups,
  findingInstances,
  openDatabase,
  opsJobs,
  projectResources,
  readSchemaFile,
  recordBackup,
  recordSample,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import {
  buildReport,
  exportReport,
  renderReportCsv,
  renderReportMarkdown,
} from '../src/services/ops-reports'
import { createRpcBatchGServices } from '../src/services/rpc-batch-g'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

const NOW = new Date('2026-11-12T12:00:00Z')
const sqlite = (date: Date) =>
  date
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-report-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  const db: OpsDatabase = handle.db
  const workspace = createWorkspace(db, { name: '项目', folders: [] })
  for (const [id, serverId] of [
    ['pr-1', 's1'],
    ['pr-2', 's2'],
    ['pr-3', '=evil'],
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

function sample(
  db: OpsDatabase,
  workspaceId: string,
  metric: string,
  value: number,
  offsetMinutes: number,
  dimensions: Record<string, unknown> = {},
) {
  recordSample(db, {
    workspaceId,
    serverId: 's1',
    metric,
    value,
    dimensions,
    observedAt: sqlite(new Date(NOW.getTime() - offsetMinutes * 60_000)),
  })
}

describe('buildReport', () => {
  it('aggregates coverage, resources, alerts, findings, backups and jobs', () => {
    const { db, workspace } = setup()
    sample(db, workspace.id, 'cpu.percent', 10, 30)
    sample(db, workspace.id, 'cpu.percent', 20, 20)
    sample(db, workspace.id, 'memory.percent', 40, 20)
    sample(db, workspace.id, 'load.1', 0.5, 20)
    sample(db, workspace.id, 'services.failed_count', 1, 20)
    sample(db, workspace.id, 'disk.percent', 50, 20, { mount: '/', device: '/dev/sda1' })
    sample(db, workspace.id, 'disk.percent', 99, 20, { mount: '/run', device: 'tmpfs' })

    db.insert(alertInstances)
      .values([
        {
          id: 'a1',
          workspaceId: workspace.id,
          serverId: 's1',
          ruleId: 'r1',
          fingerprint: 'f1',
          metric: 'cpu.percent',
          dimensions: {},
          severity: 'critical',
          conditionState: 'resolved',
          workflowState: 'resolved',
          threshold: 80,
          firstFiredAt: sqlite(new Date(NOW.getTime() - 3_600_000)),
          recoveredAt: sqlite(new Date(NOW.getTime() - 1_800_000)),
          notificationCount: 0,
          escalationLevel: 0,
        },
        {
          id: 'a2',
          workspaceId: workspace.id,
          serverId: 's1',
          ruleId: 'r1',
          fingerprint: 'f2',
          metric: 'cpu.percent',
          dimensions: {},
          severity: 'warning',
          conditionState: 'firing',
          workflowState: 'firing',
          threshold: 80,
          firstFiredAt: sqlite(new Date(NOW.getTime() - 600_000)),
          notificationCount: 0,
          escalationLevel: 0,
        },
      ])
      .run()

    db.insert(findingInstances)
      .values({
        id: 'f1',
        workspaceId: workspace.id,
        serverId: 's1',
        ruleId: 'r1',
        fingerprint: 'ff1',
        title: '磁盘告警',
        category: 'disk',
        severity: 'high',
        status: 'open',
        firstSeenAt: sqlite(new Date(NOW.getTime() - 7_200_000)),
        lastSeenAt: sqlite(new Date(NOW.getTime() - 600_000)),
        details: {},
      })
      .run()

    const backup = recordBackup(db, {
      workspaceId: workspace.id,
      serverId: 's1',
      sourcePath: '/etc/app.conf',
      sizeBytes: 100,
      sha256: 'a'.repeat(64),
    })
    db.update(fileBackups)
      .set({ createdAt: sqlite(new Date(NOW.getTime() - 3_600_000)) })
      .where(eq(fileBackups.id, backup.id))
      .run()

    db.insert(opsJobs)
      .values([
        {
          id: 'j1',
          workspaceId: workspace.id,
          jobType: 'check_scan',
          scopeType: 'workspace',
          status: 'succeeded',
          progress: {},
          payload: {},
          createdBy: 'system',
          attempts: 1,
          createdAt: sqlite(new Date(NOW.getTime() - 3_600_000)),
        },
        {
          id: 'j2',
          workspaceId: workspace.id,
          jobType: 'wiki_refresh',
          scopeType: 'workspace',
          status: 'failed',
          progress: {},
          payload: {},
          createdBy: 'system',
          attempts: 1,
          createdAt: sqlite(new Date(NOW.getTime() - 3_600_000)),
        },
      ])
      .run()

    const report = buildReport(db, { workspaceId: workspace.id, period: 'daily', now: NOW })

    expect(report.coverage).toMatchObject({
      servers: 3,
      servers_with_samples: 1,
      servers_missing: ['=evil', 's2'],
      sample_count: 7,
      sample_interval_seconds: 60,
    })
    expect(report.servers.find((row) => row.server_id === 's1')).toMatchObject({
      sample_count: 7,
      cpu_avg: 15,
      memory_avg: 40,
      load_avg: 0.5,
      disk_max: 50,
      failed_services_max: 1,
      availability: 'estimated',
    })
    expect(report.servers.find((row) => row.server_id === 's1')?.disk_mounts).toEqual([
      { mount: '/', value: 50 },
    ])
    expect(report.servers.find((row) => row.server_id === 's2')).toMatchObject({
      sample_count: 0,
      availability: 'unknown',
      last_sample_at: null,
    })

    expect(report.alerts).toMatchObject({
      opened: 2,
      recovered: 1,
      active_now: 1,
      mttr_seconds: 1800,
      mttr_samples: 1,
      by_severity: { critical: 1, warning: 1 },
    })
    expect(report.findings).toMatchObject({
      opened: 1,
      resolved: 0,
      active_now: 1,
      by_severity: { high: 1 },
      by_category: { disk: 1 },
    })
    expect(report.backups).toMatchObject({
      created: 1,
      verified: 1,
      failed: 0,
      pinned: 0,
      total_bytes: 100,
    })
    expect(report.jobs).toMatchObject({
      total: 2,
      succeeded: 1,
      failed: 1,
      partial: 0,
      running: 0,
      by_type: { check_scan: 1, wiki_refresh: 1 },
    })
    expect(report.notes).toHaveLength(3)
  })

  it('excludes samples outside the requested window', () => {
    const { db, workspace } = setup()
    sample(db, workspace.id, 'cpu.percent', 10, 2 * 24 * 60)
    sample(db, workspace.id, 'cpu.percent', 20, 30)
    const report = buildReport(db, { workspaceId: workspace.id, period: 'daily', now: NOW })
    expect(report.servers.find((row) => row.server_id === 's1')?.cpu_avg).toBe(20)
    expect(report.coverage.sample_count).toBe(1)
  })

  it('rejects unknown periods', () => {
    const { db, workspace } = setup()
    expect(() => buildReport(db, { workspaceId: workspace.id, period: 'yearly' })).toThrow(
      '周期只能是',
    )
  })
})

describe('report rendering', () => {
  it('renders deterministic markdown with the expected sections', () => {
    const { db, workspace } = setup()
    sample(db, workspace.id, 'cpu.percent', 10, 20)
    const report = buildReport(db, { workspaceId: workspace.id, period: 'daily', now: NOW })
    const markdown = renderReportMarkdown(report)
    expect(markdown).toContain('# 运维日报')
    expect(markdown).toContain('## 覆盖与可用率')
    expect(markdown).toContain('## 资源摘要')
    expect(markdown).toContain('## 告警')
    expect(markdown).toContain('## 隐患')
    expect(markdown).toContain('## 备份')
    expect(markdown).toContain('## 任务')
    expect(markdown).toContain('缺采服务器')
    expect(markdown).not.toContain('undefined')
  })

  it('renders csv with header and formula-injection protection', () => {
    const { db, workspace } = setup()
    sample(db, workspace.id, 'cpu.percent', 10, 20)
    const report = buildReport(db, { workspaceId: workspace.id, period: 'daily', now: NOW })
    const csv = renderReportCsv(report)
    expect(csv.startsWith('server_id,sample_count')).toBe(true)
    expect(csv).toContain('s1,1,')
    expect(csv).toContain("'=evil")
  })
})

describe('ops.projects.reports.export', () => {
  it('exports markdown and csv through the RPC service', () => {
    const { db, workspace } = setup()
    const services = createRpcBatchGServices(db)
    const markdown = services['ops.projects.reports']!.export!({
      workspace_id: workspace.id,
      period: 'weekly',
      format: 'markdown',
    }) as any
    expect(markdown).toMatchObject({
      format: 'markdown',
      filename: 'ops-report-weekly.md',
      media_type: 'text/markdown; charset=utf-8',
    })
    expect(markdown.content).toContain('# 运维周报')

    const csv = exportReport(db, {
      workspace_id: workspace.id,
      period: 'daily',
      format: 'csv',
    })
    expect(csv.filename).toBe('ops-report-daily.csv')
    expect(csv.content.startsWith('server_id,')).toBe(true)
  })

  it('rejects unsupported periods and formats', () => {
    const { db, workspace } = setup()
    expect(() => exportReport(db, { workspace_id: workspace.id, period: 'yearly' })).toThrow(
      '周期只能是',
    )
    expect(() =>
      exportReport(db, { workspace_id: workspace.id, period: 'daily', format: 'xlsx' }),
    ).toThrow('格式只能是')
  })
})
