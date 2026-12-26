import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  devices,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { buildApp } from '../src/app'
import { evaluateReadiness, currentExposure } from '../src/security-readiness'
import type { ServerEnv } from '../src/env'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
let dataDirSnapshot: string | undefined

beforeEach(() => {
  dataDirSnapshot = process.env.OPS_AGENT_DATA_DIR
})

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  if (dataDirSnapshot === undefined) delete process.env.OPS_AGENT_DATA_DIR
  else process.env.OPS_AGENT_DATA_DIR = dataDirSnapshot
})

function setup(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'youji-readiness-'))
  dirs.push(dir)
  process.env.OPS_AGENT_DATA_DIR = dir
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

function seedDevice(
  handle: DatabaseHandle,
  options: { id?: string; role?: 'admin' | 'operator' | 'viewer'; status?: string } = {},
): void {
  const id = options.id ?? 'dev_test'
  handle.db
    .insert(devices)
    .values({
      id,
      name: '测试设备',
      tokenHash: `hash_${id}`,
      role: options.role ?? 'admin',
      status: options.status ?? 'active',
      requestsSeen: 1,
      createdAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    })
    .run()
}

/** 一个"已配好公网"的环境基线。 */
function publicEnv(overrides: Partial<ServerEnv> = {}): ServerEnv {
  return {
    mode: 'server',
    container: false,
    host: '0.0.0.0',
    port: 8787,
    dataDir: process.env.OPS_AGENT_DATA_DIR ?? '/data',
    publicUrl: 'https://youji.example.com',
    trustProxy: true,
    disableApiAuth: false,
    allowedHosts: ['youji.example.com'],
    ...overrides,
  }
}

describe('暴露程度判定', () => {
  it('回环监听 = local', () => {
    expect(currentExposure(publicEnv({ host: '127.0.0.1', publicUrl: null }))).toBe('local')
  })

  it('非回环无公网地址 = lan', () => {
    expect(currentExposure(publicEnv({ publicUrl: null }))).toBe('lan')
  })

  it('非回环有公网地址 = public', () => {
    expect(currentExposure(publicEnv())).toBe('public')
  })
})

