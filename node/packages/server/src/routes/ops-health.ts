import type { OpsDatabase } from '@ops-agent/core-db'
import { createOpsHealthService } from '../../../core-app/src/services/ops-health'
import {
  monitoringEnvEnabled,
  monitoringIntervalSeconds,
  opsMonitoringEnabled,
} from '../../../core-app/src/services/ops-monitoring-sample'
import { alertRuleView, checkRuleView } from '../../../core-app/src/services/rpc-batch-d'
import checkCategories from '../../../../../contracts/check-categories.json'
import type { FastifyInstance } from 'fastify'
import {
  acknowledgeAlert,
  checksSummary,
  createAlertRule,
  createEscalationRule,
  createException,
  createRule,
  createSource,
  deleteAlertRule,
  deleteEscalationRule,
  deleteException,
  deleteRule,
  deleteSource,
  getAlert,
  getAppSettings,
  getRule,
  listAlertRules,
  listAlerts,
  listEscalationRules,
  listExceptions,
  listFindings,
  listResults,
  listRules,
  listSources,
  monitoringSummary,
  resolveAlert,
  resolveFinding,
  updateAlertRule,
  updateRule,
  updateSource,
  upsertAppSettings,
} from '@ops-agent/core-db'

import { HttpError } from '../views'

type Body = Record<string, unknown>

const CHECK_CATEGORIES = checkCategories as Record<string, string>
const CHECK_TYPES = new Set([
  'authorized_keys_mode',
  'cron_mode',
  'disk_usage',
  'docker_socket',
  'empty_passwords',
  'failed_services',
  'file_mode',
  'firewall_active',
  'inode_usage',
  'ld_preload',
  'load_high',
  'memory_usage',
  'miner_files',
  'miner_process',
  'ntp_synced',
  'oom_events',
  'public_ports',
  'readonly_mounts',
  'root_history',
  'selinux',
  'service_active',
  'ssh_option',
  'sudoers_nopasswd',
  'suid_paths',
  'suspicious_cron',
  'swap_usage',
  'sysctl',
  'tmp_exec',
  'tmp_hidden',
  'uptime_low',
  'world_writable',
  'zombie_processes',
])

function bodyOf(request: any): Body {
  return (request.body ?? {}) as Body
}

function requiredString(body: Body, key: string): string {
  const value = String(body[key] ?? '').trim()
  if (!value) throw new HttpError(422, `${key} 不能为空`)
  return value
}

function numberOrUndefined(body: Body, key: string): number | undefined {
  if (body[key] === undefined || body[key] === null) return undefined
  const value = Number(body[key])
  if (!Number.isFinite(value)) throw new HttpError(422, `${key} 必须是数字`)
  return value
}

