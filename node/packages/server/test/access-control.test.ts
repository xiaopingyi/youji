import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createRun,
  devices,
  openDatabase,
  readSchemaFile,
  sessionLeases,
  sessions,
  type DatabaseHandle,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

import { buildApp } from '../src/app'
import {
  LEASE_IDLE_MS,
  LEASE_TTL_MS,
  acquireLease,
  canWrite,
  checkWrite,
  pruneExpiredLeases,
  readLease,
  renewLease,
  releaseLease,
  takeOverLease,
} from '../src/access-control'
import type { DeviceContext } from '../src/device-auth'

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
  const dir = mkdtempSync(join(tmpdir(), 'youji-access-'))
  dirs.push(dir)
  process.env.OPS_AGENT_DATA_DIR = dir
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

function device(id: string, role: 'admin' | 'operator' | 'viewer'): DeviceContext {
  return { deviceId: id, name: id, role, viaDevice: true }
}

function seedDeviceRow(handle: DatabaseHandle, id: string, role: string): void {
  handle.db
    .insert(devices)
    .values({
      id,
      name: id,
      tokenHash: `hash_${id}`,
      role,
      status: 'active',
      requestsSeen: 1,
      createdAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    })
    .run()
}

function seedSession(handle: DatabaseHandle, id = 'sess_1'): string {
  handle.db
    .insert(sessions)
    .values({
      id,
      title: '测试',
      permissionMode: 'auto',
      planApproval: false,
      goalMode: false,
      goalMaxRounds: 0,
      shareMemory: false,
      pinned: false,
      unread: false,
    })
    .run()
  return id
}

describe('角色权限', () => {
  it('viewer 不能写', () => {
    expect(canWrite(device('d1', 'viewer'))).toBe(false)
  })

  it('operator 可以写', () => {
    expect(canWrite(device('d1', 'operator'))).toBe(true)
  })

  it('admin 可以写', () => {
    expect(canWrite(device('d1', 'admin'))).toBe(true)
  })

  it('没有设备身份 = 认证关闭模式，按全权处理', () => {
    // 该模式由 env 守卫限制为"仅本机回环"；此时若判为只读，本机调试会完全不可用。
    expect(canWrite(undefined)).toBe(true)
  })

  it('API token 程序化访问视为 admin', () => {
    const apiTokenDevice: DeviceContext = {
      deviceId: 'api-token',
      name: 'API',
      role: 'admin',
      viaDevice: false,
    }
    expect(canWrite(apiTokenDevice)).toBe(true)
  })

  it('要求 admin 时 operator 不够', () => {
    expect(canWrite(device('d1', 'operator'), 'admin')).toBe(false)
    expect(canWrite(device('d1', 'admin'), 'admin')).toBe(true)
  })
})