describe('安全闸门', () => {
  it('全部条件满足时允许开公网', () => {
    const handle = setup()
    seedDevice(handle, { role: 'admin' })
    const report = evaluateReadiness({
      db: handle.db,
      env: publicEnv(),
      requestScheme: 'https',
    })
    expect(report.ready).toBe(true)
    expect(report.blockers).toHaveLength(0)
  })

  it('未绑定设备 → 阻断', () => {
    const handle = setup()
    const report = evaluateReadiness({ db: handle.db, env: publicEnv(), requestScheme: 'https' })
    expect(report.ready).toBe(false)
    expect(report.blockers.map((item) => item.id)).toContain('devices-bound')
  })

  it('没有管理员设备 → 阻断', () => {
    const handle = setup()
    seedDevice(handle, { role: 'viewer' })
    const report = evaluateReadiness({ db: handle.db, env: publicEnv(), requestScheme: 'https' })
    expect(report.ready).toBe(false)
    expect(report.blockers.map((item) => item.id)).toContain('admin-present')
  })

  it('明文请求 → 阻断，并说明凭据会裸传', () => {
    const handle = setup()
    seedDevice(handle, { role: 'admin' })
    const report = evaluateReadiness({ db: handle.db, env: publicEnv(), requestScheme: 'http' })
    expect(report.ready).toBe(false)
    const https = report.blockers.find((item) => item.id === 'https')
    expect(https?.detail).toContain('明文')
    expect(https?.fix).toContain('TLS')
  })

  it('声明 https 但未信任转发头 → 阻断（否则 Secure cookie 失效）', () => {
    const handle = setup()
    seedDevice(handle, { role: 'admin' })
    const report = evaluateReadiness({
      db: handle.db,
      env: publicEnv({ trustProxy: false }),
      requestScheme: undefined,
    })
    expect(report.ready).toBe(false)
    const proxy = report.blockers.find((item) => item.id === 'proxy-consistency')
    expect(proxy?.detail).toContain('TRUST_PROXY')
  })

  it('未配置 Host 白名单 → 阻断（DNS Rebinding 风险）', () => {
    const handle = setup()
    seedDevice(handle, { role: 'admin' })
    const report = evaluateReadiness({
      db: handle.db,
      env: publicEnv({ allowedHosts: [] }),
      requestScheme: 'https',
    })
    expect(report.ready).toBe(false)
    expect(report.blockers.map((item) => item.id)).toContain('allowed-hosts')
  })

  it('数据目录不存在 → 阻断', () => {
    const handle = setup()
    seedDevice(handle, { role: 'admin' })
    // dataDir() 读的是 OPS_AGENT_DATA_DIR 环境变量，所以直接改它来构造场景。
    process.env.OPS_AGENT_DATA_DIR = '/nonexistent/path/for/test'
    const report = evaluateReadiness({ db: handle.db, env: publicEnv(), requestScheme: 'https' })
    expect(report.ready).toBe(false)
    expect(report.blockers.map((item) => item.id)).toContain('data-persisted')
  })

  it('所有设备都是管理员 → 只警告不阻断', () => {
    const handle = setup()
    seedDevice(handle, { role: 'admin' })
    const report = evaluateReadiness({ db: handle.db, env: publicEnv(), requestScheme: 'https' })
    const least = report.checks.find((item) => item.id === 'least-privilege')
    expect(least?.required).toBe(false)
    expect(least?.status).toBe('warn')
    // 不阻断
    expect(report.ready).toBe(true)
  })

  it('存在非管理员设备时最小权限检查通过', () => {
    const handle = setup()
    seedDevice(handle, { id: 'dev_admin', role: 'admin' })
    seedDevice(handle, { id: 'dev_phone', role: 'viewer' })
    const report = evaluateReadiness({ db: handle.db, env: publicEnv(), requestScheme: 'https' })
    const least = report.checks.find((item) => item.id === 'least-privilege')
    expect(least?.status).toBe('pass')
  })

  it('每个阻断项都给出可操作的修复建议', () => {
    const handle = setup()
    const report = evaluateReadiness({
      db: handle.db,
      env: publicEnv({ allowedHosts: [], trustProxy: false }),
      requestScheme: 'http',
    })
    expect(report.blockers.length).toBeGreaterThan(0)
    for (const blocker of report.blockers) {
      expect(blocker.fix, `${blocker.id} 缺少修复建议`).toBeTruthy()
    }
  })
})

describe('远程访问接口', () => {
  it('未认证时 401', async () => {
    const handle = setup()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 't' })
    const response = await app.inject({ method: 'GET', url: '/api/remote-access' })
    expect(response.statusCode).toBe(401)
    await app.close()
  })

  it('认证后返回暴露程度与检查结果', async () => {
    const handle = setup()
    seedDevice(handle, { role: 'admin' })
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'access-token' })
    const response = await app.inject({
      method: 'GET',
      url: '/api/remote-access',
      headers: { authorization: 'Bearer access-token' },
    })
    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.exposure).toBeTruthy()
    expect(Array.isArray(body.checks)).toBe(true)
    expect(body.config).toBeTruthy()
    expect(typeof body.ready).toBe('boolean')
    await app.close()
  })

  it('预检 local 永远允许', async () => {
    const handle = setup()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'access-token' })
    const response = await app.inject({
      method: 'POST',
      url: '/api/remote-access/check',
      payload: { target: 'local' },
      headers: { authorization: 'Bearer access-token' },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json().allowed).toBe(true)
    await app.close()
  })

  it('预检 public 未满足条件时不允许，并返回阻塞项', async () => {
    const handle = setup()
    // 无设备、无 HTTPS 配置
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'access-token' })
    const response = await app.inject({
      method: 'POST',
      url: '/api/remote-access/check',
      payload: { target: 'public' },
      headers: { authorization: 'Bearer access-token' },
    })
    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.allowed).toBe(false)
    expect(body.blockers.length).toBeGreaterThan(0)
    await app.close()
  })

  it('非法 target 返回 400', async () => {
    const handle = setup()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'access-token' })
    const response = await app.inject({
      method: 'POST',
      url: '/api/remote-access/check',
      payload: { target: 'internet' },
      headers: { authorization: 'Bearer access-token' },
    })
    expect(response.statusCode).toBe(400)
    await app.close()
  })
})