export function registerOpsChecksRoutes(app: FastifyInstance, db: OpsDatabase): void {
  const service = createOpsHealthService(db)

  app.get('/api/ops/check-rules', async (request: any) => {
    const workspaceId =
      typeof request.query?.workspace_id === 'string' ? request.query.workspace_id : undefined
    const enabled =
      request.query?.enabled === 'true'
        ? true
        : request.query?.enabled === 'false'
          ? false
          : undefined
    return service.checks
      .rules({
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
      })
      .map(checkRuleView)
  })

  app.post('/api/ops/check-rules', async (request: any, reply: any) => {
    const body = bodyOf(request)
    if (!String(body.name ?? '').trim()) throw new HttpError(422, 'name 不能为空')
    const severity = String(body.severity ?? 'warning')
    if (!CHECK_CATEGORIES[String(body.category ?? '')]) {
      throw new HttpError(400, '不支持的巡检分类')
    }
    if (!['info', 'warning', 'critical'].includes(severity)) {
      throw new HttpError(400, '级别只能是 info/warning/critical')
    }
    if (!CHECK_TYPES.has(String(body.check_type ?? ''))) {
      throw new HttpError(400, '不支持的检查类型')
    }
    const rule = createRule(db, {
      name: requiredString(body, 'name'),
      ...(body.workspace_id !== undefined
        ? { workspaceId: body.workspace_id as string | null }
        : {}),
      ...(body.server_id !== undefined ? { serverId: body.server_id as string | null } : {}),
      ...(body.category !== undefined ? { category: body.category as string | null } : {}),
      severity,
      ...(body.description !== undefined ? { description: body.description as string | null } : {}),
      ...(body.check_type !== undefined ? { checkType: body.check_type as string | null } : {}),
      ...(body.params !== undefined ? { params: body.params as Record<string, unknown> } : {}),
      ...(body.remediation !== undefined ? { remediation: body.remediation as string | null } : {}),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
    })
    reply.code(201)
    return checkRuleView(rule)
  })

  app.put('/api/ops/check-rules/:ruleId', async (request: any) => {
    const body = bodyOf(request)
    const rule = updateRule(db, String(request.params.ruleId), {
      ...(body.name !== undefined ? { name: String(body.name) } : {}),
      ...(body.category !== undefined ? { category: body.category as string | null } : {}),
      ...(body.severity !== undefined ? { severity: body.severity as string | null } : {}),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
      ...(body.params !== undefined ? { params: body.params as Record<string, unknown> } : {}),
    })
    if (!rule) throw new HttpError(404, '规则不存在')
    return checkRuleView(rule)
  })

  app.delete('/api/ops/check-rules/:ruleId', async (request: any) => {
    const id = String(request.params.ruleId)
    const existing = getRule(db, id)
    if (!existing) throw new HttpError(404, '规则不存在')
    if (existing.builtin) throw new HttpError(400, '内置规则只能停用，不能删除')
    deleteRule(db, id)
    return { deleted: true, rule_id: id }
  })

  app.get('/api/ops/check-results', async (request: any) => {
    const ruleId = typeof request.query?.rule_id === 'string' ? request.query.rule_id : undefined
    const host = typeof request.query?.host === 'string' ? request.query.host : undefined
    return service.checks.results({
      ...(ruleId ? { ruleId } : {}),
      ...(host ? { host } : {}),
    })
  })

  app.get('/api/ops/findings', async (request: any) => {
    const status = typeof request.query?.status === 'string' ? request.query.status : undefined
    const host = typeof request.query?.host === 'string' ? request.query.host : undefined
    return service.checks.findings({ ...(status ? { status } : {}), ...(host ? { host } : {}) })
  })

  app.post('/api/ops/findings/:findingId/resolve', async (request: any) => {
    const finding = resolveFinding(db, String(request.params.findingId))
    if (!finding) throw new HttpError(404, '问题不存在')
    return finding
  })

  app.get('/api/ops/finding-exceptions', async (request: any) => {
    const workspaceId = String(request.query?.workspace_id ?? '').trim()
    if (!workspaceId) throw new HttpError(422, 'workspace_id 不能为空')
    const serverId = String(request.query?.server_id ?? '').trim()
    return service.checks
      .exceptions()
      .filter((row: any) => row.workspaceId === workspaceId)
      .filter((row: any) => (serverId ? row.serverId === serverId : true))
  })

  app.post('/api/ops/finding-exceptions', async (request: any, reply: any) => {
    const body = bodyOf(request)
    const exception = createException(db, {
      workspaceId: requiredString(body, 'workspace_id'),
      serverId: requiredString(body, 'server_id'),
      ruleId: requiredString(body, 'rule_id'),
      fingerprint: requiredString(body, 'fingerprint'),
      reason: requiredString(body, 'reason'),
      createdBy: String(body.created_by ?? 'user'),
      ...(body.expires_at !== undefined ? { expiresAt: body.expires_at as string | null } : {}),
    })
    reply.code(201)
    return exception
  })

  app.delete('/api/ops/finding-exceptions/:exceptionId', async (request: any) => {
    const id = String(request.params.exceptionId)
    if (!deleteException(db, id)) throw new HttpError(404, '例外不存在')
    return { id, deleted: true }
  })

  app.get('/api/ops/checks/summary', async () => service.checks.summary())
}

function monitoringSettingsView(db: OpsDatabase): Record<string, unknown> {
  const settings = getAppSettings(db)
  const envEnabled = monitoringEnvEnabled()
  return {
    enabled: Boolean(settings.opsMonitoringEnabled) || envEnabled,
    runtime_enabled: Boolean(settings.opsMonitoringEnabled),
    env_enabled: envEnabled,
    interval_seconds: monitoringIntervalSeconds(),
  }
}

