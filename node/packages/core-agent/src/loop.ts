import { formatErrorWithCause, friendlyModelError } from './errors'
import { assertRequestContextBudget, contextOutputReserve } from './compaction'
import { toolFingerprint } from './tool-fingerprint'
import {
  DEFAULT_MAX_STEPS,
  DEFAULT_MAX_TOKENS,
  type AgentEvent,
  type AgentLoopOptions,
  type AgentLoopResult,
  type AgentTool,
  type ChatMessage,
  type ChatRequest,
  type ChatResponse,
  type ChatUsage,
  type GateVerdict,
  type ToolCall,
  type ToolExecution,
} from './types'

/** 取消运行时的固定文案，便于上层识别。 */
export const CANCELLED_REASON = '运行已被取消'

const MAX_MODEL_ATTEMPTS = 4
const MAX_BACKOFF_MS = 16_000
const MAX_RETRY_AFTER_MS = 60_000
/** 同一工具以完全相同的参数执行到这个次数后，不再执行而是提醒模型换思路。 */
export const MAX_IDENTICAL_TOOL_CALLS = 3

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 520, 522, 524, 529])
const RETRYABLE_CODES = new Set([
  'connect_timeout',
  'stream_idle_timeout',
  'request_timeout',
  'empty_stream',
  'incomplete_stream',
])

const describeError = (error: unknown): string => formatErrorWithCause(error)

const isCancellation = (error: unknown): boolean => /运行已(?:被)?取消/.test(describeError(error))

/** 可重试的模型错误返回等待毫秒数，否则返回 null。 */
export function modelRetryDelay(error: unknown, attempt: number): number | null {
  const detail = error as { status?: number; code?: string; retryAfterMs?: number }
  const retryable =
    (typeof detail?.status === 'number' && RETRYABLE_STATUS.has(detail.status)) ||
    (typeof detail?.code === 'string' && RETRYABLE_CODES.has(detail.code)) ||
    /fetch failed|terminated|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|network|UND_ERR/i.test(
      describeError(error),
    )
  if (!retryable) return null
  if (typeof detail?.retryAfterMs === 'number') {
    return Math.min(Math.max(detail.retryAfterMs, 0), MAX_RETRY_AFTER_MS)
  }
  const exponential = Math.min(1000 * 2 ** (attempt - 1), MAX_BACKOFF_MS)
  return exponential + Math.floor(Math.random() * 250)
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done(): void {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}

/**
 * 上游要求每个 tool 消息都紧跟在其 assistant tool_calls 之后，且一次调用的结果必须齐全。
 * 审批恢复、压缩或异常中断可能留下孤立/缺失的结果，发送前统一清理，避免 400。
 */
export function sanitizeToolPairs(messages: ChatMessage[]): ChatMessage[] {
  const result: ChatMessage[] = []
  let pending: { ids: Set<string>; seen: Set<string>; message: ChatMessage; tools: ChatMessage[] } | null = null
  const flush = (): void => {
    if (!pending) return
    if (pending.seen.size === pending.ids.size) result.push(pending.message, ...pending.tools)
    pending = null
  }
  for (const message of messages) {
    if (message.role === 'assistant' && message.tool_calls?.length) {
      flush()
      pending = {
        ids: new Set(message.tool_calls.map((call) => call.id)),
        seen: new Set(),
        message,
        tools: [],
      }
      continue
    }
    if (message.role === 'tool') {
      if (!pending) continue
      const callId = message.tool_call_id ?? ''
      if (pending.ids.has(callId) && !pending.seen.has(callId)) {
        pending.seen.add(callId)
        pending.tools.push(message)
        if (pending.seen.size === pending.ids.size) flush()
      }
      // 孤立或重复的工具结果直接丢弃
      continue
    }
    flush()
    result.push(message)
  }
  flush()
  return result
}

function callSignature(name: string, arguments_: Record<string, unknown>): string {
  const sorted = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sorted)
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.keys(value as Record<string, unknown>)
          .sort()
          .map((key) => [key, sorted((value as Record<string, unknown>)[key])]),
      )
    }
    return value
  }
  return `${name}\u0000${JSON.stringify(sorted(arguments_))}`
}

const emptyUsage = (): ChatUsage => ({ inputTokens: 0, outputTokens: 0 })

const totalTokens = (usage: ChatUsage): number =>
  (usage.inputTokens || 0) + (usage.outputTokens || 0)

