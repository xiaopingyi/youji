import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, lte } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { agentEndpoints, agentJobs } from '../schema.generated'
import { sqliteNow } from './runs'

export type AgentEndpointRow = typeof agentEndpoints.$inferSelect
export type AgentJobRow = typeof agentJobs.$inferSelect

export const JOB_TERMINAL_STATUSES = ['succeeded', 'failed', 'timeout', 'cancelled'] as const

export interface CreateEndpointInput {
  workspaceId: string
  name: string
  serverAlias: string
  status?: string
  enrollmentHash?: string | null
  enrollmentPrefix?: string | null
  enrollmentExpiresAt?: string | null
  capabilities?: Record<string, unknown> | null
}

export function createEndpoint(db: OpsDatabase, input: CreateEndpointInput): AgentEndpointRow {
  const id = randomUUID()
  const now = sqliteNow()
  db.insert(agentEndpoints)
    .values({
      id,
      workspaceId: input.workspaceId,
      name: input.name,
      serverAlias: input.serverAlias,
      status: input.status ?? 'pending',
      enrollmentHash: input.enrollmentHash ?? null,
      enrollmentPrefix: input.enrollmentPrefix ?? null,
      enrollmentExpiresAt: input.enrollmentExpiresAt ?? null,
      capabilities: input.capabilities ?? {},
      updatedAt: now,
    })
    .run()
  return getEndpoint(db, id) as AgentEndpointRow
}

export function listEndpoints(
  db: OpsDatabase,
  filters: { workspaceId?: string } = {},
): AgentEndpointRow[] {
  const base = db.select().from(agentEndpoints)
  const query = filters.workspaceId
    ? base.where(eq(agentEndpoints.workspaceId, filters.workspaceId))
    : base
  return query.orderBy(asc(agentEndpoints.name)).all() as AgentEndpointRow[]
}

export function getEndpoint(db: OpsDatabase, id: string): AgentEndpointRow | null {
  return (
    (db.select().from(agentEndpoints).where(eq(agentEndpoints.id, id)).get() as
      AgentEndpointRow | undefined) ?? null
  )
}

export function findEndpointByEnrollmentHash(
  db: OpsDatabase,
  hash: string,
): AgentEndpointRow | null {
  return (
    (db.select().from(agentEndpoints).where(eq(agentEndpoints.enrollmentHash, hash)).get() as
      AgentEndpointRow | undefined) ?? null
  )
}

export function findEndpointByTokenHash(db: OpsDatabase, hash: string): AgentEndpointRow | null {
  return (
    (db.select().from(agentEndpoints).where(eq(agentEndpoints.tokenHash, hash)).get() as
      AgentEndpointRow | undefined) ?? null
  )
}

export function updateEndpoint(
  db: OpsDatabase,
  id: string,
  patch: Partial<AgentEndpointRow>,
): AgentEndpointRow | null {
  const existing = getEndpoint(db, id)
  if (!existing) return null
  db.update(agentEndpoints)
    .set({ ...patch, updatedAt: sqliteNow() })
    .where(eq(agentEndpoints.id, id))
    .run()
  return getEndpoint(db, id)
}

export function deleteEndpoint(db: OpsDatabase, id: string): boolean {
  return db.delete(agentEndpoints).where(eq(agentEndpoints.id, id)).run().changes > 0
}

export interface EnqueueJobInput {
  endpointId: string
  workspaceId: string
  serverAlias: string
  command: string
  kind?: string
  sessionKey?: string | null
  timeoutSeconds?: number
  maxOutputChars?: number
  payload?: Record<string, unknown> | null
  expiresAt?: string | null
}

export function enqueueJob(db: OpsDatabase, input: EnqueueJobInput): AgentJobRow {
  const id = randomUUID()
  db.insert(agentJobs)
    .values({
      id,
      endpointId: input.endpointId,
      workspaceId: input.workspaceId,
      serverAlias: input.serverAlias,
      kind: input.kind ?? 'command',
      sessionKey: input.sessionKey ?? null,
      command: input.command,
      timeoutSeconds: Math.max(1, Math.min(input.timeoutSeconds ?? 15, 300)),
      maxOutputChars: Math.max(1, Math.min(input.maxOutputChars ?? 20000, 200000)),
      status: 'queued',
      payload: input.payload ?? null,
      progressBytes: 0,
      truncated: false,
      expiresAt: input.expiresAt ?? null,
    })
    .run()
  return getJob(db, id) as AgentJobRow
}

export function getJob(db: OpsDatabase, id: string): AgentJobRow | null {
  return (
    (db.select().from(agentJobs).where(eq(agentJobs.id, id)).get() as AgentJobRow | undefined) ??
    null
  )
}

