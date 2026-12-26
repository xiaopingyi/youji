import { appendRunEvent, usageRecords, type OpsDatabase } from '@ops-agent/core-db'
import { eq, sql } from 'drizzle-orm'

import type { ChatUsage } from './types'

export interface UsageReporterOptions {
  db: OpsDatabase
  runId: string
  sessionId: string
  model: string
  contextBudgetTokens?: number
  pricing?: { inputPricePerMillion: number; outputPricePerMillion: number }
  startedAt?: number
  /** 审批恢复等场景沿用已累计的活动时长；等待审批的时间不在其中。 */
  baselineActiveSeconds?: number
}

/**
 * 每轮模型调用后记录 usage 并写 context_usage 事件。
 * 运行头部、上下文占用和自动压缩都依赖这个事件；executor 与审批恢复共用。
 */
export function createUsageReporter(
  options: UsageReporterOptions,
): (turnUsage: ChatUsage, latencyMs: number) => void {
  const budget = Math.max(1000, Number(options.contextBudgetTokens) || 1_000_000)
  const startedAt = options.startedAt ?? Date.now()
  const baselineActiveSeconds = Math.max(0, Number(options.baselineActiveSeconds) || 0)
  const existing = options.db
    .select({
      tokens: sql<number>`coalesce(sum(${usageRecords.totalTokens}), 0)`,
      promptTokens: sql<number>`coalesce(sum(${usageRecords.promptTokens}), 0)`,
      completionTokens: sql<number>`coalesce(sum(${usageRecords.completionTokens}), 0)`,
      cost: sql<number>`coalesce(sum(${usageRecords.costUsd}), 0)`,
    })
    .from(usageRecords)
    .where(eq(usageRecords.runId, options.runId))
    .get()
  let runTokens = Number(existing?.tokens ?? 0)
  let runInputTokens = Number(existing?.promptTokens ?? 0)
  let runOutputTokens = Number(existing?.completionTokens ?? 0)
  let runCachedInputTokens = 0
  let runCost = Number(existing?.cost ?? 0)
  let runCacheSavedUsd = 0

  return (turnUsage, latencyMs) => {
    const input = Number(turnUsage.inputTokens ?? 0)
    const output = Number(turnUsage.outputTokens ?? 0)
    const cachedRead = Math.min(input, Math.max(0, Number(turnUsage.cachedInputTokens ?? 0)))
    const cacheCreation = Math.min(
      Math.max(0, input - cachedRead),
      Math.max(0, Number(turnUsage.cacheCreationTokens ?? 0)),
    )
    const uncachedInput = Math.max(0, input - cachedRead - cacheCreation)
    const inputRate = Number(options.pricing?.inputPricePerMillion ?? 0)
    const outputRate = Number(options.pricing?.outputPricePerMillion ?? 0)
    // 命中 Prompt Cache 的输入 token 按 0.1× 计费，缓存写入按 1.25× 计费。
    const cost =
      ((uncachedInput + cachedRead * 0.1 + cacheCreation * 1.25) / 1_000_000) * inputRate +
      (output / 1_000_000) * outputRate
    const cacheSaved = ((cachedRead * 0.9) / 1_000_000) * inputRate
    runTokens += input + output
    runInputTokens += input
    runOutputTokens += output
    runCachedInputTokens += cachedRead
    runCost += cost
    runCacheSavedUsd += cacheSaved
    try {
      options.db
        .insert(usageRecords)
        .values({
          runId: options.runId,
          sessionId: options.sessionId,
          model: options.model || 'unknown',
          promptTokens: input,
          completionTokens: output,
          totalTokens: input + output,
          usageSource: 'provider',
          latencyMs,
          costUsd: cost,
        })
        .run()
    } catch {
      // usage 落库失败不影响运行。
    }
    try {
      appendRunEvent(options.db, options.runId, 'context_usage', {
        model: options.model || 'unknown',
        prompt_tokens: input,
        output_tokens: output,
        ...(cachedRead > 0 ? { cached_input_tokens: cachedRead } : {}),
        ...(cacheCreation > 0 ? { cache_creation_tokens: cacheCreation } : {}),
        budget_tokens: budget,
        window_tokens: budget,
        percent: Number(((input / budget) * 100).toFixed(1)),
        dropped_turns: 0,
        folded_results: 0,
        truncated_results: 0,
        trimmed: false,
        run_tokens: runTokens,
        run_input_tokens: runInputTokens,
        run_output_tokens: runOutputTokens,
        ...(runCachedInputTokens > 0 ? { run_cached_input_tokens: runCachedInputTokens } : {}),
        run_cost_usd: Number(runCost.toFixed(6)),
        ...(runCacheSavedUsd > 0 ? { run_cache_saved_usd: Number(runCacheSavedUsd.toFixed(6)) } : {}),
        run_active_seconds: Number(
          (baselineActiveSeconds + (Date.now() - startedAt) / 1000).toFixed(1),
        ),
      })
    } catch {
      // 事件写入失败不影响运行。
    }
  }
}
