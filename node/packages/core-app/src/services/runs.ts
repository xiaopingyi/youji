import {
  appendRunEvent,
  cancelRun,
  createRun,
  decideApproval,
  getRun,
  getSession,
  listActiveRuns,
  listApprovals,
  listChildRuns,
  listRunEvents,
  listRuns,
  type OpsDatabase,
  type RunRow,
} from '@ops-agent/core-db'
import { projectRunHistory } from '@ops-agent/core-context'

/**
 * 停止运行、作废待审批，并级联取消该运行派发的所有活跃子运行（防止父运行取消后子代理继续在后台消费资源）。
 */
export function cancelRunWithApprovals(
  db: OpsDatabase,
  runId: string,
  visited: Set<string> = new Set(),
): RunRow | null {
  if (visited.has(runId)) return getRun(db, runId)
  visited.add(runId)
  const row = cancelRun(db, runId)
  if (!row) return null
  for (const approval of listApprovals(db, runId)) {
    if (approval.status !== 'pending') continue
    const result = decideApproval(db, approval.id, {
      decision: 'rejected',
      decidedBy: 'system:stop',
    })
    if (result.outcome !== 'ok') continue
    appendRunEvent(db, runId, 'approval_decided', {
      approval_id: approval.id,
      decision: 'rejected',
      decided_by: 'system:stop',
    })
  }
  for (const child of listChildRuns(db, runId)) {
    cancelRunWithApprovals(db, child.id, visited)
  }
  return row
}

/** 会话已由调用方指定，create 只需其余入参。 */
export interface CreateRunServiceInput {
  question: string
  agentVersionId?: string | null
  parentRunId?: string | null
  scheduledTaskId?: string | null
  attachmentIds?: string[]
  autoContinue?: boolean
  readOnly?: boolean
  recordUserMessage?: boolean
}

export interface RunService {
  get(runId: string): RunRow | null
  active(): RunRow[]
  listForSession(sessionId: string): RunRow[]
  history(runId: string, limit?: number): ReturnType<typeof projectRunHistory>
  cancel(runId: string): RunRow | null
  create(sessionId: string, input: CreateRunServiceInput): RunRow
}

export function createRunService(db: OpsDatabase): RunService {
  return {
    get(runId) {
      return getRun(db, runId)
    },
    create(sessionId, input) {
      if (!getSession(db, sessionId)) throw new Error('会话不存在')
      return createRun(db, { ...input, sessionId })
    },
    active() {
      return listActiveRuns(db)
    },
    listForSession(sessionId) {
      return listRuns(db, sessionId)
    },
    history(runId, limit = 2000) {
      const bounded = Math.max(1, Math.min(Number(limit) || 2000, 5000))
      return projectRunHistory(listRunEvents(db, runId, 0).slice(-bounded))
    },
    cancel(runId) {
      return cancelRunWithApprovals(db, runId)
    },
  }
}
