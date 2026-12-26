import {
  appendRunEvent,
  approvals,
  attachments,
  clientToolCalls,
  consumePendingRunInjections,
  enqueueMemoryJob,
  finishRun,
  getRun,
  getSession,
  getWorkspace,
  listRunEvents,
  loadExtensionPayload,
  markApprovalExecuted,
  saveExtensionPayload,
  updateRunStatus,
  usageRecords,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { randomUUID } from 'node:crypto'

import { and, eq, inArray, sql } from 'drizzle-orm'

import {
  assertRequestContextBudget,
  contextOutputReserve,
  createContextCompactor,
  estimateToolSchemaTokens,
  type SourcedMessage,
} from './compaction'
import { recordAgentStep } from './step-narration'
import { archiveToolResult } from './context-store'
import { dropApprovalContext, rememberApprovalContext } from './approval-context'
import { friendlyModelError } from './errors'
import { buildSessionHistory } from './history'
import { runAgentLoop } from './loop'
import { createToolBatchStore } from './tool-batch'
import {
  recordPendingApproval,
  type ApprovalReviewer,
  type PendingApproval,
} from './pending-approval'
import { createUsageReporter } from './usage-reporter'
import type {
  AgentEvent,
  AgentLoopOptions,
  AgentTool,
  ChatMessage,
  ChatRequest,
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
  refreshTools?: () => AgentTool[]
  resourceKey?: (tool: AgentTool, arguments_: Record<string, unknown>) => string
  completionHint?: () => string | undefined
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

/** 落库前凭据脱敏：避免工具输出与最终回答把明文密码、云密钥、私钥写入 SQLite。 */
export function redactPersistedText(text: string): string {
  if (!text) return text
  return text
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, '[PRIVATE KEY REDACTED]')
    .replace(/\b(?:AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}\b/g, '[AWS_KEY_REDACTED]')
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, '[GH_TOKEN_REDACTED]')
    .replace(/\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/g, '[API_KEY_REDACTED]')
    .replace(
      /\b(authorization\s*[:=]\s*)(?:bearer|basic|token)?\s*[^\s,;"']+/gi,
      '$1[REDACTED]',
    )
    .replace(/\b((?:mysql|mysqldump|mariadb|mariadb-dump)\b[^;&|]*?)\s-p\S+/gi, '$1 -p[REDACTED]')
    .replace(/\b(redis-cli\b[^;&|]*?)\s-a\s+\S+/gi, '$1 -a [REDACTED]')
    .replace(/(--(?:token|api-key|secret|password)\s+)\S+/gi, '$1[REDACTED]')
    .replace(
      /((?:password|passwd|pwd|token|secret|api[_-]?key|access[_-]?key[_-]?id)\s*[:=]\s*)[^\s,;]+/gi,
      '$1[REDACTED]',
    )
    .replace(
      /((?:[A-Za-z0-9_]*(?:PASS|PASSWD|PWD|SECRET|TOKEN|APIKEY|API_KEY|ACCESS_KEY|PRIVATE_KEY)[A-Za-z0-9_]*)\s*=\s*)[^\s,;]+/g,
      '$1[REDACTED]',
    )
    .replace(/(\/\/[^/\s:]+):[^@\s]+@/g, '$1:[REDACTED]@')
}

export function sanitizeEventPayload(
  kind: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (kind === 'tool_result' && typeof payload.output === 'string') {
    return { ...payload, output: redactPersistedText(payload.output) }
  }
  if (kind === 'tool_output_delta' && typeof payload.chunk === 'string') {
    return { ...payload, chunk: redactPersistedText(payload.chunk) }
  }
  if (kind === 'answer' && typeof payload.content === 'string') {
    return { ...payload, content: redactPersistedText(payload.content) }
  }
  if (kind === 'assistant_delta' || kind === 'assistant_thinking') {
    const next = { ...payload }
    if (typeof next.delta === 'string') next.delta = redactPersistedText(next.delta)
    if (typeof next.text === 'string') next.text = redactPersistedText(next.text)
    if (typeof next.content === 'string') next.content = redactPersistedText(next.content)
    return next
  }
  if (kind === 'error' && typeof payload.message === 'string') {
    return { ...payload, message: redactPersistedText(payload.message) }
  }
  return payload
}

const MAX_ERROR_OUTPUT_CHARS = 16_000
const ERROR_HEAD_CHARS = 10_000
const ERROR_TAIL_CHARS = 6_000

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
    const safeContent = redactPersistedText(content)
    if (toolName === 'read_context_ref') return safeContent
    if (isError) {
      if (safeContent.length <= MAX_ERROR_OUTPUT_CHARS) return safeContent
      const omitted = safeContent.length - ERROR_HEAD_CHARS - ERROR_TAIL_CHARS
      const preview =
        `${safeContent.slice(0, ERROR_HEAD_CHARS)}\n` +
        `…（错误输出过长，已省略中间 ${omitted} 字符，以下为尾部关键报错）…\n` +
        `${safeContent.slice(-ERROR_TAIL_CHARS)}`
      try {
        const stored = archiveToolResult(db, {
          sessionId,
          runId,
          callId,
          content: safeContent,
          label: `${toolName}:error`,
        })
        return stored.ref
          ? `[错误输出头尾预览；完整报错 ref=${stored.ref}，可用 read_context_ref 查看省略部分。]\n${preview}`
          : preview
      } catch {
        return preview
      }
    }
    try {
      const stored = archiveToolResult(db, {
        sessionId,
        runId,
        callId,
        content: safeContent,
        label: toolName,
      })
      return stored.ref
        ? `[工具结果预览；完整结果 ref=${stored.ref}。需要省略部分时调用 read_context_ref，不要重新执行同一检查。]\n${stored.content}`
        : stored.content
    } catch {
      return safeContent
    }
  }
}

