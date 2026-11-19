import { randomUUID } from 'node:crypto'
import { and, desc, eq, inArray, notInArray, type SQL } from 'drizzle-orm'

import {
  alertInstances,
  alertRules,
  checkResults,
  fileBackups,
  findingInstances,
  getWorkspace,
  listPages,
  listWorkspaces,
  metricSamples,
  opsJobs,
  projectResources,
  sqliteNow,
  type AlertRow,
  type AlertRuleRow,
  type CheckResultRow,
  type FindingRow,
  type MetricSampleRow,
  type OpsDatabase,
  type WorkspaceRow,
} from '@ops-agent/core-db'

import { opsMonitoringEnabled } from './ops-monitoring-sample'

/**
 * 运维项目读 / 简单写 Service（RPC Goal R1）。
 *
 * 数据全部来自现有表；缺数据时返回空数组或 0，不补默认样例。
 * scan 与 wikiRefresh 是明确的 unsupported 占位，由调用方决定是否接入执行器。
 */

export type ProjectResourceRow = typeof projectResources.$inferSelect
export type WikiPageSummary = {
  id: string
  workspace_id: string
  scope_type: string
  scope_id: string
  category: string
  title: string
  current_version: number
  freshness_at: string | null
  updated_at: string
}

export interface CreateProjectResourceInput {
  serverId?: string
  resourceId?: string
  resourceType?: string
  environment?: string | null
  role?: string | null
  enabled?: boolean
}

export interface CapacityOptions {
  metric?: string
  days?: number
  threshold?: number
}

export interface CapacitySeriesView {
  server_id: string
  metric: string
  dimensions: Record<string, unknown>
  dimensions_key: string
  threshold: number
  last_value: number
  sample_count: number
  expected_samples: number
  coverage_ratio: number
  window_start: string
  window_end: string
  first_sample_at: string | null
  last_sample_at: string | null
  span_hours: number
  method: string
  formula_version: string
  status: string
  reason: string
  slope_per_day: number | null
  r2: number | null
  days_to_threshold: number | null
  predicted_at: string | null
}

export interface CapacityResult {
  workspace_id: string
  metric: string
  days: number
  threshold: number
  start: string
  end: string
  formula_version: string
  sample_interval_seconds: number
  servers: string[]
  series: CapacitySeriesView[]
  summary: {
    series: number
    by_status: Record<string, number>
    min_samples: number
    min_span_hours: number
    min_r2: number
  }
  notes: string[]
}

export interface CheckCoverageItem {
  ruleId: string
  ruleName: string
  category: string
  severity: string
  serversChecked: number
  pass: number
  fail: number
  error: number
  skipped: number
}

export interface CheckCoverageResult {
  workspaceId: string
  rules: CheckCoverageItem[]
  summary: {
    servers: number
    rules: number
    results: number
    findings: number
  }
  lastCheckedAt: string | null
}

export interface FindingsFilters {
  serverId?: string
  status?: string
  severity?: string
  category?: string
  limit?: number
}

export interface MetricsFilters {
  serverId?: string
  metric?: string
  limit?: number
}

export interface MonitoringAlertView {
  id: string
  workspace_id: string
  server_id: string
  rule_id: string
  rule_name: string | null
  metric: string
  dimensions: Record<string, unknown>
  severity: string
  condition_state: string
  workflow_state: string
  value: number | null
  threshold: number
  first_fired_at: string | null
  last_fired_at: string | null
  last_value_at: string | null
  recovered_at: string | null
  notification_count: number
  escalation_level: number
  last_escalated_at: string | null
  diagnostic_run_id: string | null
  last_diagnosed_at: string | null
}

export interface MonitoringRuleView {
  id: string
  workspace_id: string | null
  server_id: string | null
  path_glob: string | null
  name: string
  metric: string
  comparator: string
  threshold: number
  recovery_threshold: number | null
  consecutive: number
  severity: string
  enabled: boolean
  builtin: boolean
  created_at: string | null
  updated_at: string | null
}

export interface MonitoringServerView {
  server_id: string
  last_sample_at: string | null
  metrics: Array<{
    metric: string
    dimensions: Record<string, unknown>
    value: number
    unit: string
    observed_at: string | null
  }>
  alerts: MonitoringAlertView[]
}

export interface MonitoringResult {
  enabled: boolean
  rules: MonitoringRuleView[]
  servers: MonitoringServerView[]
  alerts: MonitoringAlertView[]
}

export type ReportPeriod = 'daily' | 'weekly' | 'monthly'

export interface ReportsOptions {
  period?: ReportPeriod
  timezone?: string
  now?: Date
}

export interface ReportServerStats {
  server_id: string
  sample_count: number
  expected_samples: number
  coverage_ratio: number
  availability: string
  last_sample_at: string | null
  cpu_avg: number | null
  memory_avg: number | null
  load_avg: number | null
  disk_max: number | null
  disk_mounts: Array<{ mount: string; value: number }>
  failed_services_max: number | null
}

