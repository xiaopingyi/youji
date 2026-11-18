import { and, eq, gte, lte } from 'drizzle-orm'

import {
  alertInstances,
  fileBackups,
  findingInstances,
  metricSamples,
  opsJobs,
  projectResources,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { RpcError } from '@ops-agent/rpc'

/**
 * 确定性运维报表：只做聚合与渲染，不使用模型。
 * 对齐 backend/src/ops_agent/ops/reports.py 的字段、口径与公式版本。
 */

export const REPORT_PERIODS: Record<string, number> = { daily: 1, weekly: 7, monthly: 30 }
const REPORT_TITLES: Record<string, string> = {
  daily: '运维日报',
  weekly: '运维周报',
  monthly: '运维月报',
}
const FORMULA_VERSION = 'reports-v1'
const DEFAULT_SAMPLE_INTERVAL_SECONDS = 60
const ACTIVE_ALERT_STATES = new Set(['firing', 'unknown'])
const CLOSED_ALERT_STATES = new Set(['resolved', 'suppressed'])
const ACTIVE_FINDING_STATES = new Set(['open', 'acknowledged', 'investigating'])
const CSV_INJECTION_PREFIXES = ['=', '+', '-', '@', '\t', '\r']
const NOISE_DEVICES = [
  'tmpfs',
  'devtmpfs',
  'squashfs',
  'overlay',
  'aufs',
  'nsfs',
  'shm',
  'efivarfs',
]
const NOISE_MOUNTS = ['/sys', '/proc', '/dev', '/run']

function toSqlite(date: Date): string {
  return date
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
}

function parseTime(value: string | null): Date | null {
  if (!value) return null
  return new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`)
}

function iso(value: string | null): string | null {
  const parsed = parseTime(value)
  return parsed ? parsed.toISOString() : null
}

function round(value: number, digits = 4): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function average(values: number[]): number | null {
  if (values.length === 0) return null
  return round(values.reduce((sum, value) => sum + value, 0) / values.length)
}

function maximum(values: number[]): number | null {
  return values.length === 0 ? null : round(Math.max(...values))
}

function noiseDisk(dimensions: Record<string, unknown>): boolean {
  const mount = String(dimensions.mount ?? dimensions.mountpoint ?? '')
  const device = String(dimensions.filesystem ?? dimensions.device ?? '')
  if (NOISE_DEVICES.some((type) => device.startsWith(type))) return true
  return NOISE_MOUNTS.some((prefix) => mount.startsWith(prefix))
}

function sortedObject(source: Map<string, number>): Record<string, number> {
  return Object.fromEntries([...source.entries()].sort(([a], [b]) => a.localeCompare(b)))
}

export interface ReportInput {
  workspaceId: string
  period?: string
  timezone?: string
  sampleIntervalSeconds?: number
  now?: Date
}

export interface ReportServerRow {
  server_id: string
  sample_count: number
  expected_samples: number
  coverage_ratio: number
  availability: 'unknown' | 'estimated'
  last_sample_at: string | null
  cpu_avg: number | null
  memory_avg: number | null
  load_avg: number | null
  disk_max: number | null
  disk_mounts: Array<{ mount: string; value: number }>
  failed_services_max: number | null
}

export interface OpsReport {
  workspace_id: string
  period: string
  title: string
  start: string
  end: string
  timezone: string
  generated_at: string
  formula_version: string
  coverage: {
    servers: number
    servers_with_samples: number
    servers_missing: string[]
    sample_count: number
    expected_samples_per_server: number
    coverage_ratio: number
    sample_interval_seconds: number
  }
  servers: ReportServerRow[]
  alerts: {
    opened: number
    recovered: number
    active_now: number
    mttr_seconds: number | null
    mttr_samples: number
    by_severity: Record<string, number>
  }
  findings: {
    opened: number
    resolved: number
    active_now: number
    by_severity: Record<string, number>
    by_category: Record<string, number>
  }
  backups: {
    created: number
    verified: number
    failed: number
    pinned: number
    total_bytes: number
  }
  jobs: {
    total: number
    succeeded: number
    partial: number
    failed: number
    running: number
    by_type: Record<string, number>
  }
  notes: string[]
}

export function buildReport(db: OpsDatabase, input: ReportInput): OpsReport {
  const period = input.period ?? 'daily'
  const days = REPORT_PERIODS[period]
  if (!days) throw new RpcError('invalid_argument', '周期只能是 daily/weekly/monthly')
  const generatedAt = input.now ?? new Date()
  const start = new Date(generatedAt.getTime() - days * 86_400_000)
  const interval = Math.max(
    10,
    Math.trunc(input.sampleIntervalSeconds ?? DEFAULT_SAMPLE_INTERVAL_SECONDS),
  )
  const expectedSamples = Math.max(
    1,
    Math.trunc((generatedAt.getTime() - start.getTime()) / (interval * 1000)),
  )

  const servers = db
    .select()
    .from(projectResources)
    .where(
      and(
        eq(projectResources.workspaceId, input.workspaceId),
        eq(projectResources.resourceType, 'server'),
        eq(projectResources.enabled, true),
      ),
    )
    .all()
    .map((row) => row.resourceId)
    .sort()

  const samples = db
    .select()
    .from(metricSamples)
    .where(
      and(
        eq(metricSamples.workspaceId, input.workspaceId),
        gte(metricSamples.observedAt, toSqlite(start)),
        lte(metricSamples.observedAt, toSqlite(generatedAt)),
      ),
    )
    .all()

  const byServer = new Map<string, typeof samples>()
  for (const sample of samples) {
    const bucket = byServer.get(sample.serverId)
    if (bucket) bucket.push(sample)
    else byServer.set(sample.serverId, [sample])
  }

  const serverRows: ReportServerRow[] = []
  for (const serverId of servers) {
    const rows = byServer.get(serverId) ?? []
    const metrics = new Map<string, number[]>()
    for (const sample of rows) {
      const dims = (sample.dimensions ?? {}) as Record<string, unknown>
      if (sample.metric === 'disk.percent' && noiseDisk(dims)) continue
      const bucket = metrics.get(sample.metric)
      if (bucket) bucket.push(Number(sample.value))
      else metrics.set(sample.metric, [Number(sample.value)])
    }
    const diskLatest = new Map<string, { at: Date; value: number }>()
    for (const sample of rows) {
      if (sample.metric !== 'disk.percent') continue
      const dims = (sample.dimensions ?? {}) as Record<string, unknown>
      if (noiseDisk(dims)) continue
      const mount = String(dims.mount ?? dims.mountpoint ?? '?')
      const observed = parseTime(sample.observedAt) ?? generatedAt
      const current = diskLatest.get(mount)
      if (!current || observed > current.at)
        diskLatest.set(mount, { at: observed, value: Number(sample.value) })
    }
    const lastSample = rows
      .map((sample) => parseTime(sample.observedAt))
      .filter((value): value is Date => value !== null)
      .sort((left, right) => right.getTime() - left.getTime())[0]
    const coverage = rows.length > 0 ? Math.min(1, rows.length / expectedSamples) : 0
    serverRows.push({
      server_id: serverId,
      sample_count: rows.length,
      expected_samples: expectedSamples,
      coverage_ratio: round(coverage),
      availability: rows.length > 0 ? 'estimated' : 'unknown',
      last_sample_at: lastSample ? lastSample.toISOString() : null,
      cpu_avg: average(metrics.get('cpu.percent') ?? []),
      memory_avg: average(metrics.get('memory.percent') ?? []),
      load_avg: average(metrics.get('load.1') ?? []),
      disk_max: maximum(metrics.get('disk.percent') ?? []),
      disk_mounts: [...diskLatest.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([mount, item]) => ({ mount, value: round(item.value, 2) })),
      failed_services_max: maximum(metrics.get('services.failed_count') ?? []),
    })
  }

  const covered = serverRows.filter((row) => row.sample_count > 0)
  const coverage = {
    servers: servers.length,
    servers_with_samples: covered.length,
    servers_missing: serverRows.filter((row) => row.sample_count === 0).map((row) => row.server_id),
    sample_count: samples.length,
    expected_samples_per_server: expectedSamples,
    coverage_ratio:
      covered.length > 0
        ? round(covered.reduce((sum, row) => sum + row.coverage_ratio, 0) / covered.length)
        : 0,
    sample_interval_seconds: interval,
  }

  const alerts = db
    .select()
    .from(alertInstances)
    .where(eq(alertInstances.workspaceId, input.workspaceId))
    .limit(2000)
    .all()
  let alertOpened = 0
  let alertRecovered = 0
  let alertActiveNow = 0
  const mttrValues: number[] = []
  const alertSeverity = new Map<string, number>()
  for (const alert of alerts) {
    const first = parseTime(alert.firstFiredAt)
    const recovered = parseTime(alert.recoveredAt)
    if (first && first >= start) {
      alertOpened += 1
      const severity = alert.severity || 'unknown'
      alertSeverity.set(severity, (alertSeverity.get(severity) ?? 0) + 1)
    }
    if (recovered && recovered >= start) {
      alertRecovered += 1
      if (first && recovered > first)
        mttrValues.push((recovered.getTime() - first.getTime()) / 1000)
    }
    if (
      ACTIVE_ALERT_STATES.has(alert.conditionState) &&
      !CLOSED_ALERT_STATES.has(alert.workflowState)
    ) {
      alertActiveNow += 1
    }
  }
  const alertSummary = {
    opened: alertOpened,
    recovered: alertRecovered,
    active_now: alertActiveNow,
    mttr_seconds: average(mttrValues),
    mttr_samples: mttrValues.length,
    by_severity: sortedObject(alertSeverity),
  }

  const findings = db
    .select()
    .from(findingInstances)
    .where(eq(findingInstances.workspaceId, input.workspaceId))
    .limit(2000)
    .all()
  let findingOpened = 0
  let findingResolved = 0
  let findingActiveNow = 0
  const findingSeverity = new Map<string, number>()
  const findingCategory = new Map<string, number>()
  for (const finding of findings) {
    const first = parseTime(finding.firstSeenAt)
    const resolved = parseTime(finding.resolvedAt)
    if (first && first >= start) {
      findingOpened += 1
      const severity = finding.severity || 'unknown'
      findingSeverity.set(severity, (findingSeverity.get(severity) ?? 0) + 1)
      const category = finding.category || 'unknown'
      findingCategory.set(category, (findingCategory.get(category) ?? 0) + 1)
    }
    if (resolved && resolved >= start) findingResolved += 1
    if (ACTIVE_FINDING_STATES.has(finding.status)) findingActiveNow += 1
  }
  const findingSummary = {
    opened: findingOpened,
    resolved: findingResolved,
    active_now: findingActiveNow,
    by_severity: sortedObject(findingSeverity),
    by_category: sortedObject(findingCategory),
  }

  const backupRows = db
    .select()
    .from(fileBackups)
    .where(
      and(
        eq(fileBackups.workspaceId, input.workspaceId),
        gte(fileBackups.createdAt, toSqlite(start)),
        lte(fileBackups.createdAt, toSqlite(generatedAt)),
      ),
    )
    .all()
  const backupSummary = {
    created: backupRows.length,
    verified: backupRows.filter((row) => row.status === 'verified').length,
    failed: backupRows.filter((row) => row.status !== 'verified').length,
    pinned: backupRows.filter((row) => row.pinned).length,
    total_bytes: backupRows.reduce((sum, row) => sum + Number(row.sizeBytes ?? 0), 0),
  }

  const jobs = db
    .select()
    .from(opsJobs)
    .where(and(eq(opsJobs.workspaceId, input.workspaceId), gte(opsJobs.createdAt, toSqlite(start))))
    .limit(1000)
    .all()
  const jobTypes = new Map<string, number>()
  for (const job of jobs) jobTypes.set(job.jobType, (jobTypes.get(job.jobType) ?? 0) + 1)
  const jobSummary = {
    total: jobs.length,
    succeeded: jobs.filter((job) => job.status === 'succeeded').length,
    partial: jobs.filter((job) => job.status === 'partial').length,
    failed: jobs.filter((job) => job.status === 'failed').length,
    running: jobs.filter((job) => job.status === 'queued' || job.status === 'running').length,
    by_type: sortedObject(jobTypes),
  }

  return {
    workspace_id: input.workspaceId,
    period,
    title: REPORT_TITLES[period] as string,
    start: start.toISOString(),
    end: generatedAt.toISOString(),
    timezone: input.timezone ?? 'UTC',
    generated_at: generatedAt.toISOString(),
    formula_version: FORMULA_VERSION,
    coverage,
    servers: serverRows,
    alerts: alertSummary,
    findings: findingSummary,
    backups: backupSummary,
    jobs: jobSummary,
    notes: [
      '可用率是按样本覆盖率给出的估计，缺采不视为在线。',
      'MTTR 只统计有明确恢复时间的告警；人工关闭不算恢复。',
      '所有聚合为确定性计算，不使用模型生成正文。',
    ],
  }
}

function fmt(value: number | null): string {
  if (value === null) return '—'
  return Number.isInteger(value) ? String(value) : value.toFixed(2)
}

function duration(seconds: number | null): string {
  if (seconds === null) return '—'
  if (seconds < 60) return `${Math.round(seconds)}s`
  if (seconds < 3600) return `${(seconds / 60).toFixed(1)}m`
  return `${(seconds / 3600).toFixed(1)}h`
}

function distribution(values: Record<string, number>): string {
  return Object.entries(values)
    .map(([key, value]) => `${key} ${value}`)
    .join('，')
}

export function renderReportMarkdown(report: OpsReport): string {
  const lines: string[] = []
  lines.push(`# ${report.title || '运维报表'}`)
  lines.push('')
  lines.push(`- 项目：\`${report.workspace_id}\``)
  lines.push(`- 周期：${report.period}（${report.start} ~ ${report.end}）`)
  lines.push(`- 时区：${report.timezone}`)
  lines.push(`- 公式版本：${report.formula_version}`)
  lines.push(`- 生成时间：${report.generated_at}`)
  lines.push('')

  const coverage = report.coverage
  lines.push('## 覆盖与可用率')
  lines.push('')
  lines.push(
    `服务器 ${coverage.servers_with_samples}/${coverage.servers} 有样本，` +
      `平均覆盖率 ${(coverage.coverage_ratio * 100).toFixed(1)}%，` +
      `样本间隔 ${coverage.sample_interval_seconds}s。`,
  )
  if (coverage.servers_missing.length > 0) {
    lines.push('')
    lines.push('缺采服务器：' + coverage.servers_missing.map((item) => `\`${item}\``).join('、'))
  }
  lines.push('')
  lines.push('| 服务器 | 样本 | 期望 | 覆盖率 | 最后采样 | 可用性 |')
  lines.push('|---|---:|---:|---:|---|---|')
  for (const item of report.servers) {
    lines.push(
      `| ${item.server_id} | ${item.sample_count} | ${item.expected_samples} | ` +
        `${(item.coverage_ratio * 100).toFixed(1)}% | ${item.last_sample_at ?? '—'} | ${item.availability} |`,
    )
  }
  lines.push('')

  lines.push('## 资源摘要')
  lines.push('')
  lines.push('| 服务器 | CPU 平均 | 内存平均 | 磁盘最高 | 负载 1m | 失败服务 |')
  lines.push('|---|---:|---:|---:|---:|---:|')
  for (const item of report.servers) {
    lines.push(
      `| ${item.server_id} | ${fmt(item.cpu_avg)} | ${fmt(item.memory_avg)} | ` +
        `${fmt(item.disk_max)} | ${fmt(item.load_avg)} | ${fmt(item.failed_services_max)} |`,
    )
  }
  lines.push('')

  const alerts = report.alerts
  lines.push('## 告警')
  lines.push('')
  lines.push(
    `新增 ${alerts.opened}，恢复 ${alerts.recovered}，当前活动 ${alerts.active_now}；` +
      `MTTR ${duration(alerts.mttr_seconds)}（${alerts.mttr_samples} 个有效恢复样本）。`,
  )
  if (Object.keys(alerts.by_severity).length > 0) {
    lines.push('')
    lines.push('级别分布：' + distribution(alerts.by_severity))
  }
  lines.push('')

  const findings = report.findings
  lines.push('## 隐患')
  lines.push('')
  lines.push(
    `新增 ${findings.opened}，解决 ${findings.resolved}，当前活动 ${findings.active_now}。`,
  )
  if (Object.keys(findings.by_category).length > 0) {
    lines.push('')
    lines.push('分类分布：' + distribution(findings.by_category))
  }
  lines.push('')

  const backups = report.backups
  lines.push('## 备份')
  lines.push('')
  lines.push(
    `新增 ${backups.created} 个版本，校验通过 ${backups.verified}，失败 ${backups.failed}，` +
      `pin ${backups.pinned}，共 ${backups.total_bytes} 字节。`,
  )
  lines.push('')

  const jobs = report.jobs
  lines.push('## 任务')
  lines.push('')
  lines.push(
    `共 ${jobs.total} 个任务：成功 ${jobs.succeeded}，部分成功 ${jobs.partial}，` +
      `失败 ${jobs.failed}，排队/运行 ${jobs.running}。`,
  )
  lines.push('')
  lines.push('## 说明')
  lines.push('')
  for (const note of report.notes) lines.push(`- ${note}`)
  lines.push('')
  return lines.join('\n')
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  const text = String(value)
  const needsQuote = /[",\r\n]/.test(text)
  const safe = CSV_INJECTION_PREFIXES.some((prefix) => text.startsWith(prefix)) ? `'${text}` : text
  return needsQuote ? `"${safe.replace(/"/g, '""')}"` : safe
}

export function renderReportCsv(report: OpsReport): string {
  const header = [
    'server_id',
    'sample_count',
    'expected_samples',
    'coverage_ratio',
    'availability',
    'last_sample_at',
    'cpu_avg',
    'memory_avg',
    'load_avg',
    'disk_max',
    'failed_services_max',
  ]
  const lines = [header.join(',')]
  for (const item of report.servers) {
    lines.push(
      [
        item.server_id,
        item.sample_count,
        item.expected_samples,
        item.coverage_ratio,
        item.availability,
        item.last_sample_at,
        item.cpu_avg,
        item.memory_avg,
        item.load_avg,
        item.disk_max,
        item.failed_services_max,
      ]
        .map(csvCell)
        .join(','),
    )
  }
  return `${lines.join('\n')}\n`
}

export function exportReport(
  db: OpsDatabase,
  payload: Record<string, unknown> | undefined,
): {
  format: 'markdown' | 'csv'
  filename: string
  media_type: string
  content: string
} {
  const workspaceId = String(payload?.workspace_id ?? '').trim()
  if (!workspaceId) throw new RpcError('invalid_argument', 'workspace_id 不能为空')
  const period = String(payload?.period ?? 'daily')
  if (!REPORT_PERIODS[period]) {
    throw new RpcError('invalid_argument', '周期只能是 daily/weekly/monthly')
  }
  const format = String(payload?.format ?? 'markdown')
  if (format !== 'markdown' && format !== 'csv') {
    throw new RpcError('invalid_argument', '格式只能是 markdown/csv')
  }
  const interval = Number(payload?.sample_interval_seconds ?? DEFAULT_SAMPLE_INTERVAL_SECONDS)
  const report = buildReport(db, {
    workspaceId,
    period,
    timezone: String(payload?.timezone ?? 'UTC'),
    sampleIntervalSeconds: Number.isFinite(interval) ? interval : DEFAULT_SAMPLE_INTERVAL_SECONDS,
  })
  if (format === 'csv') {
    return {
      format,
      filename: `ops-report-${period}.csv`,
      media_type: 'text/csv; charset=utf-8',
      content: renderReportCsv(report),
    }
  }
  return {
    format,
    filename: `ops-report-${period}.md`,
    media_type: 'text/markdown; charset=utf-8',
    content: renderReportMarkdown(report),
  }
}
