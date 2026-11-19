import { and, desc, eq, inArray, type SQL } from 'drizzle-orm'

import { opsJobs, type OpsDatabase } from '@ops-agent/core-db'

/** 通用运维任务（巡检/监控采样/备份等）的 HTTP / RPC 视图。 */
export type OpsJobRow = typeof opsJobs.$inferSelect

export function opsJobView(row: OpsJobRow) {
  return {
    id: row.id,
    workspace_id: row.workspaceId,
    job_type: row.jobType,
    scope_type: row.scopeType,
    scope_id: row.scopeId,
    status: row.status,
    progress: row.progress as Record<string, unknown>,
    result: (row.result ?? null) as Record<string, unknown> | null,
    error: row.error,
    created_at: row.createdAt,
    started_at: row.startedAt,
    finished_at: row.finishedAt,
  }
}

export type OpsJobView = ReturnType<typeof opsJobView>

export interface OpsJobFilter {
  workspace_id?: string | null
  job_type?: string | null
  status?: string | null
  limit?: number
}

export function listOpsJobs(db: OpsDatabase, filter: OpsJobFilter = {}): OpsJobView[] {
  const conditions: SQL[] = []
  if (filter.workspace_id) conditions.push(eq(opsJobs.workspaceId, filter.workspace_id))
  if (filter.job_type) conditions.push(eq(opsJobs.jobType, filter.job_type))
  if (filter.status) conditions.push(eq(opsJobs.status, filter.status))
  const query = conditions.length > 0 ? db.select().from(opsJobs).where(and(...conditions)) : db.select().from(opsJobs)
  return query
    .orderBy(desc(opsJobs.createdAt))
    .limit(Math.max(1, Math.min(Number(filter.limit ?? 30) || 30, 200)))
    .all()
    .map(opsJobView)
}

export function getOpsJob(db: OpsDatabase, jobId: string): OpsJobView | null {
  const row = db
    .select()
    .from(opsJobs)
    .where(eq(opsJobs.id, jobId))
    .get() as OpsJobRow | undefined
  return row ? opsJobView(row) : null
}

export function listActiveOpsJobs(db: OpsDatabase, jobType: string): OpsJobRow[] {
  return db
    .select()
    .from(opsJobs)
    .where(and(eq(opsJobs.jobType, jobType), inArray(opsJobs.status, ['queued', 'running'])))
    .orderBy(desc(opsJobs.createdAt))
    .all() as OpsJobRow[]
}
