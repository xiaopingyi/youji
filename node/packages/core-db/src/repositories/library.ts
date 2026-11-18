import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, sql } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { libraryItems, libraryVersions } from '../schema.generated'
import { sqliteNow } from './runs'

export type LibraryItemRow = typeof libraryItems.$inferSelect
export type LibraryVersionRow = typeof libraryVersions.$inferSelect

export interface LibraryItemInput {
  kind: string
  name: string
  description?: string | null
  draftContent?: string | null
  catalogKey?: string | null
  permissions?: Record<string, unknown> | null
}

export function listLibraryItems(
  db: OpsDatabase,
  filters: { kind?: string } = {},
): LibraryItemRow[] {
  const base = db.select().from(libraryItems)
  const query = filters.kind ? base.where(eq(libraryItems.kind, filters.kind)) : base
  return query.orderBy(asc(libraryItems.name)).all() as LibraryItemRow[]
}

export function getLibraryItem(db: OpsDatabase, id: string): LibraryItemRow | null {
  return (
    (db.select().from(libraryItems).where(eq(libraryItems.id, id)).get() as
      LibraryItemRow | undefined) ?? null
  )
}

export function createLibraryItem(db: OpsDatabase, input: LibraryItemInput): LibraryItemRow {
  const id = randomUUID()
  db.insert(libraryItems)
    .values({
      id,
      kind: input.kind,
      name: input.name,
      description: input.description ?? null,
      draftContent: input.draftContent ?? '',
      catalogKey: input.catalogKey ?? null,
      permissions: input.permissions ?? {},
      updatedAt: sqliteNow(),
    })
    .run()
  return getLibraryItem(db, id) as LibraryItemRow
}

export function updateLibraryItem(
  db: OpsDatabase,
  id: string,
  patch: Partial<LibraryItemInput>,
): LibraryItemRow | null {
  const existing = getLibraryItem(db, id)
  if (!existing) return null
  db.update(libraryItems)
    .set({
      ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.draftContent !== undefined ? { draftContent: patch.draftContent ?? '' } : {}),
      ...(patch.catalogKey !== undefined ? { catalogKey: patch.catalogKey } : {}),
      ...(patch.permissions !== undefined ? { permissions: patch.permissions ?? {} } : {}),
      updatedAt: sqliteNow(),
    })
    .where(eq(libraryItems.id, id))
    .run()
  return getLibraryItem(db, id)
}

export function deleteLibraryItem(db: OpsDatabase, id: string): boolean {
  return db.delete(libraryItems).where(eq(libraryItems.id, id)).run().changes > 0
}

export function listLibraryVersions(db: OpsDatabase, itemId: string): LibraryVersionRow[] {
  return db
    .select()
    .from(libraryVersions)
    .where(eq(libraryVersions.itemId, itemId))
    .orderBy(desc(libraryVersions.version))
    .all() as LibraryVersionRow[]
}

export function latestLibraryVersion(db: OpsDatabase, itemId: string): LibraryVersionRow | null {
  return (
    (db
      .select()
      .from(libraryVersions)
      .where(eq(libraryVersions.itemId, itemId))
      .orderBy(desc(libraryVersions.version))
      .get() as LibraryVersionRow | undefined) ?? null
  )
}

export function publishLibraryItem(
  db: OpsDatabase,
  itemId: string,
  content?: string | null,
): LibraryVersionRow | null {
  const item = getLibraryItem(db, itemId)
  if (!item) return null
  const latest = latestLibraryVersion(db, itemId)
  const version = (latest?.version ?? 0) + 1
  const id = randomUUID()
  db.insert(libraryVersions)
    .values({
      id,
      itemId,
      version,
      content: content ?? item.draftContent,
    })
    .run()
  return db
    .select()
    .from(libraryVersions)
    .where(eq(libraryVersions.id, id))
    .get() as LibraryVersionRow
}
