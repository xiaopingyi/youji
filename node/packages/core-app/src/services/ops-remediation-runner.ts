import { randomUUID } from 'node:crypto'

import {
  acquireResourceLock,
  autoRemediationPolicies,
  changeRecords,
  createChange,
  getServerTarget,
  listRemediationPolicies,
  listServerTargets,
  releaseResourceLock,
  sqliteNow,
  updateChange,
  type AlertRow,
  type OpsDatabase,
  type RemediationPolicyRow,
} from '@ops-agent/core-db'
import { and, eq, gte } from 'drizzle-orm'

import { executeChangePlan, executeChangeRollbackPlan } from './ops-change-executor'
import type { MonitoringNotifier } from './ops-monitoring-sample'
import type { RemoteToolExecutor } from './remote-executor'

/**
 * 自动修复运行时引擎：告警触发（firing）时匹配项目内启用的 auto_remediation_policies，
 * 依次校验时间窗口、冷却时间、小时限流与熔断状态，生成可审计的变更单并按 dry_run / auto_approve 执行。
 */

const CIRCUIT_BREAKER_THRESHOLD = 3

export interface RemediationRunOutcome {
  policyId: string
  policyName: string
  action: 'dry_run' | 'awaiting_approval' | 'executed' | 'rolled_back' | 'failed' | 'skipped'
  reason?: string
  changeId?: string
}

function parseUtc(value: string | null | undefined): number | null {
  if (!value) return null
  const normalized = value.includes('T') ? value : value.replace(' ', 'T')
  const parsed = Date.parse(/(?:Z|[+-]\d{2}:\d{2})$/.test(normalized) ? normalized : `${normalized}Z`)
  return Number.isFinite(parsed) ? parsed : null
}

function toSqlite(date: Date): string {
  return date
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
}

function withinAllowedHours(now: Date, startHour: number | null, endHour: number | null): boolean {
  const start = Number(startHour ?? 0)
  const end = Number(endHour ?? 24)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return true
  if (start === 0 && end >= 24) return true
  const hour = now.getHours()
  if (start <= end) return hour >= start && hour < end
  // 跨午夜窗口，如 22..6
  return hour >= start || hour < end
}

function resolveHostAlias(db: OpsDatabase, serverIdOrAlias: string): string {
  const direct = getServerTarget(db, serverIdOrAlias)
  if (direct) return direct.alias
  const byAlias = listServerTargets(db).find((item) => item.alias === serverIdOrAlias)
  return byAlias?.alias ?? serverIdOrAlias
}

function policyMatchesAlert(
  db: OpsDatabase,
  policy: RemediationPolicyRow,
  alert: AlertRow,
): boolean {
  if (!policy.enabled || policy.disabledReason) return false
  if (policy.workspaceId !== alert.workspaceId) return false
  if (policy.ruleId && policy.ruleId !== alert.ruleId) return false
  if (policy.metric && policy.metric !== alert.metric) return false
  if (policy.serverId) {
    const alertHost = resolveHostAlias(db, alert.serverId)
    const policyHost = resolveHostAlias(db, policy.serverId)
    if (policy.serverId !== alert.serverId && policyHost !== alertHost) return false
  }
  return true
}

function attemptsInLastHour(db: OpsDatabase, policyId: string, now: Date): number {
  const since = toSqlite(new Date(now.getTime() - 3_600_000))
  return db
    .select({ id: changeRecords.id })
    .from(changeRecords)
    .where(
      and(
        eq(changeRecords.correlationId, `remediation:${policyId}`),
        gte(changeRecords.createdAt, since),
      ),
    )
    .all().length
}

function buildStepArgs(
  raw: unknown,
  host: string,
): Record<string, unknown> {
  const base = raw && typeof raw === 'object' ? { ...(raw as Record<string, unknown>) } : {}
  if (!base.host) base.host = host
  return base
}

