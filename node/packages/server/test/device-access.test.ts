import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  deviceRequests,
  devices,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

import { buildApp } from '../src/app'
import { DEVICE_COOKIE } from '../src/device-constants'
import {
  MAX_PENDING_REQUESTS,
  countPendingRequests,
  createAccessRequest,
  listRequests,
  loadOrCreateBootstrapToken,
} from '../src/device-auth'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
let dataDirSnapshot: string | undefined
let trustProxySnapshot: string | undefined

beforeEach(() => {
  dataDirSnapshot = process.env.OPS_AGENT_DATA_DIR
  trustProxySnapshot = process.env.OPS_AGENT_TRUST_PROXY
  delete process.env.OPS_AGENT_TRUST_PROXY
})

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  if (dataDirSnapshot === undefined) delete process.env.OPS_AGENT_DATA_DIR
  else process.env.OPS_AGENT_DATA_DIR = dataDirSnapshot
  if (trustProxySnapshot === undefined) delete process.env.OPS_AGENT_TRUST_PROXY
  else process.env.OPS_AGENT_TRUST_PROXY = trustProxySnapshot
})

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-device-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

/** 每个用例独立的 data 目录，bootstrap token 不会互相污染。 */
function useTempDataDir(): void {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-data-'))
  dirs.push(dir)
  process.env.OPS_AGENT_DATA_DIR = dir
}

function setCookies(headers: Record<string, unknown>): string[] {
  const raw = headers['set-cookie']
  if (!raw) return []
  return Array.isArray(raw) ? (raw as string[]) : [String(raw)]
}

function deviceCookie(headers: Record<string, unknown>): string | null {
  const found = setCookies(headers).find((item) => item.startsWith(`${DEVICE_COOKIE}=`))
  if (!found) return null
  return found.split(';')[0] ?? null
}