describe('会话写入租约', () => {
  it('首个设备获取成功', () => {
    const handle = setup()
    const result = acquireLease(handle.db, 's1', device('dev_a', 'admin'))
    expect(result.acquired).toBe(true)
    expect(readLease(handle.db, 's1')?.deviceId).toBe('dev_a')
  })

  it('第二台设备获取失败，并被告知持有者', () => {
    const handle = setup()
    acquireLease(handle.db, 's1', device('dev_a', 'admin'))
    const result = acquireLease(handle.db, 's1', device('dev_b', 'admin'))
    expect(result.acquired).toBe(false)
    expect(result.holder?.deviceId).toBe('dev_a')
  })

  it('同一设备重复获取是续期，不报错', () => {
    const handle = setup()
    acquireLease(handle.db, 's1', device('dev_a', 'admin'))
    const again = acquireLease(handle.db, 's1', device('dev_a', 'admin'))
    expect(again.acquired).toBe(true)
  })

  it('显式接管可以换人，并返回前一个持有者', () => {
    const handle = setup()
    acquireLease(handle.db, 's1', device('dev_a', 'admin'))
    const result = takeOverLease(handle.db, 's1', device('dev_b', 'admin'))
    expect(result.previous?.deviceId).toBe('dev_a')
    expect(readLease(handle.db, 's1')?.deviceId).toBe('dev_b')
  })

  it('释放后其他设备可以获取', () => {
    const handle = setup()
    acquireLease(handle.db, 's1', device('dev_a', 'admin'))
    expect(releaseLease(handle.db, 's1', 'dev_a')).toBe(true)
    const result = acquireLease(handle.db, 's1', device('dev_b', 'admin'))
    expect(result.acquired).toBe(true)
  })

  it('非持有者释放无效', () => {
    const handle = setup()
    acquireLease(handle.db, 's1', device('dev_a', 'admin'))
    expect(releaseLease(handle.db, 's1', 'dev_b')).toBe(false)
    expect(readLease(handle.db, 's1')?.deviceId).toBe('dev_a')
  })

  it('过期租约会被清理，不再阻塞他人', () => {
    const handle = setup()
    acquireLease(handle.db, 's1', device('dev_a', 'admin'))
    // 手工把过期时间改到过去
    handle.db
      .update(sessionLeases)
      .set({ expiresAt: new Date(Date.now() - 1000).toISOString() })
      .where(eq(sessionLeases.sessionId, 's1'))
      .run()

    const pruned = pruneExpiredLeases(handle.db)
    expect(pruned).toBe(1)
    expect(readLease(handle.db, 's1')).toBeNull()
    expect(acquireLease(handle.db, 's1', device('dev_b', 'admin')).acquired).toBe(true)
  })

  it('持有者心跳会续租，非持有设备不能续租', () => {
    const handle = setup()
    const owner = device('dev_a', 'admin')
    const other = device('dev_b', 'admin')
    acquireLease(handle.db, 's1', owner)
    handle.db
      .update(sessionLeases)
      .set({ expiresAt: new Date(Date.now() + 1000).toISOString() })
      .where(eq(sessionLeases.sessionId, 's1'))
      .run()
    const before = readLease(handle.db, 's1')?.expiresAt
    expect(renewLease(handle.db, 's1', other)).toBe(false)
    expect(renewLease(handle.db, 's1', owner)).toBe(true)
    expect(readLease(handle.db, 's1')?.expiresAt).not.toBe(before)
  })

  it('过空闲阈值后释放租约', () => {
    const handle = setup()
    acquireLease(handle.db, 's1', device('dev_a', 'admin'))
    handle.db
      .update(sessionLeases)
      .set({ lastUsedAt: new Date(Date.now() - LEASE_IDLE_MS - 1000).toISOString() })
      .where(eq(sessionLeases.sessionId, 's1'))
      .run()
    expect(pruneExpiredLeases(handle.db)).toBe(1)
    expect(readLease(handle.db, 's1')).toBeNull()
  })

  it('租约时长为 10 分钟', () => {
    expect(LEASE_TTL_MS).toBe(10 * 60 * 1000)
    expect(LEASE_IDLE_MS).toBe(2 * 60 * 1000)
  })
})

describe('写操作统一检查', () => {
  it('viewer 被角色拦住，不进租约逻辑', () => {
    const handle = setup()
    const result = checkWrite(handle.db, device('v', 'viewer'), 's1')
    expect(result.allowed).toBe(false)
    expect(result.reason).toBe('role')
    expect(result.detail).toContain('只读')
    // 不应因为 viewer 的失败请求占用租约
    expect(readLease(handle.db, 's1')).toBeNull()
  })

  it('认证关闭模式（无设备身份）不参与租约竞争，避免本机调试被锁死', () => {
    const handle = setup()
    // 先让一台真实设备占住会话
    checkWrite(handle.db, device('a', 'operator'), 's1')
    // 认证关闭时 device 为 undefined：应直接放行，而不是 500 或被占用拦住
    const result = checkWrite(handle.db, undefined, 's1')
    expect(result.allowed).toBe(true)
  })

  it('operator 无会话限制时直接允许', () => {
    const handle = setup()
    const result = checkWrite(handle.db, device('o', 'operator'), null)
    expect(result.allowed).toBe(true)
  })

  it('会话被他人占用时返回 lease 原因与详情', () => {
    const handle = setup()
    checkWrite(handle.db, device('a', 'operator'), 's1')
    const result = checkWrite(handle.db, device('b', 'operator'), 's1')
    expect(result.allowed).toBe(false)
    expect(result.reason).toBe('lease')
    expect(result.detail).toContain('a')
  })
})

