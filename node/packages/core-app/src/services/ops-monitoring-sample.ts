import { createHash, randomUUID } from 'node:crypto'

import {
  alertInstances,
  createAlertRule,
  getAppSettings,
  listAlertRules,
  listSamples,
  listWorkspaces,
  projectResources,
  recordSample,
  sqliteNow,
  type AlertRuleRow,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { RpcError } from '@ops-agent/rpc'
import { and, eq } from 'drizzle-orm'

import { triggerAutoRemediationForAlert } from './ops-remediation-runner'
import type { RemoteToolExecutor } from './remote-executor'

/**
 * 轻量监控采样：SSH 读取系统指标 → 落样本 → 连续阈值告警评估。
 * 口径对齐 backend/src/ops_agent/ops/monitoring.py；通知外发与 Wiki 刷新仍由其他链路负责。
 */

export const CPU_METRIC = 'cpu.percent'
export const MEMORY_METRIC = 'memory.percent'
export const LOAD_METRIC = 'load.1'
export const DISK_METRIC = 'disk.percent'
export const FAILED_SERVICES_METRIC = 'services.failed_count'
export const SAMPLE_FAILED_METRIC = 'sample.failed'

export const MONITOR_COMMAND =
  "printf '__OPS_CPU__\\n'; vmstat 1 2 2>/dev/null | tail -n 1; " +
  "printf '__OPS_MEM__\\n'; head -n 5 /proc/meminfo 2>/dev/null; " +
  "printf '__OPS_LOAD__\\n'; cat /proc/loadavg 2>/dev/null; " +
  "printf '__OPS_DF__\\n'; df -PkTk 2>/dev/null | tail -n +2; " +
  "printf '__OPS_FAILED__\\n'; " +
  'if command -v systemctl >/dev/null 2>&1; then ' +
  'systemctl --failed --no-pager --no-legend 2>/dev/null | wc -l; ' +
  'else echo -1; fi'

const DISK_SKIP_TYPES = new Set([
  'tmpfs',
  'devtmpfs',
  'squashfs',
  'overlay',
  'aufs',
  'nsfs',
  'shm',
  'efivarfs',
])
const DISK_SKIP_MOUNT_PREFIXES = [
  '/var/lib/docker/',
  '/var/lib/containerd/',
  '/var/lib/containers/',
  '/var/lib/kubelet/',
  '/run/docker/',
  '/run/containerd/',
  '/snap/',
  '/sys/',
]

export interface ParsedMetric {
  metric: string
  value: number
  unit: string
  dimensions: Record<string, unknown>
  observed_at: string
  source: string
}

export interface AlertTransition {
  alert: typeof alertInstances.$inferSelect
  event: 'firing' | 'recovered'
}

export function isNoiseDiskMount(mount: string, filesystem = ''): boolean {
  if (DISK_SKIP_TYPES.has(filesystem.trim().toLowerCase())) return true
  return DISK_SKIP_MOUNT_PREFIXES.some((prefix) => mount.trim().startsWith(prefix))
}

function clamp(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 100) / 100))
}

function sections(raw: string): Record<string, string> {
  const result: Record<string, string> = {}
  let current: string | null = null
  let buffer: string[] = []
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('__OPS_') && line.endsWith('__')) {
      if (current) result[current] = buffer.join('\n').trim()
      current = line
      buffer = []
    } else if (current) {
      buffer.push(line)
    }
  }
  if (current) result[current] = buffer.join('\n').trim()
  return result
}

