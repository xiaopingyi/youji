import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, inArray } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { changeRecords, changeSteps } from '../schema.generated'
import { sqliteNow } from './runs'

export type ChangeRow = typeof changeRecords.$inferSelect
export type ChangeStepRow = typeof changeSteps.$inferSelect

export interface ChangeStepInput {
  kind?: string
  toolName: string
  arguments?: Record<string, unknown> | null
  summary: string
  host?: string | null
  readOnly?: boolean | null
  status?: string | null
}

export interface CreateChangeInput {
  workspaceId: string
  title: string
  summary?: string | null
  source?: string | null
  status?: string | null
  riskLevel?: string | null
  impact?: string | null
  policyRevision?: number | null
  correlationId?: string | null
  createdBy?: string | null
  steps?: ChangeStepInput[] | null
}

export function listChanges(
  db: OpsDatabase,
  filters: { workspaceId?: string; status?: string; limit?: number } = {},
): ChangeRow[] {
  const conditions = []
  if (filters.workspaceId) conditions.push(eq(changeRecords.workspaceId, filters.workspaceId))
  if (filters.status) conditions.push(eq(changeRecords.status, filters.status))
  const base = db.select().from(changeRecords)
  const query = conditions.length > 0 ? base.where(and(...conditions)) : base
  return query
    .orderBy(desc(changeRecords.createdAt))
    .limit(Math.max(1, Math.min(filters.limit ?? 100, 500)))
    .all() as ChangeRow[]
}

export function getChange(db: OpsDatabase, id: string): ChangeRow | null {
  return (
    (db.select().from(changeRecords).where(eq(changeRecords.id, id)).get() as
      ChangeRow | undefined) ?? null
  )
}

export function createChange(db: OpsDatabase, input: CreateChangeInput): ChangeRow {
  const id = randomUUID()
  const now = sqliteNow()
  return db.transaction((tx: any) => {
    tx.insert(changeRecords)
      .values({
        id,
        workspaceId: input.workspaceId,
        title: input.title,
        summary: input.summary ?? null,
        source: input.source ?? 'agent',
        status: input.status ?? 'draft',
        riskLevel: input.riskLevel ?? 'medium',
        impact: input.impact ?? null,
        policyRevision: input.policyRevision ?? null,
        correlationId: input.correlationId ?? null,
        createdBy: input.createdBy ?? 'user',
        updatedAt: now,
      })
      .run()
    ;(input.steps ?? []).forEach((step, index) => {
      tx.insert(changeSteps)
        .values({
          id: randomUUID(),
          changeId: id,
          sequence: index + 1,
          kind: step.kind ?? 'tool',
          toolName: step.toolName ?? '',
          arguments: step.arguments ?? {},
          summary: step.summary ?? '',
          host: step.host ?? null,
          status: step.status ?? 'pending',
          readOnly: Boolean(step.readOnly),
        })
        .run()
    })
    return tx.select().from(changeRecords).where(eq(changeRecords.id, id)).get() as ChangeRow
  }) as ChangeRow
}

export function updateChange(
  db: OpsDatabase,
  id: string,
  patch: Partial<ChangeRow>,
): ChangeRow | null {
  const existing = getChange(db, id)
  if (!existing) return null
  db.update(changeRecords)
    .set({ ...patch, updatedAt: sqliteNow() })
    .where(eq(changeRecords.id, id))
    .run()
  return getChange(db, id)
}

export function deleteChange(db: OpsDatabase, id: string): boolean {
  return db.delete(changeRecords).where(eq(changeRecords.id, id)).run().changes > 0
}

export function transitionChange(
  db: OpsDatabase,
  id: string,
  allowedFrom: string[],
  status: string,
  patch: Partial<ChangeRow> = {},
): ChangeRow | null {
  return db.transaction((tx) => {
    const existing = tx.select().from(changeRecords).where(eq(changeRecords.id, id)).get() as
      | ChangeRow
      | undefined
    if (!existing) return null
    if (!allowedFrom.includes(existing.status)) {
      throw new Error(`当前状态 ${existing.status} 不允许切换到 ${status}`)
    }
    const now = sqliteNow()
    const res = tx
      .update(changeRecords)
      .set({
        status,
        ...(status === 'executing' || status === 'rolling_back' ? { startedAt: now } : {}),
        ...(status === 'executed' ||
        status === 'rolled_back' ||
        status === 'failed' ||
        status === 'cancelled'
          ? { finishedAt: now }
          : {}),
        ...patch,
        updatedAt: now,
      })
      .where(and(eq(changeRecords.id, id), inArray(changeRecords.status, allowedFrom)))
      .run()
    if (res.changes === 0) {
      throw new Error(`当前状态已变更，不允许切换到 ${status}`)
    }
    return tx.select().from(changeRecords).where(eq(changeRecords.id, id)).get() as ChangeRow
  })
}

export function listChangeSteps(db: OpsDatabase, changeId: string): ChangeStepRow[] {
  return db
    .select()
    .from(changeSteps)
    .where(eq(changeSteps.changeId, changeId))
    .orderBy(asc(changeSteps.sequence))
    .all() as ChangeStepRow[]
}

export function addChangeStep(
  db: OpsDatabase,
  changeId: string,
  input: ChangeStepInput,
): ChangeStepRow {
  const steps = listChangeSteps(db, changeId)
  const id = randomUUID()
  db.insert(changeSteps)
    .values({
      id,
      changeId,
      sequence: (steps.at(-1)?.sequence ?? 0) + 1,
      kind: input.kind ?? 'tool',
      toolName: input.toolName,
      arguments: input.arguments ?? {},
      summary: input.summary,
      host: input.host ?? null,
      status: input.status ?? 'pending',
      readOnly: Boolean(input.readOnly),
    })
    .run()
  return db.select().from(changeSteps).where(eq(changeSteps.id, id)).get() as ChangeStepRow
}

export function updateChangeStep(
  db: OpsDatabase,
  stepId: string,
  patch: Partial<ChangeStepRow>,
): ChangeStepRow | null {
  const existing = db.select().from(changeSteps).where(eq(changeSteps.id, stepId)).get() as
    ChangeStepRow | undefined
  if (!existing) return null
  db.update(changeSteps).set(patch).where(eq(changeSteps.id, stepId)).run()
  return db.select().from(changeSteps).where(eq(changeSteps.id, stepId)).get() as ChangeStepRow
}

export function resetRunningSteps(db: OpsDatabase, changeId: string): number {
  const result = db
    .update(changeSteps)
    .set({ status: 'pending' })
    .where(and(eq(changeSteps.changeId, changeId), inArray(changeSteps.status, ['running'])))
    .run()
  return Number(result.changes ?? 0)
}

/**
 * 进程重启恢复：把重启前遗留在 executing / verifying / rolling_back 的变更单转为 executing_unknown，
 * 并重置其残留 running 步骤，防止变更单永久卡死。
 */
export function recoverInterruptedChanges(db: OpsDatabase): number {
  const stuck = db
    .select()
    .from(changeRecords)
    .where(inArray(changeRecords.status, ['executing', 'verifying', 'rolling_back']))
    .all() as ChangeRow[]
  if (stuck.length === 0) return 0
  const now = sqliteNow()
  for (const row of stuck) {
    resetRunningSteps(db, row.id)
    db.update(changeRecords)
      .set({
        status: 'executing_unknown',
        error: '服务重启中断了进行中的变更，远端状态未知；请核查后决定回滚或取消',
        finishedAt: now,
        updatedAt: now,
      })
      .where(eq(changeRecords.id, row.id))
      .run()
  }
  return stuck.length
}
