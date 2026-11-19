import { eq, sql } from 'drizzle-orm'

import {
  appendRunEvent,
  finishRun,
  getApproval,
  getRun,
  listRunEvents,
  markApprovalExecuted,
  messages,
  sessionEvents,
  updateRunStatus,
  usageRecords,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { dropApprovalContext, rememberApprovalContext, takeApprovalContext } from './approval-context'
import { createContextCompactor, estimateToolSchemaTokens } from './compaction'
import { friendlyModelError } from './errors'
import { archiveTransform, maybeEnqueueMemory } from './executor'
import { buildSessionHistory } from './history'
import { CANCELLED_REASON, runAgentLoop } from './loop'
import { recordPendingApproval, type ApprovalReviewer, type PendingApproval } from './pending-approval'
import { recordAgentStep } from './step-narration'
import { createUsageReporter } from './usage-reporter'
import type {
  AgentLoopOptions,
  AgentTool,
  ChatMessage,
  GateVerdict,
  ModelClient,
  ToolExecution,
} from './types'

export interface ResumeRuntime {
  model: ModelClient
  modelName?: string
  tools: AgentTool[]
  callTool: (tool: AgentTool, arguments_: Record<string, unknown>) => Promise<ToolExecution>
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
}

export interface ResumeResult {
  status: string
  answer?: string | null
  error?: string | null
}

/** 本次运行在审批前已消耗的模型调用、Token、费用与工具执行次数。 */
function runBaseline(db: OpsDatabase, runId: string): NonNullable<AgentLoopOptions['baseline']> {
  const row = db
    .select({
      calls: sql<number>`count(*)`,
      input: sql<number>`coalesce(sum(${usageRecords.promptTokens}), 0)`,
      output: sql<number>`coalesce(sum(${usageRecords.completionTokens}), 0)`,
      cost: sql<number>`coalesce(sum(${usageRecords.costUsd}), 0)`,
    })
    .from(usageRecords)
    .where(eq(usageRecords.runId, runId))
    .get()
  const toolCalls = listRunEvents(db, runId).filter(
    (event) =>
      event.kind === 'tool_result' && (event.payload as { executed?: unknown })?.executed === true,
  ).length
  return {
    usage: { inputTokens: Number(row?.input ?? 0), outputTokens: Number(row?.output ?? 0) },
    steps: Number(row?.calls ?? 0),
    toolCalls,
    costUsd: Number(row?.cost ?? 0),
  }
}

function persistAssistantAnswer(
  db: OpsDatabase,
  runId: string,
  sessionId: string,
  answer: string,
): number {
  const inserted = db
    .insert(messages)
    .values({ sessionId, role: 'assistant', content: answer, attachmentIds: [] })
    .run()
  const messageId = Number(inserted.lastInsertRowid)
  db.insert(sessionEvents)
    .values({
      sessionId,
      runId,
      kind: 'message',
      role: 'assistant',
      content: answer,
      callId: null,
      toolName: null,
      payload: { message_id: messageId },
    })
    .run()
  return messageId
}

/**
 * 审批通过后恢复运行：执行被批准的那一次工具调用，把结果回填给模型，
 * 再继续 ReAct 循环。审批一旦执行就标记为 executed，避免重复消费。
 */
export async function resumeRunAfterApproval(options: ResumeOptions): Promise<ResumeResult> {
  const { db, approvalId, runtime } = options
  const approval = getApproval(db, approvalId)
  if (!approval) return { status: 'not_found', error: '审批不存在' }
  if (approval.status !== 'approved') {
    const run = getRun(db, approval.runId)
    return { status: run?.status ?? 'unknown', error: '审批尚未通过' }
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
  updateRunStatus(db, run.id, 'running')

  const tool = runtime.tools.find((item) => item.name === approval.toolName)
  let execution: ToolExecution
  if (!tool) {
    execution = { content: `未知工具：${approval.toolName}`, isError: true }
  } else {
    try {
      execution = await runtime.callTool(tool, approval.arguments)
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
    ...(tool ? { executed: true } : {}),
    content: approvedContent,
  })
  execution = { ...execution, content: approvedContent }
  markApprovalExecuted(db, approval.id)
  if (getRun(db, run.id)?.cancelRequested) {
    finishRun(db, run.id, { status: 'cancelled', answer: null })
    maybeEnqueueMemory(db, run)
    return { status: 'cancelled', answer: null } as ResumeResult
  }

  // 同一进程内优先沿用审批中断前的完整消息，避免从数据库重建时丢掉刚查到的证据。
  const cached = takeApprovalContext(run.id)
  const cachedSingleCall =
    cached !== null &&
    (() => {
      const lastAssistant = [...cached].reverse().find((message) => message.role === 'assistant')
      const calls = lastAssistant?.tool_calls ?? []
      return (
        calls.length === 1 &&
        calls[0]?.id === approval.callId &&
        !cached.some(
          (message) => message.role === 'tool' && message.tool_call_id === approval.callId,
        )
      )
    })()

  let loopMessages: ChatMessage[]
  if (cached && cachedSingleCall) {
    loopMessages = [
      ...cached,
      {
        role: 'tool',
        content: execution.content,
        tool_call_id: approval.callId,
        name: approval.toolName,
      },
    ]
  } else {
    const historyItems = buildSessionHistory(db, run.sessionId, options.systemPrompt, {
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
          initialItems: loopMessages.map((message) => ({ message, source: null })),
        })
      : null

  const approvalRef: { current: PendingApproval | null } = { current: null }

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
  })
  try {
    loop = await runAgentLoop({
      model: runtime.model,
      tools: runtime.tools,
      callTool: runtime.callTool,
      ...(runtime.evaluate ? { evaluate: runtime.evaluate } : {}),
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
      ...(options.normalizeArguments
        ? { normalizeArguments: options.normalizeArguments }
        : {}),
      ...(options.dynamicTools ? { dynamicTools: options.dynamicTools } : {}),
      transformToolResult,
      baseline: runBaseline(db, run.id),
      signal: controller.signal,
      onUsage: usageReporter,
      onEvent: (event) => {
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
          }
          // 审批落库后才追加带 approval_id 的事件，前端据此提交决策。
          return
        }
        if (event.kind === 'agent_step') {
          recordAgentStep(db, run.id, run.sessionId, event.payload)
          return
        }
        appendRunEvent(db, run.id, event.kind, event.payload)
      },
    })
  } finally {
    clearInterval(cancelTimer)
  }

  if (loop.stoppedReason === 'answer') {
    const answer = loop.content ?? ''
    const messageId = persistAssistantAnswer(db, run.id, run.sessionId, answer)
    appendRunEvent(db, run.id, 'answer', { content: answer, message_id: messageId })
    finishRun(db, run.id, { status: 'succeeded', answer })
    maybeEnqueueMemory(db, run)
    dropApprovalContext(run.id)
    return { status: 'succeeded', answer }
  }

  const pendingApproval = approvalRef.current
  if (loop.stoppedReason === 'approval_required' && pendingApproval) {
    await recordPendingApproval({
      db,
      runId: run.id,
      sessionId: run.sessionId,
      pending: pendingApproval,
      model: runtime.model,
      ...(runtime.modelName !== undefined ? { modelName: runtime.modelName } : {}),

      ...(options.reviewApproval ? { review: options.reviewApproval } : {}),
    })
    rememberApprovalContext(run.id, loopMessages)
    return { status: 'waiting_approval', answer: null }
  }

  if (loop.stoppedReason === 'budget_exceeded') {
    finishRun(db, run.id, { status: 'budget_exceeded' })
    maybeEnqueueMemory(db, run)
    dropApprovalContext(run.id)
    return { status: 'budget_exceeded', answer: loop.content ?? null }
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
