import type { SessionContextInfo } from '../api'

export function formatK(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1_000_000) {
    const millions = value / 1_000_000
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}m`
  }
  if (value >= 1000) {
    const thousands = value / 1000
    return `${Number.isInteger(thousands) ? thousands : thousands.toFixed(1)}k`
  }
  return String(Math.round(value))
}

export function formatExactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  return Math.round(value).toLocaleString('en-US')
}

/** 输入框角标：小数值保留一位小数，避免 0.4% 被四舍五入成 0%。 */
export function formatContextPercent(percent: number): string {
  if (!Number.isFinite(percent) || percent <= 0) return '0%'
  if (percent >= 100) return '100%+'
  if (percent >= 10) return `${Math.round(percent)}%`
  if (percent >= 0.1) return `${percent.toFixed(1)}%`
  return '<0.1%'
}

/** 弹层与详情抽屉：统一保留一位小数，极小非零值显示 <0.1%。 */
export function formatContextPercentDetail(percent: number): string {
  if (!Number.isFinite(percent) || percent <= 0) return '0%'
  if (percent >= 100) return '100%+'
  if (percent >= 0.1) return `${percent.toFixed(1)}%`
  return '<0.1%'
}

/** 优先展示最近一次运行的真实 prompt tokens；旧数据回退到历史视图估算。 */
export function contextUsedTokens(
  info: Pick<SessionContextInfo, 'used_tokens' | 'projected_tokens'>,
): number {
  const used = Number(info.used_tokens)
  if (Number.isFinite(used) && used >= 0) return used
  return Number.isFinite(info.projected_tokens) ? info.projected_tokens : 0
}