export function listJobs(
  db: OpsDatabase,
  filters: { endpointId?: string; status?: string; limit?: number } = {},
): AgentJobRow[] {
  const conditions = []
  if (filters.endpointId) conditions.push(eq(agentJobs.endpointId, filters.endpointId))
  if (filters.status) conditions.push(eq(agentJobs.status, filters.status))
  const base = db.select().from(agentJobs)
  const query = conditions.length > 0 ? base.where(and(...conditions)) : base
  return query
    .orderBy(desc(agentJobs.createdAt))
    .limit(Math.max(1, Math.min(filters.limit ?? 100, 500)))
    .all() as AgentJobRow[]
}

export function expireJobs(db: OpsDatabase, now = sqliteNow()): number {
  const result = db
    .update(agentJobs)
    .set({ status: 'timeout', finishedAt: now, error: '任务超时' })
    .where(and(eq(agentJobs.status, 'claimed'), lte(agentJobs.expiresAt, now)))
    .run()
  return Number(result.changes ?? 0)
}

export function claimJob(db: OpsDatabase, endpointId: string): AgentJobRow | null {
  return db.transaction((tx: any) => {
    const now = sqliteNow()
    tx.update(agentJobs)
      .set({ status: 'timeout', finishedAt: now, error: '任务超时' })
      .where(and(eq(agentJobs.status, 'claimed'), lte(agentJobs.expiresAt, now)))
      .run()
    const target = tx
      .select()
      .from(agentJobs)
      .where(and(eq(agentJobs.endpointId, endpointId), eq(agentJobs.status, 'queued')))
      .orderBy(asc(agentJobs.createdAt), asc(agentJobs.id))
      .get() as AgentJobRow | undefined
    if (!target) return null
    const updated = tx
      .update(agentJobs)
      .set({ status: 'claimed', claimedAt: now })
      .where(and(eq(agentJobs.id, target.id), eq(agentJobs.status, 'queued')))
      .run()
    if (updated.changes === 0) return null
    return tx.select().from(agentJobs).where(eq(agentJobs.id, target.id)).get() as AgentJobRow
  }) as AgentJobRow | null
}

export function appendJobOutput(db: OpsDatabase, jobId: string, chunk: string): AgentJobRow | null {
  return db.transaction((tx: any) => {
    const job = tx.select().from(agentJobs).where(eq(agentJobs.id, jobId)).get() as
      AgentJobRow | undefined
    if (!job) return null
    if ((JOB_TERMINAL_STATUSES as readonly string[]).includes(job.status)) return job
    if (job.status !== 'claimed') throw new Error(`任务状态不允许追加输出：${job.status}`)
    const text = chunk.length > 20000 ? chunk.slice(-20000) : chunk
    const limit = Math.max(1, job.maxOutputChars)
    const combined = `${job.partialStdout ?? ''}${text}`
    const partial = combined.length > limit ? combined.slice(-limit) : combined
    tx.update(agentJobs)
      .set({
        partialStdout: partial,
        progressBytes: (job.progressBytes ?? 0) + Buffer.byteLength(text, 'utf8'),
      })
      .where(eq(agentJobs.id, jobId))
      .run()
    return tx.select().from(agentJobs).where(eq(agentJobs.id, jobId)).get() as AgentJobRow
  }) as AgentJobRow | null
}

export function setJobProgress(
  db: OpsDatabase,
  jobId: string,
  uploadedBytes: number,
): AgentJobRow | null {
  const job = getJob(db, jobId)
  if (!job) return null
  db.update(agentJobs)
    .set({ progressBytes: Math.max(0, Math.floor(uploadedBytes)) })
    .where(eq(agentJobs.id, jobId))
    .run()
  return getJob(db, jobId)
}

export interface FinishJobInput {
  status: string
  exitCode?: number | null
  stdout?: string | null
  stderr?: string | null
  error?: string | null
  truncated?: boolean
}

export function finishJob(
  db: OpsDatabase,
  jobId: string,
  input: FinishJobInput,
): AgentJobRow | null {
  const job = getJob(db, jobId)
  if (!job) return null
  if ((JOB_TERMINAL_STATUSES as readonly string[]).includes(job.status)) return job
  if (job.status !== 'claimed') throw new Error(`任务状态不允许上报结果：${job.status}`)
  db.update(agentJobs)
    .set({
      status: input.status,
      exitCode: input.exitCode ?? null,
      stdout: input.stdout ?? null,
      stderr: input.stderr ?? null,
      error: input.error ?? null,
      truncated: Boolean(input.truncated),
      finishedAt: sqliteNow(),
    })
    .where(eq(agentJobs.id, jobId))
    .run()
  return getJob(db, jobId)
}