export async function triggerAutoRemediationForAlert(
  db: OpsDatabase,
  executor: RemoteToolExecutor,
  alert: AlertRow,
  options: { now?: Date; notifications?: MonitoringNotifier } = {},
): Promise<RemediationRunOutcome[]> {
  const now = options.now ?? new Date()
  const nowSql = toSqlite(now)
  const policies = listRemediationPolicies(db, { workspaceId: alert.workspaceId })
  const outcomes: RemediationRunOutcome[] = []

  for (const policy of policies) {
    if (!policyMatchesAlert(db, policy, alert)) continue

    if (!withinAllowedHours(now, policy.allowedStartHour, policy.allowedEndHour)) {
      outcomes.push({
        policyId: policy.id,
        policyName: policy.name,
        action: 'skipped',
        reason: '不在允许的自动修复时间窗口内',
      })
      continue
    }

    const cooldownMs = Math.max(0, Number(policy.cooldownMinutes ?? 30)) * 60_000
    const lastAt = parseUtc(policy.lastTriggeredAt)
    if (lastAt !== null && cooldownMs > 0 && now.getTime() - lastAt < cooldownMs) {
      outcomes.push({
        policyId: policy.id,
        policyName: policy.name,
        action: 'skipped',
        reason: '处于冷却期',
      })
      continue
    }

    const maxPerHour = Math.max(1, Number(policy.maxAttemptsPerHour ?? 3))
    if (attemptsInLastHour(db, policy.id, now) >= maxPerHour) {
      outcomes.push({
        policyId: policy.id,
        policyName: policy.name,
        action: 'skipped',
        reason: `已达每小时上限（${maxPerHour} 次）`,
      })
      continue
    }

    const host = resolveHostAlias(db, alert.serverId)
    const steps: Array<{
      kind: string
      toolName: string
      arguments: Record<string, unknown>
      summary: string
      host: string
      readOnly?: boolean
    }> = [
      {
        kind: 'forward',
        toolName: policy.toolName,
        arguments: buildStepArgs(policy.arguments, host),
        summary: `自动修复（${policy.name}）：${policy.toolName}`,
        host,
      },
    ]
    if (policy.verifyToolName) {
      steps.push({
        kind: 'verify',
        toolName: policy.verifyToolName,
        arguments: buildStepArgs(policy.verifyArguments, host),
        summary: `自动修复核验：${policy.verifyToolName}`,
        host,
        readOnly: true,
      })
    }
    if (policy.rollbackToolName) {
      steps.push({
        kind: 'rollback',
        toolName: policy.rollbackToolName,
        arguments: buildStepArgs(policy.rollbackArguments, host),
        summary: `自动修复回滚：${policy.rollbackToolName}`,
        host,
      })
    }

    const isDryRun = Boolean(policy.dryRun)
    const isAutoApprove = Boolean(policy.autoApprove)
    const initialStatus = isDryRun
      ? 'draft'
      : isAutoApprove
        ? 'approved'
        : 'awaiting_approval'

    const change = createChange(db, {
      workspaceId: alert.workspaceId,
      title: `[自动修复] ${policy.name} · ${host}`,
      summary:
        `由告警 ${alert.metric}=${alert.value}（阈值 ${alert.threshold}）触发` +
        (isDryRun ? '（演练模式 dry-run，未实际执行远端变更）' : ''),
      source: 'auto_remediation',
      status: initialStatus,
      riskLevel: isAutoApprove ? 'high' : 'medium',
      impact: `目标主机：${host}`,
      correlationId: `remediation:${policy.id}`,
      createdBy: 'auto-remediation',
      steps,
    })

    if (isDryRun) {
      db.update(autoRemediationPolicies)
        .set({ lastTriggeredAt: nowSql, lastChangeId: change.id, updatedAt: nowSql })
        .where(eq(autoRemediationPolicies.id, policy.id))
        .run()
      outcomes.push({
        policyId: policy.id,
        policyName: policy.name,
        action: 'dry_run',
        changeId: change.id,
      })
      continue
    }

    if (!isAutoApprove) {
      db.update(autoRemediationPolicies)
        .set({ lastTriggeredAt: nowSql, lastChangeId: change.id, updatedAt: nowSql })
        .where(eq(autoRemediationPolicies.id, policy.id))
        .run()
      outcomes.push({
        policyId: policy.id,
        policyName: policy.name,
        action: 'awaiting_approval',
        changeId: change.id,
      })
      continue
    }

    // auto_approve = true && dry_run = false：加互斥锁并在执行前先写入冷却时间戳，
    // 防止执行中途崩溃或并发采样触发重复修复风暴。
    const lockKey = `ops_remediation:${policy.id}`
    const lockOwner = randomUUID()
    if (!acquireResourceLock(db, lockKey, lockOwner, 600)) {
      outcomes.push({
        policyId: policy.id,
        policyName: policy.name,
        action: 'skipped',
        reason: '该自动修复策略正在执行中',
      })
      continue
    }

    db.update(autoRemediationPolicies)
      .set({ lastTriggeredAt: nowSql, lastChangeId: change.id, updatedAt: nowSql })
      .where(eq(autoRemediationPolicies.id, policy.id))
      .run()

    let finalChange = change
    let action: RemediationRunOutcome['action'] = 'executed'
    let executionFailed = false
    let tripped = false
    try {
      try {
        finalChange = await executeChangePlan(db, executor, change.id)
        if (finalChange.status !== 'succeeded') {
          executionFailed = true
          if (policy.rollbackToolName && finalChange.status === 'rollback_required') {
            updateChange(db, change.id, { status: 'rolling_back' })
            const rolled = await executeChangeRollbackPlan(db, executor, change.id)
            finalChange = rolled
            action = rolled.status === 'rollback_verified' ? 'rolled_back' : 'failed'
          } else {
            action = 'failed'
          }
        }
      } catch (error) {
        executionFailed = true
        action = 'failed'
        updateChange(db, change.id, {
          status: 'failed',
          error: (error instanceof Error ? error.message : String(error)).slice(0, 1000),
          finishedAt: sqliteNow(),
        })
      }

      const freshPolicy = db
        .select()
        .from(autoRemediationPolicies)
        .where(eq(autoRemediationPolicies.id, policy.id))
        .get() as RemediationPolicyRow | undefined
      const baseFailures = Number(freshPolicy?.consecutiveFailures ?? policy.consecutiveFailures ?? 0)
      const nextFailures = executionFailed ? baseFailures + 1 : 0
      tripped = nextFailures >= CIRCUIT_BREAKER_THRESHOLD
      db.update(autoRemediationPolicies)
        .set({
          lastTriggeredAt: nowSql,
          lastChangeId: change.id,
          consecutiveFailures: nextFailures,
          ...(tripped
            ? {
                enabled: false,
                disabledReason: `连续自动修复失败 ${nextFailures} 次，已触发熔断保护`,
              }
            : {}),
          updatedAt: sqliteNow(),
        })
        .where(eq(autoRemediationPolicies.id, policy.id))
        .run()
    } finally {
      releaseResourceLock(db, lockKey, lockOwner)
    }

    if (options.notifications) {
      const label =
        action === 'executed'
          ? '已自动修复'
          : action === 'rolled_back'
            ? '自动修复失败并已回滚'
            : '自动修复失败'
      try {
        await options.notifications.notify('alert', {
          title: `[YOUJI] ${label} · ${host}`,
          content:
            `策略：${policy.name}\n` +
            `主机：${host}\n` +
            `告警：${alert.metric}=${alert.value}（阈值 ${alert.threshold}）\n` +
            `变更单：${change.id}（状态：${finalChange.status}）\n` +
            (tripped ? '警告：连续失败已触发自动熔断，策略已停用。\n' : ''),
          workspaceId: alert.workspaceId,
          serverId: alert.serverId,
          severity: executionFailed ? 'critical' : alert.severity,
          metric: alert.metric,
        })
      } catch {
        // 通知失败不影响自愈结果落库。
      }
    }

    outcomes.push({
      policyId: policy.id,
      policyName: policy.name,
      action,
      changeId: change.id,
    })
  }

  return outcomes
}
