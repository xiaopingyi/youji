import { createHash } from 'node:crypto'

import {
  alertInstances,
  alertRules,
  getMonitorSource,
  listSamples,
  listServerTargets,
  monitorSources,
  recordSample,
  sqliteNow,
  type AlertRuleRow,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { RpcError } from '@ops-agent/rpc'
import { and, eq } from 'drizzle-orm'

import {
  DEFAULT_PROMETHEUS_QUERIES,
  DEFAULT_ZABBIX_QUERIES,
  prometheusInstant,
  zabbixItemRows,
} from './monitoring-connectivity'

/**
 * 监控源同步（Prometheus）：查询 → 落样本 → 连续阈值判定。
 *
 * 对齐 Python connectors.sync_source / monitoring.evaluate_alerts 的核心语义；
 * 通知与升级链路尚未迁移，返回 notifications: 0 且不伪造发送结果。
 */

interface Sample {
  workspaceId: string
  serverId: string
  metric: string
  value: number
  dimensions: Record<string, unknown>
  unit: string | null
  source: string
}

const UNIT_BY_METRIC: Record<string, string> = {
  'cpu.percent': '%',
  'memory.percent': '%',
  'mem.percent': '%',
  'disk.percent': '%',
  'load.1': '',
  'load.1m': '',
}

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

function normaliseHost(value: string): string {
  let text = String(value ?? '').trim()
  if (text.includes('://')) text = text.split('://')[1] ?? ''
  text = text.split('/')[0] ?? ''
  if (text.includes('@')) text = text.split('@').pop() ?? ''
  if (text.split(':').length === 2) text = text.split(':')[0] ?? ''
  return text.trim().toLowerCase()
}

function resolveServerId(
  db: OpsDatabase,
  instance: string,
  instanceMap: Record<string, unknown>,
): string | null {
  if (instance && instance in instanceMap) return String(instanceMap[instance])
  const host = normaliseHost(instance)
  if (host && host in instanceMap) return String(instanceMap[host])
  if (!host) return null
  for (const server of listServerTargets(db)) {
    if (server.address && normaliseHost(server.address) === host) return server.id
    if (server.alias && normaliseHost(server.alias) === host) return server.id
  }
  return null
}

function isNoiseDisk(dimensions: Record<string, unknown>): boolean {
  const mount = String(dimensions.mount ?? dimensions.mountpoint ?? '')
  const device = String(dimensions.device ?? '')
  if (NOISE_DEVICES.some((type) => device.startsWith(type))) return true
  return ['/sys', '/proc', '/dev', '/run'].some((prefix) => mount.startsWith(prefix))
}

function dimensionsKey(dimensions: Record<string, unknown>): string {
  const keys = Object.keys(dimensions).sort()
  return JSON.stringify(Object.fromEntries(keys.map((key) => [key, dimensions[key]])))
}

function fingerprint(
  workspaceId: string,
  serverId: string,
  ruleId: string,
  dimensions: string,
): string {
  return createHash('sha256')
    .update(`${workspaceId}\u0000${serverId}\u0000${ruleId}\u0000${dimensions}`)
    .digest('hex')
}

function breached(value: number, rule: AlertRuleRow): boolean {
  const threshold = Number(rule.threshold ?? 0)
  return rule.comparator === '<'
    ? value < threshold
    : rule.comparator === '<='
      ? value <= threshold
      : rule.comparator === '>='
        ? value >= threshold
        : value > threshold
}

function recovered(value: number, rule: AlertRuleRow): boolean {
  const threshold = Number(rule.recoveryThreshold ?? rule.threshold ?? 0)
  return rule.comparator === '<'
    ? value > threshold
    : rule.comparator === '<='
      ? value > threshold
      : rule.comparator === '>='
        ? value < threshold
        : value < threshold
}

function specificity(rule: AlertRuleRow): number {
  return (rule.workspaceId ? 1 : 0) + (rule.serverId ? 1 : 0) + (rule.pathGlob ? 1 : 0)
}

function effectiveRules(db: OpsDatabase, workspaceId: string, serverId: string): AlertRuleRow[] {
  const rules = db
    .select()
    .from(alertRules)
    .where(eq(alertRules.enabled, true))
    .all() as AlertRuleRow[]
  const applicable = rules.filter(
    (rule) =>
      (!rule.workspaceId || rule.workspaceId === workspaceId) &&
      (!rule.serverId || rule.serverId === serverId),
  )
  const byMetric = new Map<string, AlertRuleRow[]>()
  for (const rule of applicable) {
    const bucket = byMetric.get(rule.metric) ?? []
    bucket.push(rule)
    byMetric.set(rule.metric, bucket)
  }
  const result: AlertRuleRow[] = []
  for (const group of byMetric.values()) {
    const top = Math.max(...group.map(specificity))
    result.push(...group.filter((rule) => specificity(rule) === top))
  }
  return result
}

function evaluateAlerts(db: OpsDatabase, workspaceId: string, serverId: string): number {
  const now = sqliteNow()
  let transitions = 0
  for (const rule of effectiveRules(db, workspaceId, serverId)) {
    const consecutive = Math.max(1, Number(rule.consecutive ?? 1))
    const samples = listSamples(db, {
      workspaceId,
      serverId,
      metric: rule.metric,
      limit: Math.max(50, consecutive * 10),
    })
    if (samples.length === 0) continue
    const groups = new Map<string, typeof samples>()
    for (const sample of samples) {
      const key = dimensionsKey((sample.dimensions ?? {}) as Record<string, unknown>)
      const series = groups.get(key) ?? []
      series.push(sample)
      groups.set(key, series)
    }
    for (const [key, series] of groups) {
      const window = series.slice(0, consecutive)
      if (window.length < consecutive) continue
      const dimensions = (series[0]?.dimensions ?? {}) as Record<string, unknown>
      if (
        rule.pathGlob &&
        !String(dimensions.mount ?? dimensions.mountpoint ?? '').match(
          new RegExp(`^${String(rule.pathGlob).replace(/\*/g, '.*')}$`),
        )
      ) {
        continue
      }
      const fp = fingerprint(workspaceId, serverId, rule.id, key)
      const existing = db
        .select()
        .from(alertInstances)
        .where(and(eq(alertInstances.workspaceId, workspaceId), eq(alertInstances.fingerprint, fp)))
        .get()
      const firing = window.every((sample) => breached(Number(sample.value), rule))
      const recoveredNow = window.every((sample) => recovered(Number(sample.value), rule))
      const latest = series[0]
      if (!latest) continue
      const latestValue = Number(latest.value)

      if (firing && !existing) {
        db.insert(alertInstances)
          .values({
            id: fingerprint(workspaceId, serverId, rule.id, `${fp}-${now}`),
            workspaceId,
            serverId,
            ruleId: rule.id,
            fingerprint: fp,
            metric: rule.metric,
            dimensions,
            severity: rule.severity,
            conditionState: 'firing',
            workflowState: 'open',
            value: latestValue,
            threshold: Number(rule.threshold ?? 0),
            firstFiredAt: now,
            lastFiredAt: now,
            lastValueAt: latest.observedAt,
            notificationCount: 0,
            escalationLevel: 0,
            updatedAt: now,
          })
          .run()
        transitions += 1
      } else if (firing && existing && existing.conditionState !== 'firing') {
        db.update(alertInstances)
          .set({
            conditionState: 'firing',
            workflowState: 'open',
            value: latestValue,
            threshold: Number(rule.threshold ?? 0),
            firstFiredAt: now,
            lastFiredAt: now,
            lastValueAt: latest.observedAt,
            recoveredAt: null,
            updatedAt: now,
          })
          .where(eq(alertInstances.id, existing.id))
          .run()
        transitions += 1
      } else if (firing && existing) {
        db.update(alertInstances)
          .set({
            value: latestValue,
            lastFiredAt: now,
            lastValueAt: latest.observedAt,
            updatedAt: now,
          })
          .where(eq(alertInstances.id, existing.id))
          .run()
      } else if (recoveredNow && existing && existing.conditionState === 'firing') {
        db.update(alertInstances)
          .set({
            conditionState: 'recovered',
            value: latestValue,
            lastValueAt: latest.observedAt,
            recoveredAt: now,
            updatedAt: now,
          })
          .where(eq(alertInstances.id, existing.id))
          .run()
        transitions += 1
      } else if (existing && existing.conditionState === 'firing') {
        db.update(alertInstances)
          .set({ value: latestValue, lastValueAt: latest.observedAt, updatedAt: now })
          .where(eq(alertInstances.id, existing.id))
          .run()
      }
    }
  }
  return transitions
}

export function createMonitoringSyncService(
  db: OpsDatabase,
  deps: { decrypt(value: string): string },
) {
  return {
    'ops.monitor-sources.sync': {
      async create(payload: Record<string, unknown> | undefined) {
        const sourceId = String(payload?.source_id ?? '').trim()
        if (!sourceId) throw new RpcError('invalid_argument', '缺少 source_id')
        const source = getMonitorSource(db, sourceId)
        if (!source) throw new RpcError('not_found', '数据源不存在')
        const result: {
          source_id: string
          workspace_id: string
          servers: string[]
          sample_count: number
          transitions: number
          notifications: number
          errors: Array<Record<string, unknown>>
        } = {
          source_id: source.id,
          workspace_id: source.workspaceId,
          servers: [],
          sample_count: 0,
          transitions: 0,
          notifications: 0,
          errors: [],
        }
        if (!source.workspaceId) {
          result.errors.push({ error: '数据源未绑定项目' })
          return result
        }
        if (source.kind !== 'prometheus' && source.kind !== 'zabbix') {
          result.errors.push({ error: `不支持的数据源类型：${source.kind}` })
          return result
        }
        const token = source.tokenCiphertext ? deps.decrypt(source.tokenCiphertext) : null
        const queries: Record<string, string> =
          source.queries && typeof source.queries === 'object' && Object.keys(source.queries).length
            ? Object.fromEntries(
                Object.entries(source.queries as Record<string, unknown>).map(([key, value]) => [
                  key,
                  String(value),
                ]),
              )
            : source.kind === 'zabbix'
              ? DEFAULT_ZABBIX_QUERIES
              : DEFAULT_PROMETHEUS_QUERIES
        const instanceMap = (source.instanceMap ?? {}) as Record<string, unknown>
        const samples: Sample[] = []
        for (const [metric, query] of Object.entries(queries)) {
          try {
            if (source.kind === 'zabbix') {
              const rows = await zabbixItemRows(source.baseUrl, query, token)
              for (const row of rows) {
                const serverId = resolveServerId(db, row.host, instanceMap)
                if (!serverId) {
                  result.errors.push({
                    metric,
                    instance: row.host,
                    error: '未匹配到已配置服务器',
                  })
                  continue
                }
                const dimensions: Record<string, unknown> = {}
                if (row.host) dimensions.instance = row.host
                const mount = /vfs\.fs\.size\[([^,\]]+)/.exec(row.key)?.[1]
                if (mount) dimensions.mount = mount
                samples.push({
                  workspaceId: source.workspaceId,
                  serverId,
                  metric,
                  value: row.value,
                  dimensions,
                  unit: UNIT_BY_METRIC[metric] ?? null,
                  source: 'zabbix',
                })
              }
              continue
            }
            const rows = await prometheusInstant(source.baseUrl, query, token)
            for (const row of rows) {
              const serverId = resolveServerId(db, row.instance, instanceMap)
              if (!serverId) {
                result.errors.push({
                  metric,
                  instance: row.instance,
                  error: '未匹配到已配置服务器',
                })
                continue
              }
              const dimensions: Record<string, unknown> = {}
              if (row.instance) dimensions.instance = row.instance
              for (const key of ['mountpoint', 'device', 'job']) {
                if (row.labels[key]) dimensions[key] = row.labels[key]
              }
              if (metric === 'disk.percent' && isNoiseDisk(dimensions)) continue
              samples.push({
                workspaceId: source.workspaceId,
                serverId,
                metric,
                value: row.value,
                dimensions,
                unit: UNIT_BY_METRIC[metric] ?? null,
                source: 'prometheus',
              })
            }
          } catch (error) {
            result.errors.push({
              metric,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        }
        for (const sample of samples) {
          recordSample(db, sample)
        }
        result.sample_count = samples.length
        for (const serverId of [...new Set(samples.map((sample) => sample.serverId))]) {
          try {
            result.transitions += evaluateAlerts(db, source.workspaceId, serverId)
            result.servers.push(serverId)
          } catch (error) {
            result.errors.push({
              server_id: serverId,
              error: `告警评估失败：${error instanceof Error ? error.message : String(error)}`,
            })
          }
        }
        db.update(monitorSources)
          .set({
            lastStatus: result.errors.length === 0 ? 'ok' : 'error',
            lastError: result.errors[0] ? String(result.errors[0].error ?? '') : null,
            lastCheckedAt: sqliteNow(),
            updatedAt: sqliteNow(),
          })
          .where(eq(monitorSources.id, source.id))
          .run()
        return result
      },
    },
  }
}
