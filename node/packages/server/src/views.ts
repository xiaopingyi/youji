import { randomUUID } from 'node:crypto'
import { inArray } from 'drizzle-orm'

import { attachments, listSessionEvents, type OpsDatabase } from '@ops-agent/core-db'

export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message)
    this.name = 'HttpError'
  }
}

export function newSessionId(): string {
  return randomUUID()
}

export interface AttachmentView {
  id: string
  session_id: string
  filename: string
  content_type: string | null
  size: number
  has_text: boolean
  created_at: string | null
}

export function attachmentViews(db: OpsDatabase, ids: string[]): AttachmentView[] {
  if (ids.length === 0) return []
  const rows = db.select().from(attachments).where(inArray(attachments.id, ids)).all()
  const byId = new Map(rows.map((row) => [row.id, row]))
  return ids
    .map((id) => byId.get(id))
    .filter((row): row is NonNullable<typeof row> => Boolean(row))
    .map((row) => ({
      id: row.id,
      session_id: row.sessionId,
      filename: row.filename,
      content_type: row.contentType ?? null,
      size: row.size,
      has_text: Boolean(row.textContent),
      created_at: iso(row.createdAt),
    }))
}

export function iso(value: string | null | undefined): string | null {
  if (!value) return null
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)) {
    return `${value.replace(' ', 'T')}+00:00`
  }
  return value
}

export interface MessageRowLike {
  id: string | number
  role: string
  content: string
  attachmentIds?: string[] | null
  createdAt?: string | null
}

/** 从会话事件还原助手消息所属 run（Python assistant_message_run_ids 同语义）。 */
export function assistantRunIds(db: OpsDatabase, sessionId: string): Map<number, string> {
  const result = new Map<number, string>()
  for (const event of listSessionEvents(db, sessionId)) {
    if (event.kind !== 'message' || event.role !== 'assistant' || !event.runId) continue
    const payload = event.payload as Record<string, unknown> | null
    const messageId = Number(payload?.message_id)
    if (Number.isFinite(messageId)) result.set(messageId, event.runId)
  }
  return result
}

/** 会话消息视图：REST 与 RPC 必须同形，前端按 attachments 数组渲染。 */
export function messageView(db: OpsDatabase, row: MessageRowLike, runIds?: Map<number, string>) {
  return {
    id: row.id,
    role: row.role,
    content: row.content,
    attachment_ids: row.attachmentIds ?? [],
    attachments: attachmentViews(db, row.attachmentIds ?? []),
    run_id: runIds?.get(Number(row.id)) ?? null,
    usage: null,
    feedback: null,
    created_at: iso(row.createdAt),
  }
}

export function messageViews(db: OpsDatabase, rows: MessageRowLike[], sessionId?: string) {
  const runIds = sessionId ? assistantRunIds(db, sessionId) : undefined
  return rows.map((row) => messageView(db, row, runIds))
}
