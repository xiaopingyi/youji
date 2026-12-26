import { describe, expect, it } from 'vitest'

import { isSettingsSectionAvailable } from './registry'

describe('isSettingsSectionAvailable', () => {
  it('远程模式隐藏本机专属设置分组', () => {
    expect(isSettingsSectionAvailable('local', null, true)).toBe(false)
    expect(isSettingsSectionAvailable('external', null, true)).toBe(false)
    expect(isSettingsSectionAvailable('model', null, true)).toBe(true)
  })

  it('本机模式保持本机分组可见', () => {
    expect(isSettingsSectionAvailable('local', null, false)).toBe(true)
    expect(isSettingsSectionAvailable('external', null, false)).toBe(true)
  })
})
