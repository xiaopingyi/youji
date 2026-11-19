import {
  appendRunEvent,
  attachments,
  clientToolCalls,
  enqueueMemoryJob,
  finishRun,
  getRun,
  getSession,
  getWorkspace,
  updateRunStatus,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { randomUUID } from 'node:crypto'

import { and, eq, inArray } from 'drizzle-orm'

import { createContextCompactor, estimateToolSchemaTokens } from './compaction'
import { recordAgentStep } from './step-narration'
import { archiveToolResult } from './context-store'
import { dropApprovalContext, rememberApprovalContext } from './approval-context'
import { friendlyModelError } from './errors'
import { buildSessionHistory } from './history'
import { runAgentLoop } from './loop'
import { recordPendingApproval, type ApprovalReviewer, type PendingApproval } from './pending-approval'
import { createUsageReporter } from './usage-reporter'
import type {
  AgentEvent,
  AgentTool,
  ChatMessage,
  GateVerdict,
  ModelClient,
  ToolExecution,
} from './types'
import { messages, runs, sessionEvents } from '@ops-agent/core-db'

export interface ExecuteRunOptions {
  db: OpsDatabase
  runId: string
  model: ModelClient
  tools: AgentTool[]
  callTool: (tool: AgentTool, arguments_: Record<string, unknown>) => Promise<ToolExecution>
  evaluate?: (tool: AgentTool, arguments_: Record<string, unknown>) => GateVerdict
  modelName?: string
  pricing?: { inputPricePerMillion: number; outputPricePerMillion: number }
  systemPrompt?: string
  maxSteps?: number
  maxTotalTokens?: number
  maxActiveSeconds?: number
  maxToolCalls?: number
  maxCostUsd?: number
  /** 模型上下文预算；>0 时启用自动压缩。 */
  contextBudgetTokens?: number
  /** 模型单次输出上限，用于计算压缩时要预留的 token。 */
  maxOutputTokens?: number
  /** 每轮合并的动态工具（search_tools 命中后注入）。 */
  dynamicTools?: () => AgentTool[]
  /** 工具参数归一化（单主机会话自动补 host）。 */
  normalizeArguments?: (
    tool: AgentTool,
    arguments_: Record<string, unknown>,
  ) => Record<string, unknown>
  /** 领域层的审批补充（风险评估、摘要等）。 */
  reviewApproval?: ApprovalReviewer
  /** 领域专用的上下文压缩提示词。 */
  summaryPrompt?: string
  /** 每轮调用前注入自动召回的相关记忆/历史。 */
  enrichMessages?: (
    messages: ChatMessage[],
    meta: { step: number; toolCalls: number },
  ) => Promise<ChatMessage[] | undefined>
}

export interface ExecuteRunResult {
  status: string
  answer?: string | null
  error?: string | null
  stoppedReason?: string
}

function persistAssistantMessage(
  db: OpsDatabase,
  runId: string,
  sessionId: string,
  content: string,
): number {
  const inserted = db
    .insert(messages)
    .values({ sessionId, role: 'assistant', content, attachmentIds: [] })
    .run()
  const messageId = Number(inserted.lastInsertRowid)
  db.insert(sessionEvents)
    .values({
      sessionId,
      runId,
      kind: 'message',
      role: 'assistant',
      content,
      callId: null,
      toolName: null,
      payload: { message_id: messageId },
    })
    .run()
  return messageId
}

/** 大工具结果归档为可回读的 ref，上下文里只保留摘要。 */
export function archiveTransform(db: OpsDatabase, sessionId: string, runId: string) {
  return ({
    toolName,
    callId,
    content,
    isError,
  }: {
    toolName: string
    callId: string
    content: string
    isError: boolean
  }): string => {
    if (isError || toolName === 'read_context_ref') return content
    try {
      return archiveToolResult(db, { sessionId, runId, callId, content, label: toolName }).content
    } catch {
      return content
    }
  }
}

/** 成功运行后按 Python 口径入队项目记忆整理任务。 */
export function maybeEnqueueMemory(
  db: OpsDatabase,
  run: { id: string; sessionId: string; scheduledTaskId?: string | null },
): void {
  try {
    const session = getSession(db, run.sessionId)
    const workspace = session?.workspaceId ? getWorkspace(db, session.workspaceId) : null
    if (session?.shareMemory && workspace && !workspace.archivedAt && !run.scheduledTaskId) {
      enqueueMemoryJob(db, { workspaceId: workspace.id, runId: run.id })
    }
  } catch {
    // 记忆整理失败不能影响已完成的运行结果。
  }
}

export async function executeRun(options: ExecuteRunOptions): Promise<ExecuteRunResult> {
  const { db, runId } = options
  const run = getRun(db, runId)
  if (!run) throw new Error(`运行不存在：${runId}`)

  if (run.status !== 'running') {
    updateRunStatus(db, runId, 'running')
  }

  const approvalRef: { current: PendingApproval | null } = { current: null }
  const clientToolRef: { current: Record<string, unknown> | null } = { current: null }
  const onEvent = (event: AgentEvent): void => {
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
      }
      // 审批落库后才追加带 approval_id 的事件，前端据此提交决策。
      return
    }
    if (event.kind === 'agent_step') {
      recordAgentStep(db, runId, run.sessionId, event.payload)
      return
    }
    appendRunEvent(db, runId, event.kind, event.payload)
  }

  const cancelled = (): boolean => Boolean(getRun(db, runId)?.cancelRequested)
  const guardedCallTool = async (
    tool: AgentTool,
    arguments_: Record<string, unknown>,
  ): Promise<ToolExecution> => {
    if (cancelled()) throw new Error('运行已取消')
    const result = await options.callTool(tool, arguments_)
    if (cancelled()) throw new Error('运行已取消')
    return result
  }

  const historyItems = buildSessionHistory(db, run.sessionId, options.systemPrompt)
  const completedClientTools = db
    .select()
    .from(clientToolCalls)
    .where(and(eq(clientToolCalls.runId, runId), eq(clientToolCalls.status, 'completed')))
    .all()
  for (const call of completedClientTools) {
    historyItems.push({
      message: {
        role: 'system',
        content: `客户端工具 ${call.toolName} 的结果：\n${call.resultContent ?? ''}`,
      },
      source: null,
    })
  }
  const attachmentIds = Array.isArray(run.attachmentIds) ? run.attachmentIds : []
  if (attachmentIds.length > 0) {
    const rows = db.select().from(attachments).where(inArray(attachments.id, attachmentIds)).all()
    const texts = rows
      .filter((row) => typeof row.textContent === 'string' && row.textContent.trim())
      .map(
        (row) => `--- 附件：${row.filename} ---
${row.textContent}`,
      )
      .join('\n\n')
    if (texts) {
      historyItems.splice(historyItems[0]?.message.role === 'system' ? 1 : 0, 0, {
        message: { role: 'system', content: `以下是本次运行附带的文件内容：\n\n${texts}` },
        source: null,
      })
    }
  }

  // 连续 system 消息合并成一条：附件、压缩摘要与任务简报都进入首个 system，
  // 避免客户端只读取 messages[0] 时漏掉上下文。
  const merged: ChatMessage[] = []
  for (const item of historyItems) {
    const message = item.message
    const previous = merged[merged.length - 1]
    if (message.role === 'system' && previous?.role === 'system') {
      previous.content = `${previous.content ?? ''}\n\n${message.content ?? ''}`.trim()
      continue
    }
    merged.push({ ...message })
  }
  const history = merged
  const contextBudgetTokens = Number(options.contextBudgetTokens ?? 0)
  const compactor =
    contextBudgetTokens > 0
      ? createContextCompactor({
          db,
          sessionId: run.sessionId,
          runId,
          model: options.model,
          contextBudgetTokens,
          ...(options.maxOutputTokens !== undefined
            ? { maxOutputTokens: options.maxOutputTokens }
            : {}),
          ...(options.summaryPrompt ? { summaryPrompt: options.summaryPrompt } : {}),
          toolTokens: estimateToolSchemaTokens(options.tools),
          initialItems: historyItems,
        })
      : null

  const controller = new AbortController()
  const cancelTimer = setInterval(() => {
    if (getRun(db, runId)?.cancelRequested && !controller.signal.aborted) {
      controller.abort()
    }
  }, 250)
  let loop: Awaited<ReturnType<typeof runAgentLoop>>
  const usageReporter = createUsageReporter({
    db: options.db,
    runId,
    sessionId: run.sessionId,
    model: options.modelName ?? 'unknown',
    ...(options.contextBudgetTokens !== undefined
      ? { contextBudgetTokens: options.contextBudgetTokens }
      : {}),
    ...(options.pricing ? { pricing: options.pricing } : {}),
  })
  try {
    loop = await runAgentLoop({
      model: options.model,
      tools: options.tools,
      callTool: guardedCallTool,
      ...(options.evaluate ? { evaluate: options.evaluate } : {}),
      messages: history,
      ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
      ...(options.maxTotalTokens !== undefined ? { maxTotalTokens: options.maxTotalTokens } : {}),
      ...(options.maxActiveSeconds !== undefined
        ? { maxActiveSeconds: options.maxActiveSeconds }
        : {}),
      ...(options.maxToolCalls !== undefined ? { maxToolCalls: options.maxToolCalls } : {}),
      ...(options.maxCostUsd !== undefined ? { maxCostUsd: options.maxCostUsd } : {}),
      ...(options.pricing ? { pricing: options.pricing } : {}),
      ...(compactor ? { prepareMessages: compactor } : {}),
      ...(options.dynamicTools ? { dynamicTools: options.dynamicTools } : {}),
      ...(options.enrichMessages ? { enrichMessages: options.enrichMessages } : {}),
      ...(options.normalizeArguments
        ? { normalizeArguments: options.normalizeArguments }
        : {}),
      transformToolResult: archiveTransform(db, run.sessionId, runId),
      signal: controller.signal,
      onEvent,
      onUsage: usageReporter,
    })
  } finally {
    clearInterval(cancelTimer)
  }

  if (loop.stoppedReason === 'answer') {
    const answer = loop.content ?? ''
    const messageId = persistAssistantMessage(db, runId, run.sessionId, answer)
    appendRunEvent(db, runId, 'answer', { content: answer, message_id: messageId })
    finishRun(db, runId, { status: 'succeeded', answer })
    maybeEnqueueMemory(db, run)
    dropApprovalContext(runId)
    return { status: 'succeeded', answer, stoppedReason: loop.stoppedReason }
  }

  const pendingApproval = approvalRef.current
  if (loop.stoppedReason === 'approval_required' && pendingApproval) {
    await recordPendingApproval({
      db,
      runId,
      sessionId: run.sessionId,
      pending: pendingApproval,
      model: options.model,
      ...(options.modelName !== undefined ? { modelName: options.modelName } : {}),

      ...(options.reviewApproval ? { review: options.reviewApproval } : {}),
    })
    rememberApprovalContext(runId, history)
    return {
      status: 'waiting_approval',
      answer: null,
      stoppedReason: loop.stoppedReason,
      error: null,
    }
  }

  const pendingClientTool = clientToolRef.current
  if (loop.stoppedReason === 'client_tool_required' && pendingClientTool) {
    const callId = String(pendingClientTool.call_id ?? '')
    if (!callId) {
      finishRun(db, runId, { status: 'failed', error: '客户端工具调用缺少 call_id' })
      return {
        status: 'failed',
        answer: null,
        error: '客户端工具调用缺少 call_id',
        stoppedReason: loop.stoppedReason,
      }
    }
    const rowId = randomUUID()
    db.insert(clientToolCalls)
      .values({
        id: rowId,
        runId,
        callId,
        toolName: String(pendingClientTool.tool ?? pendingClientTool.name ?? ''),
        arguments:
          pendingClientTool.arguments && typeof pendingClientTool.arguments === 'object'
            ? (pendingClientTool.arguments as Record<string, unknown>)
            : {},
        status: 'pending',
        isError: false,
      })
      .run()
    appendRunEvent(db, runId, 'client_tool_required', {
      ...pendingClientTool,
      client_call_id: rowId,
    })
    updateRunStatus(db, runId, 'waiting_client_tool')
    return {
      status: 'waiting_client_tool',
      answer: null,
      stoppedReason: loop.stoppedReason,
    }
  }

  if (loop.stoppedReason === 'max_steps') {
    appendRunEvent(db, runId, 'limit_reached', {
      reason: 'max_steps',
      steps: loop.steps,
      max_steps: options.maxSteps ?? null,
    })
    try {
      const summaryStart = Date.now()
      const summary = await options.model.chat({
        messages: [
          ...history,
          {
            role: 'user',
            content:
              '本次运行已达到模型回合上限。请不要再调用任何工具，只基于上面已经完成的步骤，用中文给出：1) 已完成的工作与结果；2) 未完成项；3) 建议的下一步。',
          },
        ],
        tools: [],
        ...(options.maxOutputTokens !== undefined
          ? { maxOutputTokens: options.maxOutputTokens }
          : {}),
        signal: controller.signal,
      })
      usageReporter(summary.usage, Date.now() - summaryStart)
      const answer = String(summary.content ?? '').trim()
      if (answer) {
        const messageId = persistAssistantMessage(db, runId, run.sessionId, answer)
        appendRunEvent(db, runId, 'answer', { content: answer, message_id: messageId })
        finishRun(db, runId, { status: 'succeeded', answer })
        maybeEnqueueMemory(db, run)
        dropApprovalContext(runId)
        return { status: 'succeeded', answer, stoppedReason: loop.stoppedReason }
      }
    } catch {
      // 总结失败时退回原有的失败路径。
    }
  }

  if (loop.stoppedReason === 'budget_exceeded') {
    finishRun(db, runId, { status: 'budget_exceeded' })
    maybeEnqueueMemory(db, run)
    dropApprovalContext(runId)
    return {
      status: 'budget_exceeded',
      answer: loop.content ?? null,
      stoppedReason: loop.stoppedReason,
    }
  }

  if (cancelled() || loop.error === '运行已取消') {
    finishRun(db, runId, { status: 'cancelled', answer: null })
    maybeEnqueueMemory(db, run)
    dropApprovalContext(runId)
    return { status: 'cancelled', answer: null, stoppedReason: loop.stoppedReason }
  }
  const rawError =
    loop.error ?? (loop.stoppedReason === 'max_steps' ? '达到最大轮次，运行已停止' : '运行失败')
  const error = friendlyModelError(rawError) ?? rawError
  finishRun(db, runId, { status: 'failed', error })
  maybeEnqueueMemory(db, run)
  dropApprovalContext(runId)
  return { status: 'failed', answer: null, error, stoppedReason: loop.stoppedReason }
}
