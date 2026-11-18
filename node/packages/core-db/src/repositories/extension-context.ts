import { and, eq } from 'drizzle-orm'

import { extensionContexts } from '../schema.generated'
import type { OpsDatabase } from '../client'

export type ExtensionPayload = Record<string, unknown>

export function loadExtensionPayload(
  db: OpsDatabase,
  ownerTable: string,
  ownerId: string,
  namespace: string,
): ExtensionPayload {
  const row = db
    .select()
    .from(extensionContexts)
    .where(
      and(
        eq(extensionContexts.ownerTable, ownerTable),
        eq(extensionContexts.ownerId, ownerId),
        eq(extensionContexts.namespace, namespace),
      ),
    )
    .get()
  return row && typeof row.payload === 'object' && row.payload !== null
    ? { ...(row.payload as ExtensionPayload) }
    : {}
}

export function saveExtensionPayload(
  db: OpsDatabase,
  ownerTable: string,
  ownerId: string,
  namespace: string,
  payload: ExtensionPayload,
): void {
  const entries = Object.keys(payload)
  if (entries.length === 0) {
    deleteExtensionPayload(db, ownerTable, ownerId, namespace)
    return
  }
  db.insert(extensionContexts)
    .values({ ownerTable, ownerId, namespace, payload })
    .onConflictDoUpdate({
      target: [
        extensionContexts.ownerTable,
        extensionContexts.ownerId,
        extensionContexts.namespace,
      ],
      set: { payload, updatedAt: sqlNow() },
    })
    .run()
}

export function deleteExtensionPayload(
  db: OpsDatabase,
  ownerTable: string,
  ownerId: string,
  namespace: string,
): void {
  db.delete(extensionContexts)
    .where(
      and(
        eq(extensionContexts.ownerTable, ownerTable),
        eq(extensionContexts.ownerId, ownerId),
        eq(extensionContexts.namespace, namespace),
      ),
    )
    .run()
}

function sqlNow(): string {
  return new Date()
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
}
