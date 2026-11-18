import type { Timeliness } from './types'

export const TIMELINESS_VALUES: readonly Timeliness[] = [
  'CAN_FORGET',
  'SHORT',
  'MEDIUM',
  'LONG',
  'FOREVER',
]

/** Qoder 口径：short=1 天、medium=7 天、long=30 天；CAN_FORGET 取默认 medium。 */
export const TIMELINESS_TTL_DAYS: Record<Timeliness, number | null> = {
  CAN_FORGET: 7,
  SHORT: 1,
  MEDIUM: 7,
  LONG: 30,
  FOREVER: null,
}

export function normalizeTimeliness(value: unknown): Timeliness {
  const raw = String(value ?? '').trim().toUpperCase()
  return (TIMELINESS_VALUES as readonly string[]).includes(raw)
    ? (raw as Timeliness)
    : 'CAN_FORGET'
}

export function parseTimestamp(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000
  }
  const text = String(value).trim()
  if (/^\d+(\.\d+)?$/.test(text)) {
    const numeric = Number(text)
    return numeric > 1e12 ? numeric : numeric * 1000
  }
  const parsed = Date.parse(text.includes('T') ? text : text.replace(' ', 'T') + 'Z')
  return Number.isFinite(parsed) ? parsed : null
}

export function expiryFor(timeliness: Timeliness, now = new Date()): string | null {
  const days = TIMELINESS_TTL_DAYS[timeliness]
  if (days === null) return null
  const at = new Date(now.getTime() + days * 24 * 60 * 60 * 1000)
  return at.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '')
}

export interface TimelinessInput {
  timeliness?: Timeliness | string | null
  timelinessTime?: string | null
}

/**
 * timelinessTime 是「到期时间」而不是「信息有效时间」：
 * - 显式给时间：按到期时间使用；
 * - 只给档位：从现在起算；
 * - 都不给：CAN_FORGET + 默认 medium 7 天。
 */
export function resolveTimeliness(
  input: TimelinessInput,
  now = new Date(),
): { timeliness: Timeliness; timelinessTime: string | null } {
  const timeliness = normalizeTimeliness(input.timeliness)
  if (timeliness === 'FOREVER') return { timeliness, timelinessTime: null }
  if (input.timelinessTime) {
    return { timeliness, timelinessTime: String(input.timelinessTime) }
  }
  return { timeliness, timelinessTime: expiryFor(timeliness, now) }
}

export function isExpired(
  timelinessTime: string | null,
  timeliness: Timeliness | string | null | undefined,
  now = new Date(),
): boolean {
  if (normalizeTimeliness(timeliness) === 'FOREVER') return false
  const expiry = parseTimestamp(timelinessTime)
  if (expiry === null) return false
  return expiry <= now.getTime()
}