export function parseMonitorMetrics(raw: string, observedAt: string): ParsedMetric[] {
  const parts = sections(raw)
  const metrics: Array<Omit<ParsedMetric, 'observed_at' | 'source'>> = []

  const cpu = (parts.__OPS_CPU__ ?? '').split(/\s+/).filter(Boolean)
  if (cpu.length >= 15) {
    const idle = Number(cpu[14])
    if (Number.isFinite(idle)) {
      metrics.push({
        metric: CPU_METRIC,
        value: clamp(100 - idle),
        unit: 'percent',
        dimensions: {},
      })
    }
  }

  const mem = new Map<string, number>()
  for (const line of (parts.__OPS_MEM__ ?? '').split(/\r?\n/)) {
    const [key, value] = line.split(':')
    const first = value?.trim().split(/\s+/)[0]
    if (key && first && /^\d+$/.test(first)) mem.set(key.trim(), Number(first))
  }
  const total = mem.get('MemTotal')
  const available = mem.get('MemAvailable')
  if (total && available !== undefined) {
    metrics.push({
      metric: MEMORY_METRIC,
      value: clamp(((total - available) / total) * 100),
      unit: 'percent',
      dimensions: {},
    })
  }

  const load = (parts.__OPS_LOAD__ ?? '').split(/\s+/)[0]
  if (load && Number.isFinite(Number(load))) {
    metrics.push({
      metric: LOAD_METRIC,
      value: Math.round(Number(load) * 100) / 100,
      unit: 'load',
      dimensions: {},
    })
  }

  const disks = new Map<string, Omit<ParsedMetric, 'observed_at' | 'source'>>()
  for (const line of (parts.__OPS_DF__ ?? '').split(/\r?\n/)) {
    const fields = line.split(/\s+/)
    if (fields.length < 7 || !fields[5]?.endsWith('%')) continue
    const filesystem = fields[0] as string
    const fstype = fields[1] as string
    const mount = fields.slice(6).join(' ')
    if (isNoiseDiskMount(mount, fstype)) continue
    const percent = Number(fields[5].replace('%', ''))
    if (!Number.isFinite(percent)) continue
    const key = filesystem || `mount:${mount}`
    const existing = disks.get(key)
    const existingMount = String(existing?.dimensions.mount ?? '')
    if (!existing || mount.length < existingMount.length) {
      disks.set(key, {
        metric: DISK_METRIC,
        value: clamp(percent),
        unit: 'percent',
        dimensions: { mount, filesystem },
      })
    }
  }
  metrics.push(...disks.values())

  const failed = (parts.__OPS_FAILED__ ?? '').trim().split(/\r?\n/).filter(Boolean)
  if (failed.length > 0) {
    const count = Number(failed[failed.length - 1])
    if (Number.isFinite(count) && count >= 0) {
      metrics.push({
        metric: FAILED_SERVICES_METRIC,
        value: count,
        unit: 'count',
        dimensions: {},
      })
    }
  }

  return metrics.map((item) => ({ ...item, observed_at: observedAt, source: 'ssh' }))
}

const DEFAULT_ALERT_RULES = [
  {
    name: 'CPU 使用率过高',
    metric: CPU_METRIC,
    comparator: '>',
    threshold: 90,
    recoveryThreshold: 85,
    consecutive: 3,
    severity: 'warning',
  },
  {
    name: '内存使用率过高',
    metric: MEMORY_METRIC,
    comparator: '>',
    threshold: 85,
    recoveryThreshold: 80,
    consecutive: 3,
    severity: 'warning',
  },
  {
    name: '磁盘使用率过高',
    metric: DISK_METRIC,
    comparator: '>',
    threshold: 85,
    recoveryThreshold: 80,
    consecutive: 2,
    severity: 'warning',
  },
  {
    name: '主机连续采样失败',
    metric: SAMPLE_FAILED_METRIC,
    comparator: '>',
    threshold: 0.5,
    recoveryThreshold: 0.5,
    consecutive: 3,
    severity: 'critical',
  },
]

export function ensureDefaultAlertRules(db: OpsDatabase): void {
  if (listAlertRules(db).length > 0) return
  for (const rule of DEFAULT_ALERT_RULES) {
    createAlertRule(db, { ...rule, builtin: true, enabled: true, workspaceId: null })
  }
}

function dimensionsKey(dimensions: Record<string, unknown> | null | undefined): string {
  const sorted = Object.fromEntries(
    Object.entries(dimensions ?? {}).sort(([a], [b]) => a.localeCompare(b)),
  )
  return JSON.stringify(sorted)
}

function fingerprint(
  workspaceId: string,
  serverId: string,
  ruleId: string,
  dimensions: Record<string, unknown>,
): string {
  return createHash('sha256')
    .update(`${workspaceId}|${serverId}|${ruleId}|${dimensionsKey(dimensions)}`)
    .digest('hex')
}

function globMatch(pattern: string, value: string): boolean {
  let source = '^'
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index] as string
    if (char === '*') source += '.*'
    else if (char === '?') source += '.'
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`${source}$`).test(value)
}

function specificity(rule: AlertRuleRow): number {
  if (rule.pathGlob) return 3
  if (rule.serverId) return 2
  if (rule.workspaceId) return 1
  return 0
}

