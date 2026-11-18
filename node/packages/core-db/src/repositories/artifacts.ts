import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, lte, sql } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import {
  attachments,
  contextRefs,
  fileCheckpoints,
  otpCredentials,
  usageRecords,
} from '../schema.generated'
import { sqliteNow } from './runs'

export type AttachmentRow = typeof attachments.$inferSelect
export type ContextRefRow = typeof contextRefs.$inferSelect
export type FileCheckpointRow = typeof fileCheckpoints.$inferSelect
export type UsageRow = typeof usageRecords.$inferSelect

export interface CreateAttachmentInput {
  sessionId: string
  filename: string
  contentType?: string | null
  size: number
  storagePath?: string | null
  textContent?: string | null
}

export function listAttachments(db: OpsDatabase, sessionId: string): AttachmentRow[] {
  return db
    .select()
    .from(attachments)
    .where(eq(attachments.sessionId, sessionId))
    .orderBy(asc(attachments.createdAt))
    .all() as AttachmentRow[]
}

export function getAttachment(db: OpsDatabase, id: string): AttachmentRow | null {
  return (
    (db.select().from(attachments).where(eq(attachments.id, id)).get() as
      AttachmentRow | undefined) ?? null
  )
}

export function createAttachment(db: OpsDatabase, input: CreateAttachmentInput): AttachmentRow {
  const id = randomUUID()
  db.insert(attachments)
    .values({
      id,
      sessionId: input.sessionId,
      filename: input.filename,
      contentType: input.contentType ?? null,
      size: input.size,
      storagePath: input.storagePath ?? null,
      textContent: input.textContent ?? null,
    })
    .run()
  return getAttachment(db, id) as AttachmentRow
}

export function deleteAttachment(db: OpsDatabase, id: string): boolean {
  return db.delete(attachments).where(eq(attachments.id, id)).run().changes > 0
}

export function getContextRef(db: OpsDatabase, id: string): ContextRefRow | null {
  return (
    (db.select().from(contextRefs).where(eq(contextRefs.id, id)).get() as
      ContextRefRow | undefined) ?? null
  )
}

export interface CreateContextRefInput {
  refId: string
  sessionId: string
  runId?: string | null
  kind?: string
  label?: string | null
  preview: string
  sizeBytes: number
  storedBytes: number
  storagePath: string
  expiresAt?: string | null
}

export function createContextRef(db: OpsDatabase, input: CreateContextRefInput): ContextRefRow {
  const existing = getContextRef(db, input.refId)
  if (existing) return existing
  db.insert(contextRefs)
    .values({
      id: input.refId,
      sessionId: input.sessionId,
      runId: input.runId ?? null,
      kind: input.kind ?? 'tool_result',
      label: input.label ?? null,
      preview: input.preview,
      sizeBytes: input.sizeBytes,
      storedBytes: input.storedBytes,
      storagePath: input.storagePath,
      expiresAt: input.expiresAt ?? null,
    })
    .run()
  return getContextRef(db, input.refId) as ContextRefRow
}

export function deleteContextRef(db: OpsDatabase, id: string): boolean {
  return db.delete(contextRefs).where(eq(contextRefs.id, id)).run().changes > 0
}

export function listExpiredContextRefs(db: OpsDatabase, now: string, limit = 500): ContextRefRow[] {
  return db
    .select()
    .from(contextRefs)
    .where(lte(contextRefs.expiresAt, now))
    .orderBy(asc(contextRefs.createdAt))
    .limit(Math.max(1, Math.min(limit, 1000)))
    .all() as ContextRefRow[]
}

export function listSessionContextRefs(db: OpsDatabase, sessionId: string): ContextRefRow[] {
  return db
    .select()
    .from(contextRefs)
    .where(eq(contextRefs.sessionId, sessionId))
    .orderBy(asc(contextRefs.createdAt))
    .all() as ContextRefRow[]
}

export function contextRefTotalBytes(db: OpsDatabase): number {
  const row = db
    .select({ value: sql<number>`coalesce(sum(${contextRefs.storedBytes}), 0)` })
    .from(contextRefs)
    .get() as { value: number } | undefined
  return Number(row?.value ?? 0)
}

export function listOldestContextRefs(db: OpsDatabase, limit = 200): ContextRefRow[] {
  return db
    .select()
    .from(contextRefs)
    .orderBy(asc(contextRefs.createdAt), asc(contextRefs.id))
    .limit(Math.max(1, Math.min(limit, 500)))
    .all() as ContextRefRow[]
}

export function listFileCheckpoints(db: OpsDatabase, sessionId: string): FileCheckpointRow[] {
  return db
    .select()
    .from(fileCheckpoints)
    .where(eq(fileCheckpoints.sessionId, sessionId))
    .orderBy(desc(fileCheckpoints.createdAt))
    .all() as FileCheckpointRow[]
}

export function getFileCheckpoint(db: OpsDatabase, id: string): FileCheckpointRow | null {
  return (
    (db.select().from(fileCheckpoints).where(eq(fileCheckpoints.id, id)).get() as
      FileCheckpointRow | undefined) ?? null
  )
}

export function markFileCheckpointRestored(db: OpsDatabase, id: string): void {
  db.update(fileCheckpoints)
    .set({ status: 'restored', restoredAt: sqliteNow() })
    .where(eq(fileCheckpoints.id, id))
    .run()
}

export function listUsageRows(db: OpsDatabase, sessionId?: string): UsageRow[] {
  const base = db.select().from(usageRecords)
  const query = sessionId ? base.where(eq(usageRecords.sessionId, sessionId)) : base
  return query.all() as UsageRow[]
}

export function listOtpCredentials(db: OpsDatabase): Array<typeof otpCredentials.$inferSelect> {
  return db.select().from(otpCredentials).orderBy(asc(otpCredentials.name)).all() as Array<
    typeof otpCredentials.$inferSelect
  >
}
