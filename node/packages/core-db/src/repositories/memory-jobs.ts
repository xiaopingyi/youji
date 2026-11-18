import { and, asc, eq, lte } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { memoryJobs } from '../schema.generated'
import { sqliteNow } from './runs'

/** 项目记忆整理任务队列（对齐 Python memory_jobs 仓储）。 */

export type MemoryJobRow = typeof memoryJobs.$inferSelect

export const MEMORY_PIPELINE_VERSION = '2'
const MEMORY_SOURCE_RUN = 'run'
const MAX_ATTEMPTS = 3

export function enqueueMemoryJob(
  db: OpsDatabase,
  input: { workspaceId: string; runId: string },
): MemoryJobRow {
  const existing = db
    .select()
    .from(memoryJobs)
    .where(
      and(
        eq(memoryJobs.workspaceId, input.workspaceId),
        eq(memoryJobs.sourceType, MEMORY_SOURCE_RUN),
        eq(memoryJobs.sourceId, input.runId),
        eq(memoryJobs.pipelineVersion, MEMORY_PIPELINE_VERSION),
      ),
    )
    .get() as MemoryJobRow | undefined
  if (existing) return existing
  const now = sqliteNow()
  const inserted = db
    .insert(memoryJobs)
    .values({
      workspaceId: input.workspaceId,
      sourceType: MEMORY_SOURCE_RUN,
      sourceId: input.runId,
      pipelineVersion: MEMORY_PIPELINE_VERSION,
      state: 'pending',
      attempts: 0,
      notBefore: now,
      updatedAt: now,
    })
    .run()
  return db
    .select()
    .from(memoryJobs)
    .where(eq(memoryJobs.id, Number(inserted.lastInsertRowid)))
    .get() as MemoryJobRow
}

export function claimNextMemoryJob(
  db: OpsDatabase,
  now: string = sqliteNow(),
): MemoryJobRow | null {
  const row = db
    .select()
    .from(memoryJobs)
    .where(and(eq(memoryJobs.state, 'pending'), lte(memoryJobs.notBefore, now)))
    .orderBy(asc(memoryJobs.id))
    .limit(1)
    .get() as MemoryJobRow | undefined
  if (!row) return null
  db.update(memoryJobs)
    .set({ state: 'running', attempts: row.attempts + 1, updatedAt: sqliteNow() })
    .where(eq(memoryJobs.id, row.id))
    .run()
  return { ...row, state: 'running', attempts: row.attempts + 1 }
}

export function finishMemoryJob(db: OpsDatabase, jobId: number): void {
  db.update(memoryJobs)
    .set({ state: 'ready', errorCode: null, updatedAt: sqliteNow() })
    .where(eq(memoryJobs.id, jobId))
    .run()
}

export function failMemoryJob(
  db: OpsDatabase,
  jobId: number,
  input: { errorCode: string; retryDelaySeconds?: number },
): void {
  const row = db.select().from(memoryJobs).where(eq(memoryJobs.id, jobId)).get() as
    MemoryJobRow | undefined
  if (!row) return
  const delay = Math.max(5, input.retryDelaySeconds ?? 60)
  db.update(memoryJobs)
    .set({
      state: row.attempts >= MAX_ATTEMPTS ? 'failed' : 'pending',
      errorCode: input.errorCode.slice(0, 200),
      notBefore: new Date(Date.now() + delay * 1000)
        .toISOString()
        .replace('T', ' ')
        .replace(/\.\d{3}Z$/, ''),
      updatedAt: sqliteNow(),
    })
    .where(eq(memoryJobs.id, jobId))
    .run()
}

/** 进程重启后把长时间 running 的任务放回队列。 */
export function resetStaleMemoryJobs(db: OpsDatabase, olderThanMinutes = 30): number {
  const cutoff = new Date(Date.now() - Math.max(1, olderThanMinutes) * 60_000)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
  const rows = db
    .select()
    .from(memoryJobs)
    .where(and(eq(memoryJobs.state, 'running'), lte(memoryJobs.updatedAt, cutoff)))
    .all() as MemoryJobRow[]
  for (const row of rows) {
    db.update(memoryJobs)
      .set({ state: 'pending', updatedAt: sqliteNow() })
      .where(eq(memoryJobs.id, row.id))
      .run()
  }
  return rows.length
}