export function commitRunAnswer(
  db: OpsDatabase,
  runId: string,
  sessionId: string,
  answer: string,
  incomplete?: Record<string, unknown>,
): boolean {
  const safeAnswer = redactPersistedText(answer)
  return db.transaction((tx) => {
    const current = getRun(tx, runId)
    if (!current) return false
    if (current.cancelRequested) {
      finishRun(tx, runId, { status: 'cancelled', answer: null })
      return false
    }
    if (current.status === 'failed' || current.status === 'cancelled' || current.status === 'budget_exceeded') {
      return false
    }
    const messageId = persistAssistantMessage(tx, runId, sessionId, safeAnswer)
    appendRunEvent(tx, runId, 'answer', { content: safeAnswer, message_id: messageId })
    if (incomplete) appendRunEvent(tx, runId, 'answer_incomplete', incomplete)
    finishRun(tx, runId, { status: 'succeeded', answer: safeAnswer })
    return true
  })
}

/** 运行活动时长的持久化检查点；审批暂停/恢复时据此衔接前后耗时。 */
export const ACTIVE_TIME_NAMESPACE = 'core.active_time'

/** 只允许前进：恢复后按最大累计值继续计时，避免旧检查点回退。 */
export function persistRunActiveTime(db: OpsDatabase, runId: string, seconds: number): void {
  const value = Number(seconds)
  if (!Number.isFinite(value) || value <= 0) return
  try {
    const current = loadExtensionPayload(db, 'runs', runId, ACTIVE_TIME_NAMESPACE)
    const previous = Number(current?.active_seconds ?? 0)
    if (Number.isFinite(previous) && value <= previous) return
    saveExtensionPayload(db, 'runs', runId, ACTIVE_TIME_NAMESPACE, {
      active_seconds: Number(value.toFixed(3)),
    })
  } catch {
    // 检查点写入失败不能影响运行结果。
  }
}

export function readRunBaseline(
  db: OpsDatabase,
  runId: string,
): NonNullable<AgentLoopOptions['baseline']> {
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
  const events = listRunEvents(db, runId)
  // 每轮 context_usage 都带累计活动秒数；暂停前的工具耗时只落在检查点上。
  const eventSeconds = events.reduce((max, event) => {
    if (event.kind !== 'context_usage') return max
    const seconds = Number(event.payload?.run_active_seconds ?? 0)
    return Number.isFinite(seconds) ? Math.max(max, seconds) : max
  }, 0)
  const checkpoint = Number(
    loadExtensionPayload(db, 'runs', runId, ACTIVE_TIME_NAMESPACE)?.active_seconds ?? 0,
  )
  const activeSeconds = Math.max(Number.isFinite(checkpoint) ? checkpoint : 0, eventSeconds)
  return {
    usage: { inputTokens: Number(row?.input ?? 0), outputTokens: Number(row?.output ?? 0) },
    steps: Number(row?.calls ?? 0),
    toolCalls: events.filter(
      (event) => event.kind === 'tool_result' && event.payload?.executed === true,
    ).length,
    costUsd: Number(row?.cost ?? 0),
    activeSeconds,
  }
}

/** 模型因输出上限或内容策略提前结束：回答可以保留，但必须标记为不完整。 */
export function incompleteAnswer(loop: {
  finishReason?: string
}): Record<string, unknown> | undefined {
  if (loop.finishReason === 'length') {
    return { reason: 'output_truncated', finish_reason: 'length' }
  }
  if (loop.finishReason === 'content_filter') {
    return { reason: 'output_filtered', finish_reason: 'content_filter' }
  }
  return undefined
}

