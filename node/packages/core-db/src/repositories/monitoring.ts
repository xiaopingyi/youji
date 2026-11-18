import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, sql } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import {
  alertEscalationRules,
  alertInstances,
  alertRules,
  metricRollups,
  metricSamples,
  monitorSources,
} from '../schema.generated'
import { sqliteNow } from './runs'

export type MonitorSourceRow = typeof monitorSources.$inferSelect
export type MetricSampleRow = typeof metricSamples.$inferSelect
export type AlertRuleRow = typeof alertRules.$inferSelect
export type AlertRow = typeof alertInstances.$inferSelect
export type EscalationRuleRow = typeof alertEscalationRules.$inferSelect

export interface MonitorSourceInput {
  name: string
  kind?: string | null
  baseUrl?: string | null
  tokenCiphertext?: string | null
  workspaceId: string
  queries?: unknown[] | null
  instanceMap?: Record<string, unknown> | null
  enabled?: boolean | null
}

export function listSources(
  db: OpsDatabase,
  filters: { workspaceId?: string } = {},
): MonitorSourceRow[] {
  const base = db.select().from(monitorSources)
  const query = filters.workspaceId
    ? base.where(eq(monitorSources.workspaceId, filters.workspaceId))
    : base
  return query.orderBy(asc(monitorSources.name)).all() as MonitorSourceRow[]
}

export function getMonitorSource(db: OpsDatabase, id: string): MonitorSourceRow | null {
  return (
    (db.select().from(monitorSources).where(eq(monitorSources.id, id)).get() as
      MonitorSourceRow | undefined) ?? null
  )
}

export function createSource(db: OpsDatabase, input: MonitorSourceInput): MonitorSourceRow {
  const id = randomUUID()
  db.insert(monitorSources)
    .values({
      id,
      name: input.name,
      kind: input.kind ?? 'prometheus',
      baseUrl: input.baseUrl ?? '',
      tokenCiphertext: input.tokenCiphertext ?? null,
      workspaceId: input.workspaceId,
      queries: input.queries ?? [],
      instanceMap: input.instanceMap ?? {},
      enabled: input.enabled ?? true,
      updatedAt: sqliteNow(),
    })
    .run()
  return db.select().from(monitorSources).where(eq(monitorSources.id, id)).get() as MonitorSourceRow
}

export function updateSource(
  db: OpsDatabase,
  id: string,
  patch: Partial<MonitorSourceInput> & { lastStatus?: string | null; lastError?: string | null },
): MonitorSourceRow | null {
  const existing = db.select().from(monitorSources).where(eq(monitorSources.id, id)).get()
  if (!existing) return null
  const values: Partial<MonitorSourceRow> = {
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.kind !== undefined ? { kind: patch.kind ?? 'prometheus' } : {}),
    ...(patch.baseUrl !== undefined ? { baseUrl: patch.baseUrl ?? '' } : {}),
    ...(patch.tokenCiphertext !== undefined ? { tokenCiphertext: patch.tokenCiphertext } : {}),
    ...(patch.workspaceId !== undefined ? { workspaceId: patch.workspaceId } : {}),
    ...(patch.queries !== undefined ? { queries: patch.queries ?? [] } : {}),
    ...(patch.instanceMap !== undefined ? { instanceMap: patch.instanceMap ?? {} } : {}),
    ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
    ...(patch.lastStatus !== undefined ? { lastStatus: patch.lastStatus } : {}),
    ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
    updatedAt: sqliteNow(),
  }
  db.update(monitorSources).set(values).where(eq(monitorSources.id, id)).run()
  return db.select().from(monitorSources).where(eq(monitorSources.id, id)).get() as MonitorSourceRow
}

export function deleteSource(db: OpsDatabase, id: string): boolean {
  return db.delete(monitorSources).where(eq(monitorSources.id, id)).run().changes > 0
}

export interface SampleInput {
  workspaceId: string
  serverId: string
  metric: string
  dimensions?: Record<string, unknown> | null
  value: number
  unit?: string | null
  source?: string | null
  observedAt?: string | null
}

export function recordSample(db: OpsDatabase, input: SampleInput): MetricSampleRow {
  const id = randomUUID()
  db.insert(metricSamples)
    .values({
      id,
      workspaceId: input.workspaceId,
      serverId: input.serverId,
      metric: input.metric,
      dimensions: input.dimensions ?? {},
      value: input.value,
      unit: input.unit ?? null,
      source: input.source ?? 'pull',
      observedAt: input.observedAt ?? sqliteNow(),
    })
    .run()
  return db.select().from(metricSamples).where(eq(metricSamples.id, id)).get() as MetricSampleRow
}

export function listSamples(
  db: OpsDatabase,
  filters: { workspaceId?: string; serverId?: string; metric?: string; limit?: number } = {},
): MetricSampleRow[] {
  const conditions = []
  if (filters.workspaceId) conditions.push(eq(metricSamples.workspaceId, filters.workspaceId))
  if (filters.serverId) conditions.push(eq(metricSamples.serverId, filters.serverId))
  if (filters.metric) conditions.push(eq(metricSamples.metric, filters.metric))
  const base = db.select().from(metricSamples)
  const query = conditions.length > 0 ? base.where(and(...conditions)) : base
  return query
    .orderBy(desc(metricSamples.observedAt))
    .limit(Math.max(1, Math.min(filters.limit ?? 100, 2000)))
    .all() as MetricSampleRow[]
}

