import {
  appendRunEvent,
  decideApproval,
  finishRun,
  getApproval,
  getRun,
  listApprovals,
  updateSession,
  type ApprovalRow,
  type DecideApprovalOptions,
  type DecideApprovalResult,
  type OpsDatabase,
} from '@ops-agent/core-db'

const REJECTED_MESSAGE = '审批被拒绝，操作不会执行'

/**
 * 待审批记录只有在运行仍停在 waiting_approval 时才可决策。
 * 运行已停止/被恢复流程接管时，批准不会再触发执行，必须在入口拦下。
 */
export function inactiveApprovalRunReason(
  db: OpsDatabase,
  approvalId: string,
): string | null {
  const approval = getApproval(db, approvalId)
  if (!approval || approval.status !== 'pending') return null
  const run = getRun(db, approval.runId)
  if (!run || run.status !== 'waiting_approval') return '任务已停止，该审批已失效'
  return null
}

/**
 * 决策成功后补记运行事件，与 Python repo.decide_approval 对齐：
 * approval_decided 让前端审批卡片收敛；拒绝时结束仍在等待的运行，避免永久挂起。
 */
export function decideApprovalWithEvents(
  db: OpsDatabase,
  approvalId: string,
  options: DecideApprovalOptions,
): DecideApprovalResult {
  const result = decideApproval(db, approvalId, options)
  const approval = result.approval
  if (result.outcome !== 'ok' || !approval) return result

  appendRunEvent(db, approval.runId, 'approval_decided', {
    approval_id: approval.id,
    decision: approval.status,
    decided_by: approval.decidedBy,
  })
  if (result.lease) {
    appendRunEvent(db, approval.runId, 'lease_created', {
      lease_id: result.lease.id,
      approval_id: approval.id,
      tool: approval.toolName,
      label: result.lease.label,
      expires_at: result.lease.expiresAt,
    })
  }
  if (approval.status === 'approved') {
    // 已批准表示不再等用户，侧栏应马上从「待审批」切到运行中；
    // 实际恢复要等 worker 扫到这条审批。
    updateSession(db, approval.sessionId, { lastRunStatus: 'running' })
  }
  if (approval.status === 'rejected') {
    const run = getRun(db, approval.runId)
    if (run && run.status === 'waiting_approval') {
      appendRunEvent(db, approval.runId, 'error', { message: REJECTED_MESSAGE })
      finishRun(db, approval.runId, { status: 'failed', error: REJECTED_MESSAGE })
    }
  }
  return result
}

export interface ApprovalService {
  listForRun(runId: string): ApprovalRow[]
  get(approvalId: string): ApprovalRow | null
  decide(approvalId: string, options: DecideApprovalOptions): DecideApprovalResult
}

export function createApprovalService(db: OpsDatabase): ApprovalService {
  return {
    listForRun(runId) {
      return listApprovals(db, runId)
    },
    get(approvalId) {
      return getApproval(db, approvalId)
    },
    decide(approvalId, options) {
      return decideApprovalWithEvents(db, approvalId, options)
    },
  }
}