function breached(value: number, rule: AlertRuleRow): boolean {
  return rule.comparator === '>=' ? value >= rule.threshold : value > rule.threshold
}

function recovered(value: number, rule: AlertRuleRow): boolean {
  if (rule.recoveryThreshold === null) return false
  return rule.comparator === '>=' ? value < rule.recoveryThreshold : value <= rule.recoveryThreshold
}

function alertByFingerprint(db: OpsDatabase, workspaceId: string, print: string) {
  return db
    .select()
    .from(alertInstances)
    .where(and(eq(alertInstances.workspaceId, workspaceId), eq(alertInstances.fingerprint, print)))
    .get()
}

export function evaluateAlerts(
  db: OpsDatabase,
  input: { workspaceId: string; serverId: string; rules?: AlertRuleRow[]; now?: Date },
): AlertTransition[] {
  ensureDefaultAlertRules(db)
  const rules = (input.rules ?? listAlertRules(db)).filter(
    (rule) =>
      rule.enabled &&
      (!rule.workspaceId || rule.workspaceId === input.workspaceId) &&
      (!rule.serverId || rule.serverId === input.serverId),
  )
  const byMetric = new Map<string, AlertRuleRow[]>()
  for (const rule of rules) {
    const bucket = byMetric.get(rule.metric)
    if (bucket) bucket.push(rule)
    else byMetric.set(rule.metric, [rule])
  }
  const effective: AlertRuleRow[] = []
  for (const bucket of byMetric.values()) {
    const top = Math.max(...bucket.map(specificity))
    effective.push(...bucket.filter((rule) => specificity(rule) === top))
  }

  const current = input.now ?? new Date()
  const currentSql = sqliteNow()
  const transitions: AlertTransition[] = []

  for (const rule of effective) {
    const consecutive = Math.max(1, rule.consecutive)
    const samples = listSamples(db, {
      workspaceId: input.workspaceId,
      serverId: input.serverId,
      metric: rule.metric,
      limit: Math.max(50, consecutive * 10),
    })
    if (samples.length === 0) continue

    const groups = new Map<string, typeof samples>()
    for (const sample of samples) {
      const key = dimensionsKey(sample.dimensions as Record<string, unknown>)
      const bucket = groups.get(key)
      if (bucket) bucket.push(sample)
      else groups.set(key, [sample])
    }

    for (const series of groups.values()) {
      const window = series.slice(0, consecutive)
      if (window.length < consecutive) continue
      const dimensions = (series[0]?.dimensions ?? {}) as Record<string, unknown>
      if (rule.pathGlob) {
        const mount = String(dimensions.mount ?? dimensions.mountpoint ?? '')
        if (!globMatch(rule.pathGlob, mount)) continue
      }
      const print = fingerprint(input.workspaceId, input.serverId, rule.id, dimensions)
      let instance = alertByFingerprint(db, input.workspaceId, print)
      const firing = window.every((sample) => breached(Number(sample.value), rule))
      const recoveredNow = window.every((sample) => recovered(Number(sample.value), rule))
      const latestValue = Number(series[0]?.value ?? 0)
      const observedAt = series[0]?.observedAt ?? currentSql

      if (firing) {
        if (!instance) {
          const id = randomUUID()
          db.insert(alertInstances)
            .values({
              id,
              workspaceId: input.workspaceId,
              serverId: input.serverId,
              ruleId: rule.id,
              fingerprint: print,
              metric: rule.metric,
              dimensions,
              severity: rule.severity,
              conditionState: 'firing',
              workflowState: 'open',
              value: latestValue,
              threshold: rule.threshold,
              firstFiredAt: currentSql,
              lastFiredAt: currentSql,
              lastValueAt: observedAt,
              notificationCount: 0,
              escalationLevel: 0,
            })
            .run()
          instance = alertByFingerprint(db, input.workspaceId, print) as typeof instance
          transitions.push({ alert: instance as NonNullable<typeof instance>, event: 'firing' })
        } else if (instance.conditionState !== 'firing') {
          db.update(alertInstances)
            .set({
              conditionState: 'firing',
              workflowState: 'open',
              value: latestValue,
              threshold: rule.threshold,
              firstFiredAt: currentSql,
              lastFiredAt: currentSql,
              lastValueAt: observedAt,
              recoveredAt: null,
              updatedAt: currentSql,
            })
            .where(eq(alertInstances.id, instance.id))
            .run()
          instance = alertByFingerprint(db, input.workspaceId, print)
          transitions.push({ alert: instance as NonNullable<typeof instance>, event: 'firing' })
        } else {
          db.update(alertInstances)
            .set({
              value: latestValue,
              lastFiredAt: currentSql,
              lastValueAt: observedAt,
              updatedAt: currentSql,
            })
            .where(eq(alertInstances.id, instance.id))
            .run()
        }
      } else if (recoveredNow && instance?.conditionState === 'firing') {
        db.update(alertInstances)
          .set({
            conditionState: 'recovered',
            value: latestValue,
            lastValueAt: observedAt,
            recoveredAt: currentSql,
            updatedAt: currentSql,
          })
          .where(eq(alertInstances.id, instance.id))
          .run()
        instance = alertByFingerprint(db, input.workspaceId, print)
        transitions.push({ alert: instance as NonNullable<typeof instance>, event: 'recovered' })
      } else if (instance?.conditionState === 'firing') {
        db.update(alertInstances)
          .set({ value: latestValue, lastValueAt: observedAt, updatedAt: currentSql })
          .where(eq(alertInstances.id, instance.id))
          .run()
      }
    }
  }
  return transitions
}

