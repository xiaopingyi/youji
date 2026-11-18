import { describe, expect, it } from 'vitest'

import { friendlyModelError } from '../src/errors'

describe('friendly model errors', () => {
  it('maps upstream failures to actionable Chinese messages', () => {
    expect(friendlyModelError('HTTP 401 unauthorized')).toContain('鉴权失败')
    expect(friendlyModelError('model_not_found')).toContain('无可用渠道')
    expect(friendlyModelError('insufficient quota')).toContain('额度不足')
    expect(friendlyModelError('429 too many requests')).toContain('限流')
    expect(friendlyModelError('503 service unavailable')).toContain('暂时不可用')
    expect(friendlyModelError('read timed out')).toContain('超时')
    expect(friendlyModelError('connection refused')).toContain('无法连接')
  })

  it('returns null for ordinary business errors', () => {
    expect(friendlyModelError('ssh 超时')).toBeNull()
    expect(friendlyModelError('tool failed')).toBeNull()
    expect(friendlyModelError('')).toBeNull()
  })
})