export interface ReportsResult {
  workspace_id: string
  period: ReportPeriod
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
  servers: ReportServerStats[]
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

export interface UnsupportedResult {
  ok: false
  reason: string
}

export interface OpsProjectsService {
  list(): WorkspaceRow[]
  capacity(workspaceId: string, options?: CapacityOptions): CapacityResult
  checkCoverage(workspaceId: string): CheckCoverageResult
  findings(workspaceId: string, filters?: FindingsFilters): FindingRow[]
  metrics(workspaceId: string, filters?: MetricsFilters): MetricSampleRow[]
  monitoring(workspaceId: string): MonitoringResult
  reports(workspaceId: string, options?: ReportsOptions): ReportsResult
  wikiPages(
    workspaceId: string,
    filters?: { scopeType?: string; scopeId?: string },
  ): WikiPageSummary[]
  resources: {
    list(workspaceId: string, options?: { enabledOnly?: boolean }): ProjectResourceRow[]
    create(workspaceId: string, input: CreateProjectResourceInput): ProjectResourceRow
    delete(workspaceId: string, resourceId: string): { removed: boolean; resourceId: string }
  }
  scan(workspaceId: string): UnsupportedResult
  wikiRefresh(workspaceId: string): UnsupportedResult
}

const ACTIVE_FINDING_STATUSES = new Set(['active', 'open', 'acknowledged', 'investigating'])
const ACTIVE_ALERT_STATES = new Set(['open', 'acknowledged', 'investigating'])
const REPORT_PERIOD_DAYS: Record<ReportPeriod, number> = {
  daily: 1,
  weekly: 7,
  monthly: 30,
}
const DEFAULT_SAMPLE_INTERVAL_SECONDS = 60

function notFound(message: string): Error {
  const error = new Error(message) as Error & { statusCode?: number }
  error.statusCode = 404
  return error
}

function invalid(message: string): Error {
  const error = new Error(message) as Error & { statusCode?: number }
  error.statusCode = 422
  return error
}

function requireWorkspace(db: OpsDatabase, workspaceId: string): string {
  if (!getWorkspace(db, workspaceId)) throw notFound('项目不存在')
  return workspaceId
}

function requireText(value: string | null | undefined, message: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) throw invalid(message)
  return text
}

function clampLimit(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(1, Math.min(Math.trunc(value), max))
}

