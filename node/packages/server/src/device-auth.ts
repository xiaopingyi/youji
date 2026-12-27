/**
 * 设备信任模型：一个用户、多台设备，按「设备凭证」区分，无账号体系。
 *
 * 关键设计：
 * - 凭证是随机密钥（不是浏览器指纹）。指纹可伪造，只能作展示，不能作认证依据。
 * - 库里只存 sha256(token)，泄露数据库不等于泄露凭证。
 * - 新设备接入走「请求 → 主设备确认 → 绑定」，避免公网端口一开就被人直接进来。
 * - 首次启动（零设备）用一次性 bootstrap token 绑定第一台，它自动成为 admin。
 *
 * 兼容：既有 OPS_AGENT_API_TOKEN 仍可作为程序化访问凭据（CLI / e2e / MCP），
 * 映射为 admin 身份，但不产生设备记录。
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { and, eq, isNull, sql } from 'drizzle-orm'

import { deviceRequests, devices, type OpsDatabase } from '@ops-agent/core-db'

import { dataDir } from './auth'

export type DeviceRole = 'admin' | 'operator' | 'viewer'
export type DeviceStatus = 'active' | 'revoked'
export type RequestStatus = 'pending' | 'approved' | 'denied'

export const DEVICE_ROLES: readonly DeviceRole[] = ['admin', 'operator', 'viewer']

export interface DeviceContext {
  /** 设备 id；API token 认证时为固定占位，便于审计统一。 */
  deviceId: string
  name: string
  role: DeviceRole
  /** 是否通过设备凭证认证（false 表示 API token 旁路）。 */
  viaDevice: boolean
}

export interface DeviceView {
  id: string
  name: string
  platform: string | null
  role: DeviceRole
  status: DeviceStatus
  createdAt: string
  lastSeenAt: string
  approvedAt: string | null
  revokedAt: string | null
}

export interface RequestView {
  id: string
  /** 给用户核对的短配对码，由请求 id 派生，不额外存储。 */
  code: string
  name: string
  platform: string | null
  userAgent: string | null
  clientIp: string | null
  status: RequestStatus
  createdAt: string
  decidedAt: string | null
  deviceId: string | null
}

/** 从请求 id 派生 6 位配对码（ABC-DEF），用于设备端与管理员端人工核对。 */
export function requestCode(id: string): string {
  const raw = id.replace(/^req_/i, '').replace(/[^a-z0-9]/gi, '').toUpperCase()
  const tail = raw.slice(-6).padStart(6, '0')
  return `${tail.slice(0, 3)}-${tail.slice(3)}`
}

