import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  approvals,
  createRun,
  openDatabase,
  readSchemaFile,
  runs,
  sessions,
  type DatabaseHandle,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

import { buildApp } from '../src/app'
import {
  cancelInFlightRuns,
  installGracefulShutdown,
  isDraining,
  resetShutdownPhase,
} from '../src/shutdown'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
let dataDirSnapshot: string | undefined

beforeEach(() => {
  dataDirSnapshot = process.env.OPS_AGENT_DATA_DIR
  // shutdown 的 phase 是模块级状态，用例之间必须复位。
  resetShutdownPhase()
})

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  if (dataDirSnapshot === undefined) delete process.env.OPS_AGENT_DATA_DIR
  else process.env.OPS_AGENT_DATA_DIR = dataDirSnapshot
})

function setup(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-shutdown-'))
  dirs.push(dir)
  process.env.OPS_AGENT_DATA_DIR = dir
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

function seedSession(handle: DatabaseHandle): string {
  const id = 'sess_shutdown_test'
  handle.db
    .insert(sessions)
    .values({
      id,
      title: '测试会话',
      permissionMode: 'auto',
      planApproval: false,
      goalMode: false,
      goalMaxRounds: 0,
      shareMemory: false,
      pinned: false,
      unread: false,
      lastRunStatus: 'running',
    })
    .run()
  return id
}

describe('取消在途运行', () => {
  it('把 running 标记为 cancelled，并写明原因', () => {
    const handle = setup()
    const sessionId = seedSession(handle)
    const run = createRun(handle.db, { sessionId, question: '巡检' })

    const result = cancelInFlightRuns(handle.db)
    expect(result.runs).toBeGreaterThanOrEqual(1)

    const row = handle.db.select().from(runs).where(eq(runs.id, run.id)).get()
    expect(row?.status).toBe('cancelled')
    expect(row?.error).toContain('服务停止')
    expect(row?.finishedAt).toBeTruthy()
  })

  it('同步更新会话的 last_run_status，避免侧栏一直转圈', () => {
    const handle = setup()
    const sessionId = seedSession(handle)
    createRun(handle.db, { sessionId, question: '巡检' })

    cancelInFlightRuns(handle.db)

    const session = handle.db.select().from(sessions).where(eq(sessions.id, sessionId)).get()
    expect(session?.lastRunStatus).toBe('cancelled')
  })

  it('没有在途运行时返回 0，不报错', () => {
    const handle = setup()
    const result = cancelInFlightRuns(handle.db)
    expect(result.runs).toBe(0)
    expect(result.approvals).toBe(0)
  })

  it('拒绝在途运行关联的 pending 审批，并返回数量', () => {
    const handle = setup()
    const sessionId = seedSession(handle)
    const run = createRun(handle.db, { sessionId, question: '巡检' })
    handle.db
      .insert(approvals)
      .values({
        id: 'approval-shutdown-1',
        runId: run.id,
        sessionId,
        callId: 'call-shutdown-1',
        toolName: 'run_shell',
        arguments: { command: 'uptime' },
        summary: '查看负载',
        status: 'pending',
        expiresAt: '2099-01-01 00:00:00',
        createdAt: '2026-01-01 00:00:00',
      })
      .run()

    const result = cancelInFlightRuns(handle.db)
    expect(result.approvals).toBe(1)
    const row = handle.db
      .select()
      .from(approvals)
      .where(eq(approvals.id, 'approval-shutdown-1'))
      .get()
    expect(row?.status).toBe('rejected')
    expect(row?.decidedBy).toBe('system:shutdown')
  })

  it('cancelled 与启动时的 interrupted(failed) 语义分开', () => {
    const handle = setup()
    const sessionId = seedSession(handle)
    const run = createRun(handle.db, { sessionId, question: 'x' })
    cancelInFlightRuns(handle.db, '用户主动停止')
    const row = handle.db.select().from(runs).where(eq(runs.id, run.id)).get()
    // 主动停止是 cancelled，不是 failed —— 用户回看时能区分"我停的"和"它崩的"
    expect(row?.status).toBe('cancelled')
    expect(row?.status).not.toBe('failed')
  })
})

describe('优雅关闭流程', () => {
  it('先取消在途运行，再执行清理，最后以 0 退出', async () => {
    const handle = setup()
    const sessionId = seedSession(handle)
    createRun(handle.db, { sessionId, question: '巡检' })

    const order: string[] = []
    const exitCodes: number[] = []
    const shutdown = installGracefulShutdown({
      db: handle.db,
      log: () => {},
      exit: (code) => exitCodes.push(code),
      cleanup: async () => {
        order.push('cleanup')
      },
    })

    await shutdown()

    expect(order).toEqual(['cleanup'])
    expect(exitCodes).toEqual([0])
    // 清理前就已经标记了 cancelled（在 cancelInFlightRuns 里）
    const row = handle.db.select().from(runs).all()[0]
    expect(row?.status).toBe('cancelled')
  })

  it('重复触发只执行一次清理', async () => {
    const handle = setup()
    let cleanupCount = 0
    const shutdown = installGracefulShutdown({
      db: handle.db,
      log: () => {},
      exit: () => {},
      cleanup: async () => {
        cleanupCount += 1
      },
    })

    await Promise.all([shutdown(), shutdown(), shutdown()])
    expect(cleanupCount).toBe(1)
  })

  it('清理抛错时仍以 0 退出，不让容器卡住', async () => {
    const handle = setup()
    const exitCodes: number[] = []
    const shutdown = installGracefulShutdown({
      db: handle.db,
      log: () => {},
      exit: (code) => exitCodes.push(code),
      cleanup: async () => {
        throw new Error('清理失败')
      },
    })

    await shutdown()
    expect(exitCodes).toEqual([0])
  })

  it('关闭过程中 isDraining 为 true', async () => {
    const handle = setup()
    let drainingDuringCleanup = false
    const shutdown = installGracefulShutdown({
      db: handle.db,
      log: () => {},
      exit: () => {},
      cleanup: async () => {
        drainingDuringCleanup = isDraining()
      },
    })
    await shutdown()
    expect(drainingDuringCleanup).toBe(true)
  })
})

describe('健康检查端点', () => {
  it('liveness 恒为 ok', async () => {
    const handle = setup()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 't' })
    const response = await app.inject({ method: 'GET', url: '/api/health' })
    expect(response.statusCode).toBe(200)
    expect(response.json().status).toBe('ok')
    await app.close()
  })

  it('readiness 免认证且数据库可用时为 ready', async () => {
    const handle = setup()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 't' })
    const response = await app.inject({ method: 'GET', url: '/api/ready' })
    expect(response.statusCode).toBe(200)
    expect(response.json().status).toBe('ready')
    await app.close()
  })
})

