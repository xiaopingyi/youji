import { createHmac, timingSafeEqual } from 'node:crypto'

export class OtpError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OtpError'
  }
}

export type OtpAlgorithm = 'SHA1' | 'SHA256' | 'SHA512'

export interface TotpOptions {
  /** 毫秒时间戳，默认 Date.now() */
  timestamp?: number
  period?: number
  digits?: number
  algorithm?: OtpAlgorithm
}

export interface VerifyTotpOptions extends TotpOptions {
  /** 允许前后偏差的时间步数，默认 1 */
  window?: number
}

export interface OtpauthUri {
  secret: string
  issuer?: string
  account?: string
  digits: number
  period: number
  algorithm: OtpAlgorithm
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const HMAC_ALGORITHMS: Record<OtpAlgorithm, string> = {
  SHA1: 'sha1',
  SHA256: 'sha256',
  SHA512: 'sha512',
}

const BASE32_INVALID = '动态口令密钥不是有效的 Base32'

function assertAlgorithm(value: string): OtpAlgorithm {
  if (!(value in HMAC_ALGORITHMS)) {
    throw new OtpError('不支持的动态口令算法')
  }
  return value as OtpAlgorithm
}

function assertDigits(digits: number): void {
  if (!Number.isInteger(digits) || (digits !== 6 && digits !== 8)) {
    throw new OtpError('动态口令位数只能是 6 或 8')
  }
}

function assertPeriod(period: number): void {
  if (!Number.isInteger(period) || period <= 0) {
    throw new OtpError('动态口令周期必须是正整数')
  }
}

/** 去掉空白、短横线与尾部填充并转大写；大小写不敏感。 */
export function normalizeSecret(secret: string): string {
  const raw = String(secret ?? '')
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/=+$/, '')
  if (!raw) {
    throw new OtpError('动态口令密钥不能为空')
  }
  return raw
}

/** 解码 Base32 密钥，忽略空格、短横线、大小写与尾部 '='。 */
export function decodeBase32(secret: string): Buffer {
  const normalized = normalizeSecret(secret)
  const remainder = normalized.length % 8
  if (remainder === 1 || remainder === 3 || remainder === 6) {
    throw new OtpError(BASE32_INVALID)
  }
  const out: number[] = []
  let buffer = 0
  let bits = 0
  for (const char of normalized) {
    const value = BASE32_ALPHABET.indexOf(char)
    if (value === -1) {
      throw new OtpError(`${BASE32_INVALID}：${char}`)
    }
    buffer = (buffer << 5) | value
    bits += 5
    if (bits >= 8) {
      bits -= 8
      out.push((buffer >> bits) & 0xff)
      buffer &= (1 << bits) - 1
    }
  }
  if (bits > 0 && (buffer & ((1 << bits) - 1)) !== 0) {
    throw new OtpError(BASE32_INVALID)
  }
  if (out.length === 0) {
    throw new OtpError(BASE32_INVALID)
  }
  return Buffer.from(out)
}

function generateHmac(
  secret: string,
  counter: number | bigint,
  digits: number,
  algorithm: OtpAlgorithm,
): string {
  assertDigits(digits)
  const key = decodeBase32(secret)
  const value = typeof counter === 'bigint' ? counter : BigInt(Math.trunc(counter))
  if (value < 0n) {
    throw new OtpError('动态口令计数器必须为非负整数')
  }
  const message = Buffer.alloc(8)
  message.writeBigUInt64BE(value)
  const digest = createHmac(HMAC_ALGORITHMS[algorithm], key).update(message).digest()
  const offset = digest[digest.length - 1]! & 0x0f
  const binary = digest.readUInt32BE(offset) & 0x7fffffff
  return String(binary % 10 ** digits).padStart(digits, '0')
}

/** RFC 4226 HMAC-SHA1 HOTP，左侧补零。 */
export function hotp(secret: string, counter: number | bigint, digits = 6): string {
  return generateHmac(secret, counter, digits, 'SHA1')
}

