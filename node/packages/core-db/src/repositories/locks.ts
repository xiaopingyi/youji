import { eq } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { opsResourceLocks } from '../schema.generated'
import { sqliteNow } from './runs'

/**
 * ops_resource_locks 的租约式互斥：同一资源键只允许一个未过期的持有者。
 * 与 Python acquire_resource_lock 同语义：过期锁可被接管，释放只认自己的 token。
 */
export function acquireResourceLock(
  db: OpsDatabase,
  resourceKey: string,
  owner: string,
  ttlSeconds = 120,
): boolean {
  const now = sqliteNow()
  const existing = db
    .select()
    .from(opsResourceLocks)
    .where(eq(opsResourceLocks.resourceKey, resourceKey))
    .get()
  if (existing && existing.expiresAt > now) return false

  const expiresAt = new Date(Date.now() + Math.max(0, ttlSeconds) * 1000)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')

  if (!existing) {
    db.insert(opsResourceLocks)
      .values({ resourceKey, ownerToken: owner, version: 1, expiresAt })
      .run()
  } else {
    db.update(opsResourceLocks)
      .set({ ownerToken: owner, expiresAt, version: existing.version + 1, updatedAt: now })
      .where(eq(opsResourceLocks.resourceKey, resourceKey))
      .run()
  }
  return true
}

export function releaseResourceLock(db: OpsDatabase, resourceKey: string, owner: string): void {
  const existing = db
    .select()
    .from(opsResourceLocks)
    .where(eq(opsResourceLocks.resourceKey, resourceKey))
    .get()
  if (!existing || existing.ownerToken !== owner) return
  db.delete(opsResourceLocks).where(eq(opsResourceLocks.resourceKey, resourceKey)).run()
}