const API_TOKEN_DEVICE_ID = 'api-token'

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('hex')}`
}

/** 设备凭证：32 字节随机，base64url 后 43 字符。 */
export function mintDeviceToken(): string {
  return randomBytes(32).toString('base64url')
}

export function hashDeviceToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/** 常量时间比较两个 hash 字符串，避免时序侧信道。 */
export function hashEquals(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

function nowIso(): string {
  return new Date().toISOString()
}

/* -------------------------------------------------------------------------- */
/* bootstrap token：零设备时的首次绑定凭据                                     */
/* -------------------------------------------------------------------------- */

function bootstrapTokenPath(): string {
  return join(dataDir(), 'bootstrap-token')
}

/**
 * 读取或生成一次性 bootstrap token。
 * 与 api-token 分开存储：绑定成功后要能单独作废，不影响程序化访问。
 */
export function loadOrCreateBootstrapToken(): string {
  const directory = dataDir()
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = bootstrapTokenPath()
  if (existsSync(path)) {
    const existing = readFileSync(path, 'utf8').trim()
    if (existing) return existing
  }
  const token = mintDeviceToken()
  try {
    writeFileSync(path, `${token}\n`, { mode: 0o600, flag: 'wx' })
    return token
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    return readFileSync(path, 'utf8').trim() || token
  }
}

/** 已有任意 active 设备后，bootstrap token 作废（删除文件）。 */
export function clearBootstrapToken(): void {
  const path = bootstrapTokenPath()
  if (!existsSync(path)) return
  try {
    rmSync(path, { force: true })
  } catch {
    // 作废失败不应阻断绑定流程；下次启动会因为已有设备而忽略它。
  }
}

export function bootstrapTokenMatches(supplied: string | undefined): boolean {
  if (!supplied) return false
  const expected = bootstrapTokenPath()
  if (!existsSync(expected)) return false
  const value = readFileSync(expected, 'utf8').trim()
  if (!value) return false
  const left = Buffer.from(supplied)
  const right = Buffer.from(value)
  return left.length === right.length && timingSafeEqual(left, right)
}

/* -------------------------------------------------------------------------- */
/* 设备读写                                                                    */
/* -------------------------------------------------------------------------- */

export function listDevices(db: OpsDatabase): DeviceView[] {
  const rows = db.select().from(devices).all()
  return rows
    .map((row) => ({
      id: row.id,
      name: row.name,
      platform: row.platform,
      role: row.role as DeviceRole,
      status: row.status as DeviceStatus,
      createdAt: row.createdAt,
      lastSeenAt: row.lastSeenAt,
      approvedAt: row.approvedAt,
      revokedAt: row.revokedAt,
    }))
    .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
}

export function countActiveDevices(db: OpsDatabase): number {
  const rows = db
    .select({ id: devices.id })
    .from(devices)
    .where(eq(devices.status, 'active'))
    .all()
  return rows.length
}

/** last_seen_at 的写库节流：每个请求都 UPDATE 会让读请求也产生写放大。 */
const LAST_SEEN_WRITE_INTERVAL_MS = 60_000
const lastSeenWrites = new WeakMap<OpsDatabase, Map<string, number>>()

function shouldTouchDevice(db: OpsDatabase, deviceId: string): boolean {
  const now = Date.now()
  let cache = lastSeenWrites.get(db)
  if (!cache) {
    cache = new Map()
    lastSeenWrites.set(db, cache)
  }
  const last = cache.get(deviceId) ?? 0
  if (now - last < LAST_SEEN_WRITE_INTERVAL_MS) return false
  cache.set(deviceId, now)
  return true
}

export function findDeviceByToken(db: OpsDatabase, token: string): DeviceContext | null {
  const hash = hashDeviceToken(token)
  const row = db
    .select()
    .from(devices)
    .where(and(eq(devices.tokenHash, hash), eq(devices.status, 'active')))
    .get()
  if (!row) return null
  // 命中后刷新 last_seen_at，便于设备列表排序与"最近使用"判断。
  // 高频请求下按设备节流，避免每个读请求都写库。
  if (shouldTouchDevice(db, row.id)) {
    db.update(devices)
      .set({ lastSeenAt: nowIso(), requestsSeen: sql`${devices.requestsSeen} + 1` })
      .where(eq(devices.id, row.id))
      .run()
  }
  return {
    deviceId: row.id,
    name: row.name,
    role: row.role as DeviceRole,
    viaDevice: true,
  }
}

/**
 * 首次绑定：把 bootstrap token 换成一台正式设备，角色固定 admin。
 * 返回设备与其明文凭证（凭证只在此刻出现一次）。
 */
export function bindFirstDevice(
  db: OpsDatabase,
  input: { name?: string; platform?: string | null; inventory?: Record<string, unknown> },
): { device: DeviceView; token: string } {
  const token = mintDeviceToken()
  const id = newId('dev')
  const timestamp = nowIso()
  db.insert(devices)
    .values({
      id,
      name: input.name?.trim() || '第一台设备',
      platform: input.platform ?? null,
      tokenHash: hashDeviceToken(token),
      role: 'admin',
      status: 'active',
      inventory: input.inventory ?? null,
      createdAt: timestamp,
      lastSeenAt: timestamp,
      approvedAt: timestamp,
    })
    .run()
  clearBootstrapToken()
  const device = listDevices(db).find((item) => item.id === id)
  if (!device) throw new Error('设备写入失败')
  return { device, token }
}

/* -------------------------------------------------------------------------- */
/* 接入请求：新设备 → 主设备确认                                               */
/* -------------------------------------------------------------------------- */

const REQUEST_TTL_MS = 24 * 60 * 60 * 1000
/** 同一来源在短时间内重复申请时复用 pending 记录，避免网络重试刷出多条。 */
const REQUEST_DEDUP_MS = 10 * 60 * 1000
/** 待确认队列上限：防止公开端点被刷爆，管理员处理前不再接受新请求。 */
export const MAX_PENDING_REQUESTS = 20

/** 删除已过期的 pending 请求；返回清理条数。 */
export function pruneExpiredRequests(db: OpsDatabase): number {
  const cutoff = Date.now() - REQUEST_TTL_MS
  const rows = db
    .select({ id: deviceRequests.id, createdAt: deviceRequests.createdAt })
    .from(deviceRequests)
    .where(eq(deviceRequests.status, 'pending'))
    .all()
  let removed = 0
  for (const row of rows) {
    const created = Date.parse(row.createdAt)
    if (Number.isFinite(created) && created < cutoff) {
      db.delete(deviceRequests).where(eq(deviceRequests.id, row.id)).run()
      removed += 1
    }
  }
  return removed
}

export function countPendingRequests(db: OpsDatabase): number {
  pruneExpiredRequests(db)
  return db
    .select({ id: deviceRequests.id })
    .from(deviceRequests)
    .where(eq(deviceRequests.status, 'pending'))
    .all().length
}

/**
 * 设备发起接入请求。
 *
 * 同一来源（IP + UA + 名称）在短时间内重复申请时复用同一条 pending 记录，
 * 并轮换 token：设备拿到的是最新 token，旧 token 立即失效，避免重复刷屏。
 * 返回 `token` 由设备自行保存，用于后续 claim。
 */
export function createAccessRequest(
  db: OpsDatabase,
  input: {
    name?: string
    platform?: string | null
    userAgent?: string | null
    clientIp?: string | null
  },
): { request: RequestView; token: string } {
  pruneExpiredRequests(db)
  const token = mintDeviceToken()
  const hash = hashDeviceToken(token)
  const name = input.name?.trim() || '新设备'
  const platform = input.platform ?? null
  const userAgent = input.userAgent ?? null
  const clientIp = input.clientIp ?? null
  const dedupCutoff = Date.now() - REQUEST_DEDUP_MS
  const existing = db
    .select()
    .from(deviceRequests)
    .where(eq(deviceRequests.status, 'pending'))
    .all()
    .find((row) => {
      if (
        row.name !== name ||
        row.platform !== platform ||
        row.userAgent !== userAgent ||
        row.clientIp !== clientIp
      ) {
        return false
      }
      const created = Date.parse(row.createdAt)
      return Number.isFinite(created) && created >= dedupCutoff
    })
  if (existing) {
    db.update(deviceRequests)
      .set({ tokenHash: hash })
      .where(eq(deviceRequests.id, existing.id))
      .run()
    const request = listRequests(db).find((item) => item.id === existing.id)
    if (!request) throw new Error('接入请求更新失败')
    return { request, token }
  }
  const id = newId('req')
  const timestamp = nowIso()
  db.insert(deviceRequests)
    .values({
      id,
      name,
      platform,
      userAgent,
      clientIp,
      tokenHash: hash,
      status: 'pending',
      createdAt: timestamp,
    })
    .run()
  const request = listRequests(db).find((item) => item.id === id)
  if (!request) throw new Error('接入请求写入失败')
  return { request, token }
}

export function listRequests(
  db: OpsDatabase,
  options: { status?: RequestStatus; includeExpired?: boolean } = {},
): RequestView[] {
  if (!options.includeExpired) pruneExpiredRequests(db)
  const rows = options.status
    ? db.select().from(deviceRequests).where(eq(deviceRequests.status, options.status)).all()
    : db.select().from(deviceRequests).all()
  const cutoff = Date.now() - REQUEST_TTL_MS
  return rows
    .filter((row) => {
      if (options.includeExpired || row.status !== 'pending') return true
      const created = Date.parse(row.createdAt)
      return Number.isFinite(created) ? created >= cutoff : true
    })
    .map((row) => ({
      id: row.id,
      code: requestCode(row.id),
      name: row.name,
      platform: row.platform,
      userAgent: row.userAgent,
      clientIp: row.clientIp,
      status: row.status as RequestStatus,
      createdAt: row.createdAt,
      decidedAt: row.decidedAt,
      deviceId: row.deviceId,
    }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

/** 批准接入请求：生成正式设备。设备沿用它在请求时自己持有的 token，无需再传一次。 */
export function approveRequest(
  db: OpsDatabase,
  requestId: string,
  role: DeviceRole,
): DeviceView | null {
  const row = db
    .select()
    .from(deviceRequests)
    .where(eq(deviceRequests.id, requestId))
    .get()
  if (!row || row.status !== 'pending') return null

  const id = newId('dev')
  const timestamp = nowIso()
  db.insert(devices)
    .values({
      id,
      name: row.name,
      platform: row.platform,
      // 复用请求里的 token hash：设备端已经持有该 token，批准后即可直接认证。
      tokenHash: row.tokenHash,
      role,
      status: 'active',
      inventory: {
        userAgent: row.userAgent,
        clientIp: row.clientIp,
        firstRequestId: row.id,
      },
      createdAt: timestamp,
      lastSeenAt: timestamp,
      approvedAt: timestamp,
    })
    .run()
  db.update(deviceRequests)
    .set({ status: 'approved', decidedAt: timestamp, deviceId: id })
    .where(eq(deviceRequests.id, requestId))
    .run()

  return listDevices(db).find((item) => item.id === id) ?? null
}

/** 设备端取消自己的待确认请求；必须持有申请时拿到的 token。 */
export function cancelAccessRequest(
  db: OpsDatabase,
  requestId: string,
  token: string,
): boolean {
  const row = db
    .select()
    .from(deviceRequests)
    .where(eq(deviceRequests.id, requestId))
    .get()
  if (!row || row.status !== 'pending') return false
  if (!hashEquals(row.tokenHash, hashDeviceToken(token))) return false
  db.delete(deviceRequests).where(eq(deviceRequests.id, requestId)).run()
  return true
}

export function denyRequest(db: OpsDatabase, requestId: string): boolean {
  const row = db
    .select()
    .from(deviceRequests)
    .where(eq(deviceRequests.id, requestId))
    .get()
  if (!row || row.status !== 'pending') return false
  db.update(deviceRequests)
    .set({ status: 'denied', decidedAt: nowIso() })
    .where(eq(deviceRequests.id, requestId))
    .run()
  return true
}

export type ClaimResult =
  | { status: 'pending' }
  | { status: 'denied' }
  | { status: 'approved'; device: DeviceContext }

/**
 * 设备凭据认领：设备拿着自己保存的 token 轮询批准结果。
 * 批准后返回其 DeviceContext，用于把 cookie 换上正式凭证。
 */
export function claimApprovedRequest(
  db: OpsDatabase,
  requestId: string,
  token: string,
): ClaimResult {
  const hash = hashDeviceToken(token)
  const request = db
    .select()
    .from(deviceRequests)
    .where(eq(deviceRequests.id, requestId))
    .get()
  if (!request) return { status: 'pending' }
  if (!hashEquals(request.tokenHash, hash)) return { status: 'pending' }
  if (request.status === 'denied') return { status: 'denied' }
  if (request.status !== 'approved' || !request.deviceId) return { status: 'pending' }

  const device = db
    .select()
    .from(devices)
    .where(and(eq(devices.id, request.deviceId), isNull(devices.revokedAt)))
    .get()
  if (!device || device.status !== 'active') return { status: 'pending' }
  return {
    status: 'approved',
    device: {
      deviceId: device.id,
      name: device.name,
      role: device.role as DeviceRole,
      viaDevice: true,
    },
  }
}

/* -------------------------------------------------------------------------- */
/* 管理操作                                                                    */
/* -------------------------------------------------------------------------- */

export function revokeDevice(db: OpsDatabase, deviceId: string): boolean {
  const row = db.select().from(devices).where(eq(devices.id, deviceId)).get()
  if (!row || row.status === 'revoked') return false
  db.update(devices)
    .set({ status: 'revoked', revokedAt: nowIso() })
    .where(eq(devices.id, deviceId))
    .run()
  return true
}

export function renameDevice(db: OpsDatabase, deviceId: string, name: string): boolean {
  const row = db.select().from(devices).where(eq(devices.id, deviceId)).get()
  if (!row) return false
  db.update(devices).set({ name: name.trim() }).where(eq(devices.id, deviceId)).run()
  return true
}

export function setDeviceRole(db: OpsDatabase, deviceId: string, role: DeviceRole): boolean {
  if (!DEVICE_ROLES.includes(role)) return false
  const row = db.select().from(devices).where(eq(devices.id, deviceId)).get()
  if (!row) return false
  // 不允许把最后一台 admin 降级，否则再也没人能管理设备。
  if (row.role === 'admin' && role !== 'admin') {
    const admins = db
      .select({ id: devices.id })
      .from(devices)
      .where(and(eq(devices.role, 'admin'), eq(devices.status, 'active')))
      .all()
    if (admins.length <= 1) return false
  }
  db.update(devices).set({ role }).where(eq(devices.id, deviceId)).run()
  return true
}

/** 重置：清空所有设备与请求，重新走 bootstrap。仅用于"全部设备丢失"的兜底。 */
export function resetAllDevices(db: OpsDatabase): { devices: number } {
  const before = countActiveDevices(db)
  db.delete(devices).run()
  db.delete(deviceRequests).run()
  clearBootstrapToken()
  return { devices: before }
}

export const API_TOKEN_DEVICE = {
  id: API_TOKEN_DEVICE_ID,
  name: 'API Token（程序化访问）',
} as const