/** 额外模型调用（如回合上限总结）入账后，按同一口径复查运行预算。 */
function exceededBudgetReasons(
  db: OpsDatabase,
  runId: string,
  limits: { maxTotalTokens?: number; maxActiveSeconds?: number; maxCostUsd?: number },
): string[] {
  const current = readRunBaseline(db, runId)
  const reasons: string[] = []
  const tokens = current.usage.inputTokens + current.usage.outputTokens
  if (limits.maxTotalTokens && limits.maxTotalTokens > 0 && tokens > limits.maxTotalTokens) {
    reasons.push(`Token 预算已用尽（${tokens}/${limits.maxTotalTokens}）`)
  }
  const activeSeconds = current.activeSeconds ?? 0
  if (
    limits.maxActiveSeconds &&
    limits.maxActiveSeconds > 0 &&
    activeSeconds >= limits.maxActiveSeconds
  ) {
    reasons.push(`执行时长预算已用尽（${activeSeconds.toFixed(1)}s/${limits.maxActiveSeconds}s）`)
  }
  if (limits.maxCostUsd && limits.maxCostUsd > 0 && current.costUsd > limits.maxCostUsd) {
    reasons.push(
      `费用预算已用尽（$${current.costUsd.toFixed(4)}/$${limits.maxCostUsd.toFixed(4)}）`,
    )
  }
  return reasons
}

export function recordPendingClientTool(
  db: OpsDatabase,
  runId: string,
  pending: Record<string, unknown>,
): boolean {
  const callId = String(pending.call_id ?? '')
  if (!callId) throw new Error('客户端工具调用缺少 call_id')
  const rowId = randomUUID()
  return db.transaction((tx) => {
    const run = getRun(tx, runId)
    if (run?.cancelRequested) {
      finishRun(tx, runId, { status: 'cancelled', answer: null })
      return false
    }
    if (run?.status !== 'running') throw new Error('运行不在执行状态，不能下发客户端工具')
    tx.insert(clientToolCalls)
      .values({
        id: rowId,
        runId,
        callId,
        toolName: String(pending.tool ?? pending.name ?? ''),
        arguments:
          pending.arguments && typeof pending.arguments === 'object'
            ? (pending.arguments as Record<string, unknown>)
            : {},
        status: 'pending',
        isError: false,
      })
      .run()
    appendRunEvent(tx, runId, 'client_tool_required', { ...pending, client_call_id: rowId })
    updateRunStatus(tx, runId, 'waiting_client_tool')
    return true
  })
}

