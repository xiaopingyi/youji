import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, isNull, or, sql, type SQL } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { documentChunks, documents } from '../schema.generated'
import { sqliteNow } from './runs'

export type DocumentRow = typeof documents.$inferSelect
export type DocumentChunkRow = typeof documentChunks.$inferSelect

/** 与 Python 端 DocumentCreateRequest 的默认值保持一致。 */
export const DEFAULT_DOCUMENT_VISIBILITY = 'public'

export interface ListDocumentsOptions {
  workspaceId?: string | null
  /** workspaceId 存在时是否同时返回全局文档（workspace_id IS NULL）。 */
  includeGlobal?: boolean
  includeArchived?: boolean
}

export interface CreateDocumentInput {
  title: string
  content: string
  workspaceId?: string | null
  visibility?: string
}

export interface ReplacementChunk {
  index: number
  text: string
  embedding?: number[]
}

export interface DocumentChunk {
  id: number
  documentId: string
  index: number
  text: string
  embedding: number[]
}

export interface SearchDocumentTextOptions {
  workspaceId?: string | null
}

function workspaceScope(workspaceId: string): SQL {
  return or(isNull(documents.workspaceId), eq(documents.workspaceId, workspaceId)) as SQL
}

export function listDocuments(db: OpsDatabase, options: ListDocumentsOptions = {}): DocumentRow[] {
  const conditions: SQL[] = []
  if (!options.includeArchived) conditions.push(isNull(documents.archivedAt))
  if (options.workspaceId) {
    conditions.push(
      options.includeGlobal === false
        ? eq(documents.workspaceId, options.workspaceId)
        : workspaceScope(options.workspaceId),
    )
  }
  const base = db.select().from(documents)
  const query = conditions.length ? base.where(and(...conditions)) : base
  return query.orderBy(desc(documents.createdAt)).all() as DocumentRow[]
}

export function getDocument(db: OpsDatabase, documentId: string): DocumentRow | null {
  return (
    (db.select().from(documents).where(eq(documents.id, documentId)).get() as
      DocumentRow | undefined) ?? null
  )
}

export function createDocument(db: OpsDatabase, input: CreateDocumentInput): DocumentRow {
  const id = randomUUID()
  db.insert(documents)
    .values({
      id,
      title: input.title,
      content: input.content,
      visibility: input.visibility ?? DEFAULT_DOCUMENT_VISIBILITY,
      workspaceId: input.workspaceId ?? null,
      projectAlias: null,
      chunkCount: 0,
      archivedAt: null,
    })
    .run()
  return getDocument(db, id) as DocumentRow
}

export interface UpdateDocumentInput {
  title?: string
  content?: string
  visibility?: string
}

/** 更新文档元数据/正文；正文切片由调用方在内容变化时重建。 */
export function updateDocument(
  db: OpsDatabase,
  documentId: string,
  patch: UpdateDocumentInput,
): DocumentRow | null {
  const existing = getDocument(db, documentId)
  if (!existing) return null
  db.update(documents)
    .set({
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.content !== undefined ? { content: patch.content } : {}),
      ...(patch.visibility !== undefined ? { visibility: patch.visibility } : {}),
    })
    .where(eq(documents.id, documentId))
    .run()
  return getDocument(db, documentId)
}

/** 删除文档及其全部 chunk，返回文档此前是否存在。 */
export function deleteDocument(db: OpsDatabase, documentId: string): boolean {
  return db.transaction((tx) => {
    const existing = tx
      .select({ id: documents.id })
      .from(documents)
      .where(eq(documents.id, documentId))
      .get()
    if (!existing) return false
    tx.delete(documentChunks).where(eq(documentChunks.documentId, documentId)).run()
    const result = tx.delete(documents).where(eq(documents.id, documentId)).run()
    return result.changes > 0
  }) as boolean
}

export function archiveDocument(db: OpsDatabase, documentId: string): DocumentRow | null {
  const existing = getDocument(db, documentId)
  if (!existing) return null
  db.update(documents).set({ archivedAt: sqliteNow() }).where(eq(documents.id, documentId)).run()
  return getDocument(db, documentId)
}

export function restoreDocument(db: OpsDatabase, documentId: string): DocumentRow | null {
  const existing = getDocument(db, documentId)
  if (!existing) return null
  db.update(documents).set({ archivedAt: null }).where(eq(documents.id, documentId)).run()
  return getDocument(db, documentId)
}

export function listChunks(db: OpsDatabase, documentId: string): DocumentChunk[] {
  const rows = db
    .select()
    .from(documentChunks)
    .where(eq(documentChunks.documentId, documentId))
    .orderBy(asc(documentChunks.seq))
    .all() as DocumentChunkRow[]
  return rows.map((row) => ({
    id: row.id,
    documentId: row.documentId,
    index: row.seq,
    text: row.content,
    embedding: (row.embedding as number[] | null) ?? [],
  }))
}

export function getDocumentChunk(db: OpsDatabase, chunkId: number): DocumentChunk | null {
  const row = db.select().from(documentChunks).where(eq(documentChunks.id, chunkId)).get() as
    DocumentChunkRow | undefined
  if (!row) return null
  return {
    id: row.id,
    documentId: row.documentId,
    index: row.seq,
    text: row.content,
    embedding: (row.embedding as number[] | null) ?? [],
  }
}

/** 事务内整体替换 chunk；embedding 由 json 模式序列化后写入 JSON 列。 */
export function replaceChunks(
  db: OpsDatabase,
  documentId: string,
  chunks: ReplacementChunk[],
): void {
  db.transaction((tx) => {
    tx.delete(documentChunks).where(eq(documentChunks.documentId, documentId)).run()
    if (chunks.length > 0) {
      tx.insert(documentChunks)
        .values(
          chunks.map((chunk) => ({
            documentId,
            seq: chunk.index,
            content: chunk.text,
            embedding: chunk.embedding ?? [],
          })),
        )
        .run()
    }
    tx.update(documents)
      .set({ chunkCount: chunks.length })
      .where(eq(documents.id, documentId))
      .run()
  })
}

function escapeLike(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
}

/**
 * 关键词粗筛：标题或正文命中任一 term 即返回文档。
 * 精确打分与排序由上层知识检索完成，这里只做 SQL LIKE 过滤。
 */
export function searchDocumentText(
  db: OpsDatabase,
  query: string,
  options: SearchDocumentTextOptions = {},
): DocumentRow[] {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term.length > 0)
  if (terms.length === 0) return []

  const conditions: SQL[] = [isNull(documents.archivedAt)]
  if (options.workspaceId) conditions.push(workspaceScope(options.workspaceId))
  for (const term of terms) {
    const pattern = `%${escapeLike(term)}%`
    conditions.push(
      sql`(lower(${documents.title}) like ${pattern} escape '\\' or lower(${documents.content}) like ${pattern} escape '\\')`,
    )
  }

  return db
    .select()
    .from(documents)
    .where(and(...conditions))
    .orderBy(desc(documents.createdAt))
    .all() as DocumentRow[]
}
