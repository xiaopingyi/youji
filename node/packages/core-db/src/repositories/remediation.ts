import { randomUUID } from 'node:crypto'
import { asc, eq } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { autoRemediationPolicies } from '../schema.generated'
import { sqliteNow } from './runs'

export type RemediationPolicyRow = typeof autoRemediationPolicies.$inferSelect

export interface RemediationPolicyInput {
  workspaceId: string
  name: string
  enabled?: boolean | null
  ruleId?: string | null
  metric?: string | null
  serverId?: string | null
  toolName: string
  arguments?: Record<string, unknown> | null
  verifyToolName?: string | null
  verifyArguments?: Record<string, unknown> | null
  rollbackToolName?: string | null
  rollbackArguments?: Record<string, unknown> | null
  dryRun?: boolean | null
  autoApprove?: boolean | null
  maxAttemptsPerHour?: number | null
  cooldownMinutes?: number | null
  allowedStartHour?: number | null
  allowedEndHour?: number | null
}

export function listRemediationPolicies(
  db: OpsDatabase,
  filters: { workspaceId?: string } = {},
): RemediationPolicyRow[] {
  const base = db.select().from(autoRemediationPolicies)
  const query = filters.workspaceId
    ? base.where(eq(autoRemediationPolicies.workspaceId, filters.workspaceId))
    : base
  return query.orderBy(asc(autoRemediationPolicies.name)).all() as RemediationPolicyRow[]
}

export function getRemediationPolicy(db: OpsDatabase, id: string): RemediationPolicyRow | null {
  return (
    (db.select().from(autoRemediationPolicies).where(eq(autoRemediationPolicies.id, id)).get() as
      RemediationPolicyRow | undefined) ?? null
  )
}

export function createRemediationPolicy(
  db: OpsDatabase,
  input: RemediationPolicyInput,
): RemediationPolicyRow {
  const id = randomUUID()
  db.insert(autoRemediationPolicies)
    .values({
      id,
      workspaceId: input.workspaceId,
      name: input.name,
      enabled: input.enabled ?? true,
      ruleId: input.ruleId ?? null,
      metric: input.metric ?? null,
      serverId: input.serverId ?? null,
      toolName: input.toolName,
      arguments: input.arguments ?? {},
      verifyToolName: input.verifyToolName ?? null,
      verifyArguments: input.verifyArguments ?? {},
      rollbackToolName: input.rollbackToolName ?? '',
      rollbackArguments: input.rollbackArguments ?? {},
      dryRun: input.dryRun ?? true,
      autoApprove: input.autoApprove ?? false,
      maxAttemptsPerHour: input.maxAttemptsPerHour ?? 3,
      cooldownMinutes: input.cooldownMinutes ?? 30,
      allowedStartHour: input.allowedStartHour ?? 0,
      allowedEndHour: input.allowedEndHour ?? 24,
      consecutiveFailures: 0,
      updatedAt: sqliteNow(),
    })
    .run()
  return getRemediationPolicy(db, id) as RemediationPolicyRow
}

export function updateRemediationPolicy(
  db: OpsDatabase,
  id: string,
  patch: Partial<RemediationPolicyInput> & { disabledReason?: string | null },
): RemediationPolicyRow | null {
  const existing = getRemediationPolicy(db, id)
  if (!existing) return null
  const values: Partial<RemediationPolicyRow> = {
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
    ...(patch.ruleId !== undefined ? { ruleId: patch.ruleId } : {}),
    ...(patch.metric !== undefined ? { metric: patch.metric } : {}),
    ...(patch.serverId !== undefined ? { serverId: patch.serverId } : {}),
    ...(patch.toolName !== undefined ? { toolName: patch.toolName } : {}),
    ...(patch.arguments !== undefined ? { arguments: patch.arguments ?? {} } : {}),
    ...(patch.verifyToolName !== undefined ? { verifyToolName: patch.verifyToolName } : {}),
    ...(patch.verifyArguments !== undefined
      ? { verifyArguments: patch.verifyArguments ?? {} }
      : {}),
    ...(patch.rollbackToolName !== undefined
      ? { rollbackToolName: patch.rollbackToolName ?? '' }
      : {}),
    ...(patch.rollbackArguments !== undefined
      ? { rollbackArguments: patch.rollbackArguments ?? {} }
      : {}),
    ...(patch.dryRun !== undefined ? { dryRun: Boolean(patch.dryRun) } : {}),
    ...(patch.autoApprove !== undefined ? { autoApprove: Boolean(patch.autoApprove) } : {}),
    ...(patch.maxAttemptsPerHour !== undefined
      ? { maxAttemptsPerHour: patch.maxAttemptsPerHour ?? 3 }
      : {}),
    ...(patch.cooldownMinutes !== undefined
      ? { cooldownMinutes: patch.cooldownMinutes ?? 30 }
      : {}),
    ...(patch.allowedStartHour !== undefined
      ? { allowedStartHour: patch.allowedStartHour ?? 0 }
      : {}),
    ...(patch.allowedEndHour !== undefined ? { allowedEndHour: patch.allowedEndHour ?? 24 } : {}),
    ...(patch.disabledReason !== undefined ? { disabledReason: patch.disabledReason } : {}),
    updatedAt: sqliteNow(),
  }
  db.update(autoRemediationPolicies).set(values).where(eq(autoRemediationPolicies.id, id)).run()
  return getRemediationPolicy(db, id)
}

export function deleteRemediationPolicy(db: OpsDatabase, id: string): boolean {
  return (
    db.delete(autoRemediationPolicies).where(eq(autoRemediationPolicies.id, id)).run().changes > 0
  )
}

export function resetRemediationPolicy(db: OpsDatabase, id: string): RemediationPolicyRow | null {
  const existing = getRemediationPolicy(db, id)
  if (!existing) return null
  db.update(autoRemediationPolicies)
    .set({
      consecutiveFailures: 0,
      disabledReason: null,
      lastTriggeredAt: null,
      lastChangeId: null,
      updatedAt: sqliteNow(),
    })
    .where(eq(autoRemediationPolicies.id, id))
    .run()
  return getRemediationPolicy(db, id)
}
