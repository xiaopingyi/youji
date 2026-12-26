import {
  appendRunEvent,
  consumePendingRunInjections,
  finishRun,
  getApproval,
  getRun,
  listApprovals,
  loadExtensionPayload,
  markApprovalConsumed,
  markApprovalExecuted,
  updateRunStatus,
  type OpsDatabase,
} from '@ops-agent/core-db'

import {
  dropApprovalContext,
  rememberApprovalContext,
  takeApprovalContext,
} from './approval-context'
import { createContextCompactor, estimateToolSchemaTokens, type SourcedMessage } from './compaction'
import { friendlyModelError } from './errors'
import {
  archiveTransform,
  commitRunAnswer,
  incompleteAnswer,
  maybeEnqueueMemory,
  persistRunActiveTime,
  recordPendingClientTool,
  redactPersistedText,
  readRunBaseline,
  sanitizeEventPayload,
} from './executor'
import { buildSessionHistory } from './history'
import { CANCELLED_REASON, runAgentLoop } from './loop'
import { createToolBatchStore } from './tool-batch'
import {
  recordPendingApproval,
  TOOL_FINGERPRINT_NAMESPACE,
  type ApprovalReviewer,
  type PendingApproval,
} from './pending-approval'
import { recordAgentStep } from './step-narration'
import { toolFingerprint } from './tool-fingerprint'
import { createUsageReporter } from './usage-reporter'
import type { AgentTool, ChatMessage, GateVerdict, ModelClient, ToolExecution } from './types'

export interface ResumeRuntime {
  model: ModelClient
  modelName?: string
  tools: AgentTool[]
  callTool: (tool: AgentTool, arguments_: Record<string, unknown>) => Promise<ToolExecution>
  /** 仅用于执行本次刚获批的那一条工具调用（携带 approvalId），避免把 approvalId 泄漏给后续整条 runAgentLoop。 */
  callApprovedTool?: (
    tool: AgentTool,
    arguments_: Record<string, unknown>,
    approvalId: string,
  ) => Promise<ToolExecution>
  evaluate?: (tool: AgentTool, arguments_: Record<string, unknown>) => GateVerdict
}

export interface ResumeOptions {
  db: OpsDatabase
  approvalId: string
  runtime: ResumeRuntime
  systemPrompt?: string
  maxSteps?: number
  maxTotalTokens?: number
  maxActiveSeconds?: number
  maxToolCalls?: number
  maxCostUsd?: number
  pricing?: { inputPricePerMillion: number; outputPricePerMillion: number }
  contextBudgetTokens?: number
  maxOutputTokens?: number
  enrichMessages?: (
    messages: ChatMessage[],
    meta: { step: number; toolCalls: number },
  ) => Promise<ChatMessage[] | undefined>
  normalizeArguments?: (
    tool: AgentTool,
    arguments_: Record<string, unknown>,
  ) => Record<string, unknown>
  /** 领域层的审批补充（风险评估、摘要等）。 */
  reviewApproval?: ApprovalReviewer
  /** 领域专用的上下文压缩提示词。 */
  summaryPrompt?: string
  /** 与首次执行一致：合并此前 search_tools 发现的工具。 */
  dynamicTools?: () => AgentTool[]
  refreshTools?: () => AgentTool[]
  resourceKey?: (tool: AgentTool, arguments_: Record<string, unknown>) => string
  completionHint?: () => string | undefined
}

export interface ResumeResult {
  status: string
  answer?: string | null
  error?: string | null
}

/**
 * 审批决策后恢复运行：
 * - approved：复核工具指纹与权限后执行该调用，把结果回填给模型；
 * - rejected：不执行该调用，把“用户拒绝（未执行）”作为 tool_result 回传给模型，由模型总结前序证据或给出替代方案；
 *   单次运行累计被拒 ≥ 2 次时自动开启防反复弹窗护栏，不再允许继续发起写审批。
 */
