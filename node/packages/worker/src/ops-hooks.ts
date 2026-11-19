import type { ApprovalReviewer } from '@ops-agent/core-agent'
import { getSession, recentCommandHistory } from '@ops-agent/core-db'
import { approvalRiskFields, reviewCommand, reviewToolApproval } from '@ops-agent/core-policy'
import { dangerousCommandReason } from '@ops-agent/core-safety'

import { COMMAND_PLAN_TOOL } from './command-plan'

export const OPS_COMPACTION_PROMPT = `你是会话压缩器。把较早的运维排查对话压缩成可供后续轮次参考的摘要。
要求：
- 只保留已确认的事实、关键数字/路径/服务名、做出的决定、未解决的问题和下一步。
- 工具结果只保留结论，不要逐行复制日志；保留 ref 编号。
- 不要编造未出现的信息。
- 用中文输出 6-12 条要点，总长度不超过 1200 字。`

/** 运维审批：命令走解析状态 + AI 风险审查，执行计划单独摘要并延长有效期。 */
export const opsApprovalReviewer: ApprovalReviewer = async (input) => {
  const { db, sessionId, pending } = input
  const session = getSession(db, sessionId)
  const command = String(pending.arguments.command ?? '')
  const host = String(pending.arguments.host ?? '') || null
  const isCommandPlan = pending.toolName === COMMAND_PLAN_TOOL
  const plannedCount =
    isCommandPlan && Array.isArray(pending.arguments.commands)
      ? pending.arguments.commands.length
      : 0
  const parserStatus = pending.code.includes('unresolved')
    ? 'unresolved'
    : pending.code.includes('partial')
      ? 'partial'
      : ''
  const mode = session?.permissionMode ?? 'auto'
  const riskReview =
    command && parserStatus
      ? await reviewCommand({
          client: input.model,
          model: input.modelName ?? 'unknown',
          tool: pending.toolName,
          host,
          command,
          parserStatus,
          mode,
          matchedRules: [],
          history: recentCommandHistory(db, host, { workspaceId: session?.workspaceId ?? null }),
        })
      : await reviewToolApproval({
          client: input.model,
          model: input.modelName ?? 'unknown',
          tool: pending.toolName,
          host,
          arguments: pending.arguments,
          reason: pending.reason || pending.code,
          mode,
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
  const fields = {
    dangerous,
    parser_status: parserStatus,
    risk_review: riskReviewRecord,
    risk_level: riskFields.risk_level,
    risk_label: riskFields.risk_label,
    risk_source: riskFields.risk_source,
    risk_guidance: riskFields.risk_guidance,
  }
  return {
    ...(isCommandPlan && plannedCount > 0
      ? { summary: `执行计划：${plannedCount} 项命令/文件写入` }
      : {}),
    ...(isCommandPlan ? { ttlMinutes: 240 } : {}),
    extension: {
      key: 'ops.approval_policy',
      payload: {
        ...fields,
        policy_decision: { effect: 'ask', code: pending.code },
        mode_at_creation: mode,
      },
    },
    eventFields: fields,
  }
}
