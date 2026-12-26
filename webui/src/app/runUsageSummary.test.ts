import { describe, expect, it } from 'vitest'

import type { RunEventInfo } from '../api'
import {
  formatCostUsd,
  formatUsageInlineMeta,
  formatUsageTooltip,
  summarizeRunUsage,
} from './runUsageSummary'

describe('runUsageSummary', () => {
  it('汇总累计 Token、Prompt Cache 命中率、预估费用与缓存节省金额', () => {
    const events: RunEventInfo[] = [
      {
        seq: 1,
        kind: 'context_usage',
        payload: {
          prompt_tokens: 100_000,
          cached_input_tokens: 76_000,
          output_tokens: 2_000,
          run_tokens: 752_900,
          run_input_tokens: 740_000,
          run_cached_input_tokens: 562_400,
          run_output_tokens: 12_900,
          run_cost_usd: 0.0412,
          run_cache_saved_usd: 0.082,
        },
      },
    ]
    const m = summarizeRunUsage(events)
    expect(m.totalTokens).toBe(752_900)
    expect(m.cacheHitPercent).toBe(76)
    expect(m.costUsd).toBeCloseTo(0.0412, 6)
    expect(m.cacheSavedUsd).toBeCloseTo(0.082, 6)

    expect(formatUsageInlineMeta(m)).toBe('752.9k · 缓存 76% · 约 $0.041')
    const tip = formatUsageTooltip(m)
    expect(tip).toContain('缓存命中 562.4k（76%）')
    expect(tip).toContain('预估费用 $0.041')
    expect(tip).toContain('缓存节省约 $0.082')
  })

  it('兼容旧事件格式：无累计字段时自动按每轮 prompt_tokens 与 cached_input_tokens 聚合', () => {
    const events: RunEventInfo[] = [
      {
        seq: 1,
        kind: 'context_usage',
        payload: { prompt_tokens: 20_000, cached_input_tokens: 10_000, run_tokens: 21_000 },
      },
      {
        seq: 2,
        kind: 'context_usage',
        payload: { prompt_tokens: 30_000, cached_input_tokens: 25_000, run_tokens: 52_000 },
      },
    ]
    const m = summarizeRunUsage(events)
    expect(m.inputTokens).toBe(50_000)
    expect(m.cachedInputTokens).toBe(35_000)
    expect(m.cacheHitPercent).toBe(70)
    // 未配置模型单价时仅显示 token 与缓存命中率，不展示 $0
    expect(formatUsageInlineMeta(m)).toBe('52.0k · 缓存 70%')
  })

  it('formatCostUsd 准确格式化极小额与常规费用', () => {
    expect(formatCostUsd(0)).toBe('')
    expect(formatCostUsd(0.0001)).toBe('<$0.001')
    expect(formatCostUsd(0.0042)).toBe('$0.0042')
    expect(formatCostUsd(0.15)).toBe('$0.15')
    expect(formatCostUsd(2.345)).toBe('$2.35')
  })
})