export interface SampleProjectResult {
  workspace_id: string
  servers: string[]
  sample_count: number
  transitions: number
  notifications: number
  errors: Array<{ server_id: string; error: string }>
}

export interface SampleAllProjectsResult {
  projects: number
  servers: number
  sample_count: number
  transitions: number
  notifications: number
  errors: Array<{ server_id: string; error: string }>
}

export const DEFAULT_MONITORING_INTERVAL_SECONDS = 60

export function monitoringEnvEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.OPS_AGENT_MONITORING_ENABLED ?? '').trim().toLowerCase()
  return ['1', 'true', 'yes', 'on'].includes(raw)
}

/** 运行时开关优先，环境变量保留为部署侧强制开启。 */
export function opsMonitoringEnabled(
  db: OpsDatabase,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return Boolean(getAppSettings(db).opsMonitoringEnabled) || monitoringEnvEnabled(env)
}

export function monitoringIntervalSeconds(env: NodeJS.ProcessEnv = process.env): number {
  return Math.max(
    10,
    Number(env.OPS_AGENT_MONITORING_INTERVAL_SECONDS ?? DEFAULT_MONITORING_INTERVAL_SECONDS) ||
      DEFAULT_MONITORING_INTERVAL_SECONDS,
  )
}

export interface MonitoringNotifier {
  notify(
    event: 'alert',
    options: {
      title: string
      content: string
      workspaceId?: string | null
      serverId?: string | null
      severity?: string | null
      metric?: string | null
    },
  ): Promise<Array<{ ok: boolean }>>
}