/**
 * 检测模型在“本轮 0 次工具调用”的情况下，是否编造了已执行端口探测、配置读取或实时检查的声明。
 * 命中后由循环自动拦截并打回纠偏（最多 1 次），迫使模型先调用只读工具取证或如实说明未执行。
 */
export function claimsUnverifiedLiveExecution(content: string): boolean {
  const text = content.trim()
  if (!text) return false
  if (/(?:未调用任何工具|尚未执行实时检查|未做实时探测|仅根据历史记录)/.test(text)) {
    return false
  }
  if (
    /(?:本轮|本次|刚才|刚刚)[^。！？\n]{0,20}(?:做了|执行了|进行了|完成了)[^。！？\n]{0,20}(?:端口探测|本地探测|连通性探测|探测|配置读取|命令检查)/.test(
      text,
    )
  ) {
    return true
  }
  if (
    /(?:从本机探测|本地探测|端口探测)[\s\S]{0,260}(?:refused|timeout|timed?\s*out|succeeded|open|closed)/i.test(
      text,
    )
  ) {
    return true
  }
  if (
    /\|\s*\d{2,5}\s*\|\s*`?(?:refused|timeout|open|closed|unreachable|succeeded)`?\s*\|/i.test(text)
  ) {
    return true
  }
  return false
}

