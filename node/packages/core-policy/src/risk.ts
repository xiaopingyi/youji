export const RISK_LEVELS = ['none', 'low', 'medium', 'high', 'critical'] as const
export type RiskLevel = (typeof RISK_LEVELS)[number]

export const RISK_LABELS: Record<RiskLevel, string> = {
  none: '无风险',
  low: '低风险',
  medium: '中风险',
  high: '高风险',
  critical: '非常危险',
}

export const RISK_GUIDANCE: Record<RiskLevel, string> = {
  none: '只读或低影响操作，可按策略直接执行。',
  low: '影响有限，仍建议核对主机与参数。',
  medium: '会改变外部状态，需要人工确认。',
  high: '可能造成较大范围影响，请仔细核对命令与目标。',
  critical: '灾难级或不可逆操作，即使确认也可能被策略拒绝。',
}

const RISK_RANK = Object.fromEntries(RISK_LEVELS.map((level, index) => [level, index])) as Record<
  RiskLevel,
  number
>

const RISK_ALIASES: Record<string, RiskLevel> = {
  safe: 'none',
  unknown: 'high',
  moderate: 'medium',
  severe: 'critical',
  very_high: 'critical',
  'very high': 'critical',
  very_dangerous: 'critical',
}

const HIGH_RISK_CODES = new Set([
  'policy_opaque',
  'policy_unresolved',
  'policy_partial',
  'command_policy_missing',
  'tainted_context_escalation',
  'tool_policy_ask',
])

export function normalizeRiskLevel(value: unknown, options?: { default?: RiskLevel }): RiskLevel {
  const text = String(value ?? '')
    .trim()
    .toLowerCase()
  const alias = RISK_ALIASES[text] ?? text
  if ((RISK_LEVELS as readonly string[]).includes(alias)) return alias as RiskLevel
  const fallback = options?.default
  return fallback && (RISK_LEVELS as readonly string[]).includes(fallback) ? fallback : 'medium'
}

export function riskRank(level: string): number {
  return RISK_RANK[normalizeRiskLevel(level)]
}

export function riskLabel(level: string): string {
  return RISK_LABELS[normalizeRiskLevel(level)]
}

export function riskGuidance(level: string): string {
  return RISK_GUIDANCE[normalizeRiskLevel(level)]
}

export function policyRiskLevel(options: {
  effect: string
  code?: string
  dangerous?: boolean
  parserStatus?: string
}): RiskLevel {
  const effect = String(options.effect || 'ask').toLowerCase()
  if (effect === 'deny') return 'critical'
  if (effect === 'allow') return options.dangerous ? 'high' : 'none'
  if (options.dangerous) return 'critical'
  if (['unresolved', 'partial'].includes(String(options.parserStatus || ''))) return 'high'
  if (HIGH_RISK_CODES.has(String(options.code || ''))) return 'high'
  return 'medium'
}

export function combineRiskLevel(
  policyLevel: string,
  riskReview: Record<string, unknown> | null | undefined,
): [RiskLevel, 'policy' | 'policy+ai'] {
  const base = normalizeRiskLevel(policyLevel)
  if (!riskReview || riskReview.status !== 'ok') return [base, 'policy']
  const aiLevel = normalizeRiskLevel(riskReview.risk, { default: base })
  return RISK_RANK[aiLevel] > RISK_RANK[base] ? [aiLevel, 'policy+ai'] : [base, 'policy']
}

export function approvalRiskFields(options: {
  effect: string
  code?: string
  dangerous?: boolean
  parserStatus?: string
  riskReview?: Record<string, unknown> | null
}): Record<string, string> {
  const base = policyRiskLevel(options)
  const [level, source] = combineRiskLevel(base, options.riskReview)
  return {
    risk_level: level,
    risk_label: riskLabel(level),
    risk_source: source,
    risk_guidance: riskGuidance(level),
  }
}
