import {
  createAttachment,
  deleteAttachment,
  getAttachment,
  getSession,
  listAttachments,
  type OpsDatabase,
} from '@ops-agent/core-db'
import type { FastifyInstance } from 'fastify'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname, join } from 'node:path'

import { HttpError, iso } from '../views'

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
const MAX_TEXT_CHARS = 200_000
const IMAGE_CONTENT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
}

function resolveDownloadContentType(row: { contentType: string | null; filename: string }): string {
  const stored = row.contentType?.split(';')[0]?.trim().toLowerCase() ?? ''
  if (stored === 'image/jpg' || stored === 'image/pjpeg') return 'image/jpeg'
  if (stored && stored !== 'application/octet-stream') return row.contentType as string
  const inferred = IMAGE_CONTENT_TYPES[extname(row.filename).toLowerCase()]
  return inferred ?? row.contentType ?? 'application/octet-stream'
}

function isInlineRequested(query: unknown): boolean {
  const value = (query as { inline?: unknown } | undefined)?.inline
  return ['1', 'true', 'yes'].includes(String(value ?? '').trim().toLowerCase())
}

function dataDir(): string {
  return process.env.OPS_AGENT_DATA_DIR?.trim() || join(homedir(), '.ops-agent')
}

function isTextType(contentType: string | null): boolean {
  if (!contentType) return false
  return (
    contentType.startsWith('text/') ||
    contentType.includes('json') ||
    contentType.includes('xml') ||
    contentType.includes('yaml')
  )
}

function attachmentView(row: any) {
  return {
    id: row.id,
    session_id: row.sessionId,
    filename: row.filename,
    content_type: row.contentType ?? null,
    size: row.size,
    has_text: Boolean(row.textContent),
    created_at: iso(row.createdAt),
  }
}

export function registerAttachmentRoutes(app: FastifyInstance, db: OpsDatabase): void {
  app.get('/api/sessions/:sessionId/attachments', async (request: any) => {
    const sessionId = String(request.params.sessionId)
    if (!getSession(db, sessionId)) throw new HttpError(404, '会话不存在')
    return listAttachments(db, sessionId).map(attachmentView)
  })

  app.post(
    '/api/sessions/:sessionId/attachments',
    { bodyLimit: 16 * 1024 * 1024 },
    async (request: any, reply: any) => {
      const sessionId = String(request.params.sessionId)
      if (!getSession(db, sessionId)) throw new HttpError(404, '会话不存在')
      const body = request.body ?? {}
      const filename = String(body.filename ?? '').trim()
      if (!filename) throw new HttpError(422, 'filename 不能为空')
      const contentBase64 = String(body.data_base64 ?? '')
      if (!contentBase64) throw new HttpError(422, 'data_base64 不能为空')
      const buffer = Buffer.from(contentBase64, 'base64')
      if (buffer.length > MAX_ATTACHMENT_BYTES) throw new HttpError(422, '附件不能超过 10MB')

      const id = randomUUID()
      const directory = join(dataDir(), 'attachments', sessionId)
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const storagePath = join(directory, `${id}${extname(filename).slice(0, 16)}`)
      await writeFile(storagePath, buffer, { mode: 0o600 })
      const contentType = body.content_type ? String(body.content_type).slice(0, 128) : null
      const row = createAttachment(db, {
        sessionId,
        filename: filename.slice(0, 255),
        contentType,
        size: buffer.length,
        storagePath,
        textContent: isTextType(contentType)
          ? buffer.toString('utf8').slice(0, MAX_TEXT_CHARS)
          : null,
      })
      reply.code(201)
      return attachmentView(row)
    },
  )

  app.get('/api/attachments/:attachmentId/download', async (request: any, reply: any) => {
    const row = getAttachment(db, String(request.params.attachmentId))
    if (!row) throw new HttpError(404, '附件不存在')
    if (!row.storagePath) throw new HttpError(404, '附件内容已丢失')
    let data: Buffer
    try {
      data = await readFile(row.storagePath)
    } catch {
      throw new HttpError(404, '附件内容已丢失')
    }
    reply.header('content-type', resolveDownloadContentType(row))
    reply.header(
      'content-disposition',
      `${isInlineRequested(request.query) ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(row.filename)}`,
    )
    reply.header('x-content-type-options', 'nosniff')
    reply.header('cache-control', 'private, max-age=3600')
    return reply.send(data)
  })

  app.delete('/api/attachments/:attachmentId', async (request: any) => {
    const id = String(request.params.attachmentId)
    const row = getAttachment(db, id)
    if (!row) throw new HttpError(404, '附件不存在')
    if (row.storagePath) await unlink(row.storagePath).catch(() => undefined)
    deleteAttachment(db, id)
    return { id, deleted: true }
  })
}