export async function sampleProject(
  db: OpsDatabase,
  executor: RemoteToolExecutor,
  input: {
    workspaceId: string
    now?: Date
    timeoutSeconds?: number
    notifications?: MonitoringNotifier
    cooldownMinutes?: number
  },
): Promise<SampleProjectResult> {
  ensureDefaultAlertRules(db)
  const rules = listAlertRules(db).filter((rule) => rule.enabled)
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

  const now = input.now ?? new Date()
  const observedAt = now
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
  const timeoutMs = Math.max(1, Math.trunc(input.timeoutSeconds ?? 10)) * 1000
  const result: SampleProjectResult = {
    workspace_id: input.workspaceId,
    servers: [],
    sample_count: 0,
    transitions: 0,
    notifications: 0,
    errors: [],
  }

  for (const serverId of servers) {
    let metrics: ParsedMetric[] = []
    let sampleError: string | null = null
    try {
      const raw = await executor.exec(serverId, MONITOR_COMMAND, timeoutMs)
      if (raw.code !== 0) {
        sampleError = (raw.stderr.trim() || `SSH 退出码 ${raw.code}`).slice(0, 500)
      } else {
        metrics = parseMonitorMetrics(raw.stdout ?? '', observedAt)
        if (metrics.length === 0) sampleError = '没有解析到指标'
      }
    } catch (error) {
      sampleError = (error instanceof Error ? error.message : String(error)).slice(0, 500)
    }

    const rows = sampleError
      ? [
          {
            metric: SAMPLE_FAILED_METRIC,
            value: 1,
            unit: 'count',
            dimensions: {},
            observed_at: observedAt,
            source: 'ssh',
          },
        ]
      : metrics
    try {
      for (const row of rows) {
        recordSample(db, {
          workspaceId: input.workspaceId,
          serverId,
          metric: row.metric,
          value: row.value,
          unit: row.unit,
          dimensions: row.dimensions,
          observedAt: row.observed_at,
          source: row.source,
        })
      }
    } catch (error) {
      result.errors.push({
        server_id: serverId,
        error: `存储指标失败：${error instanceof Error ? error.message : String(error)}`,
      })
      continue
    }
    result.sample_count += rows.length
    result.servers.push(serverId)
    if (sampleError) result.errors.push({ server_id: serverId, error: sampleError })
    try {
      const transitions = evaluateAlerts(db, {
        workspaceId: input.workspaceId,
        serverId,
        rules,
        now,
      })
      result.transitions += transitions.length
      for (const transition of transitions) {
        if (transition.event === 'firing') {
          try {
            await triggerAutoRemediationForAlert(db, executor, transition.alert, {
              now,
              ...(input.notifications ? { notifications: input.notifications } : {}),
            })
          } catch {
            // 自动修复失败不阻断监控采样与告警通知。
          }
        }
        if (!input.notifications) continue
        const alert = transition.alert
        if (transition.event === 'firing' && alert.lastNotifiedAt) {
          const last = Date.parse(
            alert.lastNotifiedAt.includes('T')
              ? alert.lastNotifiedAt
              : `${alert.lastNotifiedAt.replace(' ', 'T')}Z`,
          )
          if (Number.isFinite(last)) {
            const cooldown = Math.max(0, input.cooldownMinutes ?? 30) * 60_000
            if (now.getTime() - last < cooldown) continue
          }
        }
        const state = transition.event === 'firing' ? '触发' : '恢复'
        const title = `[YOUJI] 告警${state} · ${alert.serverId}`
        const content =
          `项目：${input.workspaceId}\n` +
          `服务器：${alert.serverId}\n` +
          `指标：${alert.metric} ${JSON.stringify(alert.dimensions ?? {})}\n` +
          `当前值：${alert.value}（阈值 ${alert.threshold}）\n` +
          `状态：${alert.conditionState}\n` +
          `时间：${now.toISOString()}\n`
        try {
          const sent = await input.notifications.notify('alert', {
            title,
            content,
            workspaceId: input.workspaceId,
            serverId: alert.serverId,
            severity: alert.severity,
            metric: alert.metric,
          })
          if (sent.some((item) => item.ok)) {
            result.notifications += 1
            db.update(alertInstances)
              .set({
                lastNotifiedAt: observedAt,
                notificationCount: Number(alert.notificationCount ?? 0) + 1,
              })
              .where(eq(alertInstances.id, alert.id))
              .run()
          }
        } catch {
          // 通知失败不影响采样结果。
        }
      }
    } catch (error) {
      result.errors.push({
        server_id: serverId,
        error: `告警评估失败：${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }
  return result
}

/** 后台采样按启用中的项目逐个执行；空项目直接跳过，不写样本。 */
export async function sampleAllProjects(
  db: OpsDatabase,
  executor: RemoteToolExecutor,
  input: {
    now?: Date
    timeoutSeconds?: number
    notifications?: MonitoringNotifier
    cooldownMinutes?: number
  } = {},
): Promise<SampleAllProjectsResult> {
  const workspaces = listWorkspaces(db).filter((workspace) => workspace.enabled)
  const result: SampleAllProjectsResult = {
    projects: 0,
    servers: 0,
    sample_count: 0,
    transitions: 0,
    notifications: 0,
    errors: [],
  }
  for (const workspace of workspaces) {
    const sampled = await sampleProject(db, executor, {
      ...input,
      workspaceId: workspace.id,
    })
    result.projects += 1
    result.servers += sampled.servers.length
    result.sample_count += sampled.sample_count
    result.transitions += sampled.transitions
    result.notifications += sampled.notifications
    result.errors.push(...sampled.errors)
  }
  return result
}

export function requireWorkspaceId(payload: Record<string, unknown> | undefined): string {
  const workspaceId = String(payload?.workspace_id ?? '').trim()
  if (!workspaceId) throw new RpcError('invalid_argument', 'workspace_id 不能为空')
  return workspaceId
}
