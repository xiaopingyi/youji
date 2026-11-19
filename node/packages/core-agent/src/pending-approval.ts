import {
  appendRunEvent,
  createApproval,
  saveExtensionPayload,
  updateRunStatus,
  type ApprovalRow,
  type OpsDatabase,
} from '@ops-agent/core-db'

import type { ModelClient } from './types'

export interface PendingApproval {
  callId: string
  toolName: string
  arguments: Record<string, unknown>
  code: string
  reason: string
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
 */
export async function recordPendingApproval(
  options: RecordPendingApprovalOptions,
): Promise<ApprovalRow> {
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
  const approval = createApproval(db, {
    runId,
    callId: pending.callId,
    toolName: pending.toolName,
    arguments: pending.arguments,
    summary: review.summary || pending.reason || pending.code,
    sessionId,
    ...(review.ttlMinutes ? { ttlMinutes: review.ttlMinutes } : {}),
  })
  if (review.extension) {
    saveExtensionPayload(db, 'approvals', approval.id, review.extension.key, review.extension.payload)
  }
  appendRunEvent(db, runId, 'approval_required', {
    approval_id: approval.id,
    call_id: pending.callId,
    tool: pending.toolName,
    name: pending.toolName,
    arguments: pending.arguments,
    summary: approval.summary,
    code: pending.code,
    reason: pending.reason,
    ...(review.eventFields ?? {}),
    expires_at: approval.expiresAt
      ? new Date(`${approval.expiresAt.replace(' ', 'T')}Z`).toISOString()
      : null,
  })
  updateRunStatus(db, runId, 'waiting_approval')
  return approval
}