export function latestSample(
  db: OpsDatabase,
  filters: { workspaceId: string; serverId: string; metric: string },
): MetricSampleRow | null {
  return (
    (db
      .select()
      .from(metricSamples)
      .where(
        and(
          eq(metricSamples.workspaceId, filters.workspaceId),
          eq(metricSamples.serverId, filters.serverId),
          eq(metricSamples.metric, filters.metric),
        ),
      )
      .orderBy(desc(metricSamples.observedAt))
      .get() as MetricSampleRow | undefined) ?? null
  )
}

export interface RollupInput {
  workspaceId: string
  serverId: string
  metric: string
  dimensionsKey: string
  bucket: string
  bucketStart: string
  valueAvg: number
  valueMin: number
  valueMax: number
  sampleCount: number
  unit?: string | null
  source?: string | null
}

export function recordRollup(db: OpsDatabase, input: RollupInput): void {
  db.insert(metricRollups)
    .values({
      id: randomUUID(),
      workspaceId: input.workspaceId,
      serverId: input.serverId,
      metric: input.metric,
      dimensions: {},
      dimensionsKey: input.dimensionsKey,
      bucket: input.bucket,
      bucketStart: input.bucketStart,
      valueAvg: input.valueAvg,
      valueMin: input.valueMin,
      valueMax: input.valueMax,
      sampleCount: input.sampleCount,
      unit: input.unit ?? null,
      source: input.source ?? 'pull',
      updatedAt: sqliteNow(),
    })
    .run()
}

export interface AlertRuleInput {
  workspaceId?: string | null
  serverId?: string | null
  pathGlob?: string | null
  name: string
  metric: string
  comparator?: string | null
  threshold?: number | null
  recoveryThreshold?: number | null
  consecutive?: number | null
  severity?: string | null
  enabled?: boolean | null
  builtin?: boolean | null
}

export function listAlertRules(db: OpsDatabase): AlertRuleRow[] {
  return db
    .select()
    .from(alertRules)
    .orderBy(asc(alertRules.createdAt), asc(alertRules.id))
    .all() as AlertRuleRow[]
}

export function createAlertRule(db: OpsDatabase, input: AlertRuleInput): AlertRuleRow {
  const id = randomUUID()
  db.insert(alertRules)
    .values({
      id,
      workspaceId: input.workspaceId ?? null,
      serverId: input.serverId ?? null,
      pathGlob: input.pathGlob ?? null,
      name: input.name,
      metric: input.metric,
      comparator: input.comparator ?? '>',
      threshold: input.threshold ?? 0,
      recoveryThreshold: input.recoveryThreshold ?? null,
      consecutive: input.consecutive ?? 3,
      severity: input.severity ?? 'warning',
      enabled: input.enabled ?? true,
      builtin: input.builtin ?? false,
      updatedAt: sqliteNow(),
    })
    .run()
  return db.select().from(alertRules).where(eq(alertRules.id, id)).get() as AlertRuleRow
}

export function updateAlertRule(
  db: OpsDatabase,
  id: string,
  patch: Partial<AlertRuleInput>,
): AlertRuleRow | null {
  const existing = db.select().from(alertRules).where(eq(alertRules.id, id)).get()
  if (!existing) return null
  const values: Partial<AlertRuleRow> = {
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.metric !== undefined ? { metric: patch.metric } : {}),
    ...(patch.comparator !== undefined ? { comparator: patch.comparator ?? '>' } : {}),
    ...(patch.threshold !== undefined ? { threshold: patch.threshold ?? 0 } : {}),
    ...(patch.recoveryThreshold !== undefined
      ? { recoveryThreshold: patch.recoveryThreshold }
      : {}),
    ...(patch.consecutive !== undefined ? { consecutive: patch.consecutive ?? 1 } : {}),
    ...(patch.severity !== undefined ? { severity: patch.severity ?? 'warning' } : {}),
    ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
    updatedAt: sqliteNow(),
  }
  db.update(alertRules).set(values).where(eq(alertRules.id, id)).run()
  return db.select().from(alertRules).where(eq(alertRules.id, id)).get() as AlertRuleRow
}

export function deleteAlertRule(db: OpsDatabase, id: string): boolean {
  return db.delete(alertRules).where(eq(alertRules.id, id)).run().changes > 0
}

export interface AlertInput {
  workspaceId: string
  serverId: string
  ruleId: string
  fingerprint: string
  metric: string
  dimensions?: Record<string, unknown> | null
  severity?: string | null
  conditionState?: string | null
  workflowState?: string | null
  value?: number | null
  threshold?: number | null
}

