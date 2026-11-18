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
  const existing = options.db
    .select({
      tokens: sql<number>`coalesce(sum(${usageRecords.totalTokens}), 0)`,
      cost: sql<number>`coalesce(sum(${usageRecords.costUsd}), 0)`,
    })
    .from(usageRecords)
    .where(eq(usageRecords.runId, options.runId))
    .get()
  let runTokens = Number(existing?.tokens ?? 0)
  let runCost = Number(existing?.cost ?? 0)

  return (turnUsage, latencyMs) => {
    const input = Number(turnUsage.inputTokens ?? 0)
    const output = Number(turnUsage.outputTokens ?? 0)
    const cost =
      (input / 1_000_000) * Number(options.pricing?.inputPricePerMillion ?? 0) +
      (output / 1_000_000) * Number(options.pricing?.outputPricePerMillion ?? 0)
    runTokens += input + output
    runCost += cost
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
        budget_tokens: budget,
        window_tokens: budget,
        percent: Number(((input / budget) * 100).toFixed(1)),
        dropped_turns: 0,
        folded_results: 0,
        truncated_results: 0,
        trimmed: false,
        run_tokens: runTokens,
        run_cost_usd: Number(runCost.toFixed(6)),
        run_active_seconds: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
      })
    } catch {
      // 事件写入失败不影响运行。
    }
  }
}
