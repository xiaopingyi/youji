import { alertEscalationRules, alertInstances, type OpsDatabase } from '@ops-agent/core-db'
import { RpcError } from '@ops-agent/rpc'
import { and, asc, eq } from 'drizzle-orm'

import { createNotificationService, type NotificationSendDeps } from './notifications-send'

/**
 * 告警升级：对 firing 且 workflow=open 的告警，按 after_minutes 升序逐级外发。
 * 项目级策略存在时覆盖全局策略；确认后不再升级。口径对齐 Python escalate_alerts。
 */

export interface EscalationResult {
  escalated: number
  errors: Array<{ alert_id: string; error: string }>
}

function parseTime(value: string | null): Date | null {
  if (!value) return null
  return new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`)
}

function toSqlite(date: Date): string {
  return date
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
}

export async function escalateAlerts(
  db: OpsDatabase,
  deps: NotificationSendDeps,
  options: { workspaceId?: string; now?: Date; limit?: number } = {},
): Promise<EscalationResult> {
  const rules = db
    .select()
    .from(alertEscalationRules)
    .where(eq(alertEscalationRules.enabled, true))
    .all()
  if (rules.length === 0) return { escalated: 0, errors: [] }

  const projectRules = new Map<string, typeof rules>()
  const globalRules: typeof rules = []
  for (const rule of rules) {
    if (rule.workspaceId) {
      const bucket = projectRules.get(rule.workspaceId)
      if (bucket) bucket.push(rule)
      else projectRules.set(rule.workspaceId, [rule])
    } else {
      globalRules.push(rule)
    }
  }

  const alerts = db
    .select()
    .from(alertInstances)
    .where(
      and(eq(alertInstances.conditionState, 'firing'), eq(alertInstances.workflowState, 'open')),
    )
    .orderBy(asc(alertInstances.lastFiredAt))
    .limit(Math.max(1, Math.min(options.limit ?? 200, 1000)))
    .all()

  const current = options.now ?? new Date()
  const result: EscalationResult = { escalated: 0, errors: [] }
  const notifications = createNotificationService(db, deps)

  for (const alert of alerts) {
    if (options.workspaceId && alert.workspaceId !== options.workspaceId) continue
    const candidates = (projectRules.get(alert.workspaceId) ?? globalRules)
      .slice()
      .sort((left, right) => left.afterMinutes - right.afterMinutes)
    const level = Number(alert.escalationLevel ?? 0)
    if (candidates.length === 0 || level >= candidates.length) continue
    const rule = candidates[level] as (typeof candidates)[number]
    const firedAt = parseTime(alert.firstFiredAt ?? alert.lastFiredAt)
    if (!firedAt) continue
    const elapsedMinutes = (current.getTime() - firedAt.getTime()) / 60_000
    if (elapsedMinutes < rule.afterMinutes) continue

    const dimensions = JSON.stringify(alert.dimensions ?? {})
    const title = `[YOUJI] 告警升级（第 ${level + 1} 级） · ${alert.serverId}`
    const content =
      `项目：${alert.workspaceId}\n` +
      `服务器：${alert.serverId}\n` +
      `指标：${alert.metric} ${dimensions}\n` +
      `当前值：${alert.value}（阈值 ${alert.threshold}）\n` +
      `级别：${alert.severity}；已持续 ${Math.floor(elapsedMinutes)} 分钟仍未确认\n` +
      `升级策略：${rule.name}（触发线 ${rule.afterMinutes} 分钟）\n` +
      `首次触发：${firedAt.toISOString()}\n` +
      '请尽快确认或处理；确认后不再升级。'

    const channelIds = Array.isArray(rule.channelIds) ? (rule.channelIds as string[]) : []
    const deliveries = await notifications.notify('alert', { title, content, channelIds })
    if (!deliveries.some((item) => item.ok)) {
      const detail =
        deliveries
          .map((item) => `${item.channel_id}: ${item.error ?? '未送达'}`)
          .join('；')
          .slice(0, 500) || '升级通知未送达任何渠道'
      result.errors.push({ alert_id: alert.id, error: detail })
      continue
    }

    db.update(alertInstances)
      .set({ escalationLevel: level + 1, lastEscalatedAt: toSqlite(current) })
      .where(eq(alertInstances.id, alert.id))
      .run()
    result.escalated += 1
  }
  return result
}

export function createAlertEscalationService(db: OpsDatabase, deps: NotificationSendDeps) {
  return {
    'ops.projects.monitoring': {
      async escalate(payload: Record<string, unknown> | undefined) {
        const workspaceId = String(payload?.workspace_id ?? '').trim()
        if (!workspaceId) throw new RpcError('invalid_argument', 'workspace_id 不能为空')
        return escalateAlerts(db, deps, { workspaceId })
      },
    },
  }
}
