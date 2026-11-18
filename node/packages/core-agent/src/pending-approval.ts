import {
  appendRunEvent,
  createApproval,
  getSession,
  recentCommandHistory,
  saveExtensionPayload,
  updateRunStatus,
  type ApprovalRow,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { approvalRiskFields, reviewCommand, reviewToolApproval } from '@ops-agent/core-policy'
import { dangerousCommandReason } from '@ops-agent/core-safety'

import type { ModelClient } from './types'

export interface PendingApproval {
  callId: string
  toolName: string
  arguments: Record<string, unknown>
  code: string
  reason: string
}

export interface RecordPendingApprovalOptions {
  db: OpsDatabase
  runId: string
  sessionId: string
  pending: PendingApproval
  model: ModelClient
  modelName?: string
}

/**
 * 审批落库后追加带 approval_id 的事件：前端只认这个字段提交决策。
 * 首次执行与审批后恢复都必须走这里，否则恢复出来的审批卡片点不动。
 */
export async function recordPendingApproval(
  options: RecordPendingApprovalOptions,
): Promise<ApprovalRow> {
  const { db, runId, sessionId, pending } = options
  const session = getSession(db, sessionId)
  const command = String(pending.arguments.command ?? '')
  const isCommandPlan = pending.toolName === 'propose_command_plan'
  const plannedCount =
    isCommandPlan && Array.isArray(pending.arguments.commands)
      ? pending.arguments.commands.length
      : 0
  const summary =
    isCommandPlan && plannedCount > 0
      ? `执行计划：${plannedCount} 项命令/文件写入`
      : pending.reason || pending.code
  const parserStatus = pending.code.includes('unresolved')
    ? 'unresolved'
    : pending.code.includes('partial')
      ? 'partial'
      : ''
  const history =
    command && parserStatus
      ? recentCommandHistory(db, String(pending.arguments.host ?? '') || null, {
          workspaceId: session?.workspaceId ?? null,
        })
      : []
  const riskReview =
    command && parserStatus
      ? await reviewCommand({
          client: options.model,
          model: options.modelName ?? 'unknown',
          tool: pending.toolName,
          host: String(pending.arguments.host ?? '') || null,
          command,
          parserStatus,
          mode: session?.permissionMode ?? 'auto',
          matchedRules: [],
          history,
        })
      : await reviewToolApproval({
          client: options.model,
          model: options.modelName ?? 'unknown',
          tool: pending.toolName,
          host: String(pending.arguments.host ?? '') || null,
          arguments: pending.arguments,
          reason: pending.reason || pending.code,
          mode: session?.permissionMode ?? 'auto',
        })
  const dangerous = command ? dangerousCommandReason(command) !== null : false
  const riskReviewRecord = riskReview as unknown as Record<string, unknown> | null
  const riskFields = approvalRiskFields({
    effect: 'ask',
    code: pending.code,
    dangerous,
    parserStatus,
    riskReview: riskReviewRecord,
  })
  const approval = createApproval(db, {
    runId,
    callId: pending.callId,
    toolName: pending.toolName,
    arguments: pending.arguments,
    summary,
    sessionId,
    ...(isCommandPlan ? { ttlMinutes: 240 } : {}),
  })
  saveExtensionPayload(db, 'approvals', approval.id, 'ops.approval_policy', {
    parser_status: parserStatus,
    policy_decision: { effect: 'ask', code: pending.code },
    risk_review: riskReviewRecord,
    risk_level: riskFields.risk_level,
    risk_label: riskFields.risk_label,
    risk_source: riskFields.risk_source,
    risk_guidance: riskFields.risk_guidance,
    dangerous,
    mode_at_creation: session?.permissionMode ?? 'auto',
  })
  appendRunEvent(db, runId, 'approval_required', {
    approval_id: approval.id,
    call_id: pending.callId,
    tool: pending.toolName,
    name: pending.toolName,
    arguments: pending.arguments,
    summary: approval.summary,
    code: pending.code,
    reason: pending.reason,
    dangerous,
    parser_status: parserStatus,
    risk_review: riskReviewRecord,
    risk_level: riskFields.risk_level,
    risk_label: riskFields.risk_label,
    risk_source: riskFields.risk_source,
    risk_guidance: riskFields.risk_guidance,
    expires_at: approval.expiresAt
      ? new Date(`${approval.expiresAt.replace(' ', 'T')}Z`).toISOString()
      : null,
  })
  updateRunStatus(db, runId, 'waiting_approval')
  return approval
}
