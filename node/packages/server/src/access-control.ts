/**
 * 权限闸门与并发接管。
 *
 * 两件事：
 *
 * 1. **角色权限**（role）
 *    viewer 只能读；写操作（新建 run、审批、改配置）需要 operator 及以上。
 *    这一层解决"手机只想看看，不该能执行命令"。
 *
 * 2. **会话写入权**（session lease）
 *    同一会话同一时刻只允许一个设备发起写操作，其他设备自动只读，
 *    可以显式"接管"。避免两台设备同时点击导致状态互相踩踏。
 *
 * 设计取舍：
 * - 不做 Google Docs 式实时协同，那是另一个量级的工程。
 * - 接管是软性的：租约有过期时间，异常断连不会永久占坑。
 * - 读操作永不受限：看是被允许的，改才需要争。
 */

import { and, eq, sql } from 'drizzle-orm'

import { sessionLeases, type OpsDatabase } from '@ops-agent/core-db'

import type { DeviceContext, DeviceRole } from './device-auth'
import { roleAtLeast } from './device-constants'

/** 会话写入租约时长：足够一次问答，又不至于长时间占坑。 */
export const LEASE_TTL_MS = 10 * 60 * 1000
/** 超过该空闲时间释放控制权；浏览器每分钟通过状态查询续租。 */
export const LEASE_IDLE_MS = 2 * 60 * 1000

export type WriteDenyReason = 'role' | 'lease'

export interface WriteCheckResult {
  allowed: boolean
  reason?: WriteDenyReason
  detail?: string
  /** 当前持有写入权的设备（用于告诉用户"被谁占了"） */
  holder?: { deviceId: string; name: string } | null
}

/**
 * 读操作一律允许；写操作需要 operator 及以上。
 * admin 天然包含 operator 的权限。
 */
export function canWrite(device: DeviceContext | undefined, required: DeviceRole = 'operator'): boolean {
  // 没有设备身份 = 认证关闭模式（apiToken 为 null）。
  // 该模式已由 env 守卫限制为"仅本机回环"，此时按全权处理，否则本机调试完全不能用。
  if (!device) return true
  // 通过 API token 认证（程序化访问）视为 admin，保留既有自动化能力。
  if (!device.viaDevice) return roleAtLeast('admin', required)
  return roleAtLeast(device.role, required)
}

function nowIso(): string {
  return new Date().toISOString()
}

/** 清理过期或长时间空闲租约，避免断线设备持续占用控制权。 */
export function pruneExpiredLeases(db: OpsDatabase): number {
  const now = nowIso()
  // expires_at 是 ISO 字符串，字典序与时间序一致，可直接比较。
  const idleBefore = new Date(Date.now() - LEASE_IDLE_MS).toISOString()
  const expired = db
    .select({ id: sessionLeases.id })
    .from(sessionLeases)
    .where(
      sql`(${sessionLeases.expiresAt} < ${now}) OR (${sessionLeases.lastUsedAt} < ${idleBefore})`,
    )
    .all()
  for (const row of expired) {
    db.delete(sessionLeases).where(eq(sessionLeases.id, row.id)).run()
  }
  return expired.length
}

export interface AcquireResult {
  acquired: boolean
  holder?: { deviceId: string; name: string } | null
}

/**
 * 尝试获取会话写入权。
 * - 自己已持有 → 续期并成功
 * - 无人持有 / 已过期 → 获取成功
 * - 他人持有且未过期 → 失败，返回持有者
 */
export function acquireLease(
  db: OpsDatabase,
  sessionId: string,
  device: DeviceContext,
): AcquireResult {
  pruneExpiredLeases(db)
  const now = nowIso()
  const existing = db
    .select()
    .from(sessionLeases)
    .where(eq(sessionLeases.sessionId, sessionId))
    .get()

  if (existing) {
    if (existing.deviceId === device.deviceId) {
      // 续期
      db.update(sessionLeases)
        .set({ lastUsedAt: now, expiresAt: new Date(Date.now() + LEASE_TTL_MS).toISOString() })
        .where(eq(sessionLeases.id, existing.id))
        .run()
      return { acquired: true }
    }
    return {
      acquired: false,
      holder: { deviceId: existing.deviceId, name: existing.deviceName },
    }
  }

  db.insert(sessionLeases)
    .values({
      id: `lease_${sessionId}`,
      sessionId,
      deviceId: device.deviceId,
      deviceName: device.name,
      acquiredAt: now,
      lastUsedAt: now,
      expiresAt: new Date(Date.now() + LEASE_TTL_MS).toISOString(),
    })
    .run()
  return { acquired: true }
}

