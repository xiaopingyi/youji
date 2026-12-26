import { describe, expect, it } from 'vitest'

import {
  ACTIVE_STATUSES,
  SESSION_STATUS_TEXT,
  STATUS_COLOR,
  STATUS_TEXT,
  TERMINAL_STATUSES,
  formatTime,
} from './status'

describe('status 契约与时间格式化', () => {
  it('活跃状态与终态严格互斥且覆盖核心生命周期', () => {
    for (const status of ACTIVE_STATUSES) {
      expect(TERMINAL_STATUSES.has(status)).toBe(false)
      expect(STATUS_TEXT[status]).toBeTruthy()
      expect(STATUS_COLOR[status]).toBeTruthy()
    }
    for (const status of TERMINAL_STATUSES) {
      expect(ACTIVE_STATUSES.has(status)).toBe(false)
      expect(STATUS_TEXT[status]).toBeTruthy()
      expect(STATUS_COLOR[status]).toBeTruthy()
    }
    expect(TERMINAL_STATUSES.has('budget_exceeded')).toBe(true)
    expect(ACTIVE_STATUSES.has('waiting_approval')).toBe(true)
    expect(SESSION_STATUS_TEXT.interjected).toBe('已插话')
  })

  it('formatTime 对空值和非法时间安全兜底', () => {
    expect(formatTime(null)).toBe('')
    expect(formatTime('not-a-date')).toBe('not-a-date')
    expect(formatTime('2026-11-24T10:00:00.000Z')).toMatch(/2026/)
  })
})
