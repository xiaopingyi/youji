import { describe, expect, it } from 'vitest'

import {
  contextUsedTokens,
  formatContextPercent,
  formatContextPercentDetail,
  formatExactTokens,
  formatK,
} from './contextMeterDisplay'

describe('contextMeterDisplay', () => {
  it('小数值不会显示成 0%', () => {
    expect(formatContextPercent(0)).toBe('0%')
    expect(formatContextPercent(0.04)).toBe('<0.1%')
    expect(formatContextPercent(0.4)).toBe('0.4%')
    expect(formatContextPercent(1.6851)).toBe('1.7%')
    expect(formatContextPercent(9.94)).toBe('9.9%')
    expect(formatContextPercent(10)).toBe('10%')
    expect(formatContextPercent(64.6)).toBe('65%')
    expect(formatContextPercent(100)).toBe('100%+')
    expect(formatContextPercent(150)).toBe('100%+')
    expect(formatContextPercent(Number.NaN)).toBe('0%')
  })

  it('详情百分比保留一位小数并处理极小值', () => {
    expect(formatContextPercentDetail(0)).toBe('0%')
    expect(formatContextPercentDetail(0.04)).toBe('<0.1%')
    expect(formatContextPercentDetail(0.4)).toBe('0.4%')
    expect(formatContextPercentDetail(1.6851)).toBe('1.7%')
    expect(formatContextPercentDetail(100)).toBe('100%+')
  })

  it('弹层显示真实 token 数', () => {
    expect(formatExactTokens(17255)).toBe('17,255')
    expect(formatExactTokens(1024000)).toBe('1,024,000')
    expect(formatExactTokens(0)).toBe('0')
    expect(formatK(17255)).toBe('17.3k')
    expect(formatK(1024000)).toBe('1.0m')
    expect(formatK(1000000)).toBe('1m')
  })

  it('优先使用真实 used_tokens，旧数据回退到 projected_tokens', () => {
    expect(contextUsedTokens({ used_tokens: 17255, projected_tokens: 3937 })).toBe(17255)
    expect(contextUsedTokens({ used_tokens: 0, projected_tokens: 3937 })).toBe(0)
    expect(
      contextUsedTokens({ projected_tokens: 3937 } as unknown as {
        used_tokens: number
        projected_tokens: number
      }),
    ).toBe(3937)
  })
})
