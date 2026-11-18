import type { SourceLevel } from '@ops-agent/memory-core'

export type EvidenceKind = 'user' | 'tool' | 'assistant'

export interface SourceLevelOptions {
  origin?: string | null
  userConfirmed?: boolean
  readableEvidence?: boolean
  evidenceKind?: EvidenceKind
}

/**
 * 旧 origin/来源 → 新来源等级：
 * - manual / 用户明确陈述 → user_confirmed
 * - auto 且有可读证据 → tool_verified
 * - 其余 auto → assistant_inferred
 * - 迁移数据 → legacy
 */
export function sourceLevelForOps(options: SourceLevelOptions): SourceLevel {
  if (options.userConfirmed || options.origin === 'manual') return 'user_confirmed'
  if (options.origin === 'legacy') return 'legacy'
  if (options.readableEvidence) return 'tool_verified'
  return 'assistant_inferred'
}

export function evidenceKindForSource(sourceType: string | null | undefined): EvidenceKind {
  const type = String(sourceType ?? '').toLowerCase()
  if (type === 'run' || type === 'tool' || type === 'tool_result') return 'tool'
  if (type === 'manual' || type === 'user' || type === 'chat') return 'user'
  return 'assistant'
}
