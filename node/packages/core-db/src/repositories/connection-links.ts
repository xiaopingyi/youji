import { randomUUID } from 'node:crypto'
import { asc, eq } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { connectionLinks, interactionProfiles } from '../schema.generated'
import { sqliteNow } from './runs'

export type ConnectionLinkRow = typeof connectionLinks.$inferSelect
export type InteractionProfileRow = typeof interactionProfiles.$inferSelect

export interface ConnectionLinkInput {
  name: string
  description?: string | null
  groupName?: string | null
  targetId: string
  nodeIds?: string[] | null
  resourceStrategy?: string | null
  resourceValue?: string | null
  resourcePattern?: string | null
  expectedAddress?: string | null
  accountPrompt?: string | null
  passwordPrompt?: string | null
  isDefault?: boolean | null
  enabled?: boolean | null
}

export function listConnectionLinks(db: OpsDatabase): ConnectionLinkRow[] {
  return db
    .select()
    .from(connectionLinks)
    .orderBy(asc(connectionLinks.name))
    .all() as ConnectionLinkRow[]
}

export function getConnectionLink(db: OpsDatabase, id: string): ConnectionLinkRow | null {
  return (
    (db.select().from(connectionLinks).where(eq(connectionLinks.id, id)).get() as
      ConnectionLinkRow | undefined) ?? null
  )
}

export function createConnectionLink(
  db: OpsDatabase,
  input: ConnectionLinkInput,
): ConnectionLinkRow {
  const id = randomUUID()
  db.insert(connectionLinks)
    .values({
      id,
      name: input.name,
      description: input.description ?? null,
      groupName: input.groupName ?? null,
      targetId: input.targetId,
      nodeIds: input.nodeIds ?? [],
      resourceStrategy: input.resourceStrategy ?? 'address',
      resourceValue: input.resourceValue ?? null,
      resourcePattern: input.resourcePattern ?? '',
      expectedAddress: input.expectedAddress ?? null,
      accountPrompt: input.accountPrompt ?? '',
      passwordPrompt: input.passwordPrompt ?? '',
      isDefault: input.isDefault ?? false,
      enabled: input.enabled ?? true,
      updatedAt: sqliteNow(),
    })
    .run()
  return getConnectionLink(db, id) as ConnectionLinkRow
}

export function updateConnectionLink(
  db: OpsDatabase,
  id: string,
  patch: Partial<ConnectionLinkInput>,
): ConnectionLinkRow | null {
  const existing = getConnectionLink(db, id)
  if (!existing) return null
  db.update(connectionLinks)
    .set({
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.groupName !== undefined ? { groupName: patch.groupName } : {}),
      ...(patch.targetId !== undefined ? { targetId: patch.targetId } : {}),
      ...(patch.nodeIds !== undefined ? { nodeIds: patch.nodeIds ?? [] } : {}),
      ...(patch.resourceStrategy !== undefined
        ? { resourceStrategy: patch.resourceStrategy ?? 'address' }
        : {}),
      ...(patch.resourceValue !== undefined ? { resourceValue: patch.resourceValue } : {}),
      ...(patch.resourcePattern !== undefined
        ? { resourcePattern: patch.resourcePattern ?? '' }
        : {}),
      ...(patch.expectedAddress !== undefined ? { expectedAddress: patch.expectedAddress } : {}),
      ...(patch.accountPrompt !== undefined ? { accountPrompt: patch.accountPrompt ?? '' } : {}),
      ...(patch.passwordPrompt !== undefined ? { passwordPrompt: patch.passwordPrompt ?? '' } : {}),
      ...(patch.isDefault !== undefined ? { isDefault: Boolean(patch.isDefault) } : {}),
      ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
      updatedAt: sqliteNow(),
    })
    .where(eq(connectionLinks.id, id))
    .run()
  return getConnectionLink(db, id)
}

export function deleteConnectionLink(db: OpsDatabase, id: string): boolean {
  return db.delete(connectionLinks).where(eq(connectionLinks.id, id)).run().changes > 0
}

export interface InteractionProfileInput {
  name: string
  description?: string | null
  steps?: string | null
  timeoutSeconds?: number | null
  enabled?: boolean | null
}

export function listInteractionProfiles(db: OpsDatabase): InteractionProfileRow[] {
  return db
    .select()
    .from(interactionProfiles)
    .orderBy(asc(interactionProfiles.name))
    .all() as InteractionProfileRow[]
}

export function getInteractionProfile(db: OpsDatabase, id: string): InteractionProfileRow | null {
  return (
    (db.select().from(interactionProfiles).where(eq(interactionProfiles.id, id)).get() as
      InteractionProfileRow | undefined) ?? null
  )
}

export function createInteractionProfile(
  db: OpsDatabase,
  input: InteractionProfileInput,
): InteractionProfileRow {
  const id = randomUUID()
  db.insert(interactionProfiles)
    .values({
      id,
      name: input.name,
      description: input.description ?? null,
      steps: input.steps ?? '',
      timeoutSeconds: input.timeoutSeconds ?? 12,
      enabled: input.enabled ?? true,
      updatedAt: sqliteNow(),
    })
    .run()
  return getInteractionProfile(db, id) as InteractionProfileRow
}

export function updateInteractionProfile(
  db: OpsDatabase,
  id: string,
  patch: Partial<InteractionProfileInput>,
): InteractionProfileRow | null {
  const existing = getInteractionProfile(db, id)
  if (!existing) return null
  db.update(interactionProfiles)
    .set({
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.steps !== undefined ? { steps: patch.steps ?? '' } : {}),
      ...(patch.timeoutSeconds !== undefined
        ? { timeoutSeconds: Number(patch.timeoutSeconds) }
        : {}),
      ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
      updatedAt: sqliteNow(),
    })
    .where(eq(interactionProfiles.id, id))
    .run()
  return getInteractionProfile(db, id)
}

export function deleteInteractionProfile(db: OpsDatabase, id: string): boolean {
  return db.delete(interactionProfiles).where(eq(interactionProfiles.id, id)).run().changes > 0
}
