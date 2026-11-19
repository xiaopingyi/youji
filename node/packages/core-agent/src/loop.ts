import { friendlyModelError } from './errors'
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
/**
 * 单轮执行的工具调用数。对齐 Qoder：模型每轮只推进一步，拿到结果再决定下一步；
 * 超出的调用回填“未执行”，由模型在下一轮继续。
 */
export const MAX_TOOL_CALLS_PER_TURN = 1
const META_TOOL_NAMES = new Set(['update_plan', 'search_tools', 'complete_goal', 'check_subagent'])

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 520, 522, 524, 529])
const RETRYABLE_CODES = new Set([
  'connect_timeout',
  'stream_idle_timeout',
  'request_timeout',
  'empty_stream',
])

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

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
  let pending: { ids: Set<string>; message: ChatMessage; tools: ChatMessage[] } | null = null
  const flush = (): void => {
    if (!pending) return
    if (pending.tools.length === pending.ids.size) result.push(pending.message, ...pending.tools)
    pending = null
  }
  for (const message of messages) {
    if (message.role === 'assistant' && message.tool_calls?.length) {
      flush()
      pending = {
        ids: new Set(message.tool_calls.map((call) => call.id)),
        message,
        tools: [],
      }
      continue
    }
    if (message.role === 'tool') {
      if (!pending) continue
      if (pending.ids.has(message.tool_call_id ?? '')) {
        pending.tools.push(message)
        if (pending.tools.length === pending.ids.size) flush()
      }
      // 孤立的工具结果直接丢弃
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
  const startedAt = Date.now()
  const sleep = options.sleep ?? abortableSleep
  const executedSignatures = new Map<string, number>()

  const emit = (kind: string, payload: Record<string, unknown>): void => {
    if (!onEvent) return
    const event: AgentEvent = { kind, payload }
    onEvent(event)
  }

  const finish = (
    content: string | null,
    stoppedReason: AgentLoopResult['stoppedReason'],
    error?: string,
  ): AgentLoopResult => {
    const result: AgentLoopResult = {
      content,
      steps,
      toolCalls: toolCallCount,
      usage: { ...usage },
      stoppedReason,
    }
    if (error !== undefined) result.error = error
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
    if (maxActiveSeconds > 0 && activeSeconds > maxActiveSeconds) {
      reasons.push(`执行时长预算已用尽（${activeSeconds.toFixed(1)}s/${maxActiveSeconds}s）`)
    }
    if (maxToolCalls > 0 && toolCallCount > maxToolCalls) {
      reasons.push(`工具调用预算已用尽（${toolCallCount}/${maxToolCalls}）`)
    }
    if (maxCostUsd > 0 && costUsd > maxCostUsd) {
      reasons.push(`费用预算已用尽（$${costUsd.toFixed(4)}/$${maxCostUsd.toFixed(4)}）`)
    }
    return reasons
  }

  const budgetReached = (): boolean => budgetReasons().length > 0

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
    return finish(null, 'budget_exceeded')
  }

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
    messages.push({
      role: 'tool',
      content,
      tool_call_id: call.id,
      name: call.name,
    })
  }

  while (true) {
    if (signal?.aborted) return cancelled()
    if (budgetReached()) return stopForBudget()
    if (steps >= maxSteps) {
      return finish(null, 'max_steps')
    }

    let response: ChatResponse
    const chatStartedAt = Date.now()
    const extra = options.dynamicTools?.() ?? []
    for (const candidate of extra) {
      if (!activeTools.some((tool) => tool.name === candidate.name)) activeTools.push(candidate)
    }
    if (options.prepareMessages) {
      try {
        const prepared = await options.prepareMessages(messages)
        if (prepared) messages.splice(0, messages.length, ...prepared)
      } catch (error) {
        if (signal?.aborted) return cancelled()
        const message = describeError(error)
        emit('error', { phase: 'prepare_messages', message })
        return finish(null, 'error', message)
      }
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
    const request: ChatRequest = {
      messages: sanitizeToolPairs(messages),
      tools: activeTools,
      ...(signal ? { signal } : {}),
    }
    let streamed = false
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
        if (typeof streamer === 'function') {
          streamed = true
          response = await streamer.call(model, request, (delta) => {
            if (delta.thinking) emit('assistant_thinking', { content: delta.thinking })
            if (delta.content) {
              receivedContent = true
              emit('assistant_delta', { content: delta.content })
            }
          })
        } else {
          response = await model.chat(request)
        }
        break
      } catch (error) {
        if (signal?.aborted) return cancelled()
        const raw = describeError(error)
        // 只在还没有输出正文时重试，避免把已显示的回答重复一遍。
        const delay =
          !receivedContent && modelAttempt < MAX_MODEL_ATTEMPTS
            ? modelRetryDelay(error, modelAttempt)
            : null
        if (delay !== null) {
          emit('model_retry', {
            attempt: modelAttempt,
            max_attempts: MAX_MODEL_ATTEMPTS,
            delay_ms: delay,
            message: raw.slice(0, 300),
          })
          await sleep(delay, signal)
          if (signal?.aborted) return cancelled()
          continue
        }
        const friendly = friendlyModelError(raw)
        const message = friendly ?? raw
        emit('error', {
          phase: 'model',
          message,
          detail: raw.slice(0, 800),
          model_unavailable: Boolean(friendly),
        })
        return finish(null, 'error', message)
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
      costUsd +=
        ((turnUsage.inputTokens || 0) / 1_000_000) * pricing.inputPricePerMillion +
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

    if (budgetReached()) return stopForBudget()

    const pendingCalls: ToolCall[] = response.toolCalls ?? []

    // 没有工具调用：这就是最终回答
    if (pendingCalls.length === 0) {
      messages.push({ role: 'assistant', content: response.content })
      return finish(response.content ?? null, 'answer')
    }

    messages.push({
      role: 'assistant',
      content: response.content ?? null,
      tool_calls: pendingCalls,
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

    // 本轮暂停（审批/客户端执行）时，后面的调用明确回填“未执行”，模型恢复后可自行决定是否重发。
    const skipRemaining = (from: number, pausedBy: ToolCall): void => {
      for (const skipped of pendingCalls.slice(from + 1)) {
        emit('tool_call', { id: skipped.id, name: skipped.name, arguments: skipped.arguments ?? {} })
        recordToolResult(
          skipped,
          `未执行：同一轮中的 ${pausedBy.name} 需要先确认，本调用已跳过。确认结束后如仍需要，请重新调用。`,
          true,
        )
      }
    }

    for (const [index, call] of pendingCalls.entries()) {
      if (signal?.aborted) return cancelled()
      if (budgetReached()) return stopForBudget()

      // 计划/发现类元工具不占“本轮一个工具”的名额，避免把真正的批处理挤掉。
      const meta = META_TOOL_NAMES.has(call.name)
      const executedThisTurn = pendingCalls
        .slice(0, index)
        .filter((item) => !META_TOOL_NAMES.has(item.name)).length
      if (!meta && executedThisTurn >= MAX_TOOL_CALLS_PER_TURN) {
        emit('tool_call', { id: call.id, name: call.name, arguments: call.arguments ?? {} })
        recordToolResult(
          call,
          `未执行：本轮工具调用超过上限（${MAX_TOOL_CALLS_PER_TURN}），请在下一步继续。`,
          true,
        )
        continue
      }

      const tool = activeTools.find((item) => item.name === call.name)
      const rawArguments = call.arguments ?? {}
      const arguments_ = options.normalizeArguments
        ? options.normalizeArguments(tool ?? { name: call.name }, rawArguments)
        : rawArguments
      emit('tool_call', {
        id: call.id,
        name: call.name,
        arguments: arguments_,
      })

      if (call.invalidArguments !== undefined) {
        const truncated = response.finishReason === 'length' ? '（输出可能因长度上限被截断）' : ''
        recordToolResult(
          call,
          `参数错误：工具参数不是合法 JSON${truncated}。请检查后重新调用；内容较大时拆成多次调用。原始参数开头：${call.invalidArguments.slice(0, 200)}`,
          true,
        )
        continue
      }

      if (!tool) {
        recordToolResult(call, `未知工具：${call.name}`, true)
        continue
      }

      if ((tool.executor ?? 'server') === 'client') {
        emit('client_tool_required', {
          call_id: call.id,
          tool: call.name,
          name: call.name,
          arguments: arguments_,
        })
        skipRemaining(index, call)
        return finish(null, 'client_tool_required')
      }

      let verdict: GateVerdict | undefined
      if (evaluate) {
        try {
          verdict = evaluate(tool, arguments_)
        } catch (error) {
          if (signal?.aborted) return cancelled()
          const message = describeError(error)
          emit('error', { phase: 'evaluate', message, name: call.name })
          return finish(null, 'error', message)
        }
      }

      if (verdict?.effect === 'deny') {
        const reason = verdict.reason || verdict.code || '策略拒绝'
        recordToolResult(call, `权限拒绝：${reason}`, true)
        continue
      }

      if (verdict?.effect === 'ask') {
        emit('approval_required', {
          id: call.id,
          name: call.name,
          arguments: arguments_,
          code: verdict.code,
          reason: verdict.reason,
        })
        skipRemaining(index, call)
        return finish(null, 'approval_required')
      }

      const signature = callSignature(call.name, arguments_)
      const repeats = executedSignatures.get(signature) ?? 0
      if (repeats >= MAX_IDENTICAL_TOOL_CALLS) {
        recordToolResult(
          call,
          `重复调用：${call.name} 已用相同参数执行 ${repeats} 次，结果见上文。请换一种排查方式，或基于已有结果直接给出结论。`,
          true,
        )
        continue
      }

      let execution: ToolExecution
      try {
        execution = await callTool(tool, arguments_)
      } catch (error) {
        if (signal?.aborted || isCancellation(error)) return cancelled()
        execution = { content: `工具执行出错：${describeError(error)}`, isError: true }
      }
      executedSignatures.set(signature, repeats + 1)

      toolCallCount += 1
      const content =
        options.transformToolResult?.({
          toolName: call.name,
          callId: call.id,
          content: execution.content,
          isError: execution.isError === true,
        }) ?? execution.content
      recordToolResult(call, content, execution.isError === true, true)
    }
  }
}
