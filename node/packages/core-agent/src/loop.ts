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

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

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
  let usage: ChatUsage = emptyUsage()
  let steps = 0
  let toolCallCount = 0
  let costUsd = 0
  const startedAt = Date.now()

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

  const recordToolResult = (call: ToolCall, content: string, isError: boolean): void => {
    emit('tool_result', {
      id: call.id,
      name: call.name,
      ok: !isError,
      is_error: isError,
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
      messages: [...messages],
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
        const retryable =
          /fetch failed|terminated|ECONNRESET|ETIMEDOUT|socket hang up|network/i.test(raw)
        // 只在还没有输出正文时重试，避免把已显示的回答重复一遍。
        if (retryable && !receivedContent && modelAttempt < 3) {
          emit('model_retry', {
            attempt: modelAttempt,
            message: raw.slice(0, 300),
          })
          await new Promise((resolve) => setTimeout(resolve, 800 * modelAttempt))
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

    // 模型已经消耗完预算：不再执行剩余工具，也不再调用模型
    if (budgetReached()) return stopForBudget()

    for (const call of pendingCalls) {
      if (signal?.aborted) return cancelled()
      if (budgetReached()) return stopForBudget()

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
        return finish(null, 'approval_required')
      }

      let execution: ToolExecution
      try {
        execution = await callTool(tool, arguments_)
      } catch (error) {
        if (signal?.aborted) return cancelled()
        const message = describeError(error)
        emit('error', { phase: 'tool', message, name: call.name, id: call.id })
        return finish(null, 'error', message)
      }

      toolCallCount += 1
      const content =
        options.transformToolResult?.({
          toolName: call.name,
          callId: call.id,
          content: execution.content,
          isError: execution.isError === true,
        }) ?? execution.content
      recordToolResult(call, content, execution.isError === true)
    }
  }
}
