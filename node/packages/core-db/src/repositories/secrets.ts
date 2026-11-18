import { eq } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { secrets } from '../schema.generated'

/** 加密秘密引用（`secret://...`）的读写；明文只存在于调用方内存。 */
export type SecretRow = typeof secrets.$inferSelect

export function getSecret(db: OpsDatabase, ref: string): SecretRow | null {
  return (
    (db.select().from(secrets).where(eq(secrets.ref, ref)).get() as SecretRow | undefined) ?? null
  )
}

export function upsertSecret(db: OpsDatabase, ref: string, ciphertext: string): SecretRow {
  const existing = getSecret(db, ref)
  if (existing) {
    db.update(secrets)
      .set({ ciphertext, rotatedAt: new Date().toISOString() })
      .where(eq(secrets.ref, ref))
      .run()
  } else {
    db.insert(secrets).values({ ref, ciphertext }).run()
  }
  return getSecret(db, ref) as SecretRow
}

export function deleteSecret(db: OpsDatabase, ref: string): boolean {
  return db.delete(secrets).where(eq(secrets.ref, ref)).run().changes > 0
}
