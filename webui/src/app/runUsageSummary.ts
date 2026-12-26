/* 单次运行的 Token、Prompt Cache 命中率与费用估算汇总（纯函数，支持历史事件与新累计字段）。 */

import type { RunEventInfo } from '../api'

export interface RunUsageMetrics {
  totalTokens: number
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  cacheHitPercent: number
  costUsd: number
  cacheSavedUsd: number
}

function toFiniteNonNeg(value: unknown): number {
  const num = Number(value)
  return Number.isFinite(num) && num > 0 ? num : 0
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return ''
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`
  return String(Math.round(tokens))
}

export function formatCostUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return ''
  if (usd < 0.0005) return '<$0.001'
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  if (usd < 1) return `$${usd.toFixed(3).replace(/0$/, '')}`
  return `$${usd.toFixed(2)}`
}

export function summarizeRunUsage(events: RunEventInfo[]): RunUsageMetrics {
  let latest: Record<string, unknown> | null = null
  let summedInput = 0
  let summedCached = 0
  let summedOutput = 0

  for (const event of events) {
    if (event.kind !== 'context_usage') continue
    const payload = event.payload
    latest = payload
    summedInput += toFiniteNonNeg(payload.prompt_tokens)
    summedCached += toFiniteNonNeg(payload.cached_input_tokens)
    summedOutput += toFiniteNonNeg(payload.output_tokens)
  }

  if (!latest) {
    return {
      totalTokens: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      cacheHitPercent: 0,
      costUsd: 0,
      cacheSavedUsd: 0,
    }
  }

  const inputTokens = toFiniteNonNeg(latest.run_input_tokens) || summedInput
  const cachedInputTokens = Math.min(
    inputTokens,
    toFiniteNonNeg(latest.run_cached_input_tokens) || summedCached,
  )
  const outputTokens = toFiniteNonNeg(latest.run_output_tokens) || summedOutput
  const totalTokens = toFiniteNonNeg(latest.run_tokens) || inputTokens + outputTokens
  const costUsd = toFiniteNonNeg(latest.run_cost_usd)
  const cacheSavedUsd = toFiniteNonNeg(latest.run_cache_saved_usd)
  const cacheHitPercent =
    inputTokens > 0 && cachedInputTokens > 0
      ? Math.min(100, Math.round((cachedInputTokens / inputTokens) * 100))
      : 0

  return {
    totalTokens,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    cacheHitPercent,
    costUsd,
    cacheSavedUsd,
  }
}

export function formatUsageInlineMeta(metrics: RunUsageMetrics): string {
  const parts: string[] = []
  if (metrics.totalTokens > 0) parts.push(formatCompactTokens(metrics.totalTokens))
  if (metrics.cacheHitPercent > 0) parts.push(`缓存 ${metrics.cacheHitPercent}%`)
  if (metrics.costUsd > 0) parts.push(`约 ${formatCostUsd(metrics.costUsd)}`)
  return parts.join(' · ')
}

export function formatUsageTooltip(metrics: RunUsageMetrics): string | undefined {
  if (metrics.totalTokens <= 0 && metrics.costUsd <= 0) return undefined
  const detailParts: string[] = []
  if (metrics.inputTokens > 0) {
    detailParts.push(`输入 ${formatCompactTokens(metrics.inputTokens)}`)
  }
  if (metrics.cachedInputTokens > 0) {
    detailParts.push(
      `缓存命中 ${formatCompactTokens(metrics.cachedInputTokens)}（${metrics.cacheHitPercent}%）`,
    )
  }
  if (metrics.outputTokens > 0) {
    detailParts.push(`输出 ${formatCompactTokens(metrics.outputTokens)}`)
  }
  const head =
    metrics.totalTokens > 0
      ? `总计 ${formatCompactTokens(metrics.totalTokens)} tokens${detailParts.length ? `（${detailParts.join('，')}）` : ''}`
      : ''
  const costPart =
    metrics.costUsd > 0
      ? `预估费用 ${formatCostUsd(metrics.costUsd)}${
          metrics.cacheSavedUsd > 0
            ? `（缓存节省约 ${formatCostUsd(metrics.cacheSavedUsd)}）`
            : ''
        }`
      : ''
  return [head, costPart].filter(Boolean).join(' · ') || undefined
}