export function upsertAlert(db: OpsDatabase, input: AlertInput): AlertRow {
  const existing = db
    .select()
    .from(alertInstances)
    .where(
      and(
        eq(alertInstances.workspaceId, input.workspaceId),
        eq(alertInstances.fingerprint, input.fingerprint),
      ),
    )
    .get() as AlertRow | undefined
  const now = sqliteNow()
  if (existing) {
    db.update(alertInstances)
      .set({
        lastFiredAt: now,
        lastValueAt: now,
        value: input.value ?? existing.value,
        threshold: input.threshold ?? existing.threshold,
        conditionState: input.conditionState ?? existing.conditionState,
        severity: input.severity ?? existing.severity,
        updatedAt: now,
      })
      .where(eq(alertInstances.id, existing.id))
      .run()
    return db
      .select()
      .from(alertInstances)
      .where(eq(alertInstances.id, existing.id))
      .get() as AlertRow
  }
  const id = randomUUID()
  db.insert(alertInstances)
    .values({
      id,
      workspaceId: input.workspaceId,
      serverId: input.serverId,
      ruleId: input.ruleId,
      fingerprint: input.fingerprint,
      metric: input.metric,
      dimensions: input.dimensions ?? {},
      severity: input.severity ?? 'warning',
      conditionState: input.conditionState ?? 'firing',
      workflowState: input.workflowState ?? 'open',
      value: input.value ?? null,
      threshold: input.threshold ?? 0,
      firstFiredAt: now,
      lastFiredAt: now,
      lastValueAt: now,
      notificationCount: 0,
      escalationLevel: 0,
      updatedAt: now,
    })
    .run()
  return db.select().from(alertInstances).where(eq(alertInstances.id, id)).get() as AlertRow
}

export function listAlerts(
  db: OpsDatabase,
  filters: { status?: string; severity?: string } = {},
): AlertRow[] {
  const conditions = []
  if (filters.status) conditions.push(eq(alertInstances.workflowState, filters.status))
  if (filters.severity) conditions.push(eq(alertInstances.severity, filters.severity))
  const base = db.select().from(alertInstances)
  const query = conditions.length > 0 ? base.where(and(...conditions)) : base
  return query.orderBy(desc(alertInstances.lastFiredAt)).all() as AlertRow[]
}

export function getAlert(db: OpsDatabase, id: string): AlertRow | null {
  return (
    (db.select().from(alertInstances).where(eq(alertInstances.id, id)).get() as
      AlertRow | undefined) ?? null
  )
}

export function acknowledgeAlert(db: OpsDatabase, id: string): AlertRow | null {
  const existing = getAlert(db, id)
  if (!existing) return null
  db.update(alertInstances)
    .set({ workflowState: 'acknowledged', updatedAt: sqliteNow() })
    .where(eq(alertInstances.id, id))
    .run()
  return getAlert(db, id)
}

export function resolveAlert(db: OpsDatabase, id: string): AlertRow | null {
  const existing = getAlert(db, id)
  if (!existing) return null
  const now = sqliteNow()
  db.update(alertInstances)
    .set({
      workflowState: 'resolved',
      conditionState: 'recovered',
      recoveredAt: now,
      updatedAt: now,
    })
    .where(eq(alertInstances.id, id))
    .run()
  return getAlert(db, id)
}

export interface EscalationInput {
  name: string
  workspaceId?: string | null
  afterMinutes: number
  channelIds?: string[] | null
  enabled?: boolean | null
}

export function listEscalationRules(db: OpsDatabase): EscalationRuleRow[] {
  return db
    .select()
    .from(alertEscalationRules)
    .orderBy(asc(alertEscalationRules.afterMinutes))
    .all() as EscalationRuleRow[]
}

export function createEscalationRule(db: OpsDatabase, input: EscalationInput): EscalationRuleRow {
  const id = randomUUID()
  db.insert(alertEscalationRules)
    .values({
      id,
      name: input.name,
      workspaceId: input.workspaceId ?? null,
      afterMinutes: input.afterMinutes,
      channelIds: input.channelIds ?? [],
      enabled: input.enabled ?? true,
      updatedAt: sqliteNow(),
    })
    .run()
  return db
    .select()
    .from(alertEscalationRules)
    .where(eq(alertEscalationRules.id, id))
    .get() as EscalationRuleRow
}

export function deleteEscalationRule(db: OpsDatabase, id: string): boolean {
  return db.delete(alertEscalationRules).where(eq(alertEscalationRules.id, id)).run().changes > 0
}

export function monitoringSummary(db: OpsDatabase): {
  workflow: Record<string, number>
  severity: Record<string, number>
} {
  const workflow = db
    .select({ state: alertInstances.workflowState, count: sql<number>`count(*)` })
    .from(alertInstances)
    .groupBy(alertInstances.workflowState)
    .all() as Array<{ state: string; count: number }>
  const severity = db
    .select({ level: alertInstances.severity, count: sql<number>`count(*)` })
    .from(alertInstances)
    .groupBy(alertInstances.severity)
    .all() as Array<{ level: string; count: number }>
  return {
    workflow: Object.fromEntries(workflow.map((row) => [row.state, Number(row.count)])),
    severity: Object.fromEntries(severity.map((row) => [row.level, Number(row.count)])),
  }
}
