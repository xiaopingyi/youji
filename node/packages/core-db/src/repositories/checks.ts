import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, inArray, isNull, notInArray, sql } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { checkResults, checkRules, findingExceptions, findingInstances } from '../schema.generated'
import { sqliteNow } from './runs'

export type CheckRuleRow = typeof checkRules.$inferSelect
export type CheckResultRow = typeof checkResults.$inferSelect
export type FindingRow = typeof findingInstances.$inferSelect
export type ExceptionRow = typeof findingExceptions.$inferSelect

export interface CheckRuleInput {
  workspaceId?: string | null
  serverId?: string | null
  name: string
  category?: string | null
  severity?: string | null
  description?: string | null
  checkType?: string | null
  params?: Record<string, unknown> | null
  remediation?: string | null
  enabled?: boolean | null
  builtin?: boolean | null
  heavy?: boolean | null
}

export function listRules(
  db: OpsDatabase,
  filters: { workspaceId?: string | null; enabled?: boolean } = {},
): CheckRuleRow[] {
  const conditions = []
  if (filters.workspaceId === null) {
    conditions.push(isNull(checkRules.workspaceId))
  } else if (filters.workspaceId !== undefined) {
    conditions.push(eq(checkRules.workspaceId, filters.workspaceId))
  }
  if (filters.enabled !== undefined) conditions.push(eq(checkRules.enabled, filters.enabled))
  const base = db.select().from(checkRules)
  const query = conditions.length > 0 ? base.where(and(...conditions)) : base
  return query
    .orderBy(asc(checkRules.category), asc(checkRules.createdAt), asc(checkRules.id))
    .all() as CheckRuleRow[]
}

export function getRule(db: OpsDatabase, id: string): CheckRuleRow | null {
  return (
    (db.select().from(checkRules).where(eq(checkRules.id, id)).get() as CheckRuleRow | undefined) ??
    null
  )
}

export function createRule(db: OpsDatabase, input: CheckRuleInput): CheckRuleRow {
  const id = randomUUID()
  db.insert(checkRules)
    .values({
      id,
      workspaceId: input.workspaceId ?? null,
      serverId: input.serverId ?? null,
      name: input.name,
      category: input.category ?? 'general',
      severity: input.severity ?? 'medium',
      description: input.description ?? null,
      checkType: input.checkType ?? 'command',
      params: input.params ?? {},
      remediation: input.remediation ?? null,
      enabled: input.enabled ?? true,
      builtin: input.builtin ?? false,
      heavy: input.heavy ?? false,
      updatedAt: sqliteNow(),
    })
    .run()
  return getRule(db, id) as CheckRuleRow
}

export function updateRule(
  db: OpsDatabase,
  id: string,
  patch: Partial<CheckRuleInput>,
): CheckRuleRow | null {
  const existing = getRule(db, id)
  if (!existing) return null
  const values: Partial<CheckRuleRow> = {
    ...(patch.workspaceId !== undefined ? { workspaceId: patch.workspaceId } : {}),
    ...(patch.serverId !== undefined ? { serverId: patch.serverId } : {}),
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.category !== undefined ? { category: patch.category ?? 'general' } : {}),
    ...(patch.severity !== undefined ? { severity: patch.severity ?? 'medium' } : {}),
    ...(patch.description !== undefined ? { description: patch.description } : {}),
    ...(patch.checkType !== undefined ? { checkType: patch.checkType ?? 'command' } : {}),
    ...(patch.params !== undefined ? { params: patch.params ?? {} } : {}),
    ...(patch.remediation !== undefined ? { remediation: patch.remediation } : {}),
    ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
    ...(patch.builtin !== undefined ? { builtin: Boolean(patch.builtin) } : {}),
    ...(patch.heavy !== undefined ? { heavy: Boolean(patch.heavy) } : {}),
    updatedAt: sqliteNow(),
  }
  db.update(checkRules).set(values).where(eq(checkRules.id, id)).run()
  return getRule(db, id)
}

