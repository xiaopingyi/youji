import {
  appendRunEvent,
  createApproval,
  finishRun,
  getRun,
  saveExtensionPayload,
  updateRunStatus,
  type ApprovalRow,
  type OpsDatabase,
} from '@ops-agent/core-db'

import type { ModelClient } from './types'

/** 审批行上固化工具定义指纹的扩展命名空间。 */
export const TOOL_FINGERPRINT_NAMESPACE = 'core.tool_definition'

export interface PendingApproval {
  callId: string
  toolName: string
  arguments: Record<string, unknown>
  code: string
  reason: string
  /** 暂停时工具定义的指纹；恢复时必须与此一致。 */
  toolFingerprint?: string
}

export interface ApprovalReviewInput {
  db: OpsDatabase
  runId: string
  sessionId: string
  pending: PendingApproval
  model: ModelClient
  modelName?: string
}

/** 领域层对一次审批的补充：风险评估、摘要、有效期，以及前端需要的额外字段。 */
export interface ApprovalReview {
  summary?: string
  ttlMinutes?: number
  extension?: { key: string; payload: Record<string, unknown> }
  eventFields?: Record<string, unknown>
}

export type ApprovalReviewer = (input: ApprovalReviewInput) => Promise<ApprovalReview>

export interface RecordPendingApprovalOptions extends ApprovalReviewInput {
  review?: ApprovalReviewer
}

/**
 * 审批落库后追加带 approval_id 的事件：前端只认这个字段提交决策。
 * 首次执行与审批后恢复都必须走这里，否则恢复出来的审批卡片点不动。
 *
 * 风险评估是异步模型调用，期间用户可能取消运行；落库前必须在同一事务里
 * 复核取消状态，否则会留下一个永远等不到审批的运行。
 */
export async function recordPendingApproval(
  options: RecordPendingApprovalOptions,
): Promise<ApprovalRow | null> {
  const { db, runId, sessionId, pending } = options
  let review: ApprovalReview = {}
  if (options.review) {
    try {
      review = await options.review(options)
    } catch {
      // 风险评估只是辅助信息，失败时照常创建审批。
      review = {}
    }
  }
  return db.transaction((tx) => {
    const run = getRun(tx, runId)
    if (!run) return null
    if (run.cancelRequested) {
      finishRun(tx, runId, { status: 'cancelled', answer: null })
      return null
    }
    if (run.status !== 'running') return null
    const approval = createApproval(tx, {
      runId,
      callId: pending.callId,
      toolName: pending.toolName,
      arguments: pending.arguments,
      summary: review.summary || pending.reason || pending.code,
      sessionId,
      ...(review.ttlMinutes ? { ttlMinutes: review.ttlMinutes } : {}),
    })
    if (review.extension) {
      saveExtensionPayload(
        tx,
        'approvals',
        approval.id,
        review.extension.key,
        review.extension.payload,
      )
    }
    if (pending.toolFingerprint) {
      saveExtensionPayload(tx, 'approvals', approval.id, TOOL_FINGERPRINT_NAMESPACE, {
        fingerprint: pending.toolFingerprint,
      })
    }
    appendRunEvent(tx, runId, 'approval_required', {
      approval_id: approval.id,
      call_id: pending.callId,
      tool: pending.toolName,
      name: pending.toolName,
      arguments: pending.arguments,
      summary: approval.summary,
      code: pending.code,
      reason: pending.reason,
      ...(pending.toolFingerprint ? { tool_fingerprint: pending.toolFingerprint } : {}),
      ...(review.eventFields ?? {}),
      expires_at: approval.expiresAt
        ? new Date(`${approval.expiresAt.replace(' ', 'T')}Z`).toISOString()
        : null,
    })
    updateRunStatus(tx, runId, 'waiting_approval')
    return approval
  })
}
