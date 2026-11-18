import {
  appState,
  getWorkspace,
  listMemoryEntries,
  memoryJobs,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

function iso(value: string | null | undefined): string | null {
  if (!value) return null
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)) {
    return `${value.replace(' ', 'T')}+00:00`
  }
  return value
}

/** 工作区记忆状态：HTTP 与 RPC 共用，避免两条通道返回不同字段。 */
export function workspaceMemoryStatus(db: OpsDatabase, workspaceId: string) {
  const workspace = getWorkspace(db, workspaceId)
  if (!workspace) return null
  const entries = listMemoryEntries(db, { workspaceId, includeArchived: true })
  const counts: Record<string, number> = {}
  for (const entry of entries) {
    counts[entry.status] = (counts[entry.status] ?? 0) + 1
  }
  const jobs = db
    .select({ state: memoryJobs.state })
    .from(memoryJobs)
    .where(eq(memoryJobs.workspaceId, workspaceId))
    .all()
  const revisionRow = db
    .select()
    .from(appState)
    .where(eq(appState.key, 'global_knowledge_revision'))
    .get() as { valueJson?: unknown } | undefined
  const globalRevision = Number(
    typeof revisionRow?.valueJson === 'number'
      ? revisionRow.valueJson
      : ((revisionRow?.valueJson as { value?: unknown } | undefined)?.value ?? 0),
  )
  return {
    workspace_id: workspaceId,
    archived_at: iso(workspace.archivedAt),
    retrieval_revision: Number(workspace.retrievalRevision ?? 0),
    active: counts.active ?? 0,
    conflict: counts.conflict ?? 0,
    forgotten: counts.forgotten ?? 0,
    jobs_pending: jobs.filter((job) => ['pending', 'running'].includes(job.state)).length,
    jobs_failed: jobs.filter((job) => job.state === 'failed').length,
    workspace_revision: Number(workspace.retrievalRevision ?? 0),
    global_knowledge_revision: Number.isFinite(globalRevision) ? globalRevision : 0,
  }
}