export function deleteRule(db: OpsDatabase, id: string): boolean {
  return db.delete(checkRules).where(eq(checkRules.id, id)).run().changes > 0
}

export interface CheckResultInput {
  jobId?: string | null
  workspaceId: string
  serverId: string
  ruleId: string
  ruleName: string
  category?: string | null
  severity?: string | null
  status: string
  summary?: string | null
  details?: Record<string, unknown> | null
  evidence?: string | null
  checkedAt?: string | null
}

export function recordResult(db: OpsDatabase, input: CheckResultInput): CheckResultRow {
  const id = randomUUID()
  db.insert(checkResults)
    .values({
      id,
      jobId: input.jobId ?? null,
      workspaceId: input.workspaceId,
      serverId: input.serverId,
      ruleId: input.ruleId,
      ruleName: input.ruleName,
      category: input.category ?? 'general',
      severity: input.severity ?? 'medium',
      status: input.status,
      summary: input.summary ?? null,
      details: input.details ?? {},
      evidence: input.evidence ?? null,
      checkedAt: input.checkedAt ?? sqliteNow(),
    })
    .run()
  return db.select().from(checkResults).where(eq(checkResults.id, id)).get() as CheckResultRow
}

export function listResults(
  db: OpsDatabase,
  filters: { ruleId?: string; host?: string; limit?: number } = {},
): CheckResultRow[] {
  const conditions = []
  if (filters.ruleId) conditions.push(eq(checkResults.ruleId, filters.ruleId))
  if (filters.host) conditions.push(eq(checkResults.serverId, filters.host))
  const base = db.select().from(checkResults)
  const query = conditions.length > 0 ? base.where(and(...conditions)) : base
  return query
    .orderBy(desc(checkResults.checkedAt))
    .limit(Math.max(1, Math.min(filters.limit ?? 100, 500)))
    .all() as CheckResultRow[]
}

export interface FindingInput {
  workspaceId: string
  serverId: string
  ruleId: string
  fingerprint: string
  title: string
  category?: string | null
  severity?: string | null
  status?: string | null
  details?: Record<string, unknown> | null
  checkResultId?: string | null
}

export function upsertFinding(db: OpsDatabase, input: FindingInput): FindingRow {
  const existing = db
    .select()
    .from(findingInstances)
    .where(
      and(
        eq(findingInstances.workspaceId, input.workspaceId),
        eq(findingInstances.serverId, input.serverId),
        eq(findingInstances.ruleId, input.ruleId),
        eq(findingInstances.fingerprint, input.fingerprint),
      ),
    )
    .get() as FindingRow | undefined
  const now = sqliteNow()
  if (existing) {
    db.update(findingInstances)
      .set({
        lastSeenAt: now,
        lastCheckedAt: now,
        severity: input.severity ?? existing.severity,
        details: input.details ?? existing.details,
        checkResultId: input.checkResultId ?? existing.checkResultId,
        updatedAt: now,
      })
      .where(eq(findingInstances.id, existing.id))
      .run()
    return db
      .select()
      .from(findingInstances)
      .where(eq(findingInstances.id, existing.id))
      .get() as FindingRow
  }
  const id = randomUUID()
  db.insert(findingInstances)
    .values({
      id,
      workspaceId: input.workspaceId,
      serverId: input.serverId,
      ruleId: input.ruleId,
      fingerprint: input.fingerprint,
      title: input.title,
      category: input.category ?? 'general',
      severity: input.severity ?? 'medium',
      status: input.status ?? 'open',
      firstSeenAt: now,
      lastSeenAt: now,
      lastCheckedAt: now,
      details: input.details ?? {},
      checkResultId: input.checkResultId ?? null,
      updatedAt: now,
    })
    .run()
  return db.select().from(findingInstances).where(eq(findingInstances.id, id)).get() as FindingRow
}