export async function resumeRunAfterApproval(options: ResumeOptions): Promise<ResumeResult> {
  const { db, approvalId, runtime } = options
  const approval = getApproval(db, approvalId)
  if (!approval) return { status: 'not_found', error: '审批不存在' }
  const isRejected = approval.status === 'rejected'
  if (approval.status !== 'approved' && !isRejected) {
    const run = getRun(db, approval.runId)
    return { status: run?.status ?? 'unknown', error: '审批尚未决策' }
  }
  if (approval.consumedAt) {
    const run = getRun(db, approval.runId)
    return { status: run?.status ?? 'unknown', error: '审批已处理' }
  }

  const run = getRun(db, approval.runId)
  if (!run) return { status: 'not_found', error: '运行不存在' }
  if (run.status !== 'waiting_approval') {
    return { status: run.status, error: '运行不在等待审批状态' }
  }

  if (run.cancelRequested) {
    finishRun(db, run.id, { status: 'cancelled', answer: null })
    maybeEnqueueMemory(db, run)
    return { status: 'cancelled', answer: null } as ResumeResult
  }
  const claimed = db.transaction((tx) => {
    if (getRun(tx, run.id)?.status !== 'waiting_approval') return false
    updateRunStatus(tx, run.id, 'running')
    return true
  })
  if (!claimed)
    return { status: getRun(db, run.id)?.status ?? 'failed', error: '审批已由其他执行者认领' }
  // 审批等待到此结束；从这里开始的策略复核与工具执行都属于活动时间。
  const resumeStartedAt = Date.now()

  const batchStore = createToolBatchStore(db, run.id)
  const pendingBatch = batchStore.snapshot()
  if (pendingBatch?.uncertain) {
    const error = '前次工具执行结果未知，禁止自动重试，请先核验实际结果'
    finishRun(db, run.id, { status: 'failed', error })
    return { status: 'failed', error }
  }
  const tool = runtime.tools.find((item) => item.name === approval.toolName)
  if (!isRejected && tool) {
    // 审批锁定的是暂停时的定义；同名工具被改实现后，旧授权不能继续执行。
    const stored = loadExtensionPayload(
      db,
      'approvals',
      approval.id,
      TOOL_FINGERPRINT_NAMESPACE,
    )?.fingerprint
    const current = toolFingerprint(tool)
    if (typeof stored !== 'string' || !stored) {
      const error = '审批缺少工具定义指纹，无法确认批准的操作，请重新发起审批'
      appendRunEvent(db, run.id, 'tool_result', {
        id: approval.callId,
        name: approval.toolName,
        ok: false,
        is_error: true,
        executed: false,
        content: error,
      })
      appendRunEvent(db, run.id, 'error', {
        phase: 'tool_definition',
        code: 'tool_fingerprint_missing',
        message: error,
      })
      finishRun(db, run.id, { status: 'failed', error })
      dropApprovalContext(run.id)
      return { status: 'failed', error }
    }
    if (stored !== current) {
      const error = '工具定义在审批后已变更，已拒绝执行；请重新发起审批'
      appendRunEvent(db, run.id, 'tool_result', {
        id: approval.callId,
        name: approval.toolName,
        ok: false,
        is_error: true,
        executed: false,
        content: error,
      })
      appendRunEvent(db, run.id, 'error', {
        phase: 'tool_definition',
        code: 'tool_definition_changed',
        message: error,
        approved_fingerprint: stored,
        current_fingerprint: current,
      })
      finishRun(db, run.id, { status: 'failed', error })
      dropApprovalContext(run.id)
      return { status: 'failed', error }
    }
  }
  if (!isRejected && tool && runtime.evaluate) {
    let verdict: GateVerdict
    try {
      verdict = runtime.evaluate(tool, approval.arguments)
    } catch (error) {
      verdict = {
        effect: 'deny',
        code: 'evaluate_error',
        reason: error instanceof Error ? error.message : String(error),
      }
    }
    if (verdict.effect === 'deny') {
      const error = `审批恢复时权限拒绝：${verdict.reason || verdict.code}`
      appendRunEvent(db, run.id, 'tool_result', {
        id: approval.callId,
        name: approval.toolName,
        ok: false,
        is_error: true,
        executed: false,
        content: error,
      })
      appendRunEvent(db, run.id, 'error', { phase: 'evaluate', code: verdict.code, message: error })
      finishRun(db, run.id, { status: 'failed', error })
      dropApprovalContext(run.id)
      return { status: 'failed', error }
    }
  }
  const baseline = readRunBaseline(db, run.id)
  const budgetAnswer = (reasons: string[]) =>
    [
      '本次运行已达到预算上限，已停止继续调用工具。',
      `原因：${reasons.join('；')}`,
      '请查看会话概览的层覆盖与工具证据；未验证层需要继续运行或补充授权。',
    ].join('\n')
  const usedActiveSeconds = (baseline.activeSeconds ?? 0) + (Date.now() - resumeStartedAt) / 1000
  if (getRun(db, run.id)?.cancelRequested) {
    persistRunActiveTime(db, run.id, usedActiveSeconds)
    finishRun(db, run.id, { status: 'cancelled', answer: null })
    dropApprovalContext(run.id)
    return { status: 'cancelled', answer: null }
  }
  const reasons: string[] = []
  const tokens = baseline.usage.inputTokens + baseline.usage.outputTokens
  if (
    !isRejected &&
    options.maxToolCalls &&
    options.maxToolCalls > 0 &&
    baseline.toolCalls >= options.maxToolCalls
  )
    reasons.push(`工具调用预算已用尽（${baseline.toolCalls}/${options.maxToolCalls}）`)
  if (options.maxTotalTokens && options.maxTotalTokens > 0 && tokens > options.maxTotalTokens)
    reasons.push(`Token 预算已用尽（${tokens}/${options.maxTotalTokens}）`)
  if (options.maxCostUsd && options.maxCostUsd > 0 && baseline.costUsd > options.maxCostUsd)
    reasons.push(
      `费用预算已用尽（$${baseline.costUsd.toFixed(4)}/$${options.maxCostUsd.toFixed(4)}）`,
    )
  if (
    options.maxActiveSeconds &&
    options.maxActiveSeconds > 0 &&
    usedActiveSeconds >= options.maxActiveSeconds
  )
    reasons.push(
      `执行时长预算已用尽（${usedActiveSeconds.toFixed(1)}s/${options.maxActiveSeconds}s）`,
    )
  if (reasons.length) {
    const answer = budgetAnswer(reasons)
    persistRunActiveTime(db, run.id, usedActiveSeconds)
    appendRunEvent(db, run.id, 'budget_exceeded', {
      reasons,
      budget: {
        tool_calls: baseline.toolCalls,
        max_tool_calls: options.maxToolCalls,
        active_seconds: usedActiveSeconds,
        max_active_seconds: options.maxActiveSeconds,
        tokens,
        max_tokens: options.maxTotalTokens,
        cost_usd: baseline.costUsd,
        max_cost_usd: options.maxCostUsd,
      },
    })
    finishRun(db, run.id, { status: 'budget_exceeded', answer })
    dropApprovalContext(run.id)
    return { status: 'budget_exceeded', answer }
  }
  if (!isRejected && tool?.executor === 'client') {
    const pending = recordPendingClientTool(db, run.id, {
      call_id: approval.callId,
      tool: approval.toolName,
      name: approval.toolName,
      arguments: approval.arguments,
    })
    dropApprovalContext(run.id)
    return { status: pending ? 'waiting_client_tool' : 'cancelled', answer: null }
  }
  let execution: ToolExecution
  if (isRejected) {
    execution = {
      content: `用户拒绝了该操作（未执行）：${approval.toolName}。不要重复申请相同操作；请结合前序已获取的证据给出明确结论、根因分析，或提供更安全的替代方案与手工执行建议。`,
      isError: true,
      executed: false,
    }
  } else if (!tool) {
    execution = { content: `未知工具：${approval.toolName}`, isError: true }
  } else {
    batchStore.update(
      { id: approval.callId, name: approval.toolName, arguments: approval.arguments },
      'running',
      pendingBatch?.messages ?? [],
      toolFingerprint(tool),
    )
    try {
      execution = runtime.callApprovedTool
        ? await runtime.callApprovedTool(tool, approval.arguments, approval.id)
        : await runtime.callTool(tool, approval.arguments)
    } catch (error) {
      execution = {
        content: error instanceof Error ? error.message : String(error),
        isError: true,
      }
    }
  }

  const transformToolResult = archiveTransform(db, run.sessionId, run.id)
  const approvedContent = transformToolResult({
    toolName: approval.toolName,
    callId: approval.callId,
    content: execution.content,
    isError: execution.isError === true,
  })
  appendRunEvent(db, run.id, 'tool_result', {
    id: approval.callId,
    name: approval.toolName,
    ok: execution.isError !== true,
    is_error: execution.isError === true,
    ...(isRejected ? { rejected: true, executed: false } : {}),
    ...(!isRejected && tool && execution.executed !== false ? { executed: true } : {}),
    content: approvedContent,
  })
  execution = { ...execution, content: approvedContent }
  if (pendingBatch) {
    const snapshotMessages = pendingBatch.messages
    snapshotMessages.push({
      role: 'tool',
      tool_call_id: approval.callId,
      name: approval.toolName,
      content: execution.content,
      ...(execution.isError ? { toolResultIsError: true } : {}),
    })
    batchStore.update(
      { id: approval.callId, name: approval.toolName, arguments: approval.arguments },
      'completed',
      snapshotMessages,
    )
  }
  if (isRejected) {
    markApprovalConsumed(db, approval.id)
  } else {
    markApprovalExecuted(db, approval.id)
  }
  // 批准工具的执行耗时必须计入活动时长；恢复后从累计值继续，而不是重新计时。
  const activeSeconds = (baseline.activeSeconds ?? 0) + (Date.now() - resumeStartedAt) / 1000
  if (getRun(db, run.id)?.cancelRequested) {
    finishRun(db, run.id, { status: 'cancelled', answer: null })
    maybeEnqueueMemory(db, run)
    return { status: 'cancelled', answer: null } as ResumeResult
  }

  // 同一进程内优先沿用审批中断前的完整消息，避免从数据库重建时丢掉刚查到的证据。
  const cached = takeApprovalContext(run.id)
  const cachedPendingCall =
    cached !== null &&
    (() => {
      const lastAssistant = [...cached].reverse().find((message) => message.role === 'assistant')
      const calls = lastAssistant?.tool_calls ?? []
      const resolved = new Set(
        cached.filter((message) => message.role === 'tool').map((message) => message.tool_call_id),
      )
      return (
        calls.some((call) => call.id === approval.callId) &&
        !resolved.has(approval.callId) &&
        calls.every((call) => call.id === approval.callId || resolved.has(call.id))
      )
    })()

  let loopMessages: ChatMessage[]
  let loopItems: SourcedMessage[]
  const restoredBatch = batchStore.snapshot()
  if (restoredBatch) {
    loopMessages = restoredBatch.messages
    loopItems = loopMessages.map((message) => ({ message, source: message.sourceEventId ?? null }))
  } else if (cached && cachedPendingCall) {
    loopMessages = [
      ...cached,
      {
        role: 'tool',
        content: execution.content,
        tool_call_id: approval.callId,
        name: approval.toolName,
      },
    ]
    loopItems = loopMessages.map((message) => ({ message, source: message.sourceEventId ?? null }))
  } else {
    const historyItems = buildSessionHistory(db, run.sessionId, options.systemPrompt, {
      currentRunId: run.id,
      traceRunIds: [run.id],
      excludeCallId: approval.callId,
    })
    historyItems.push(
      {
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: approval.callId,
              name: approval.toolName,
              arguments: approval.arguments,
            },
          ],
        },
        source: null,
      },
      {
        message: {
          role: 'tool',
          content: execution.content,
          tool_call_id: approval.callId,
          name: approval.toolName,
        },
        source: null,
      },
    )
    loopItems = historyItems
    loopMessages = historyItems.map((item) => item.message)
  }
  const contextBudgetTokens = Number(options.contextBudgetTokens ?? 0)
  const compactor =
    contextBudgetTokens > 0
      ? createContextCompactor({
          db,
          sessionId: run.sessionId,
          runId: run.id,
          model: runtime.model,
          contextBudgetTokens,
          ...(options.maxOutputTokens !== undefined
            ? { maxOutputTokens: options.maxOutputTokens }
            : {}),
          ...(options.summaryPrompt ? { summaryPrompt: options.summaryPrompt } : {}),
          toolTokens: estimateToolSchemaTokens(runtime.tools),
          initialItems: loopItems,
        })
      : null

  const approvalRef: { current: PendingApproval | null } = { current: null }
  const clientToolRef: { current: Record<string, unknown> | null } = { current: null }

  const controller = new AbortController()
  const cancelTimer = setInterval(() => {
    if (getRun(db, run.id)?.cancelRequested && !controller.signal.aborted) controller.abort()
  }, 250)
  let loop: Awaited<ReturnType<typeof runAgentLoop>>
  const usageReporter = createUsageReporter({
    db,
    runId: run.id,
    sessionId: run.sessionId,
    model: runtime.modelName ?? 'unknown',
    ...(options.contextBudgetTokens !== undefined
      ? { contextBudgetTokens: options.contextBudgetTokens }
      : {}),
    ...(options.pricing ? { pricing: options.pricing } : {}),
    baselineActiveSeconds: activeSeconds,
  })
  const guardedCallTool: typeof runtime.callTool = async (tool, arguments_) => {
    if (getRun(db, run.id)?.cancelRequested) {
      controller.abort()
      return { content: '运行已取消', isError: true, executed: false }
    }
    const result = await runtime.callTool(tool, arguments_)
    if (getRun(db, run.id)?.cancelRequested) controller.abort()
    return result
  }
  const rejectedCount = listApprovals(db, run.id).filter((item) => item.status === 'rejected').length
  const effectiveEvaluate: ResumeRuntime['evaluate'] = runtime.evaluate
    ? (candidateTool, candidateArgs) => {
        if (rejectedCount >= 2 && candidateTool.name === 'dispatch_subagent') {
          return {
            effect: 'deny',
            code: 'rejection_limit',
            reason: '本次运行已被用户多次拒绝，不再派生子代理或发起新的审批，请直接总结结论或给出手工操作建议',
          }
        }
        const verdict = runtime.evaluate!(candidateTool, candidateArgs)
        if (rejectedCount >= 2 && verdict.effect === 'ask') {
          return {
            effect: 'deny',
            code: 'rejection_limit',
            reason: '本次运行已被用户多次拒绝，不再发起新的审批，请直接总结结论或给出手工操作建议',
          }
        }
        return verdict
      }
    : undefined
  try {
    loop = await runAgentLoop({
      model: runtime.model,
      tools: runtime.tools,
      batchStore,
      initialToolCalls: restoredBatch?.pending,
      callTool: guardedCallTool,
      ...(effectiveEvaluate ? { evaluate: effectiveEvaluate } : {}),
      messages: loopMessages,
      ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
      ...(options.maxTotalTokens !== undefined ? { maxTotalTokens: options.maxTotalTokens } : {}),
      ...(options.maxActiveSeconds !== undefined
        ? { maxActiveSeconds: options.maxActiveSeconds }
        : {}),
      ...(options.maxToolCalls !== undefined ? { maxToolCalls: options.maxToolCalls } : {}),
      ...(options.maxCostUsd !== undefined ? { maxCostUsd: options.maxCostUsd } : {}),
      ...(options.pricing ? { pricing: options.pricing } : {}),
      ...(compactor ? { prepareMessages: compactor } : {}),
      ...(options.enrichMessages ? { enrichMessages: options.enrichMessages } : {}),
      ...(options.normalizeArguments ? { normalizeArguments: options.normalizeArguments } : {}),
      ...(options.dynamicTools ? { dynamicTools: options.dynamicTools } : {}),
      ...(options.refreshTools ? { refreshTools: options.refreshTools } : {}),
      ...(options.resourceKey ? { resourceKey: options.resourceKey } : {}),
      ...(options.completionHint ? { completionHint: options.completionHint } : {}),
      transformToolResult,
      consumeSteering: () =>
        consumePendingRunInjections(db, run.id).map((item) => item.content),
      baseline: { ...readRunBaseline(db, run.id), activeSeconds },
      contextBudgetTokens,
      ...(options.maxOutputTokens !== undefined
        ? { maxOutputTokens: options.maxOutputTokens }
        : {}),
      signal: controller.signal,
      onUsage: usageReporter,
      onEvent: (event) => {
        if (event.kind === 'client_tool_required') {
          clientToolRef.current = { ...event.payload }
          return
        }
        if (event.kind === 'approval_required') {
          approvalRef.current = {
            callId: String(event.payload.id ?? ''),
            toolName: String(event.payload.name ?? ''),
            arguments:
              event.payload.arguments && typeof event.payload.arguments === 'object'
                ? (event.payload.arguments as Record<string, unknown>)
                : {},
            code: String(event.payload.code ?? 'approval_required'),
            reason: String(event.payload.reason ?? ''),
            ...(typeof event.payload.tool_fingerprint === 'string'
              ? { toolFingerprint: event.payload.tool_fingerprint }
              : {}),
          }
          // 审批落库后才追加带 approval_id 的事件，前端据此提交决策。
          return
        }
        if (event.kind === 'agent_step') {
          recordAgentStep(db, run.id, run.sessionId, event.payload)
          return
        }
        appendRunEvent(db, run.id, event.kind, sanitizeEventPayload(event.kind, event.payload))
      },
    })
  } finally {
    clearInterval(cancelTimer)
  }
  // 再次暂停或结束时同样落检查点，保证多段暂停的耗时能接续。
  persistRunActiveTime(db, run.id, loop.activeSeconds)

  if (loop.stoppedReason === 'answer') {
    const answer = redactPersistedText(loop.content ?? '')
    const committed = commitRunAnswer(db, run.id, run.sessionId, answer, incompleteAnswer(loop))
    maybeEnqueueMemory(db, run)
    dropApprovalContext(run.id)
    return { status: committed ? 'succeeded' : 'cancelled', answer: committed ? answer : null }
  }

  const pendingApproval = approvalRef.current
  if (loop.stoppedReason === 'approval_required' && pendingApproval) {
    const approval = await recordPendingApproval({
      db,
      runId: run.id,
      sessionId: run.sessionId,
      pending: pendingApproval,
      model: runtime.model,
      ...(runtime.modelName !== undefined ? { modelName: runtime.modelName } : {}),

      ...(options.reviewApproval ? { review: options.reviewApproval } : {}),
    })
    if (!approval) {
      // 复审期间被取消：不要再把运行挂回等待审批。
      const current = getRun(db, run.id)
      maybeEnqueueMemory(db, run)
      dropApprovalContext(run.id)
      return { status: current?.status ?? 'cancelled', answer: null }
    }
    rememberApprovalContext(run.id, loopMessages)
    return { status: 'waiting_approval', answer: null }
  }

  const pendingClientTool = clientToolRef.current
  if (loop.stoppedReason === 'client_tool_required' && pendingClientTool) {
    const pending = recordPendingClientTool(db, run.id, pendingClientTool)
    dropApprovalContext(run.id)
    return { status: pending ? 'waiting_client_tool' : 'cancelled', answer: null }
  }

  if (loop.stoppedReason === 'budget_exceeded') {
    const answer = loop.content ?? null
    finishRun(db, run.id, {
      status: 'budget_exceeded',
      ...(answer ? { answer } : {}),
    })
    maybeEnqueueMemory(db, run)
    dropApprovalContext(run.id)
    return { status: 'budget_exceeded', answer }
  }

  if (getRun(db, run.id)?.cancelRequested || loop.error === CANCELLED_REASON) {
    finishRun(db, run.id, { status: 'cancelled', answer: null })
    maybeEnqueueMemory(db, run)
    dropApprovalContext(run.id)
    return { status: 'cancelled', answer: null }
  }

  const rawError =
    loop.error ?? (loop.stoppedReason === 'max_steps' ? '达到最大轮次，运行已停止' : '运行失败')
  const error = friendlyModelError(rawError) ?? rawError
  finishRun(db, run.id, { status: 'failed', error })
  maybeEnqueueMemory(db, run)
  dropApprovalContext(run.id)
  return { status: 'failed', error }
}