/** RFC 6238 TOTP，默认 30 秒周期 / 6 位。 */
export function totp(secret: string, options: TotpOptions = {}): string {
  const { timestamp = Date.now(), period = 30, digits = 6, algorithm = 'SHA1' } = options
  assertPeriod(period)
  assertDigits(digits)
  assertAlgorithm(algorithm)
  const seconds = Math.floor(timestamp / 1000)
  return generateHmac(secret, BigInt(Math.floor(seconds / period)), digits, algorithm)
}

/** 校验 TOTP，默认允许前后各一个时间步（±1）。 */
export function verifyTotp(secret: string, code: string, options: VerifyTotpOptions = {}): boolean {
  const {
    window = 1,
    timestamp = Date.now(),
    period = 30,
    digits = 6,
    algorithm = 'SHA1',
  } = options
  if (typeof code !== 'string') {
    return false
  }
  const trimmed = code.trim()
  if (!/^\d+$/.test(trimmed) || trimmed.length !== digits) {
    return false
  }
  assertPeriod(period)
  assertAlgorithm(algorithm)
  if (!Number.isInteger(window) || window < 0) {
    throw new OtpError('动态口令校验窗口必须为非负整数')
  }
  const seconds = Math.floor(timestamp / 1000)
  const counter = BigInt(Math.floor(seconds / period))
  const expected = Buffer.from(trimmed)
  for (let offset = -window; offset <= window; offset += 1) {
    const candidate = counter + BigInt(offset)
    if (candidate < 0n) {
      continue
    }
    const value = generateHmac(secret, candidate, digits, algorithm)
    if (timingSafeEqual(Buffer.from(value), expected)) {
      return true
    }
  }
  return false
}

function decodeComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new OtpError('otpauth 链接格式无效')
  }
}

/** 解析 otpauth://totp/ 链接。 */
export function parseOtpauthUri(uri: string): OtpauthUri {
  const raw = String(uri ?? '').trim()
  if (!raw) {
    throw new OtpError('otpauth 链接格式无效')
  }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new OtpError('otpauth 链接格式无效')
  }
  if (parsed.protocol.toLowerCase() !== 'otpauth:') {
    throw new OtpError('只支持 otpauth://totp/ 链接')
  }
  if (parsed.host.toLowerCase() !== 'totp') {
    throw new OtpError('当前只支持 TOTP，不支持 HOTP')
  }
  const secret = (parsed.searchParams.get('secret') ?? '').trim()
  if (!secret) {
    throw new OtpError('otpauth 链接缺少 secret')
  }
  const label = decodeComponent(parsed.pathname.replace(/^\//, '')).trim()
  let labelIssuer = ''
  let account = label
  const separator = label.indexOf(':')
  if (separator !== -1) {
    labelIssuer = label.slice(0, separator).trim()
    account = label.slice(separator + 1).trim()
  }
  const issuer = (parsed.searchParams.get('issuer') ?? labelIssuer).trim()
  const algorithmParam = (parsed.searchParams.get('algorithm') ?? 'SHA1').trim().toUpperCase()
  const algorithm = assertAlgorithm(algorithmParam)
  const digitsParam = (parsed.searchParams.get('digits') ?? '6').trim()
  const periodParam = (parsed.searchParams.get('period') ?? '30').trim()
  if (!/^\d+$/.test(digitsParam) || !/^\d+$/.test(periodParam)) {
    throw new OtpError('otpauth 链接中的 digits 或 period 无效')
  }
  const digits = Number.parseInt(digitsParam, 10)
  const period = Number.parseInt(periodParam, 10)
  assertDigits(digits)
  assertPeriod(period)
  const normalizedSecret = normalizeSecret(secret)
  decodeBase32(normalizedSecret)
  return {
    secret: normalizedSecret,
    issuer: issuer || undefined,
    account: account || undefined,
    digits,
    period,
    algorithm,
  }
}