describe('设备信任模型', () => {
  it('零设备时 status 报告未绑定', async () => {
    useTempDataDir()
    const handle = createDatabase()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'api-token-for-test' })

    const response = await app.inject({ method: 'GET', url: '/api/device-access/status' })
    expect(response.statusCode).toBe(200)
    expect(response.json().bootstrapped).toBe(false)
    expect(response.json().deviceCount).toBe(0)
    await app.close()
  })

  it('未绑定设备时受保护接口返回 401 并标明未初始化', async () => {
    useTempDataDir()
    const handle = createDatabase()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'api-token-for-test' })

    const response = await app.inject({ method: 'GET', url: '/api/sessions' })
    expect(response.statusCode).toBe(401)
    expect(response.json().bootstrapped).toBe(false)
    await app.close()
  })

  it('bootstrap token 无效时拒绝绑定', async () => {
    useTempDataDir()
    const handle = createDatabase()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'api-token-for-test' })

    const response = await app.inject({
      method: 'POST',
      url: '/api/device-access/bootstrap',
      payload: { token: 'wrong-token' },
    })
    expect(response.statusCode).toBe(401)
    await app.close()
  })

  it('用 bootstrap token 绑定第一台设备，拿到 admin 与 HttpOnly cookie', async () => {
    useTempDataDir()
    const handle = createDatabase()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'api-token-for-test' })
    const bootstrap = loadOrCreateBootstrapToken()

    const response = await app.inject({
      method: 'POST',
      url: '/api/device-access/bootstrap',
      payload: { token: bootstrap, name: '我的 Mac' },
    })
    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.device.role).toBe('admin')
    expect(body.device.name).toBe('我的 Mac')
    expect(body.token).toBeTruthy()

    const cookie = setCookies(response.headers).find((item) =>
      item.startsWith(`${DEVICE_COOKIE}=`),
    )
    expect(cookie).toBeTruthy()
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('SameSite=Lax')

    // 用该 cookie 可以访问受保护接口
    const authed = await app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: deviceCookie(response.headers)! },
    })
    expect(authed.statusCode).toBe(200)

    // 桌面端把 bootstrap 返回的 token 存进钥匙串，之后用 Bearer 也能认证
    const bearer = await app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { authorization: `Bearer ${body.token}` },
    })
    expect(bearer.statusCode).toBe(200)
    await app.close()
  })

  it('已绑定后再次 bootstrap 返回 409，bootstrap token 已作废', async () => {
    useTempDataDir()
    const handle = createDatabase()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'api-token-for-test' })
    const bootstrap = loadOrCreateBootstrapToken()

    await app.inject({
      method: 'POST',
      url: '/api/device-access/bootstrap',
      payload: { token: bootstrap },
    })
    const again = await app.inject({
      method: 'POST',
      url: '/api/device-access/bootstrap',
      payload: { token: bootstrap },
    })
    expect(again.statusCode).toBe(409)
    await app.close()
  })

  it('第二台设备走申请 → 批准 → claim 流程，默认 viewer 角色', async () => {
    useTempDataDir()
    const handle = createDatabase()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'api-token-for-test' })
    const bootstrap = loadOrCreateBootstrapToken()

    // 主设备
    const first = await app.inject({
      method: 'POST',
      url: '/api/device-access/bootstrap',
      payload: { token: bootstrap, name: 'Mac' },
    })
    const adminCookie = deviceCookie(first.headers)!

    // 新设备申请
    const requested = await app.inject({
      method: 'POST',
      url: '/api/device-access/request',
      payload: { name: '我的 iPhone' },
      headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' },
    })
    expect(requested.statusCode).toBe(200)
    const { request, token } = requested.json()
    expect(request.platform).toBe('ios')
    expect(request.code).toMatch(/^[A-Z0-9]{3}-[A-Z0-9]{3}$/)

    // 批准前 claim 仍是 pending
    const pendingClaim = await app.inject({
      method: 'POST',
      url: '/api/device-access/claim',
      payload: { request_id: request.id, token },
    })
    expect(pendingClaim.json().status).toBe('pending')

    // 主设备批准为 viewer
    const approved = await app.inject({
      method: 'POST',
      url: `/api/devices/requests/${request.id}/approve`,
      payload: { role: 'viewer' },
      headers: { cookie: adminCookie },
    })
    expect(approved.statusCode).toBe(200)
    expect(approved.json().device.role).toBe('viewer')

    // 新设备 claim 成功并拿到自己的 cookie
    const claimed = await app.inject({
      method: 'POST',
      url: '/api/device-access/claim',
      payload: { request_id: request.id, token },
    })
    expect(claimed.json().status).toBe('approved')
    const deviceCookieValue = deviceCookie(claimed.headers)
    expect(deviceCookieValue).toBeTruthy()

    // viewer 可读列表
    const readable = await app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: deviceCookieValue! },
    })
    expect(readable.statusCode).toBe(200)

    // viewer 不能管理设备
    const forbidden = await app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { cookie: deviceCookieValue! },
    })
    expect(forbidden.statusCode).toBe(403)
    await app.close()
  })

  it('撤销设备后其凭证立即失效', async () => {
    useTempDataDir()
    const handle = createDatabase()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'api-token-for-test' })
    const bootstrap = loadOrCreateBootstrapToken()

    const first = await app.inject({
      method: 'POST',
      url: '/api/device-access/bootstrap',
      payload: { token: bootstrap, name: 'Mac' },
    })
    const adminCookie = deviceCookie(first.headers)!

    const requested = await app.inject({
      method: 'POST',
      url: '/api/device-access/request',
      payload: { name: 'iPhone' },
    })
    const { request, token } = requested.json()
    await app.inject({
      method: 'POST',
      url: `/api/devices/requests/${request.id}/approve`,
      payload: { role: 'viewer' },
      headers: { cookie: adminCookie },
    })
    const claimed = await app.inject({
      method: 'POST',
      url: '/api/device-access/claim',
      payload: { request_id: request.id, token },
    })
    const phoneCookie = deviceCookie(claimed.headers)!
    const phoneId = claimed.json().device.deviceId

    // 撤销
    const revoked = await app.inject({
      method: 'DELETE',
      url: `/api/devices/${phoneId}`,
      headers: { cookie: adminCookie },
    })
    expect(revoked.statusCode).toBe(200)

    // 原凭证失效
    const afterRevoke = await app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: phoneCookie },
    })
    expect(afterRevoke.statusCode).toBe(401)
    await app.close()
  })

  it('不能撤销当前正在使用的设备', async () => {
    useTempDataDir()
    const handle = createDatabase()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'api-token-for-test' })
    const bootstrap = loadOrCreateBootstrapToken()
    const first = await app.inject({
      method: 'POST',
      url: '/api/device-access/bootstrap',
      payload: { token: bootstrap },
    })
    const adminCookie = deviceCookie(first.headers)!
    const selfId = first.json().device.id

    const response = await app.inject({
      method: 'DELETE',
      url: `/api/devices/${selfId}`,
      headers: { cookie: adminCookie },
    })
    expect(response.statusCode).toBe(400)
    await app.close()
  })

  it('API token 仍可作为程序化访问凭据（向后兼容）', async () => {
    useTempDataDir()
    const handle = createDatabase()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'legacy-api-token' })

    const response = await app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { authorization: 'Bearer legacy-api-token' },
    })
    expect(response.statusCode).toBe(200)
    await app.close()
  })

  it('错误 token 无法通过认证', async () => {
    useTempDataDir()
    const handle = createDatabase()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'legacy-api-token' })

    const response = await app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { authorization: 'Bearer not-the-token' },
    })
    expect(response.statusCode).toBe(401)
    await app.close()
  })

  it('零设备时申请接入返回 409，避免死锁', async () => {
    useTempDataDir()
    const handle = createDatabase()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'api-token-for-test' })

    const response = await app.inject({
      method: 'POST',
      url: '/api/device-access/request',
      payload: { name: 'X' },
    })
    expect(response.statusCode).toBe(409)
    await app.close()
  })

  it('被拒绝的接入请求 claim 返回 denied，而不是一直 pending', async () => {
    useTempDataDir()
    const handle = createDatabase()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'api-token-for-test' })
    const bootstrap = loadOrCreateBootstrapToken()

    const first = await app.inject({
      method: 'POST',
      url: '/api/device-access/bootstrap',
      payload: { token: bootstrap, name: 'Mac' },
    })
    const adminCookie = deviceCookie(first.headers)!

    const requested = await app.inject({
      method: 'POST',
      url: '/api/device-access/request',
      payload: { name: '陌生设备' },
    })
    const { request, token } = requested.json()

    const denied = await app.inject({
      method: 'POST',
      url: `/api/devices/requests/${request.id}/deny`,
      headers: { cookie: adminCookie },
    })
    expect(denied.statusCode).toBe(200)

    const claimed = await app.inject({
      method: 'POST',
      url: '/api/device-access/claim',
      payload: { request_id: request.id, token },
    })
    expect(claimed.statusCode).toBe(200)
    expect(claimed.json().status).toBe('denied')
    expect(deviceCookie(claimed.headers)).toBeNull()
    await app.close()
  })

  it('待确认列表仅管理员可见', async () => {
    useTempDataDir()
    const handle = createDatabase()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'api-token-for-test' })
    const bootstrap = loadOrCreateBootstrapToken()
    const first = await app.inject({
      method: 'POST',
      url: '/api/device-access/bootstrap',
      payload: { token: bootstrap, name: 'Mac' },
    })
    const adminCookie = deviceCookie(first.headers)!
    await app.inject({
      method: 'POST',
      url: '/api/device-access/request',
      payload: { name: 'iPhone' },
    })

    const anonymous = await app.inject({ method: 'GET', url: '/api/device-access/pending' })
    expect(anonymous.statusCode).toBe(403)

    const admin = await app.inject({
      method: 'GET',
      url: '/api/device-access/pending',
      headers: { cookie: adminCookie },
    })
    expect(admin.statusCode).toBe(200)
    expect(admin.json()).toHaveLength(1)
    expect(admin.json()[0].name).toBe('iPhone')
    expect(admin.json()[0].code).toMatch(/^[A-Z0-9]{3}-[A-Z0-9]{3}$/)
    await app.close()
  })

  it('设备端可以取消自己的待确认请求，管理员队列同步移除', async () => {
    useTempDataDir()
    const handle = createDatabase()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'api-token-for-test' })
    const bootstrap = loadOrCreateBootstrapToken()
    const first = await app.inject({
      method: 'POST',
      url: '/api/device-access/bootstrap',
      payload: { token: bootstrap, name: 'Mac' },
    })
    const adminCookie = deviceCookie(first.headers)!
    const requested = await app.inject({
      method: 'POST',
      url: '/api/device-access/request',
      payload: { name: 'iPad' },
    })
    const { request, token } = requested.json()

    const wrongToken = await app.inject({
      method: 'POST',
      url: '/api/device-access/cancel',
      payload: { request_id: request.id, token: 'wrong' },
    })
    expect(wrongToken.json().canceled).toBe(false)

    const canceled = await app.inject({
      method: 'POST',
      url: '/api/device-access/cancel',
      payload: { request_id: request.id, token },
    })
    expect(canceled.json().canceled).toBe(true)

    const pending = await app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { cookie: adminCookie },
    })
    expect(pending.json().pending).toHaveLength(0)
    await app.close()
  })

  it('同一来源重复申请复用 pending 记录并轮换 token', async () => {
    useTempDataDir()
    const handle = createDatabase()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'api-token-for-test' })
    const bootstrap = loadOrCreateBootstrapToken()
    const first = await app.inject({
      method: 'POST',
      url: '/api/device-access/bootstrap',
      payload: { token: bootstrap, name: 'Mac' },
    })
    const adminCookie = deviceCookie(first.headers)!

    const headers = { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }
    const one = await app.inject({
      method: 'POST',
      url: '/api/device-access/request',
      payload: { name: 'MacBook' },
      headers,
    })
    const two = await app.inject({
      method: 'POST',
      url: '/api/device-access/request',
      payload: { name: 'MacBook' },
      headers,
    })
    expect(one.statusCode).toBe(200)
    expect(two.statusCode).toBe(200)
    expect(two.json().request.id).toBe(one.json().request.id)
    expect(two.json().token).not.toBe(one.json().token)
    expect(countPendingRequests(handle.db)).toBe(1)

    // 旧 token 已被轮换，不能用来 claim；新 token 可以。
    const requestId = one.json().request.id
    await app.inject({
      method: 'POST',
      url: `/api/devices/requests/${requestId}/approve`,
      payload: { role: 'viewer' },
      headers: { cookie: adminCookie },
    })
    const oldClaim = await app.inject({
      method: 'POST',
      url: '/api/device-access/claim',
      payload: { request_id: requestId, token: one.json().token },
    })
    expect(oldClaim.json().status).toBe('pending')
    const newClaim = await app.inject({
      method: 'POST',
      url: '/api/device-access/claim',
      payload: { request_id: requestId, token: two.json().token },
    })
    expect(newClaim.json().status).toBe('approved')
    await app.close()
  })

  it('申请接入按 IP 限流', async () => {
    useTempDataDir()
    const handle = createDatabase()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'api-token-for-test' })
    const bootstrap = loadOrCreateBootstrapToken()
    await app.inject({
      method: 'POST',
      url: '/api/device-access/bootstrap',
      payload: { token: bootstrap, name: 'Mac' },
    })

    for (let index = 0; index < 10; index += 1) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/device-access/request',
        payload: { name: `设备-${index}` },
      })
      expect(response.statusCode).toBe(200)
    }
    const limited = await app.inject({
      method: 'POST',
      url: '/api/device-access/request',
      payload: { name: '设备-溢出' },
    })
    expect(limited.statusCode).toBe(429)
    expect(limited.headers['retry-after']).toBeTruthy()
    await app.close()
  })

  it('待确认请求达到上限后拒绝新申请', async () => {
    useTempDataDir()
    const handle = createDatabase()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'api-token-for-test' })
    const bootstrap = loadOrCreateBootstrapToken()
    await app.inject({
      method: 'POST',
      url: '/api/device-access/bootstrap',
      payload: { token: bootstrap, name: 'Mac' },
    })
    for (let index = 0; index < MAX_PENDING_REQUESTS; index += 1) {
      createAccessRequest(handle.db, { name: `排队-${index}`, clientIp: '198.51.100.1' })
    }
    const response = await app.inject({
      method: 'POST',
      url: '/api/device-access/request',
      payload: { name: '新设备' },
    })
    expect(response.statusCode).toBe(429)
    await app.close()
  })

  it('过期的 pending 请求会被清理', async () => {
    useTempDataDir()
    const handle = createDatabase()
    handle.db
      .insert(deviceRequests)
      .values({
        id: 'req_expired',
        name: '旧设备',
        platform: 'linux',
        userAgent: null,
        clientIp: '198.51.100.2',
        tokenHash: 'hash',
        status: 'pending',
        createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
      })
      .run()
    expect(listRequests(handle.db, { status: 'pending' })).toHaveLength(0)
    const row = handle.db
      .select()
      .from(deviceRequests)
      .where(eq(deviceRequests.id, 'req_expired'))
      .get()
    expect(row).toBeUndefined()
  })

  it('未开启 TRUST_PROXY 时不采信 X-Forwarded-* 头', async () => {
    useTempDataDir()
    const handle = createDatabase()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'api-token-for-test' })
    const bootstrap = loadOrCreateBootstrapToken()
    await app.inject({
      method: 'POST',
      url: '/api/device-access/bootstrap',
      payload: { token: bootstrap, name: 'Mac' },
    })

    process.env.OPS_AGENT_TRUST_PROXY = '0'
    const untrustedStatus = await app.inject({
      method: 'GET',
      url: '/api/device-access/status',
      headers: { 'x-forwarded-proto': 'https' },
    })
    expect(untrustedStatus.json().secureCookie).toBe(false)
    const untrustedRequest = await app.inject({
      method: 'POST',
      url: '/api/device-access/request',
      payload: { name: 'A' },
      headers: { 'x-forwarded-for': '203.0.113.9' },
    })
    expect(untrustedRequest.json().request.clientIp).not.toBe('203.0.113.9')

    process.env.OPS_AGENT_TRUST_PROXY = '1'
    const trustedStatus = await app.inject({
      method: 'GET',
      url: '/api/device-access/status',
      headers: { 'x-forwarded-proto': 'https' },
    })
    expect(trustedStatus.json().secureCookie).toBe(true)
    const trustedRequest = await app.inject({
      method: 'POST',
      url: '/api/device-access/request',
      payload: { name: 'B' },
      headers: { 'x-forwarded-for': '203.0.113.10' },
    })
    expect(trustedRequest.json().request.clientIp).toBe('203.0.113.10')
    await app.close()
  })

  it('高频请求下 last_seen_at 写库按设备节流', async () => {
    useTempDataDir()
    const handle = createDatabase()
    const app = buildApp({ db: handle.db, logger: false, apiToken: 'api-token-for-test' })
    const bootstrap = loadOrCreateBootstrapToken()
    const first = await app.inject({
      method: 'POST',
      url: '/api/device-access/bootstrap',
      payload: { token: bootstrap, name: 'Mac' },
    })
    const cookie = deviceCookie(first.headers)!
    const deviceId = first.json().device.id
    const before = handle.db.select().from(devices).where(eq(devices.id, deviceId)).get()
    expect(before?.requestsSeen).toBe(1)

    await app.inject({ method: 'GET', url: '/api/sessions', headers: { cookie } })
    await app.inject({ method: 'GET', url: '/api/sessions', headers: { cookie } })
    const after = handle.db.select().from(devices).where(eq(devices.id, deviceId)).get()
    expect(after?.requestsSeen).toBe(2)
    await app.close()
  })
})