/** 当前持有设备心跳续租；不持有时不创建租约，避免静默抢占。 */
export function renewLease(db: OpsDatabase, sessionId: string, device: DeviceContext): boolean {
  pruneExpiredLeases(db)
  const now = nowIso()
  const result = db
    .update(sessionLeases)
    .set({ lastUsedAt: now, expiresAt: new Date(Date.now() + LEASE_TTL_MS).toISOString() })
    .where(and(eq(sessionLeases.sessionId, sessionId), eq(sessionLeases.deviceId, device.deviceId)))
    .run()
  return result.changes > 0
}

/** 主动接管：无论谁持有都换成本设备（需要显式调用，代表用户确认过）。 */
export function takeOverLease(
  db: OpsDatabase,
  sessionId: string,
  device: DeviceContext,
): { previous: { deviceId: string; name: string } | null } {
  pruneExpiredLeases(db)
  const existing = db
    .select()
    .from(sessionLeases)
    .where(eq(sessionLeases.sessionId, sessionId))
    .get()
  const previous =
    existing && existing.deviceId !== device.deviceId
      ? { deviceId: existing.deviceId, name: existing.deviceName }
      : null

  const now = nowIso()
  const expiresAt = new Date(Date.now() + LEASE_TTL_MS).toISOString()
  if (existing) {
    db.update(sessionLeases)
      .set({
        deviceId: device.deviceId,
        deviceName: device.name,
        acquiredAt: now,
        lastUsedAt: now,
        expiresAt,
      })
      .where(eq(sessionLeases.id, existing.id))
      .run()
  } else {
    db.insert(sessionLeases)
      .values({
        id: `lease_${sessionId}`,
        sessionId,
        deviceId: device.deviceId,
        deviceName: device.name,
        acquiredAt: now,
        lastUsedAt: now,
        expiresAt,
      })
      .run()
  }
  return { previous }
}

/** 释放自己持有的租约（离开会话、或主动让出）。 */
export function releaseLease(db: OpsDatabase, sessionId: string, deviceId: string): boolean {
  const existing = db
    .select()
    .from(sessionLeases)
    .where(and(eq(sessionLeases.sessionId, sessionId), eq(sessionLeases.deviceId, deviceId)))
    .get()
  if (!existing) return false
  db.delete(sessionLeases).where(eq(sessionLeases.id, existing.id)).run()
  return true
}

/** 查询租约状态（前端用来显示"谁在操作"）。 */
export function readLease(
  db: OpsDatabase,
  sessionId: string,
): { deviceId: string; name: string; expiresAt: string } | null {
  pruneExpiredLeases(db)
  const row = db.select().from(sessionLeases).where(eq(sessionLeases.sessionId, sessionId)).get()
  if (!row) return null
  return { deviceId: row.deviceId, name: row.deviceName, expiresAt: row.expiresAt }
}

/**
 * 写操作的统一入口：先验角色，再验租约。
 * 供路由调用，避免每处各写一遍。
 */
export function checkWrite(
  db: OpsDatabase,
  device: DeviceContext | undefined,
  sessionId: string | null,
  required: DeviceRole = 'operator',
): WriteCheckResult {
  if (!canWrite(device, required)) {
    return {
      allowed: false,
      reason: 'role',
      detail:
        required === 'operator'
          ? '当前设备为只读，不能执行操作'
          : '当前设备权限不足',
    }
  }
  // 没有设备身份（认证关闭模式）时不参与租约竞争：
  // 该模式仅限本机回环，只有一个使用方，独占没有意义。
  if (!sessionId || !device) return { allowed: true }

  const acquired = acquireLease(db, sessionId, device)
  if (!acquired.acquired) {
    return {
      allowed: false,
      reason: 'lease',
      detail: `该会话正由「${acquired.holder?.name ?? '其他设备'}」操作`,
      holder: acquired.holder ?? null,
    }
  }
  return { allowed: true }
}
