import { describe, expect, it } from 'vitest'

import { OtpError, decodeBase32, hotp, parseOtpauthUri, totp, verifyTotp } from '../src/otp'

const RFC_SHA1_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
const RFC_SHA256_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA'
const RFC_SHA512_SECRET =
  'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' +
  'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA'
const SHORT_SECRET = 'JBSWY3DPEHPK3PXP'

/** RFC 6238 时间点 -> 8 位校验码 */
const RFC6238_VECTORS: Array<{
  seconds: number
  code: string
}> = [
  { seconds: 59, code: '94287082' },
  { seconds: 1111111109, code: '07081804' },
  { seconds: 1111111111, code: '14050471' },
  { seconds: 1234567890, code: '89005924' },
  { seconds: 2000000000, code: '69279037' },
  { seconds: 20000000000, code: '65353130' },
]

describe('decodeBase32', () => {
  it('忽略空格、短横线和大小写', () => {
    const canonical = decodeBase32('JBSWY3DPEHPK3PXP')
    const messy = decodeBase32('jbsw y3dp-ehpk 3pxp')
    expect(messy.equals(canonical)).toBe(true)
    expect(canonical.toString('hex')).toBe('48656c6c6f21deadbeef')
  })

  it('非法字符抛错', () => {
    expect(() => decodeBase32('JBSWY3DP!HPK3PXP')).toThrow(OtpError)
    expect(() => decodeBase32('JBSWY3DP1HPK3PXP')).toThrow(/Base32/)
  })

  it('空密钥抛错', () => {
    expect(() => decodeBase32('')).toThrow(OtpError)
    expect(() => decodeBase32('   ')).toThrow(OtpError)
  })
})

describe('hotp', () => {
  it('匹配 RFC 4226 测试向量', () => {
    const expected = [
      '755224',
      '287082',
      '359152',
      '969429',
      '338314',
      '254676',
      '287922',
      '162583',
      '399871',
      '520489',
    ]
    const actual = expected.map((_, counter) => hotp(RFC_SHA1_SECRET, counter))
    expect(actual).toEqual(expected)
  })

  it('左侧补零', () => {
    expect(hotp(SHORT_SECRET, 29)).toBe('067820')
    expect(hotp(RFC_SHA1_SECRET, 1, 8)).toBe('94287082')
  })
})

describe('totp', () => {
  it('匹配 RFC 6238 SHA1 向量（多个时间点）', () => {
    for (const vector of RFC6238_VECTORS) {
      expect(
        totp(RFC_SHA1_SECRET, {
          timestamp: vector.seconds * 1000,
          digits: 8,
        }),
      ).toBe(vector.code)
    }
  })

  it('匹配 RFC 6238 SHA256 / SHA512 向量', () => {
    expect(
      totp(RFC_SHA256_SECRET, {
        timestamp: 59_000,
        digits: 8,
        algorithm: 'SHA256',
      }),
    ).toBe('46119246')
    expect(
      totp(RFC_SHA512_SECRET, {
        timestamp: 1_111_111_109_000,
        digits: 8,
        algorithm: 'SHA512',
      }),
    ).toBe('25091201')
  })

  it('默认 30 秒周期、6 位', () => {
    const timestamp = 1_234_567_890_000
    expect(totp(SHORT_SECRET, { timestamp })).toBe('742275')
    expect(totp(SHORT_SECRET, { timestamp })).toHaveLength(6)
    expect(totp(SHORT_SECRET, { timestamp })).toBe(
      hotp(SHORT_SECRET, Math.floor(timestamp / 1000 / 30)),
    )
  })

  it('周期为 0 时抛错', () => {
    expect(() => totp(SHORT_SECRET, { period: 0 })).toThrow(OtpError)
    expect(() => totp(SHORT_SECRET, { period: -30 })).toThrow(OtpError)
  })

  it('空 secret 抛错', () => {
    expect(() => totp('')).toThrow(OtpError)
  })
})

describe('verifyTotp', () => {
  const timestamp = 1_234_567_890_000

  it('接受当前时间步的校验码', () => {
    expect(verifyTotp(SHORT_SECRET, '742275', { timestamp })).toBe(true)
  })

  it('window 为 1 时接受前后一个时间步', () => {
    expect(verifyTotp(SHORT_SECRET, '709928', { timestamp })).toBe(true)
    expect(verifyTotp(SHORT_SECRET, '835227', { timestamp })).toBe(true)
  })

  it('window 为 0 时拒绝相邻时间步', () => {
    expect(verifyTotp(SHORT_SECRET, '709928', { timestamp, window: 0 })).toBe(false)
    expect(verifyTotp(SHORT_SECRET, '835227', { timestamp, window: 0 })).toBe(false)
  })

  it('过期校验码返回 false', () => {
    expect(verifyTotp(SHORT_SECRET, '742275', { timestamp: timestamp + 120_000 })).toBe(false)
  })

  it('非 6 位或非数字校验码返回 false', () => {
    expect(verifyTotp(SHORT_SECRET, '74227', { timestamp })).toBe(false)
    expect(verifyTotp(SHORT_SECRET, '7422750', { timestamp })).toBe(false)
    expect(verifyTotp(SHORT_SECRET, 'abcdef', { timestamp })).toBe(false)
    expect(verifyTotp(SHORT_SECRET, '', { timestamp })).toBe(false)
  })

  it('支持 8 位校验码', () => {
    expect(
      verifyTotp(RFC_SHA1_SECRET, '94287082', {
        timestamp: 59_000,
        digits: 8,
      }),
    ).toBe(true)
  })

  it('空 secret 抛错', () => {
    expect(() => verifyTotp('', '742275', { timestamp })).toThrow(OtpError)
  })
})

describe('parseOtpauthUri', () => {
  it('解析完整链接', () => {
    const parsed = parseOtpauthUri(
      'otpauth://totp/Corp%3Aalice?secret=JBSWY3DPEHPK3PXP' +
        '&issuer=Corp&algorithm=SHA256&digits=8&period=60',
    )
    expect(parsed).toEqual({
      secret: SHORT_SECRET,
      issuer: 'Corp',
      account: 'alice',
      digits: 8,
      period: 60,
      algorithm: 'SHA256',
    })
  })

  it('缺省 algorithm/digits/period 时使用默认值', () => {
    const parsed = parseOtpauthUri('otpauth://totp/alice?secret=jbswy3dp-ehpk3pxp')
    expect(parsed.secret).toBe(SHORT_SECRET)
    expect(parsed.account).toBe('alice')
    expect(parsed.issuer).toBeUndefined()
    expect(parsed.digits).toBe(6)
    expect(parsed.period).toBe(30)
    expect(parsed.algorithm).toBe('SHA1')
  })

  it('缺少 secret 抛错', () => {
    expect(() => parseOtpauthUri('otpauth://totp/alice?issuer=Corp')).toThrow(/secret/)
  })

  it('拒绝 HOTP 链接', () => {
    expect(() => parseOtpauthUri('otpauth://hotp/alice?secret=JBSWY3DPEHPK3PXP')).toThrow(/TOTP/)
  })

  it('拒绝非法 period', () => {
    expect(() => parseOtpauthUri('otpauth://totp/alice?secret=JBSWY3DPEHPK3PXP&period=0')).toThrow(
      OtpError,
    )
    expect(() =>
      parseOtpauthUri('otpauth://totp/alice?secret=JBSWY3DPEHPK3PXP&period=abc'),
    ).toThrow(OtpError)
  })
})