/** 成功运行后按 Python 口径入队项目记忆整理任务。 */
export function maybeEnqueueMemory(
  db: OpsDatabase,
  run: { id: string; sessionId: string; scheduledTaskId?: string | null },
): void {
  try {
    // 仅对正常完成的运行做记忆反思入队，防止失败/取消/超预算运行的半截推断污染长期记忆。
    const latest = getRun(db, run.id)
    if (latest && latest.status !== 'succeeded') return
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

  const batchStore = createToolBatchStore(db, runId)
  if (batchStore.snapshot()?.uncertain) {
    const error = '前次工具执行结果未知，请先核验结果，不会自动重试操作'
    finishRun(db, runId, { status: 'failed', error })
    return { status: 'failed', error }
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
        ...(typeof event.payload.tool_fingerprint === 'string'
          ? { toolFingerprint: event.payload.tool_fingerprint }
          : {}),
      }
      // 审批落库后才追加带 approval_id 的事件，前端据此提交决策。
      return
    }
    if (event.kind === 'agent_step') {
      recordAgentStep(db, runId, run.sessionId, event.payload)
      return
    }
    appendRunEvent(db, runId, event.kind, sanitizeEventPayload(event.kind, event.payload))
  }

  const cancelled = (): boolean => Boolean(getRun(db, runId)?.cancelRequested)
  const guardedCallTool = async (
    tool: AgentTool,
    arguments_: Record<string, unknown>,
  ): Promise<ToolExecution> => {
    if (cancelled()) throw new Error('运行已取消')
    const result = await options.callTool(tool, arguments_)
    if (cancelled()) controller.abort()
    return result
  }

  const completedClientTools = db
    .select()
    .from(clientToolCalls)
    .where(and(eq(clientToolCalls.runId, runId), eq(clientToolCalls.status, 'completed')))
    .all()
  const recordedIds = new Set(
    listRunEvents(db, runId)
      .filter((event) => event.kind === 'tool_result')
      .map((event) => String(event.payload?.id ?? event.payload?.call_id ?? '')),
  )
  for (const call of completedClientTools) {
    if (!recordedIds.has(call.callId)) {
      appendRunEvent(db, runId, 'tool_result', {
        id: call.callId,
        name: call.toolName,
        ok: !call.isError,
        is_error: call.isError,
        executed: true,
        content: call.resultContent ?? '',
      })
    }
    const approval = db
      .select()
      .from(approvals)
      .where(
        and(
          eq(approvals.runId, runId),
          eq(approvals.callId, call.callId),
          eq(approvals.status, 'approved'),
        ),
      )
      .get()
    if (approval) markApprovalExecuted(db, approval.id)
    const snapshot = batchStore.snapshot()
    if (snapshot) {
      if (
        !snapshot.messages.some(
          (message) => message.role === 'tool' && message.tool_call_id === call.callId,
        )
      ) {
        snapshot.messages.push({
          role: 'tool',
          tool_call_id: call.callId,
          name: call.toolName,
          content: `${call.isError ? '失败：' : ''}${call.resultContent ?? ''}`,
          ...(call.isError ? { toolResultIsError: true } : {}),
        })
      }
      batchStore.update(
        {
          id: call.callId,
          name: call.toolName,
          arguments: (call.arguments ?? {}) as Record<string, unknown>,
        },
        'completed',
        snapshot.messages,
      )
    }
  }
  const restoredBatch = batchStore.snapshot()
  const historyItems = restoredBatch?.pending.length
    ? restoredBatch.messages.map((message) => ({ message, source: message.sourceEventId ?? null }))
    : buildSessionHistory(db, run.sessionId, options.systemPrompt, {
        currentRunId: runId,
        ...(completedClientTools.length ? { traceRunIds: [runId] } : {}),
      })
  if (restoredBatch && !restoredBatch.pending.length && completedClientTools.length) {
    historyItems.splice(
      0,
      historyItems.length,
      ...restoredBatch.messages.map((message) => ({
        message,
        source: message.sourceEventId ?? null,
      })),
    )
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
  const merged: SourcedMessage[] = []
  for (const item of historyItems) {
    const message = item.message
    const previous = merged[merged.length - 1]
    if (
      message.role === 'system' &&
      previous?.message.role === 'system' &&
      item.source === null &&
      previous.source === null
    ) {
      previous.message.content =
        `${previous.message.content ?? ''}\n\n${message.content ?? ''}`.trim()
      continue
    }
    merged.push({ message: { ...message }, source: item.source })
  }
  const history = merged.map((item) => item.message)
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
          initialItems: merged,
        })
      : null

  const controller = new AbortController()
  const cancelTimer = setInterval(() => {
    if (getRun(db, runId)?.cancelRequested && !controller.signal.aborted) {
      controller.abort()
    }
  }, 250)
  let loop: Awaited<ReturnType<typeof runAgentLoop>>
  const baseline = readRunBaseline(db, runId)
  const usageReporter = createUsageReporter({
    db: options.db,
    runId,
    sessionId: run.sessionId,
    model: options.modelName ?? 'unknown',
    ...(options.contextBudgetTokens !== undefined
      ? { contextBudgetTokens: options.contextBudgetTokens }
      : {}),
    ...(options.pricing ? { pricing: options.pricing } : {}),
    baselineActiveSeconds: baseline.activeSeconds ?? 0,
  })
  try {
    loop = await runAgentLoop({
      model: options.model,
      tools: options.tools,
      batchStore,
      initialToolCalls: restoredBatch?.pending,
      baseline,
      contextBudgetTokens,
      ...(options.maxOutputTokens !== undefined
        ? { maxOutputTokens: options.maxOutputTokens }
        : {}),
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
      ...(options.refreshTools ? { refreshTools: options.refreshTools } : {}),
      ...(options.resourceKey ? { resourceKey: options.resourceKey } : {}),
      ...(options.completionHint ? { completionHint: options.completionHint } : {}),
      ...(options.enrichMessages ? { enrichMessages: options.enrichMessages } : {}),
      ...(options.normalizeArguments ? { normalizeArguments: options.normalizeArguments } : {}),
      transformToolResult: archiveTransform(db, run.sessionId, runId),
      consumeSteering: () =>
        consumePendingRunInjections(db, runId).map((item) => item.content),
      signal: controller.signal,
      onEvent,
      onUsage: usageReporter,
    })
  } finally {
    clearInterval(cancelTimer)
  }
  // 暂停/结束前把活动时长落成检查点：同一轮审批前的工具耗时不能只留在内存里。
  persistRunActiveTime(db, runId, loop.activeSeconds)

  if (loop.stoppedReason === 'answer') {
    const answer = redactPersistedText(loop.content ?? '')
    const committed = commitRunAnswer(db, runId, run.sessionId, answer, incompleteAnswer(loop))
    maybeEnqueueMemory(db, run)
    dropApprovalContext(runId)
    return {
      status: committed ? 'succeeded' : 'cancelled',
      answer: committed ? answer : null,
      stoppedReason: loop.stoppedReason,
    }
  }

  const pendingApproval = approvalRef.current
  if (loop.stoppedReason === 'approval_required' && pendingApproval) {
    const approval = await recordPendingApproval({
      db,
      runId,
      sessionId: run.sessionId,
      pending: pendingApproval,
      model: options.model,
      ...(options.modelName !== undefined ? { modelName: options.modelName } : {}),

      ...(options.reviewApproval ? { review: options.reviewApproval } : {}),
    })
    if (!approval) {
      // 风险评估期间运行已被取消或已结束：不要再回到等待审批。
      const current = getRun(db, runId)
      maybeEnqueueMemory(db, run)
      dropApprovalContext(runId)
      return {
        status: current?.status ?? 'cancelled',
        answer: null,
        stoppedReason: loop.stoppedReason,
        error: null,
      }
    }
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
    const pending = recordPendingClientTool(db, runId, pendingClientTool)
    return {
      status: pending ? 'waiting_client_tool' : 'cancelled',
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
      const summaryRequest: ChatRequest = {
        messages: [
          ...history,
          {
            role: 'user',
            content:
              '本次运行已达到模型回合上限。请不要再调用任何工具，只基于上面已经完成的步骤，用中文给出：1) 已完成的工作与结果；2) 未完成项；3) 建议的下一步。',
          },
        ],
        tools: [],
        ...(contextBudgetTokens > 0
          ? { maxOutputTokens: contextOutputReserve(contextBudgetTokens, options.maxOutputTokens) }
          : options.maxOutputTokens !== undefined
            ? { maxOutputTokens: options.maxOutputTokens }
            : {}),
        signal: controller.signal,
      }
      if (compactor) {
        const prepared = await compactor(summaryRequest.messages, {
          tools: [],
          maxOutputTokens: summaryRequest.maxOutputTokens,
          onUsage: usageReporter,
        })
        if (prepared) summaryRequest.messages = prepared
      }
      assertRequestContextBudget(summaryRequest, contextBudgetTokens)
      if (cancelled()) throw new Error('运行已取消')
      const summary = await options.model.chat(summaryRequest)
      usageReporter(summary.usage, Date.now() - summaryStart)
      // 总结耗时也属于活动时间；入账后连同耗时一起复查预算。
      persistRunActiveTime(db, runId, loop.activeSeconds + (Date.now() - summaryStart) / 1000)
      const exceeded = exceededBudgetReasons(db, runId, options)
      const summaryAnswer = String(summary.content ?? '').trim()
      if (exceeded.length > 0) {
        // 总结本身也可能把运行推过预算：状态记预算超限，但已生成的总结必须保留。
        appendRunEvent(db, runId, 'budget_exceeded', {
          reasons: exceeded,
          phase: 'max_steps_summary',
        })
        finishRun(db, runId, {
          status: 'budget_exceeded',
          ...(summaryAnswer ? { answer: summaryAnswer } : {}),
        })
        maybeEnqueueMemory(db, run)
        dropApprovalContext(runId)
        return {
          status: 'budget_exceeded',
          answer: summaryAnswer || null,
          stoppedReason: 'budget_exceeded',
        }
      }
      const answer = summaryAnswer
      if (answer) {
        const committed = commitRunAnswer(db, runId, run.sessionId, answer, {
          reason: 'max_steps',
          max_steps: options.maxSteps ?? null,
        })
        maybeEnqueueMemory(db, run)
        dropApprovalContext(runId)
        return {
          status: committed ? 'succeeded' : 'cancelled',
          answer: committed ? answer : null,
          stoppedReason: loop.stoppedReason,
        }
      }
    } catch {
      // 总结失败时退回原有的失败路径。
    }
  }

  if (loop.stoppedReason === 'budget_exceeded') {
    const answer = loop.content ?? null
    finishRun(db, runId, {
      status: 'budget_exceeded',
      ...(answer ? { answer } : {}),
    })
    maybeEnqueueMemory(db, run)
    dropApprovalContext(runId)
    return {
      status: 'budget_exceeded',
      answer,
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