export function registerOpsMonitoringRoutes(app: FastifyInstance, db: OpsDatabase): void {
  const service = createOpsHealthService(db)

  app.get('/api/ops/monitoring/settings', async () => monitoringSettingsView(db))

  app.put('/api/ops/monitoring/settings', async (request: any) => {
    const body = bodyOf(request)
    if (typeof body.enabled !== 'boolean') throw new HttpError(422, 'enabled 必须是布尔值')
    upsertAppSettings(db, { opsMonitoringEnabled: body.enabled })
    return monitoringSettingsView(db)
  })

  app.get('/api/ops/monitor-sources', async (request: any) => {
    const workspaceId =
      typeof request.query?.workspace_id === 'string' ? request.query.workspace_id : undefined
    return service.monitoring.sources(workspaceId ?? null)
  })

  app.post('/api/ops/monitor-sources', async (request: any, reply: any) => {
    const body = bodyOf(request)
    const source = createSource(db, {
      name: requiredString(body, 'name'),
      workspaceId: requiredString(body, 'workspace_id'),
      ...(body.kind !== undefined ? { kind: body.kind as string | null } : {}),
      ...(body.base_url !== undefined ? { baseUrl: body.base_url as string | null } : {}),
      ...(body.queries !== undefined ? { queries: body.queries as unknown[] } : {}),
      ...(body.instance_map !== undefined
        ? { instanceMap: body.instance_map as Record<string, unknown> }
        : {}),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
    })
    reply.code(201)
    return source
  })

  app.put('/api/ops/monitor-sources/:sourceId', async (request: any) => {
    const body = bodyOf(request)
    const source = updateSource(db, String(request.params.sourceId), {
      ...(body.name !== undefined ? { name: String(body.name) } : {}),
      ...(body.base_url !== undefined ? { baseUrl: body.base_url as string | null } : {}),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
      ...(body.queries !== undefined ? { queries: body.queries as unknown[] } : {}),
    })
    if (!source) throw new HttpError(404, '监控源不存在')
    return source
  })

  app.delete('/api/ops/monitor-sources/:sourceId', async (request: any) => {
    const id = String(request.params.sourceId)
    if (!deleteSource(db, id)) throw new HttpError(404, '监控源不存在')
    return { id, deleted: true }
  })

  app.get('/api/ops/alert-rules', async () => service.monitoring.alertRules().map(alertRuleView))

  app.post('/api/ops/alert-rules', async (request: any, reply: any) => {
    const body = bodyOf(request)
    const rule = createAlertRule(db, {
      name: requiredString(body, 'name'),
      metric: requiredString(body, 'metric'),
      threshold: numberOrUndefined(body, 'threshold') ?? 0,
      ...(body.workspace_id !== undefined
        ? { workspaceId: body.workspace_id as string | null }
        : {}),
      ...(body.server_id !== undefined ? { serverId: body.server_id as string | null } : {}),
      ...(body.comparator !== undefined ? { comparator: body.comparator as string | null } : {}),
      ...(body.severity !== undefined ? { severity: body.severity as string | null } : {}),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
    })
    reply.code(201)
    return alertRuleView(rule)
  })

  app.put('/api/ops/alert-rules/:ruleId', async (request: any) => {
    const body = bodyOf(request)
    const rule = updateAlertRule(db, String(request.params.ruleId), {
      ...(body.name !== undefined ? { name: String(body.name) } : {}),
      ...(body.metric !== undefined ? { metric: String(body.metric) } : {}),
      ...(body.threshold !== undefined ? { threshold: Number(body.threshold) } : {}),
      ...(body.severity !== undefined ? { severity: body.severity as string | null } : {}),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
    })
    if (!rule) throw new HttpError(404, '规则不存在')
    return alertRuleView(rule)
  })

  app.delete('/api/ops/alert-rules/:ruleId', async (request: any) => {
    const id = String(request.params.ruleId)
    const existing = listAlertRules(db).find((row) => row.id === id)
    if (!existing) throw new HttpError(404, '规则不存在')
    if (existing.builtin) throw new HttpError(400, '内置规则只能停用，不能删除')
    deleteAlertRule(db, id)
    return { deleted: true, rule_id: id }
  })

  app.get('/api/ops/alerts', async (request: any) => {
    const status = typeof request.query?.status === 'string' ? request.query.status : undefined
    const severity =
      typeof request.query?.severity === 'string' ? request.query.severity : undefined
    return service.monitoring.alerts({
      ...(status ? { status } : {}),
      ...(severity ? { severity } : {}),
    })
  })

  app.get('/api/ops/alerts/:alertId', async (request: any) => {
    const alert = getAlert(db, String(request.params.alertId))
    if (!alert) throw new HttpError(404, '告警不存在')
    return alert
  })

  app.post('/api/ops/alerts/:alertId/ack', async (request: any) => {
    const alert = acknowledgeAlert(db, String(request.params.alertId))
    if (!alert) throw new HttpError(404, '告警不存在')
    return alert
  })

  app.post('/api/ops/alerts/:alertId/resolve', async (request: any) => {
    const alert = resolveAlert(db, String(request.params.alertId))
    if (!alert) throw new HttpError(404, '告警不存在')
    return alert
  })

  app.get('/api/ops/alert-escalations', async () => service.monitoring.escalations())

  app.post('/api/ops/alert-escalations', async (request: any, reply: any) => {
    const body = bodyOf(request)
    const rule = createEscalationRule(db, {
      name: requiredString(body, 'name'),
      afterMinutes: numberOrUndefined(body, 'after_minutes') ?? 0,
      ...(body.workspace_id !== undefined
        ? { workspaceId: body.workspace_id as string | null }
        : {}),
      ...(body.channel_ids !== undefined ? { channelIds: body.channel_ids as string[] } : {}),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
    })
    reply.code(201)
    return rule
  })

  app.delete('/api/ops/alert-escalations/:ruleId', async (request: any) => {
    const id = String(request.params.ruleId)
    if (!deleteEscalationRule(db, id)) throw new HttpError(404, '升级规则不存在')
    return { id, deleted: true }
  })

  app.get('/api/ops/monitoring/summary', async () => service.monitoring.summary())
}