describe('诊断端点', () => {
  it('未认证时只返回基础检查，不泄露配置与绝对路径', async () => {
    const handle = setup()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 't' })
    const response = await app.inject({ method: 'GET', url: '/api/doctor' })
    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.config).toBeUndefined()
    expect(body.runtime).toBeUndefined()
    // 基础检查仍然有
    expect(body.checks.map((item: { id: string }) => item.id)).toContain('database')
    const dataDir = process.env.OPS_AGENT_DATA_DIR as string
    expect(JSON.stringify(body)).not.toContain(dataDir)
    await app.close()
  })

  it('TLS 检查只在 TRUST_PROXY 开启时采信 X-Forwarded-Proto', async () => {
    const handle = setup()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'doctor-token' })
    const previous = {
      publicUrl: process.env.OPS_AGENT_PUBLIC_URL,
      trustProxy: process.env.OPS_AGENT_TRUST_PROXY,
    }
    process.env.OPS_AGENT_PUBLIC_URL = 'https://youji.example.com'
    try {
      process.env.OPS_AGENT_TRUST_PROXY = '0'
      const untrusted = await app.inject({
        method: 'GET',
        url: '/api/doctor',
        headers: { authorization: 'Bearer doctor-token', 'x-forwarded-proto': 'https' },
      })
      const untrustedTls = untrusted
        .json()
        .checks.find((item: { id: string }) => item.id === 'tls')
      expect(untrustedTls.status).toBe('fail')

      process.env.OPS_AGENT_TRUST_PROXY = '1'
      const trusted = await app.inject({
        method: 'GET',
        url: '/api/doctor',
        headers: { authorization: 'Bearer doctor-token', 'x-forwarded-proto': 'https' },
      })
      const trustedTls = trusted.json().checks.find((item: { id: string }) => item.id === 'tls')
      expect(trustedTls.status).toBe('ok')
    } finally {
      if (previous.publicUrl === undefined) delete process.env.OPS_AGENT_PUBLIC_URL
      else process.env.OPS_AGENT_PUBLIC_URL = previous.publicUrl
      if (previous.trustProxy === undefined) delete process.env.OPS_AGENT_TRUST_PROXY
      else process.env.OPS_AGENT_TRUST_PROXY = previous.trustProxy
    }
    await app.close()
  })

  it('认证后可看到配置摘要与运行信息', async () => {
    const handle = setup()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'doctor-token' })
    const response = await app.inject({
      method: 'GET',
      url: '/api/doctor',
      headers: { authorization: 'Bearer doctor-token' },
    })
    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(Array.isArray(body.config)).toBe(true)
    expect(body.runtime.node).toBeTruthy()
    // 未绑定设备时应给出 warn 与修复提示
    const devices = body.checks.find((item: { id: string }) => item.id === 'devices')
    expect(devices.status).toBe('warn')
    expect(devices.hint).toContain('bootstrap')
    await app.close()
  })
})