describe('租约接口', () => {
  it('查询返回 holder 与 canWrite', async () => {
    const handle = setup()
    seedDeviceRow(handle, 'dev_api', 'admin')
    seedSession(handle, 'sess_api')
    acquireLease(handle.db, 'sess_api', device('dev_other', 'admin'))

    const app = buildApp({ db: handle.db, logger: false, apiToken: 'lease-token' })
    const response = await app.inject({
      method: 'GET',
      url: '/api/sessions/sess_api/lease',
      headers: { authorization: 'Bearer lease-token' },
    })
    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.holder.deviceId).toBe('dev_other')
    // API token 身份是 api-token，不是 dev_other
    expect(body.mine).toBe(false)
    expect(body.canWrite).toBe(true)
    await app.close()
  })

  it('接管后 holder 变为自己', async () => {
    const handle = setup()
    seedSession(handle, 'sess_t')
    acquireLease(handle.db, 'sess_t', device('dev_other', 'admin'))

    const app = buildApp({ db: handle.db, logger: false, apiToken: 'lease-token' })
    const response = await app.inject({
      method: 'POST',
      url: '/api/sessions/sess_t/lease/takeover',
      headers: { authorization: 'Bearer lease-token' },
    })
    expect(response.statusCode).toBe(200)
    expect(response.json().previous.deviceId).toBe('dev_other')
    expect(response.json().holder.deviceId).toBe('api-token')
    await app.close()
  })
})

describe('写操作被路由拦截', () => {
  it('viewer 设备无法创建运行（403）', async () => {
    const handle = setup()
    const sessionId = seedSession(handle, 'sess_run')
    // 造一台 viewer 设备并取到其凭证：直接插入已知 hash 的设备
    const token = 'viewer-token-value'
    const { createHash } = await import('node:crypto')
    handle.db
      .insert(devices)
      .values({
        id: 'dev_viewer',
        name: '手机',
        tokenHash: createHash('sha256').update(token).digest('hex'),
        role: 'viewer',
        status: 'active',
        requestsSeen: 1,
        createdAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
      })
      .run()

    const app = buildApp({ db: handle.db, logger: false, apiToken: 'admin-token' })
    const response = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/runs`,
      payload: { question: '巡检磁盘' },
      headers: { authorization: `Bearer ${token}` },
    })
    expect(response.statusCode).toBe(403)
    expect(response.json().detail).toContain('只读')
    await app.close()
  })

  it('两台 operator 设备同时写同一会话，第二个被 409 拦住', async () => {
    const handle = setup()
    const sessionId = seedSession(handle, 'sess_conflict')
    const { createHash } = await import('node:crypto')
    for (const id of ['dev_a', 'dev_b']) {
      handle.db
        .insert(devices)
        .values({
          id,
          name: id,
          tokenHash: createHash('sha256').update(`${id}-token`).digest('hex'),
          role: 'operator',
          status: 'active',
          requestsSeen: 1,
          createdAt: new Date().toISOString(),
          lastSeenAt: new Date().toISOString(),
        })
        .run()
    }

    const app = buildApp({ db: handle.db, logger: false, apiToken: 'admin-token' })
    const first = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/runs`,
      payload: { question: '第一台设备发起' },
      headers: { authorization: 'Bearer dev_a-token' },
    })
    expect(first.statusCode).toBe(201)

    const second = await app.inject({
      method: 'POST',
      url: `/api/sessions/${sessionId}/runs`,
      payload: { question: '第二台设备发起' },
      headers: { authorization: 'Bearer dev_b-token' },
    })
    expect(second.statusCode).toBe(409)
    expect(second.json().detail).toContain('dev_a')
    await app.close()
  })
})
