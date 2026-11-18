import { eq } from 'drizzle-orm'

import builtinRules from '../../../../../contracts/builtin-rules.json'
import {
  alertRules,
  checkRules,
  checksSummary,
  listAlertRules,
  listAlerts,
  listEscalationRules,
  listExceptions,
  listFindings,
  listResults,
  listRules,
  listSources,
  monitoringSummary,
  sqliteNow,
  type OpsDatabase,
} from '@ops-agent/core-db'

const DEFAULTS = builtinRules as unknown as {
  check_rules: Array<Record<string, unknown> & { id: string }>
  alert_rules: Array<Record<string, unknown> & { name: string; metric: string }>
}

/** 首次读取时把内置检查/告警规则落库（与 Python ensure_defaults 对齐）。 */
function ensureBuiltinRules(db: OpsDatabase): void {
  const existing = db
    .select({ id: checkRules.id })
    .from(checkRules)
    .where(eq(checkRules.builtin, true))
    .all()
  if (existing.length === 0) {
    for (const item of DEFAULTS.check_rules) {
      db.insert(checkRules)
        .values({
          id: item.id,
          workspaceId: null,
          serverId: null,
          name: String(item.name ?? ''),
          category: String(item.category ?? 'general'),
          severity: String(item.severity ?? 'medium'),
          description: (item.description as string | undefined) ?? null,
          checkType: String(item.check_type ?? 'command'),
          params: (item.params as Record<string, unknown> | undefined) ?? {},
          remediation: (item.remediation as string | undefined) ?? null,
          enabled: item.enabled === undefined ? true : Boolean(item.enabled),
          builtin: true,
          heavy: Boolean(item.heavy),
          updatedAt: sqliteNow(),
        })
        .onConflictDoNothing()
        .run()
    }
  }
  const alerts = db
    .select({ id: alertRules.id })
    .from(alertRules)
    .where(eq(alertRules.builtin, true))
    .all()
  if (alerts.length === 0) {
    for (const item of DEFAULTS.alert_rules) {
      db.insert(alertRules)
        .values({
          id: crypto.randomUUID(),
          workspaceId: null,
          serverId: null,
          pathGlob: null,
          name: String(item.name),
          metric: String(item.metric),
          comparator: String(item.comparator ?? '>'),
          threshold: Number(item.threshold ?? 0),
          recoveryThreshold: Number(item.recovery_threshold ?? 0),
          consecutive: Number(item.consecutive ?? 1),
          severity: String(item.severity ?? 'warning'),
          enabled: true,
          builtin: true,
          updatedAt: sqliteNow(),
        })
        .onConflictDoNothing()
        .run()
    }
  }
}

/**
 * 运维检查 / 监控读 Service。
 *
 * 只承担读路径，返回仓储行；写路由（创建/更新/删除/ack/resolve）保持原逻辑。
 */

export interface OpsHealthService {
  checks: {
    rules(filters?: {
      workspaceId?: string | null
      enabled?: boolean
    }): ReturnType<typeof listRules>
    results(filters?: {
      ruleId?: string
      host?: string
      limit?: number
    }): ReturnType<typeof listResults>
    findings(filters?: { status?: string; host?: string }): ReturnType<typeof listFindings>
    exceptions(): ReturnType<typeof listExceptions>
    summary(): ReturnType<typeof checksSummary>
  }
  monitoring: {
    sources(workspaceId?: string | null): ReturnType<typeof listSources>
    alertRules(): ReturnType<typeof listAlertRules>
    alerts(filters?: { status?: string; severity?: string }): ReturnType<typeof listAlerts>
    escalations(): ReturnType<typeof listEscalationRules>
    summary(): ReturnType<typeof monitoringSummary>
  }
}

export function createOpsHealthService(db: OpsDatabase): OpsHealthService {
  return {
    checks: {
      rules(filters = {}) {
        ensureBuiltinRules(db)
        return listRules(db, {
          ...(filters.workspaceId !== undefined ? { workspaceId: filters.workspaceId } : {}),
          ...(filters.enabled !== undefined ? { enabled: filters.enabled } : {}),
        })
      },
      results(filters = {}) {
        return listResults(db, filters)
      },
      findings(filters = {}) {
        return listFindings(db, filters)
      },
      exceptions() {
        return listExceptions(db)
      },
      summary() {
        return checksSummary(db)
      },
    },
    monitoring: {
      sources(workspaceId) {
        return listSources(db, workspaceId ? { workspaceId } : {})
      },
      alertRules() {
        ensureBuiltinRules(db)
        return listAlertRules(db)
      },
      alerts(filters = {}) {
        return listAlerts(db, filters)
      },
      escalations() {
        return listEscalationRules(db)
      },
      summary() {
        return monitoringSummary(db)
      },
    },
  }
}
