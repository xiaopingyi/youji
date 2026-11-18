/**
 * 会话附件服务：落盘 + 数据库行的薄封装。
 *
 * 与 server 路由行为对齐：
 * - 单文件上限 10MB；单会话目录 OPS_AGENT_DATA_DIR/attachments/<sessionId>/；
 * - 文本类型（text/*、json、xml、yaml）额外保存前 200k 字符 textContent；
 * - 删除时先删磁盘文件，再删数据库行。
 */
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'

import {
  attachments,
  createAttachment,
  deleteAttachment,
  getAttachment,
  getSession,
  listAttachments,
  type AttachmentRow,
  type OpsDatabase,
} from '@ops-agent/core-db'

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
export const MAX_ATTACHMENT_TEXT_CHARS = 200_000
export const DEFAULT_ATTACHMENT_CONTENT_TYPE = 'application/octet-stream'

export interface CreateAttachmentServiceInput {
  filename: string
  contentType?: string | null
  dataBase64: string
}

export interface AttachmentDownload {
  path: string
  filename: string
  contentType: string
}

export interface AttachmentService {
  list(sessionId: string): AttachmentRow[]
  get(id: string): AttachmentRow | null
  remove(id: string): Promise<boolean>
  create(sessionId: string, input: CreateAttachmentServiceInput): Promise<AttachmentRow>
  downloadPath(id: string): AttachmentDownload
  readBinary(id: string): Promise<Buffer>
}

function dataDir(): string {
  return process.env.OPS_AGENT_DATA_DIR?.trim() || join(homedir(), '.ops-agent')
}

export function isTextualContentType(contentType: string | null | undefined): boolean {
  if (!contentType) return false
  return (
    contentType.startsWith('text/') ||
    contentType.includes('json') ||
    contentType.includes('xml') ||
    contentType.includes('yaml')
  )
}

export function createAttachmentService(db: OpsDatabase): AttachmentService {
  return {
    list(sessionId) {
      return listAttachments(db, sessionId)
    },
    get(id) {
      return getAttachment(db, id)
    },
    async remove(id) {
      const row = getAttachment(db, id)
      if (!row) return false
      if (row.storagePath) {
        await unlink(row.storagePath).catch(() => undefined)
      }
      return deleteAttachment(db, id)
    },
    async create(sessionId, input) {
      if (!getSession(db, sessionId)) throw new Error('会话不存在')
      const filename = String(input.filename ?? '').trim()
      if (!filename) throw new Error('filename 不能为空')
      const dataBase64 = String(input.dataBase64 ?? '')
      if (!dataBase64) throw new Error('data_base64 不能为空')
      const buffer = Buffer.from(dataBase64, 'base64')
      if (buffer.length > MAX_ATTACHMENT_BYTES) throw new Error('附件不能超过 10MB')

      const contentType = input.contentType ? String(input.contentType).slice(0, 128) : null
      const row = createAttachment(db, {
        sessionId,
        filename: filename.slice(0, 255),
        contentType,
        size: buffer.length,
        storagePath: null,
        textContent: isTextualContentType(contentType)
          ? buffer.toString('utf8').slice(0, MAX_ATTACHMENT_TEXT_CHARS)
          : null,
      })

      // 仓储自生成行 id；落盘文件名与行 id 一致，写失败时回滚行。
      const directory = join(dataDir(), 'attachments', sessionId)
      const storagePath = join(directory, row.id)
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 })
        await writeFile(storagePath, buffer, { mode: 0o600 })
      } catch (error) {
        deleteAttachment(db, row.id)
        throw error
      }
      db.update(attachments).set({ storagePath }).where(eq(attachments.id, row.id)).run()
      return getAttachment(db, row.id) ?? row
    },
    async readBinary(id) {
      const row = getAttachment(db, id)
      if (!row) throw new Error('附件不存在')
      if (!row.storagePath) throw new Error('附件内容已丢失')
      // 直接返回原始 Buffer（不经 Base64）：parentPort 侧以 ArrayBuffer 转移所有权，
      // REST 侧仍按 application/octet-stream 输出，满足契约 §5 的二进制通道约束。
      return readFile(row.storagePath)
    },
    downloadPath(id) {
      const row = getAttachment(db, id)
      if (!row) throw new Error('附件不存在')
      if (!row.storagePath) throw new Error('附件内容已丢失')
      return {
        path: row.storagePath,
        filename: row.filename,
        contentType: row.contentType || DEFAULT_ATTACHMENT_CONTENT_TYPE,
      }
    },
  }
}
