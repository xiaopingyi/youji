import { describe, expect, it } from 'vitest'

import {
  isValidServerUrl,
  normalizeServerUrl,
  pairingCode,
  platformLabel,
} from './deviceAccess'

describe('设备接入辅助函数', () => {
  it('从请求 id 派生稳定的 6 位配对码', () => {
    expect(pairingCode('req_0123456789abcdef01234567')).toBe('234-567')
    expect(pairingCode('req_0123456789abcdef01234567')).toMatch(/^[A-Z0-9]{3}-[A-Z0-9]{3}$/)
    expect(pairingCode('req_expired')).toBe('XPI-RED')
  })

  it('规范化并校验服务器地址', () => {
    expect(normalizeServerUrl('  http://192.168.1.10:8787/// ')).toBe(
      'http://192.168.1.10:8787',
    )
    expect(isValidServerUrl('http://192.168.1.10:8787')).toBe(true)
    expect(isValidServerUrl('https://youji.example.com/')).toBe(true)
    expect(isValidServerUrl('192.168.1.10:8787')).toBe(false)
    expect(isValidServerUrl('ftp://example.com')).toBe(false)
    expect(isValidServerUrl('')).toBe(false)
  })

  it('平台名称可读', () => {
    expect(platformLabel('ios')).toBe('iPhone / iPad')
    expect(platformLabel('macos')).toBe('macOS')
    expect(platformLabel(null)).toBe('未知平台')
  })
})