export async function runAgentLoop(options: AgentLoopOptions): Promise<AgentLoopResult> {
  const {
    model,
    tools,
    callTool,
    evaluate,
    maxSteps = DEFAULT_MAX_STEPS,
    maxTotalTokens = DEFAULT_MAX_TOKENS,
    maxActiveSeconds = 0,
    maxToolCalls = 0,
    maxCostUsd = 0,
    pricing,
    onEvent,
    signal,
  } = options

  // 直接沿用调用方传入的 messages：审批中断后调用方需要凭它恢复会话。
  const messages: ChatMessage[] = options.messages
  const activeTools: AgentTool[] = [...tools]
  const baseline = options.baseline
  let usage: ChatUsage = baseline ? { ...baseline.usage } : emptyUsage()
  let steps = baseline?.steps ?? 0
  let toolCallCount = baseline?.toolCalls ?? 0
  let costUsd = baseline?.costUsd ?? 0
  let budgetWarned = false
  let finalAnswerOnly = false
  let answerPrefix = ''
  let answerContinuations = 0
  let unverifiedClaimRetries = 0
  // 把已累计的活动时长折算到起点，恢复后计时不再从 0 开始；
  // 等待审批的时间不计入 baseline，因此也不会被重复计算。
  const startedAt = Date.now() - Math.max(0, Number(baseline?.activeSeconds ?? 0) * 1000)
  const sleep = options.sleep ?? abortableSleep
  const executedSignatures = new Map<string, number>()
  const recentTurnKeys: string[] = []
  let consecutiveToolErrors = 0
  let loopInterventions = 0
  let finalizedByEvidence = false

  const emit = (kind: string, payload: Record<string, unknown>): void => {
    if (!onEvent) return
    const event: AgentEvent = { kind, payload }
    onEvent(event)
  }

  const finish = (
    content: string | null,
    stoppedReason: AgentLoopResult['stoppedReason'],
    error?: string,
    finishReason?: string,
  ): AgentLoopResult => {
    const result: AgentLoopResult = {
      content,
      steps,
      toolCalls: toolCallCount,
      usage: { ...usage },
      activeSeconds: Math.max(0, (Date.now() - startedAt) / 1000),
      stoppedReason,
    }
    if (error !== undefined) result.error = error
    if (finishReason !== undefined) result.finishReason = finishReason
    return result
  }

  const cancelled = (): AgentLoopResult => {
    emit('error', { phase: 'loop', message: CANCELLED_REASON })
    return finish(null, 'error', CANCELLED_REASON)
  }

  const budgetReasons = (): string[] => {
    const reasons: string[] = []
    const tokens = totalTokens(usage)
    if (maxTotalTokens > 0 && tokens > maxTotalTokens) {
      reasons.push(`Token 预算已用尽（${tokens}/${maxTotalTokens}）`)
    }
    const activeSeconds = (Date.now() - startedAt) / 1000
    if (maxActiveSeconds > 0 && activeSeconds >= maxActiveSeconds) {
      reasons.push(`执行时长预算已用尽（${activeSeconds.toFixed(1)}s/${maxActiveSeconds}s）`)
    }
    if (maxToolCalls > 0 && toolCallCount >= maxToolCalls) {
      reasons.push(`工具调用预算已用尽（${toolCallCount}/${maxToolCalls}）`)
    }
    if (maxCostUsd > 0 && costUsd > maxCostUsd) {
      reasons.push(`费用预算已用尽（$${costUsd.toFixed(4)}/$${maxCostUsd.toFixed(4)}）`)
    }
    return reasons
  }

  const budgetReached = (): boolean => budgetReasons().length > 0

  const budgetSummary = (): string =>
    [
      '本次运行已达到预算上限，已停止继续调用工具。',
      `原因：${budgetReasons().join('；')}`,
      `已完成工具调用 ${toolCallCount} 次。`,
      '请查看会话概览的层覆盖与工具证据；未验证层需要继续运行或补充授权。',
    ].join('\n')

  const stopForBudget = (): AgentLoopResult => {
    emit('budget_exceeded', {
      usage: { ...usage },
      maxTotalTokens,
      reasons: budgetReasons(),
      budget: {
        tokens: totalTokens(usage),
        max_tokens: maxTotalTokens,
        active_seconds: Number(((Date.now() - startedAt) / 1000).toFixed(3)),
        max_active_seconds: maxActiveSeconds,
        tool_calls: toolCallCount,
        max_tool_calls: maxToolCalls,
        cost_usd: Number(costUsd.toFixed(6)),
        max_cost_usd: maxCostUsd,
      },
    })
    return finish(
      `${answerPrefix}${answerPrefix ? '\n\n' : ''}${budgetSummary()}`,
      'budget_exceeded',
      undefined,
      answerPrefix ? 'length' : undefined,
    )
  }

  const failedCalls = new Set(
    messages
      .filter((message) => message.role === 'tool' && message.toolResultIsError)
      .map((message) => message.tool_call_id),
  )
  const dependencies = new Map(
    options.initialToolCalls?.map((item) => [item.call.id, item.dependsOn]),
  )
  const recordToolResult = (
    call: ToolCall,
    content: string,
    isError: boolean,
    executed = false,
  ): void => {
    emit('tool_result', {
      id: call.id,
      name: call.name,
      ok: !isError,
      is_error: isError,
      ...(executed ? { executed: true } : {}),
      content,
    })
    if (isError) failedCalls.add(call.id)
    messages.push({
      role: 'tool',
      content,
      tool_call_id: call.id,
      name: call.name,
      ...(isError ? { toolResultIsError: true } : {}),
    })
    options.batchStore?.update(call, 'completed', messages)
  }

  const resourceKey = (call: ToolCall): string => {
    if (options.resourceKey)
      return options.resourceKey(
        activeTools.find((tool) => tool.name === call.name) ?? { name: call.name },
        call.arguments,
      )
    if (call.name === 'cloud_read')
      return `cloud:${call.arguments.profile}:${call.arguments.action}`
    if (
      call.name === 'network_probe' &&
      (!call.arguments.source_host || call.arguments.source_host === 'local')
    ) {
      return `network:${call.arguments.target}`
    }
    return String(call.arguments.host ?? call.arguments.source_host ?? 'local')
  }
  const parallelLimit = Math.max(1, Math.min(options.maxParallelTools ?? 2, 2))
  const executeCalls = async (
    calls: ToolCall[],
    replaying = false,
    fingerprints = new Map<string, string | undefined>(),
  ): Promise<AgentLoopResult | null> => {
    let paused: { call: ToolCall; reason: 'approval_required' | 'client_tool_required' } | null =
      null
    let reserved = 0
    let callCancelled = false
    const pending: Array<{ call: ToolCall; tool: AgentTool }> = []
    const perform = async (call: ToolCall, tool: AgentTool) => {
      if (signal?.aborted || budgetReached()) return
      const signature = callSignature(call.name, call.arguments)
      const repeats = executedSignatures.get(signature) ?? 0
      if (repeats >= MAX_IDENTICAL_TOOL_CALLS) {
        recordToolResult(
          call,
          `重复调用：${call.name} 已用相同参数执行 ${repeats} 次，请基于已有结果判断。`,
          true,
        )
        return
      }
      options.batchStore?.update(call, 'running', messages, toolFingerprint(tool))
      executedSignatures.set(signature, repeats + 1)
      reserved += 1
      let execution: ToolExecution
      try {
        execution = await callTool(tool, call.arguments)
      } catch (error) {
        if (signal?.aborted || isCancellation(error)) {
          callCancelled = true
          options.batchStore?.update(call, 'unknown', messages)
          reserved -= 1
          return
        }
        execution = { content: `工具执行出错：${describeError(error)}`, isError: true }
      }
      reserved -= 1
      toolCallCount += 1
      const content =
        options.transformToolResult?.({
          toolName: call.name,
          callId: call.id,
          content: execution.content,
          isError: execution.isError === true,
        }) ?? execution.content
      recordToolResult(call, content, execution.isError === true, execution.executed !== false)
      if (execution.isError === true) {
        consecutiveToolErrors += 1
      } else {
        consecutiveToolErrors = 0
      }
    }
    const flush = async () => {
      const ready = pending.splice(0)
      await Promise.all(ready.map((item) => perform(item.call, item.tool)))
    }
    for (const raw of calls) {
      if (pending.some((item) => resourceKey(item.call) === resourceKey(raw))) await flush()
      if (callCancelled || signal?.aborted) {
        await flush()
        return cancelled()
      }
      if (budgetReached()) {
        await flush()
        return callCancelled || signal?.aborted ? cancelled() : stopForBudget()
      }
      const tool = activeTools.find((item) => item.name === raw.name)
      const arguments_ = options.normalizeArguments
        ? options.normalizeArguments(tool ?? { name: raw.name }, raw.arguments ?? {})
        : (raw.arguments ?? {})
      const call = { ...raw, arguments: arguments_ }
      if (!replaying) emit('tool_call', { id: call.id, name: call.name, arguments: arguments_ })
      const fingerprint = tool ? toolFingerprint(tool) : undefined
      const expected = fingerprints.get(call.id)
      options.batchStore?.update(call, 'pending', messages, fingerprint)
      const dependency = dependencies.get(call.id)
      if (dependency && failedCalls.has(dependency)) {
        recordToolResult(
          call,
          `前置调用 ${dependency} 失败，本依赖调用未执行，请根据已有结果重新规划。`,
          true,
        )
        continue
      }
      if (expected && expected !== fingerprint) {
        recordToolResult(call, '工具定义已变化，本批次调用未执行，请重新规划。', true)
        continue
      }
      if (call.invalidArguments !== undefined) {
        recordToolResult(
          call,
          `参数错误：工具参数不是合法 JSON（输出可能被截断）。原始参数开头：${call.invalidArguments.slice(0, 200)}`,
          true,
        )
        continue
      }
      if (!tool) {
        recordToolResult(call, `未知工具：${call.name}`, true)
        continue
      }
      const readOnly =
        tool.read_only === true &&
        !tool.destructive &&
        !tool.requires_approval &&
        (tool.executor ?? 'server') === 'server'
      if (
        paused &&
        (!readOnly ||
          resourceKey(paused.call) === resourceKey(call) ||
          resourceKey(call) === 'local' ||
          resourceKey(paused.call) === 'local')
      ) {
        dependencies.set(call.id, paused.call.id)
        options.batchStore?.update(call, 'blocked', messages, fingerprint, paused.call.id)
        emit('tool_queued', {
          id: call.id,
          name: call.name,
          depends_on: paused.call.id,
          reason: '等待同批调用确认；已保留参数，不会重新执行已完成步骤',
        })
        continue
      }
      let verdict: GateVerdict | undefined
      try {
        verdict = evaluate?.(tool, arguments_)
      } catch (error) {
        await flush()
        const message = describeError(error)
        emit('error', { phase: 'evaluate', name: call.name, message })
        return finish(null, 'error', message)
      }
      if (verdict?.effect === 'deny') {
        recordToolResult(call, `权限拒绝：${verdict.reason || verdict.code}`, true)
        continue
      }
      if (verdict?.effect === 'ask' || tool.executor === 'client') {
        await flush()
        if (signal?.aborted) return cancelled()
        if (budgetReached()) return stopForBudget()
        if (paused) {
          dependencies.set(call.id, paused.call.id)
          options.batchStore?.update(call, 'blocked', messages, fingerprint, paused.call.id)
          emit('tool_queued', {
            id: call.id,
            name: call.name,
            depends_on: paused.call.id,
            reason: '等待同批调用确认',
          })
          continue
        }
        const approval = verdict?.effect === 'ask'
        paused = { call, reason: approval ? 'approval_required' : 'client_tool_required' }
        options.batchStore?.update(
          call,
          approval ? 'waiting_approval' : 'waiting_client',
          messages,
          fingerprint,
        )
        if (approval)
          emit('approval_required', {
            id: call.id,
            name: call.name,
            arguments: arguments_,
            code: verdict?.code,
            reason: verdict?.reason,
            tool_fingerprint: fingerprint,
          })
        else
          emit('client_tool_required', {
            call_id: call.id,
            tool: call.name,
            name: call.name,
            arguments: arguments_,
          })
        continue
      }
      if (!readOnly) {
        await flush()
        await perform(call, tool)
        continue
      }
      if (
        pending.length >= parallelLimit ||
        pending.some((item) => resourceKey(item.call) === resourceKey(call))
      )
        await flush()
      if (maxToolCalls > 0 && toolCallCount + pending.length + reserved >= maxToolCalls)
        await flush()
      if (callCancelled || signal?.aborted) return cancelled()
      if (budgetReached()) return stopForBudget()
      pending.push({ call, tool })
    }
    await flush()
    if (callCancelled || signal?.aborted) return cancelled()
    if (budgetReached()) return stopForBudget()
    return paused ? finish(null, paused.reason) : null
  }
  let replay = options.initialToolCalls

  while (true) {
    if (replay?.length) {
      const batch = replay
      replay = undefined
      const paused = await executeCalls(
        batch.map((item) => item.call),
        true,
        new Map(batch.map((item) => [item.call.id, item.fingerprint])),
      )
      if (paused) return paused
    }
    if (signal?.aborted) return cancelled()
    // 消费用户在运行期间发送的实时纠偏指令（Mid-run Steering），不中断任务且保留已有证据。
    const steerings = options.consumeSteering?.() ?? []
    if (steerings.length > 0) {
      if (finalizedByEvidence) {
        finalAnswerOnly = false
        finalizedByEvidence = false
      }
      consecutiveToolErrors = 0
      recentTurnKeys.length = 0
      for (const instruction of steerings) {
        const text = instruction.trim()
        if (!text) continue
        emit('steer_applied', { content: text, step: steps })
        messages.push({
          role: 'user',
          content:
            `[用户运行中纠偏] ${text}\n` +
            '请优先按用户的最新要求调整后续排查方向，复用已收集的有效证据，不必重复前面已完成的工作。',
        })
      }
    }
    if (!finalAnswerOnly) {
      const hint = options.completionHint?.()
      if (hint) {
        finalAnswerOnly = true
        finalizedByEvidence = true
        emit('answer_finalizing', { reason: 'evidence_ready' })
        messages.push({
          role: 'user',
          content: `${hint}\n本轮只给出简洁最终结论，不再调用工具；明确证据、未知与可用下一步，不展开思考过程。`,
        })
      }
    }
    if (!budgetWarned && maxToolCalls >= 8 && toolCallCount >= Math.floor(maxToolCalls * 0.75)) {
      budgetWarned = true
      emit('budget_warning', { used: toolCallCount, max: maxToolCalls })
      messages.push({
        role: 'user',
        content:
          `已接近工具调用预算（${toolCallCount}/${maxToolCalls}）。请立即基于现有证据给出结论：` +
          '已完成/已验证的层、未验证的层及原因、主要风险、可用替代路径；不要再扩展无关检查；' +
          '如确需继续，请说明还差哪一项关键证据。',
      })
    }
    if (!finalAnswerOnly && maxToolCalls >= 8 && toolCallCount >= Math.ceil(maxToolCalls * 0.9)) {
      finalAnswerOnly = true
      emit('budget_final_warning', { used: toolCallCount, max: maxToolCalls })
      messages.push({
        role: 'user',
        content:
          '工具预算即将耗尽。本轮只输出结论，不得再调用工具：' +
          '列出已验证的层与关键证据、未验证的层及原因、主要风险、可用替代路径。',
      })
    }
    if (budgetReached()) return stopForBudget()
    if (steps >= maxSteps) {
      return finish(null, 'max_steps')
    }

    let response: ChatResponse
    const chatStartedAt = Date.now()
    const refreshed = options.refreshTools?.()
    if (refreshed) activeTools.splice(0, activeTools.length, ...refreshed)
    const extra = options.dynamicTools?.() ?? []
    for (const candidate of extra) {
      if (!activeTools.some((tool) => tool.name === candidate.name)) activeTools.push(candidate)
    }
    if (options.enrichMessages) {
      try {
        const enriched = await options.enrichMessages(messages, {
          step: steps,
          toolCalls: toolCallCount,
        })
        if (enriched) messages.splice(0, messages.length, ...enriched)
      } catch (error) {
        // 召回失败不能中断主流程，下一轮还会再试。
        emit('error', { phase: 'enrich_messages', message: describeError(error) })
      }
    }
    if (signal?.aborted) return cancelled()
    if (budgetReached()) return stopForBudget()
    const contextBudget = options.contextBudgetTokens ?? 0
    const requestedOutput = finalAnswerOnly
      ? Math.max(options.maxOutputTokens ?? 4096, 8192)
      : options.maxOutputTokens
    const outputLimit =
      contextBudget > 0 ? contextOutputReserve(contextBudget, requestedOutput) : requestedOutput
    const requestTools = finalAnswerOnly ? [] : activeTools
    if (options.prepareMessages) {
      try {
        const prepared = await options.prepareMessages(messages, {
          tools: requestTools,
          ...(outputLimit !== undefined ? { maxOutputTokens: outputLimit } : {}),
          // 自动摘要等准备阶段的模型调用同样消耗预算，必须并入本轮运行用量。
          onUsage: (externalUsage, latencyMs) => {
            const input = Number(externalUsage.inputTokens || 0)
            const output = Number(externalUsage.outputTokens || 0)
            usage = {
              inputTokens: usage.inputTokens + input,
              outputTokens: usage.outputTokens + output,
            }
            if (pricing) {
              costUsd +=
                (input / 1_000_000) * pricing.inputPricePerMillion +
                (output / 1_000_000) * pricing.outputPricePerMillion
            }
            options.onUsage?.(externalUsage, latencyMs)
          },
        })
        if (prepared) messages.splice(0, messages.length, ...prepared)
      } catch (error) {
        if (signal?.aborted) return cancelled()
        const message = describeError(error)
        emit('error', { phase: 'prepare_messages', message })
        return answerPrefix
          ? finish(answerPrefix, 'answer', undefined, 'length')
          : finish(null, 'error', message)
      }
    }
    if (signal?.aborted) return cancelled()
    if (budgetReached()) return stopForBudget()
    const request: ChatRequest = {
      messages: sanitizeToolPairs(messages),
      tools: requestTools,
      ...(finalAnswerOnly ? { answerOnly: true } : {}),
      ...(outputLimit !== undefined ? { maxOutputTokens: outputLimit } : {}),
      ...(signal ? { signal } : {}),
    }
    try {
      assertRequestContextBudget(request, contextBudget)
    } catch (error) {
      const message = describeError(error)
      emit('error', { phase: 'request_budget', message })
      return answerPrefix
        ? finish(answerPrefix, 'answer', undefined, 'length')
        : finish(null, 'error', message)
    }
    let streamed = false
    let streamedContent = ''
    let modelAttempt = 0
    while (true) {
      modelAttempt += 1
      let receivedContent = false
      try {
        const streamer = (
          model as {
            chatStream?: (
              request: ChatRequest,
              onDelta: (delta: { content?: string; thinking?: string }) => void,
            ) => Promise<ChatResponse>
          }
        ).chatStream
        // 每次尝试都检查，尤其是上下文准备或退避已经耗尽时长之后。
        if (signal?.aborted) return cancelled()
        if (budgetReached()) return stopForBudget()
        if (steps >= maxSteps) return finish(null, 'max_steps')
        if (typeof streamer === 'function') {
          streamed = true
          response = await streamer.call(model, request, (delta) => {
            if (delta.thinking) emit('assistant_thinking', { content: delta.thinking })
            if (delta.content) {
              receivedContent = true
              streamedContent += delta.content
              emit('assistant_delta', { content: delta.content })
            }
          })
        } else {
          response = await model.chat(request)
        }
        break
      } catch (error) {
        if (signal?.aborted) return cancelled()
        if (budgetReached()) {
          if (answerPrefix) answerPrefix += streamedContent
          return stopForBudget()
        }
        const raw = describeError(error)
        // 只在还没有输出正文时重试，避免把已显示的回答重复一遍。
        const delay =
          !receivedContent && modelAttempt < MAX_MODEL_ATTEMPTS
            ? modelRetryDelay(error, modelAttempt)
            : null
        if (delay !== null) {
          const waitMs =
            maxActiveSeconds > 0
              ? Math.min(delay, Math.max(0, startedAt + maxActiveSeconds * 1000 - Date.now()))
              : delay
          console.warn(
            `[model] retry attempt=${modelAttempt}/${MAX_MODEL_ATTEMPTS} wait_ms=${waitMs} error=${raw.slice(0, 300)}`,
          )
          emit('model_retry', {
            attempt: modelAttempt,
            max_attempts: MAX_MODEL_ATTEMPTS,
            delay_ms: waitMs,
            message: raw.slice(0, 300),
          })
          await sleep(waitMs, signal)
          if (signal?.aborted) return cancelled()
          continue
        }
        const friendly = friendlyModelError(raw)
        const message = friendly ?? raw
        console.warn(`[model] failed error=${raw.slice(0, 500)}`)
        emit('error', {
          phase: 'model',
          message,
          detail: raw.slice(0, 800),
          model_unavailable: Boolean(friendly),
        })
        return answerPrefix
          ? finish(answerPrefix + streamedContent, 'answer', undefined, 'length')
          : finish(null, 'error', message)
      }
    }

    // 只有成功拿到模型回复才算走完一步
    steps += 1

    const turnUsage = response.usage ?? emptyUsage()
    options.onUsage?.(turnUsage, Date.now() - chatStartedAt)
    usage = {
      inputTokens: usage.inputTokens + (turnUsage.inputTokens || 0),
      outputTokens: usage.outputTokens + (turnUsage.outputTokens || 0),
    }
    if (pricing) {
      const turnInput = turnUsage.inputTokens || 0
      const cachedRead = Math.min(turnInput, Math.max(0, turnUsage.cachedInputTokens || 0))
      const cacheCreation = Math.min(
        Math.max(0, turnInput - cachedRead),
        Math.max(0, turnUsage.cacheCreationTokens || 0),
      )
      const uncachedInput = Math.max(0, turnInput - cachedRead - cacheCreation)
      costUsd +=
        ((uncachedInput + cachedRead * 0.1 + cacheCreation * 1.25) / 1_000_000) *
          pricing.inputPricePerMillion +
        ((turnUsage.outputTokens || 0) / 1_000_000) * pricing.outputPricePerMillion
    }

    if (!streamed) {
      if (response.thinking) {
        emit('assistant_thinking', { content: response.thinking })
      }
      if (response.content) {
        emit('assistant_delta', { content: response.content })
      }
    }

    if (signal?.aborted) return cancelled()
    if (budgetReached()) {
      if (!response.toolCalls?.length) answerPrefix += response.content ?? streamedContent
      return stopForBudget()
    }

    const pendingCalls: ToolCall[] = response.toolCalls ?? []
    if (finalAnswerOnly && pendingCalls.length > 0) {
      return answerPrefix
        ? finish(answerPrefix, 'answer', undefined, 'length')
        : finish(null, 'error', '模型在收口阶段仍请求工具调用，未执行')
    }
    if (pendingCalls.length === 0) {
      const content = response.content ?? ''
      const combined = answerPrefix + content
      if (
        toolCallCount === 0 &&
        activeTools.length > 0 &&
        !finalAnswerOnly &&
        unverifiedClaimRetries < 1 &&
        steps < maxSteps &&
        claimsUnverifiedLiveExecution(content)
      ) {
        unverifiedClaimRetries += 1
        emit('answer_continuation', {
          attempt: unverifiedClaimRetries,
          reason: 'unverified_execution_claim',
        })
        messages.push({
          role: 'assistant',
          content: response.content,
          ...(response.thinkingBlocks?.length ? { thinking_blocks: response.thinkingBlocks } : {}),
        })
        messages.push({
          role: 'user',
          content:
            '校验拦截：本轮运行中你尚未调用任何工具（工具调用次数为 0），禁止在回答中声称“本轮做了端口探测/配置读取/命令检查”或给出未经本轮工具验证的端口状态与耗时。若需要验证新地址、新端口或实时状态，请立即调用对应只读工具（如 network_probe、read_connection_config、run_command）获取真实证据；若无法调用工具，请如实说明未执行实时检查，切勿编造实测数据。',
        })
        continue
      }
      if (!combined.trim() && !finalAnswerOnly && answerContinuations < 1 && steps < maxSteps) {
        answerContinuations += 1
        finalAnswerOnly = true
        emit('answer_continuation', { attempt: answerContinuations, reason: 'empty_answer' })
        messages.push({
          role: 'user',
          content: '请根据已有检查结果给出明确的最终结论，不要返回空白内容。',
        })
        continue
      }
      messages.push({
        role: 'assistant',
        content: response.content,
        ...(response.thinkingBlocks?.length ? { thinking_blocks: response.thinkingBlocks } : {}),
      })
      if (
        response.finishReason === 'length' &&
        content.trim() &&
        answerContinuations < 1 &&
        steps < maxSteps
      ) {
        answerPrefix = combined
        answerContinuations += 1
        finalAnswerOnly = true
        emit('answer_continuation', { attempt: answerContinuations, reason: 'output_truncated' })
        messages.push({
          role: 'user',
          content:
            '上段最终回答因输出上限被截断。直接从截断处接续补完，不重复已输出内容、不重新排查、不调用工具。剩余内容请简洁说明关键证据、未证实部分与下一步，不展开思考过程。',
        })
        continue
      }
      if (!combined.trim() && finalAnswerOnly) return finish(null, 'error', '模型未给出最终结论')
      return finish(
        combined || null,
        'answer',
        undefined,
        response.finishReason === 'content_filter' || content.trim()
          ? response.finishReason
          : answerPrefix
            ? 'length'
            : response.finishReason,
      )
    }

    messages.push({
      role: 'assistant',
      content: response.content ?? null,
      tool_calls: pendingCalls,
      ...(response.thinkingBlocks?.length ? { thinking_blocks: response.thinkingBlocks } : {}),
    })

    // 每一步的说明与计划工具：前端按 agent_step 分段展示“做了什么、为什么”，
    // 与最终回答分开，避免所有过程只在最后一次性总结。
    emit('agent_step', {
      narration: (response.content ?? '').trim(),
      tools: pendingCalls.map((call) => call.name).filter((name) => name !== 'update_plan'),
      reasoning_chars: String(response.thinking ?? '').length,
      elapsed_ms: Date.now() - chatStartedAt,
      step: steps,
    })

    // 模型已经消耗完预算：不再执行剩余工具，也不再调用模型
    if (budgetReached()) return stopForBudget()

    options.batchStore?.start(pendingCalls, messages)
    const paused = await executeCalls(pendingCalls)
    if (paused) return paused

    // 震荡与空转检测（覆盖连续报错、A-B-A-B-A-B 交替震荡、同工具同目标参数微调打转）。
    const turnKey = pendingCalls
      .filter((call) => call.name !== 'update_plan')
      .map((call) => `${call.name}@${resourceKey(call)}`)
      .sort()
      .join('|')
    if (turnKey) {
      recentTurnKeys.push(turnKey)
      if (recentTurnKeys.length > 10) recentTurnKeys.shift()
    }
    if (!finalAnswerOnly) {
      let anomaly: { kind: string; detail: string } | null = null
      if (consecutiveToolErrors >= 5) {
        anomaly = {
          kind: 'consecutive_errors',
          detail: `连续 ${consecutiveToolErrors} 次工具调用失败`,
        }
      } else if (recentTurnKeys.length >= 6) {
        const tail = recentTurnKeys.slice(-6)
        if (
          tail[0] !== tail[1] &&
          tail[0] === tail[2] &&
          tail[2] === tail[4] &&
          tail[1] === tail[3] &&
          tail[3] === tail[5]
        ) {
          anomaly = {
            kind: 'oscillation',
            detail: `在 ${tail[0]} 与 ${tail[1]} 之间连续交替震荡`,
          }
        }
      }
      if (!anomaly && recentTurnKeys.length >= 8) {
        const window = recentTurnKeys.slice(-8)
        const counts = new Map<string, number>()
        for (const key of window) counts.set(key, (counts.get(key) ?? 0) + 1)
        for (const [key, count] of counts) {
          if (count >= 6 && !key.includes('|')) {
            anomaly = {
              kind: 'parameter_drift',
              detail: `最近 8 轮内有 ${count} 轮重复调用 ${key}`,
            }
            break
          }
        }
      }
      if (anomaly) {
        loopInterventions += 1
        emit('loop_detected', {
          kind: anomaly.kind,
          detail: anomaly.detail,
          step: steps,
          intervention: loopInterventions,
        })
        recentTurnKeys.length = 0
        consecutiveToolErrors = 0
        if (loopInterventions >= 2) {
          finalAnswerOnly = true
          messages.push({
            role: 'user',
            content:
              `再次检测到排查空转（${anomaly.detail}）。本轮停止继续调用工具，` +
              '请直接基于现有证据输出结论、已验证事实、未证实原因与人工排查建议。',
          })
        } else {
          messages.push({
            role: 'user',
            content:
              `检测到排查可能陷入重复或震荡（${anomaly.detail}）。` +
              '请不要继续微调同类参数原地打转：要么切换全新排查维度，要么直接基于已有证据总结结论与下一步建议。',
          })
        }
      }
    }
  }
}