export function listFindings(
  db: OpsDatabase,
  filters: { status?: string; host?: string } = {},
): FindingRow[] {
  const conditions = []
  if (filters.status) conditions.push(eq(findingInstances.status, filters.status))
  if (filters.host) conditions.push(eq(findingInstances.serverId, filters.host))
  const base = db.select().from(findingInstances)
  const query = conditions.length > 0 ? base.where(and(...conditions)) : base
  return query.orderBy(desc(findingInstances.lastSeenAt)).all() as FindingRow[]
}

/** 本轮未再出现的活动隐患自动解决；seen 为空时解决该规则下全部活动隐患。 */
export function resolveMissingFindings(
  db: OpsDatabase,
  input: {
    workspaceId: string
    serverId: string
    ruleId: string
    seenFingerprints: string[]
    now?: string
  },
): number {
  const now = input.now ?? sqliteNow()
  const conditions = [
    eq(findingInstances.workspaceId, input.workspaceId),
    eq(findingInstances.serverId, input.serverId),
    eq(findingInstances.ruleId, input.ruleId),
    inArray(findingInstances.status, ['open', 'acknowledged', 'investigating']),
  ]
  if (input.seenFingerprints.length > 0) {
    conditions.push(notInArray(findingInstances.fingerprint, input.seenFingerprints))
  }
  return Number(
    db
      .update(findingInstances)
      .set({ status: 'resolved', resolvedAt: now, updatedAt: now })
      .where(and(...conditions))
      .run().changes ?? 0,
  )
}

export function resolveFinding(db: OpsDatabase, id: string): FindingRow | null {
  const existing = db.select().from(findingInstances).where(eq(findingInstances.id, id)).get() as
    FindingRow | undefined
  if (!existing) return null
  const now = sqliteNow()
  db.update(findingInstances)
    .set({ status: 'resolved', resolvedAt: now, updatedAt: now })
    .where(eq(findingInstances.id, id))
    .run()
  return db.select().from(findingInstances).where(eq(findingInstances.id, id)).get() as FindingRow
}

export interface ExceptionInput {
  workspaceId: string
  serverId: string
  ruleId: string
  fingerprint: string
  reason: string
  createdBy: string
  expiresAt?: string | null
}

export function createException(db: OpsDatabase, input: ExceptionInput): ExceptionRow {
  const id = randomUUID()
  db.insert(findingExceptions)
    .values({
      id,
      workspaceId: input.workspaceId,
      serverId: input.serverId,
      ruleId: input.ruleId,
      fingerprint: input.fingerprint,
      reason: input.reason,
      createdBy: input.createdBy,
      expiresAt: input.expiresAt ?? null,
    })
    .run()
  return db
    .select()
    .from(findingExceptions)
    .where(eq(findingExceptions.id, id))
    .get() as ExceptionRow
}

export function listExceptions(db: OpsDatabase): ExceptionRow[] {
  return db
    .select()
    .from(findingExceptions)
    .orderBy(desc(findingExceptions.createdAt))
    .all() as ExceptionRow[]
}

export function deleteException(db: OpsDatabase, id: string): boolean {
  return db.delete(findingExceptions).where(eq(findingExceptions.id, id)).run().changes > 0
}

export function checksSummary(db: OpsDatabase): {
  status: Record<string, number>
  severity: Record<string, number>
  openFindings: number
} {
  const statusRows = db
    .select({ status: checkResults.status, count: sql<number>`count(*)` })
    .from(checkResults)
    .groupBy(checkResults.status)
    .all() as Array<{ status: string; count: number }>
  const severityRows = db
    .select({ severity: checkResults.severity, count: sql<number>`count(*)` })
    .from(checkResults)
    .groupBy(checkResults.severity)
    .all() as Array<{ severity: string; count: number }>
  const open = db
    .select({ count: sql<number>`count(*)` })
    .from(findingInstances)
    .where(eq(findingInstances.status, 'open'))
    .get() as { count: number } | undefined
  return {
    status: Object.fromEntries(statusRows.map((row) => [row.status, Number(row.count)])),
    severity: Object.fromEntries(severityRows.map((row) => [row.severity, Number(row.count)])),
    openFindings: Number(open?.count ?? 0),
  }
}
