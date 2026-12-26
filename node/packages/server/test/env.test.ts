import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  applyServerEnvGuard,
  describeServerEnv,
  isContainerRuntime,
  isLoopbackHost,
  readServerEnv,
  unknownEnvWarnings,
  validateServerEnv,
} from '../src/env'

const TOUCHED = [
  'OPS_AGENT_CONTAINER',
  'OPS_AGENT_DESKTOP',
  'OPS_AGENT_DISABLE_API_AUTH',
  'OPS_AGENT_HOST',
  'OPS_AGENT_PORT',
  'OPS_AGENT_PUBLIC_URL',
  'OPS_AGENT_TRUST_PROXY',
  'OPS_AGENT_ALLOWED_HOSTS',
  'OPS_AGENT_DATA_DIR',
  'OPS_AGENT_API_TOKEN',
] as const

let snapshot: Record<string, string | undefined> = {}

beforeEach(() => {
  snapshot = {}
  for (const key of TOUCHED) snapshot[key] = process.env[key]
  for (const key of TOUCHED) delete process.env[key]
  // 固定容器探测结果，避免测试机恰好跑在 Docker 里导致断言漂移。
  process.env.OPS_AGENT_CONTAINER = '0'
})

afterEach(() => {
  for (const key of TOUCHED) {
    const value = snapshot[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

function codes(): string[] {
  return validateServerEnv().map((issue) => issue.code)
}

describe('isLoopbackHost', () => {
  it('识别回环地址', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true)
    expect(isLoopbackHost('::1')).toBe(true)
    expect(isLoopbackHost('LOCALHOST')).toBe(true)
    expect(isLoopbackHost('0.0.0.0')).toBe(false)
    expect(isLoopbackHost('192.168.1.10')).toBe(false)
  })
})

describe('容器探测', () => {
  it('显式 0 表示非容器', () => {
    process.env.OPS_AGENT_CONTAINER = '0'
    expect(isContainerRuntime()).toBe(false)
  })

  it('显式 1 表示容器', () => {
    process.env.OPS_AGENT_CONTAINER = '1'
    expect(isContainerRuntime()).toBe(true)
  })
})

describe('默认配置', () => {
  it('默认只监听回环且开启认证', () => {
    const env = readServerEnv()
    expect(env.host).toBe('127.0.0.1')
    expect(env.port).toBe(8787)
    expect(env.disableApiAuth).toBe(false)
    expect(env.mode).toBe('server')
  })

  it('默认配置没有 fatal 也没有阻塞性告警', () => {
    expect(validateServerEnv().filter((issue) => issue.level === 'fatal')).toHaveLength(0)
  })

  it('桌面宿主通过 OPS_AGENT_DESKTOP=1 识别', () => {
    process.env.OPS_AGENT_DESKTOP = '1'
    expect(readServerEnv().mode).toBe('desktop')
  })
})

describe('DISABLE_API_AUTH 守卫', () => {
  it('容器内关闭认证 → fatal', () => {
    process.env.OPS_AGENT_CONTAINER = '1'
    process.env.OPS_AGENT_DISABLE_API_AUTH = '1'
    const fatal = validateServerEnv().filter((issue) => issue.level === 'fatal')
    expect(fatal.map((issue) => issue.code)).toContain('disable-api-auth-in-container')
    expect(fatal[0]?.hint).toBeTruthy()
  })

  it('监听非回环 + 关闭认证 → fatal', () => {
    process.env.OPS_AGENT_HOST = '0.0.0.0'
    process.env.OPS_AGENT_DISABLE_API_AUTH = '1'
    const fatal = validateServerEnv().filter((issue) => issue.level === 'fatal')
    expect(fatal.map((issue) => issue.code)).toContain('disable-api-auth-on-non-loopback')
  })

  it('回环 + 非容器 + server 模式 → 仅告警', () => {
    process.env.OPS_AGENT_DISABLE_API_AUTH = '1'
    const issues = validateServerEnv()
    expect(issues.filter((issue) => issue.level === 'fatal')).toHaveLength(0)
    expect(issues.map((issue) => issue.code)).toContain('disable-api-auth-server-mode')
  })

  it('applyServerEnvGuard 遇到 fatal 时抛出并带上修复提示', () => {
    process.env.OPS_AGENT_CONTAINER = '1'
    process.env.OPS_AGENT_DISABLE_API_AUTH = 'true'
    expect(() => applyServerEnvGuard({ log: () => {} })).toThrow(/启动被拒绝/)
    expect(() => applyServerEnvGuard({ log: () => {} })).toThrow(/OPS_AGENT_DISABLE_API_AUTH/)
  })
})

describe('PUBLIC_URL 校验', () => {
  it('非法 URL → fatal', () => {
    process.env.OPS_AGENT_PUBLIC_URL = 'not a url'
    expect(codes()).toContain('public-url-invalid')
  })

  it('非 http(s) 协议 → fatal', () => {
    process.env.OPS_AGENT_PUBLIC_URL = 'ftp://example.com'
    expect(codes()).toContain('public-url-protocol')
  })

  it('公网明文 HTTP → 告警但不阻断', () => {
    process.env.OPS_AGENT_PUBLIC_URL = 'http://youji.example.com'
    const issues = validateServerEnv()
    expect(issues.filter((issue) => issue.level === 'fatal')).toHaveLength(0)
    expect(issues.map((issue) => issue.code)).toContain('public-url-insecure')
  })

  it('公网 HTTPS 不产生告警', () => {
    process.env.OPS_AGENT_PUBLIC_URL = 'https://youji.example.com'
    expect(codes()).not.toContain('public-url-insecure')
  })

  it('本机 http 地址不视为不安全', () => {
    process.env.OPS_AGENT_PUBLIC_URL = 'http://127.0.0.1:8787'
    expect(codes()).not.toContain('public-url-insecure')
  })
})

describe('端口校验', () => {
  it('越界端口 → fatal', () => {
    process.env.OPS_AGENT_PORT = '70000'
    expect(codes()).toContain('port-invalid')
  })

  it('非数字端口回退默认值', () => {
    process.env.OPS_AGENT_PORT = 'abc'
    expect(readServerEnv().port).toBe(8787)
  })
})

describe('ALLOWED_HOSTS 提示', () => {
  it('监听非回环但未配置允许 Host → 告警', () => {
    process.env.OPS_AGENT_HOST = '0.0.0.0'
    expect(codes()).toContain('allowed-hosts-empty')
  })

  it('配置了允许 Host 后不再告警', () => {
    process.env.OPS_AGENT_HOST = '0.0.0.0'
    process.env.OPS_AGENT_ALLOWED_HOSTS = 'youji.example.com'
    expect(codes()).not.toContain('allowed-hosts-empty')
    expect(readServerEnv().allowedHosts).toEqual(['youji.example.com'])
  })
})

describe('未识别变量', () => {
  it('列出疑似拼写错误的变量，忽略测试前缀', () => {
    process.env.OPS_AGENT_PROT = '8787'
    process.env.OPS_AGENT_TEST_TOKEN = 'x'
    const unknown = unknownEnvWarnings()
    expect(unknown).toContain('OPS_AGENT_PROT')
    expect(unknown).not.toContain('OPS_AGENT_TEST_TOKEN')
  })
})

describe('启动摘要', () => {
  it('包含模式、监听与数据目录，且不泄密', () => {
    process.env.OPS_AGENT_CONTAINER = '1'
    process.env.OPS_AGENT_DATA_DIR = '/data'
    process.env.OPS_AGENT_API_TOKEN = 'super-secret-token-value-123456'
    const text = describeServerEnv().join('\n')
    expect(text).toContain('server（容器）')
    expect(text).toContain('/data')
    expect(text).not.toContain('super-secret-token-value-123456')
  })

  it('关闭认证时明确标注', () => {
    process.env.OPS_AGENT_DISABLE_API_AUTH = '1'
    expect(describeServerEnv().join('\n')).toContain('已关闭')
  })
})