function parseTime(value: string | null | undefined): number {
  if (typeof value !== 'string' || !value) return Number.NaN
  const normalized = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`
  return Date.parse(normalized)
}

function dimensionsOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function dimensionsKey(value: unknown): string {
  return JSON.stringify(dimensionsOf(value))
}

function toIso(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || !value) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value
}

function countBy(values: string[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1
  return counts
}

const CAPACITY_THRESHOLDS: Record<string, number> = {
  'disk.percent': 90,
  'inode.percent': 90,
  'memory.percent': 95,
  'swap.percent': 95,
  'services.failed_count': 1,
}
const CAPACITY_FORMULA_VERSION = 'capacity-linear-v1'
const MIN_CAPACITY_SAMPLES = 10
const MIN_CAPACITY_SPAN_HOURS = 24
const MIN_CAPACITY_R2 = 0.5
const MAX_FORECAST_DAYS = 3650

function capacity(
  db: OpsDatabase,
  workspaceId: string,
  options: CapacityOptions = {},
): CapacityResult {
  const metric = options.metric?.trim() || 'disk.percent'
  const windowDays = Math.max(1, Math.min(Math.trunc(options.days ?? 30), 365))
  const limit = options.threshold ?? CAPACITY_THRESHOLDS[metric] ?? 90
  const now = new Date()
  const endValue = now.getTime()
  const startValue = endValue - windowDays * 24 * 60 * 60 * 1000
  const start = new Date(startValue).toISOString()
  const end = now.toISOString()
  const interval = DEFAULT_SAMPLE_INTERVAL_SECONDS
  const expectedSamples = Math.max(
    1,
    Math.trunc((endValue - startValue) / 1000 / interval),
  )
  const round = (value: number, digits = 4) =>
    Math.round(value * 10 ** digits) / 10 ** digits

  const resources = db
    .select()
    .from(projectResources)
    .where(and(eq(projectResources.workspaceId, workspaceId), eq(projectResources.enabled, true)))
    .all() as ProjectResourceRow[]
  const servers = [
    ...new Set(
      resources
        .filter((resource) => resource.resourceType === 'server')
        .map((resource) => resource.resourceId),
    ),
  ].sort()

  const samples = db
    .select()
    .from(metricSamples)
    .where(and(eq(metricSamples.workspaceId, workspaceId), eq(metricSamples.metric, metric)))
    .all() as MetricSampleRow[]
  const grouped = new Map<string, MetricSampleRow[]>()
  for (const sample of samples) {
    const observed = parseTime(sample.observedAt)
    if (!Number.isFinite(observed) || observed < startValue || observed > endValue) continue
    const key = `${sample.serverId}\u0000${dimensionsKey(sample.dimensions)}`
    const rows = grouped.get(key)
    if (rows) rows.push(sample)
    else grouped.set(key, [sample])
  }

  const series: CapacitySeriesView[] = []
  const entries = [...grouped.entries()].sort(([left], [right]) => left.localeCompare(right))
  for (const [key, rows] of entries) {
    rows.sort((left, right) => parseTime(left.observedAt) - parseTime(right.observedAt))
    const firstRow = rows[0]
    const lastRow = rows[rows.length - 1]
    if (!firstRow || !lastRow) continue
    const serverId = firstRow.serverId
    const dimensions = dimensionsOf(lastRow.dimensions)
    const firstTime = parseTime(firstRow.observedAt)
    const lastTime = parseTime(lastRow.observedAt)
    const spanHours = (lastTime - firstTime) / 3_600_000
    const lastValue = round(Number(lastRow.value), 4)
    const base: CapacitySeriesView = {
      server_id: serverId,
      metric,
      dimensions,
      dimensions_key: key.split('\u0000')[1] ?? '{}',
      threshold: limit,
      last_value: lastValue,
      sample_count: rows.length,
      expected_samples: expectedSamples,
      coverage_ratio: round(Math.min(1, rows.length / expectedSamples), 4),
      window_start: start,
      window_end: end,
      first_sample_at: isoOrNull(firstRow.observedAt),
      last_sample_at: isoOrNull(lastRow.observedAt),
      span_hours: round(spanHours, 2),
      method: 'least_squares_linear',
      formula_version: CAPACITY_FORMULA_VERSION,
      status: 'insufficient_data',
      reason: '',
      slope_per_day: null,
      r2: null,
      days_to_threshold: null,
      predicted_at: null,
    }
    if (rows.length < MIN_CAPACITY_SAMPLES || spanHours < MIN_CAPACITY_SPAN_HOURS) {
      base.status = 'insufficient_data'
      base.reason = `需要至少 ${MIN_CAPACITY_SAMPLES} 个样本且跨度 ≥ ${MIN_CAPACITY_SPAN_HOURS} 小时；当前 ${rows.length} 个样本 / ${spanHours.toFixed(1)} 小时`
      series.push(base)
      continue
    }

    const baseTime = firstTime
    const xs = rows.map((row) => (parseTime(row.observedAt) - baseTime) / 86_400_000)
    const ys = rows.map((row) => Number(row.value))
    const meanX = xs.reduce((sum, value) => sum + value, 0) / xs.length
    const meanY = ys.reduce((sum, value) => sum + value, 0) / ys.length
    const denominator = xs.reduce((sum, value) => sum + (value - meanX) ** 2, 0)
    const slope =
      denominator <= 0
        ? 0
        : xs.reduce((sum, x, index) => sum + (x - meanX) * ((ys[index] ?? 0) - meanY), 0) /
          denominator
    const intercept = meanY - slope * meanX
    const ssTot = ys.reduce((sum, value) => sum + (value - meanY) ** 2, 0)
    const ssRes = xs.reduce(
      (sum, x, index) => sum + ((ys[index] ?? 0) - (intercept + slope * x)) ** 2,
      0,
    )
    const r2 = ssTot <= 0 ? 0 : Math.max(0, Math.min(1, 1 - ssRes / ssTot))
    base.slope_per_day = round(slope, 6)
    base.r2 = round(r2, 4)

    if (lastValue >= limit) {
      base.status = 'exceeded'
      base.reason = `当前值 ${lastValue} 已达到阈值 ${limit}`
      base.days_to_threshold = 0
      base.predicted_at = end
    } else if (slope <= 0) {
      base.status = 'stable'
      base.reason = '趋势持平或下降，不输出耗尽预测'
    } else {
      const days = (limit - lastValue) / slope
      if (days > MAX_FORECAST_DAYS) {
        base.status = 'no_forecast'
        base.reason = `预计超过 ${MAX_FORECAST_DAYS} 天，不输出耗尽日`
        base.days_to_threshold = round(days, 2)
      } else if (r2 < MIN_CAPACITY_R2) {
        base.status = 'low_confidence'
        base.reason = `拟合 R²=${r2.toFixed(2)} 低于 ${MIN_CAPACITY_R2}，仅作参考`
        base.days_to_threshold = round(days, 2)
        base.predicted_at = new Date(endValue + days * 86_400_000).toISOString()
      } else {
        base.status = 'forecast'
        base.reason = `按线性趋势预计 ${days.toFixed(1)} 天达到阈值`
        base.days_to_threshold = round(days, 2)
        base.predicted_at = new Date(endValue + days * 86_400_000).toISOString()
      }
    }
    series.push(base)
  }

  const byStatus: Record<string, number> = {}
  for (const item of series) byStatus[item.status] = (byStatus[item.status] ?? 0) + 1

  return {
    workspace_id: workspaceId,
    metric,
    days: windowDays,
    threshold: limit,
    start,
    end,
    formula_version: CAPACITY_FORMULA_VERSION,
    sample_interval_seconds: interval,
    servers,
    series,
    summary: {
      series: series.length,
      by_status: Object.fromEntries(
        Object.entries(byStatus).sort(([left], [right]) => left.localeCompare(right)),
      ),
      min_samples: MIN_CAPACITY_SAMPLES,
      min_span_hours: MIN_CAPACITY_SPAN_HOURS,
      min_r2: MIN_CAPACITY_R2,
    },
    notes: [
      '预测使用最小二乘线性回归，时间单位为天；R² 低于阈值时只作参考。',
      '样本不足或波动过大时不输出确定耗尽日。',
      '阈值默认：磁盘/inode 90%，内存/Swap 95%，失败服务 1。',
    ],
  }
}

function checkCoverage(db: OpsDatabase, workspaceId: string): CheckCoverageResult {
  const rows = db
    .select()
    .from(checkResults)
    .where(eq(checkResults.workspaceId, workspaceId))
    .orderBy(desc(checkResults.checkedAt))
    .all() as CheckResultRow[]

  // 与后端一致：每个 rule + server 只取最近一次结果参与覆盖统计。
  const latest = new Map<string, CheckResultRow>()
  for (const row of rows) {
    const key = `${row.ruleId}\u0000${row.serverId}`
    if (!latest.has(key)) latest.set(key, row)
  }

  const byRule = new Map<string, CheckCoverageItem & { servers: Set<string> }>()
  let lastCheckedAt: string | null = null
  for (const row of latest.values()) {
    let item = byRule.get(row.ruleId)
    if (!item) {
      item = {
        ruleId: row.ruleId,
        ruleName: row.ruleName,
        category: row.category,
        severity: row.severity,
        serversChecked: 0,
        pass: 0,
        fail: 0,
        error: 0,
        skipped: 0,
        servers: new Set<string>(),
      }
      byRule.set(row.ruleId, item)
    }
    item.servers.add(row.serverId)
    if (
      row.status === 'pass' ||
      row.status === 'fail' ||
      row.status === 'error' ||
      row.status === 'skipped'
    ) {
      item[row.status] += 1
    }
    if (lastCheckedAt === null || row.checkedAt > lastCheckedAt) lastCheckedAt = row.checkedAt
  }

  const rules: CheckCoverageItem[] = [...byRule.values()]
    .map((item) => ({
      ruleId: item.ruleId,
      ruleName: item.ruleName,
      category: item.category,
      severity: item.severity,
      serversChecked: item.servers.size,
      pass: item.pass,
      fail: item.fail,
      error: item.error,
      skipped: item.skipped,
    }))
    .sort((left, right) => left.ruleName.localeCompare(right.ruleName))

  const servers = new Set([...latest.values()].map((row) => row.serverId))
  const findings = db
    .select({ id: findingInstances.id })
    .from(findingInstances)
    .where(eq(findingInstances.workspaceId, workspaceId))
    .all()

  return {
    workspaceId,
    rules,
    summary: {
      servers: servers.size,
      rules: rules.length,
      results: latest.size,
      findings: findings.length,
    },
    lastCheckedAt,
  }
}

function listFindings(
  db: OpsDatabase,
  workspaceId: string,
  filters: FindingsFilters = {},
): FindingRow[] {
  const conditions: SQL[] = [eq(findingInstances.workspaceId, workspaceId)]
  if (filters.serverId) conditions.push(eq(findingInstances.serverId, filters.serverId))
  if (filters.status === 'active') {
    // “待处理”包含 open/acknowledged/investigating，与解决逻辑保持一致。
    conditions.push(
      inArray(findingInstances.status, ['open', 'acknowledged', 'investigating']),
    )
  } else if (filters.status) {
    conditions.push(eq(findingInstances.status, filters.status))
  }
  if (filters.severity) conditions.push(eq(findingInstances.severity, filters.severity))
  if (filters.category) conditions.push(eq(findingInstances.category, filters.category))
  return db
    .select()
    .from(findingInstances)
    .where(and(...conditions))
    .orderBy(desc(findingInstances.lastSeenAt))
    .limit(clampLimit(filters.limit, 500, 2000))
    .all() as FindingRow[]
}

function listMetrics(
  db: OpsDatabase,
  workspaceId: string,
  filters: MetricsFilters = {},
): MetricSampleRow[] {
  const conditions: SQL[] = [eq(metricSamples.workspaceId, workspaceId)]
  if (filters.serverId) conditions.push(eq(metricSamples.serverId, filters.serverId))
  if (filters.metric) conditions.push(eq(metricSamples.metric, filters.metric))
  return db
    .select()
    .from(metricSamples)
    .where(and(...conditions))
    .orderBy(desc(metricSamples.observedAt))
    .limit(clampLimit(filters.limit, 200, 2000))
    .all() as MetricSampleRow[]
}

function isoOrNull(value: string | null | undefined): string | null {
  if (!value) return null
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)) {
    return `${value.replace(' ', 'T')}+00:00`
  }
  return value
}

function monitoringAlertView(row: AlertRow, ruleName: string | null): MonitoringAlertView {
  return {
    id: row.id,
    workspace_id: row.workspaceId,
    server_id: row.serverId,
    rule_id: row.ruleId,
    rule_name: ruleName,
    metric: row.metric,
    dimensions: dimensionsOf(row.dimensions),
    severity: row.severity,
    condition_state: row.conditionState,
    workflow_state: row.workflowState,
    value: row.value,
    threshold: row.threshold,
    first_fired_at: isoOrNull(row.firstFiredAt),
    last_fired_at: isoOrNull(row.lastFiredAt),
    last_value_at: isoOrNull(row.lastValueAt),
    recovered_at: isoOrNull(row.recoveredAt),
    notification_count: row.notificationCount,
    escalation_level: row.escalationLevel,
    last_escalated_at: isoOrNull(row.lastEscalatedAt),
    diagnostic_run_id: row.diagnosticRunId,
    last_diagnosed_at: isoOrNull(row.lastDiagnosedAt),
  }
}

function monitoringRuleView(row: AlertRuleRow): MonitoringRuleView {
  return {
    id: row.id,
    workspace_id: row.workspaceId ?? null,
    server_id: row.serverId ?? null,
    path_glob: row.pathGlob ?? null,
    name: row.name,
    metric: row.metric,
    comparator: row.comparator,
    threshold: row.threshold,
    recovery_threshold: row.recoveryThreshold ?? null,
    consecutive: row.consecutive,
    severity: row.severity,
    enabled: Boolean(row.enabled),
    builtin: Boolean(row.builtin),
    created_at: isoOrNull(row.createdAt),
    updated_at: isoOrNull(row.updatedAt),
  }
}

function monitoring(db: OpsDatabase, workspaceId: string): MonitoringResult {
  const enabled = opsMonitoringEnabled(db)

  const serverIds = db
    .select()
    .from(projectResources)
    .where(
      and(
        eq(projectResources.workspaceId, workspaceId),
        eq(projectResources.resourceType, 'server'),
        eq(projectResources.enabled, true),
      ),
    )
    .all()
    .map((row) => row.resourceId)
    .sort()

  const allRules = db.select().from(alertRules).all() as AlertRuleRow[]
  allRules.sort(
    (a, b) =>
      String(a.createdAt).localeCompare(String(b.createdAt)) ||
      a.id.localeCompare(b.id),
  )
  const ruleNames = new Map(allRules.map((rule) => [rule.id, rule.name]))
  const rules = allRules.filter(
    (rule) => rule.enabled && (rule.workspaceId == null || rule.workspaceId === workspaceId),
  )

  const servers: MonitoringServerView[] = serverIds.map((serverId) => {
    const samples = db
      .select()
      .from(metricSamples)
      .where(
        and(
          eq(metricSamples.workspaceId, workspaceId),
          eq(metricSamples.serverId, serverId),
        ),
      )
      .orderBy(desc(metricSamples.observedAt))
      .limit(300)
      .all() as MetricSampleRow[]
    const latest = new Map<string, MetricSampleRow>()
    for (const sample of samples) {
      const key = JSON.stringify([sample.metric, dimensionsOf(sample.dimensions)])
      if (!latest.has(key)) latest.set(key, sample)
    }
    const alerts = db
      .select()
      .from(alertInstances)
      .where(
        and(
          eq(alertInstances.workspaceId, workspaceId),
          eq(alertInstances.serverId, serverId),
        ),
      )
      .orderBy(desc(alertInstances.lastFiredAt), desc(alertInstances.createdAt))
      .limit(100)
      .all() as AlertRow[]
    return {
      server_id: serverId,
      last_sample_at: isoOrNull(samples[0]?.observedAt),
      metrics: [...latest.values()].map((sample) => ({
        metric: sample.metric,
        dimensions: dimensionsOf(sample.dimensions),
        value: sample.value,
        unit: sample.unit ?? '',
        observed_at: isoOrNull(sample.observedAt),
      })),
      alerts: alerts.map((row) =>
        monitoringAlertView(row, ruleNames.get(row.ruleId) ?? null),
      ),
    }
  })

  const active = db
    .select()
    .from(alertInstances)
    .where(
      and(
        eq(alertInstances.workspaceId, workspaceId),
        inArray(alertInstances.conditionState, ['firing', 'unknown']),
        notInArray(alertInstances.workflowState, ['resolved', 'suppressed']),
      ),
    )
    .orderBy(desc(alertInstances.lastFiredAt), desc(alertInstances.createdAt))
    .limit(100)
    .all() as AlertRow[]

  return {
    enabled,
    rules: rules.map(monitoringRuleView),
    servers,
    alerts: active.map((row) =>
      monitoringAlertView(row, ruleNames.get(row.ruleId) ?? null),
    ),
  }
}

function reports(
  db: OpsDatabase,
  workspaceId: string,
  options: ReportsOptions = {},
): ReportsResult {
  const period = options.period ?? 'daily'
  const days = REPORT_PERIOD_DAYS[period]
  const endDate = options.now ?? new Date()
  const endValue = endDate.getTime()
  const startValue = endValue - days * 24 * 60 * 60 * 1000
  const start = new Date(startValue).toISOString()
  const end = endDate.toISOString()
  const interval = DEFAULT_SAMPLE_INTERVAL_SECONDS
  const expectedPerServer = Math.max(
    1,
    Math.trunc((endValue - startValue) / 1000 / interval),
  )

  const resources = db
    .select()
    .from(projectResources)
    .where(and(eq(projectResources.workspaceId, workspaceId), eq(projectResources.enabled, true)))
    .all() as ProjectResourceRow[]
  const serverIds = [
    ...new Set(
      resources
        .filter((resource) => resource.resourceType === 'server')
        .map((resource) => resource.resourceId),
    ),
  ].sort()

  const samples = listMetrics(db, workspaceId, { limit: 2000 }).filter((sample) => {
    const observed = parseTime(sample.observedAt)
    return Number.isFinite(observed) && observed >= startValue && observed <= endValue
  })
  const byServer = new Map<string, MetricSampleRow[]>()
  for (const sample of samples) {
    const rows = byServer.get(sample.serverId) ?? []
    rows.push(sample)
    byServer.set(sample.serverId, rows)
  }

  const round = (value: number, digits = 4) =>
    Math.round(value * 10 ** digits) / 10 ** digits
  const average = (values: number[]): number | null =>
    values.length === 0 ? null : round(values.reduce((sum, item) => sum + item, 0) / values.length)
  const maximum = (values: number[]): number | null =>
    values.length === 0 ? null : round(Math.max(...values))
  const metricValues = (rows: MetricSampleRow[], metric: string) =>
    rows.filter((row) => row.metric === metric).map((row) => Number(row.value))

  const serverRows: ReportServerStats[] = serverIds.map((serverId) => {
    const rows = byServer.get(serverId) ?? []
    const diskLatest = new Map<string, { observed: number; value: number }>()
    for (const row of rows) {
      if (row.metric !== 'disk.percent') continue
      const dimensions = dimensionsOf(row.dimensions)
      const mount = String(dimensions.mount ?? dimensions.mountpoint ?? '?')
      const observed = parseTime(row.observedAt)
      const current = diskLatest.get(mount)
      if (!current || observed > current.observed) {
        diskLatest.set(mount, { observed, value: Number(row.value) })
      }
    }
    const diskMounts = [...diskLatest.entries()]
      .map(([mount, item]) => ({ mount, value: round(item.value, 2) }))
      .sort((left, right) => left.mount.localeCompare(right.mount))
    const lastSample = rows.reduce(
      (latest, row) => Math.max(latest, parseTime(row.observedAt)),
      0,
    )
    const coverage = rows.length === 0 ? 0 : Math.min(1, rows.length / expectedPerServer)
    return {
      server_id: serverId,
      sample_count: rows.length,
      expected_samples: expectedPerServer,
      coverage_ratio: round(coverage),
      availability: rows.length === 0 ? 'unknown' : 'estimated',
      last_sample_at: lastSample > 0 ? toIso(new Date(lastSample).toISOString()) : null,
      cpu_avg: average(metricValues(rows, 'cpu.percent')),
      memory_avg: average(metricValues(rows, 'memory.percent')),
      load_avg: average(metricValues(rows, 'load.1')),
      disk_max: maximum(metricValues(rows, 'disk.percent')),
      disk_mounts: diskMounts,
      failed_services_max: maximum(metricValues(rows, 'services.failed_count')),
    }
  })

  const covered = serverRows.filter((row) => row.sample_count > 0)
  const coverage = {
    servers: serverRows.length,
    servers_with_samples: covered.length,
    servers_missing: serverRows
      .filter((row) => row.sample_count === 0)
      .map((row) => row.server_id),
    sample_count: samples.length,
    expected_samples_per_server: expectedPerServer,
    coverage_ratio:
      covered.length === 0
        ? 0
        : round(
            covered.reduce((sum, row) => sum + row.coverage_ratio, 0) / covered.length,
          ),
    sample_interval_seconds: interval,
  }

  const alertRows = db
    .select()
    .from(alertInstances)
    .where(eq(alertInstances.workspaceId, workspaceId))
    .all() as AlertRow[]
  let alertOpened = 0
  let alertRecovered = 0
  let alertActiveNow = 0
  const mttrValues: number[] = []
  const alertBySeverity: Record<string, number> = {}
  for (const row of alertRows) {
    const first = parseTime(row.firstFiredAt)
    const recovered = parseTime(row.recoveredAt)
    if (Number.isFinite(first) && first >= startValue) {
      alertOpened += 1
      alertBySeverity[row.severity] = (alertBySeverity[row.severity] ?? 0) + 1
    }
    if (Number.isFinite(recovered) && recovered >= startValue) {
      alertRecovered += 1
      if (Number.isFinite(first) && recovered > first) {
        mttrValues.push((recovered - first) / 1000)
      }
    }
    if (
      ['firing', 'unknown'].includes(row.conditionState) &&
      !['resolved', 'suppressed'].includes(row.workflowState)
    ) {
      alertActiveNow += 1
    }
  }
  const alerts = {
    opened: alertOpened,
    recovered: alertRecovered,
    active_now: alertActiveNow,
    mttr_seconds: average(mttrValues),
    mttr_samples: mttrValues.length,
    by_severity: Object.fromEntries(
      Object.entries(alertBySeverity).sort(([left], [right]) => left.localeCompare(right)),
    ),
  }

  const findingRows = db
    .select()
    .from(findingInstances)
    .where(eq(findingInstances.workspaceId, workspaceId))
    .all() as FindingRow[]
  let findingOpened = 0
  let findingResolved = 0
  let findingActiveNow = 0
  const findingBySeverity: Record<string, number> = {}
  const findingByCategory: Record<string, number> = {}
  for (const row of findingRows) {
    const first = parseTime(row.firstSeenAt)
    const resolved = parseTime(row.resolvedAt)
    if (Number.isFinite(first) && first >= startValue) {
      findingOpened += 1
      findingBySeverity[row.severity] = (findingBySeverity[row.severity] ?? 0) + 1
      findingByCategory[row.category] = (findingByCategory[row.category] ?? 0) + 1
    }
    if (Number.isFinite(resolved) && resolved >= startValue) findingResolved += 1
    if (['open', 'acknowledged', 'investigating'].includes(row.status)) findingActiveNow += 1
  }
  const findings = {
    opened: findingOpened,
    resolved: findingResolved,
    active_now: findingActiveNow,
    by_severity: Object.fromEntries(
      Object.entries(findingBySeverity).sort(([left], [right]) => left.localeCompare(right)),
    ),
    by_category: Object.fromEntries(
      Object.entries(findingByCategory).sort(([left], [right]) => left.localeCompare(right)),
    ),
  }

  const backupRows = db
    .select()
    .from(fileBackups)
    .where(eq(fileBackups.workspaceId, workspaceId))
    .all()
  const periodBackups = backupRows.filter((row) => {
    const created = parseTime(row.createdAt)
    return Number.isFinite(created) && created >= startValue && created < endValue
  })
  const backups = {
    created: periodBackups.length,
    verified: periodBackups.filter((row) => row.status === 'verified').length,
    failed: periodBackups.filter((row) => row.status !== 'verified').length,
    pinned: periodBackups.filter((row) => Boolean(row.pinned)).length,
    total_bytes: periodBackups.reduce((sum, row) => sum + Number(row.sizeBytes ?? 0), 0),
  }

  const jobRows = db
    .select()
    .from(opsJobs)
    .where(eq(opsJobs.workspaceId, workspaceId))
    .all()
  const periodJobs = jobRows.filter((row) => {
    const created = parseTime(row.createdAt)
    return Number.isFinite(created) && created >= startValue
  })
  const jobsByType: Record<string, number> = {}
  for (const row of periodJobs) {
    jobsByType[row.jobType] = (jobsByType[row.jobType] ?? 0) + 1
  }
  const jobs = {
    total: periodJobs.length,
    succeeded: periodJobs.filter((row) => row.status === 'succeeded').length,
    partial: periodJobs.filter((row) => row.status === 'partial').length,
    failed: periodJobs.filter((row) => row.status === 'failed').length,
    running: periodJobs.filter((row) => ['queued', 'running'].includes(row.status)).length,
    by_type: Object.fromEntries(
      Object.entries(jobsByType).sort(([left], [right]) => left.localeCompare(right)),
    ),
  }

  return {
    workspace_id: workspaceId,
    period,
    title: { daily: '运维日报', weekly: '运维周报', monthly: '运维月报' }[period],
    start,
    end,
    timezone: options.timezone ?? 'UTC',
    generated_at: end,
    formula_version: 'reports-v1',
    coverage,
    servers: serverRows,
    alerts,
    findings,
    backups,
    jobs,
    notes: [
      '可用率是按样本覆盖率给出的估计，缺采不视为在线。',
      'MTTR 只统计有明确恢复时间的告警；人工关闭不算恢复。',
      '所有聚合为确定性计算，不使用模型生成正文。',
    ],
  }
}

function listWikiPages(
  db: OpsDatabase,
  workspaceId: string,
  filters: { scopeType?: string; scopeId?: string } = {},
): WikiPageSummary[] {
  const pages = listPages(db, { workspaceId, includeArchived: false }).filter(
    (page) =>
      (filters.scopeType === undefined || page.scopeType === filters.scopeType) &&
      (filters.scopeId === undefined || page.scopeId === filters.scopeId),
  )
  return pages.map((page) => ({
    id: page.id,
    workspace_id: page.workspaceId,
    scope_type: page.scopeType,
    scope_id: page.scopeId,
    category: page.category,
    title: page.title,
    current_version: page.currentVersion,
    freshness_at: isoOrNull(page.freshnessAt),
    updated_at: isoOrNull(page.updatedAt) ?? page.updatedAt,
  }))
}

function listProjectResources(
  db: OpsDatabase,
  workspaceId: string,
  options: { enabledOnly?: boolean } = {},
): ProjectResourceRow[] {
  const conditions: SQL[] = [eq(projectResources.workspaceId, workspaceId)]
  if (options.enabledOnly) conditions.push(eq(projectResources.enabled, true))
  return db
    .select()
    .from(projectResources)
    .where(and(...conditions))
    .orderBy(desc(projectResources.createdAt))
    .all() as ProjectResourceRow[]
}

function createProjectResource(
  db: OpsDatabase,
  workspaceId: string,
  input: CreateProjectResourceInput,
): ProjectResourceRow {
  requireWorkspace(db, workspaceId)
  const resourceId = requireText(input.resourceId ?? input.serverId, '服务器 ID 不能为空')
  const resourceType = input.resourceType?.trim() || 'server'
  const now = sqliteNow()
  const existing = db
    .select()
    .from(projectResources)
    .where(
      and(
        eq(projectResources.workspaceId, workspaceId),
        eq(projectResources.resourceType, resourceType),
        eq(projectResources.resourceId, resourceId),
      ),
    )
    .get() as ProjectResourceRow | undefined

  if (existing) {
    db.update(projectResources)
      .set({
        environment: input.environment ?? null,
        role: input.role ?? null,
        enabled: input.enabled ?? true,
        updatedAt: now,
      })
      .where(eq(projectResources.id, existing.id))
      .run()
    return db
      .select()
      .from(projectResources)
      .where(eq(projectResources.id, existing.id))
      .get() as ProjectResourceRow
  }

  const id = randomUUID()
  db.insert(projectResources)
    .values({
      id,
      workspaceId,
      resourceType,
      resourceId,
      environment: input.environment ?? null,
      role: input.role ?? null,
      enabled: input.enabled ?? true,
      createdAt: now,
      updatedAt: now,
    })
    .run()
  return db
    .select()
    .from(projectResources)
    .where(eq(projectResources.id, id))
    .get() as ProjectResourceRow
}

function deleteProjectResource(
  db: OpsDatabase,
  workspaceId: string,
  resourceId: string,
): { removed: boolean; resourceId: string } {
  const id = requireText(resourceId, '服务器 ID 不能为空')
  const result = db
    .delete(projectResources)
    .where(and(eq(projectResources.workspaceId, workspaceId), eq(projectResources.resourceId, id)))
    .run()
  return { removed: result.changes > 0, resourceId: id }
}

/** 对齐 Python list_project_resources：前端按 snake_case 读取。 */
export function projectResourceView(row: ProjectResourceRow): Record<string, unknown> {
  return {
    id: row.id,
    workspace_id: row.workspaceId,
    resource_type: row.resourceType,
    resource_id: row.resourceId,
    environment: row.environment,
    role: row.role,
    enabled: row.enabled,
    created_at: row.createdAt,
  }
}

export function createOpsProjectsService(db: OpsDatabase): OpsProjectsService {
  return {
    list() {
      return listWorkspaces(db)
    },
    capacity(workspaceId, options) {
      return capacity(db, workspaceId, options)
    },
    checkCoverage(workspaceId) {
      return checkCoverage(db, workspaceId)
    },
    findings(workspaceId, filters) {
      return listFindings(db, workspaceId, filters)
    },
    metrics(workspaceId, filters) {
      return listMetrics(db, workspaceId, filters)
    },
    monitoring(workspaceId) {
      return monitoring(db, workspaceId)
    },
    reports(workspaceId, options) {
      return reports(db, workspaceId, options)
    },
    wikiPages(workspaceId, filters) {
      return listWikiPages(db, workspaceId, filters)
    },
    resources: {
      list(workspaceId, options) {
        return listProjectResources(db, workspaceId, options)
      },
      create(workspaceId, input) {
        return createProjectResource(db, workspaceId, input)
      },
      delete(workspaceId, resourceId) {
        return deleteProjectResource(db, workspaceId, resourceId)
      },
    },
    scan() {
      return { ok: false, reason: '扫描执行器未接入' }
    },
    wikiRefresh() {
      return { ok: false, reason: 'AI Wiki 刷新未接入' }
    },
  }
}
