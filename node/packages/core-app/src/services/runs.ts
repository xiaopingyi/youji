import {
  appendRunEvent,
  cancelRun,
  createRun,
  decideApproval,
  getRun,
  getSession,
  listActiveRuns,
  listApprovals,
  listRunEvents,
  listRuns,
  type OpsDatabase,
  type RunRow,
} from '@ops-agent/core-db'
import { projectRunHistory } from '@ops-agent/core-context'

/**
 * 停止运行并作废它还在等待的审批。
 * 运行停止后恢复链路不会再消费这些审批，留着可点击只会让用户批准一个永远不会执行的命令。
 */
export function cancelRunWithApprovals(db: OpsDatabase, runId: string): RunRow | null {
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
