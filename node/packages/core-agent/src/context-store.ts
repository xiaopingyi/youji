import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'

import {
  contextRefTotalBytes,
  createContextRef,
  deleteContextRef,
  getContextRef,
  listExpiredContextRefs,
  listOldestContextRefs,
  listSessionContextRefs,
  type OpsDatabase,
} from '@ops-agent/core-db'

/** 上下文引用存档：大工具结果 gzip 落盘，支持按 ref 取回与保留期清理。 */

export const DEFAULT_THRESHOLD_BYTES = 8192
const PREVIEW_HEAD_CHARS = 1600
const PREVIEW_TAIL_CHARS = 400
const DEFAULT_RETENTION_DAYS = 30
const DEFAULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024
const REF_PREFIX = 'ctx_'

export class ContextRefError extends Error {}
export class ContextRefNotFound extends ContextRefError {}
export class ContextRefExpired extends ContextRefError {}

export interface StoredResult {
  content: string
  ref: string | null
  sizeBytes: number
  truncated: boolean
}

export function contextRefRoot(): string {
  const configured = process.env.OPS_AGENT_CONTEXT_REF_DIR?.trim()
  const root =
    configured ||
    join(process.env.OPS_AGENT_DATA_DIR?.trim() || join(homedir(), '.ops-agent'), 'context_refs')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  return root
}

function preview(content: string): string {
  if (content.length <= PREVIEW_HEAD_CHARS + PREVIEW_TAIL_CHARS) return content
  const omitted = content.length - PREVIEW_HEAD_CHARS - PREVIEW_TAIL_CHARS
  return `${content.slice(0, PREVIEW_HEAD_CHARS)}\n…（中间省略 ${omitted} 字符）…\n${content.slice(-PREVIEW_TAIL_CHARS)}`
}

export function makeContextRef(runId: string | null, callId: string): string {
  const digest = createHash('sha256')
    .update(`${runId ?? ''}:${callId}`)
    .digest('hex')
  return `${REF_PREFIX}${digest.slice(0, 24)}`
}

function sqliteNowAt(date: Date): string {
  return date
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
}

export function archiveToolResult(
  db: OpsDatabase,
  input: {
    sessionId: string
    runId: string | null
    callId: string
    content: string
    kind?: string
    label?: string | null
  },
): StoredResult {
  const sizeBytes = Buffer.byteLength(input.content, 'utf8')
  if (sizeBytes < DEFAULT_THRESHOLD_BYTES) {
    return { content: input.content, ref: null, sizeBytes, truncated: false }
  }
  const ref = makeContextRef(input.runId, input.callId)
  const root = contextRefRoot()
  const path = join(root, `${ref}.json.gz`)
  const existing = getContextRef(db, ref)
  if (existing && existsSync(existing.storagePath)) {
    // 重放同一 call 时保留首次存档，避免重复写入。
    return {
      content: existing.preview || preview(input.content),
      ref,
      sizeBytes: Number(existing.sizeBytes || sizeBytes),
      truncated: true,
    }
  }
  const document = Buffer.from(
    JSON.stringify({
      ref,
      session_id: input.sessionId,
      run_id: input.runId,
      call_id: input.callId,
      kind: input.kind ?? 'tool_result',
      label: input.label ?? null,
      content: input.content,
    }),
    'utf8',
  )
  const temporary = `${path}.tmp`
  writeFileSync(temporary, gzipSync(document), { mode: 0o600 })
  renameSync(temporary, path)
  createContextRef(db, {
    refId: ref,
    sessionId: input.sessionId,
    runId: input.runId,
    kind: input.kind ?? 'tool_result',
    label: input.label ?? null,
    preview: preview(input.content),
    sizeBytes,
    storedBytes: statSync(path).size,
    storagePath: path,
    expiresAt: sqliteNowAt(new Date(Date.now() + DEFAULT_RETENTION_DAYS * 24 * 60 * 60 * 1000)),
  })
  enforceContextRefCapacity(db)
  return { content: preview(input.content), ref, sizeBytes, truncated: true }
}

export function readContextRefContent(
  db: OpsDatabase,
  ref: string,
  sessionId?: string | null,
): string {
  const record = getContextRef(db, ref)
  if (!record) throw new ContextRefNotFound(`上下文引用不存在：${ref}`)
  if (sessionId && record.sessionId !== sessionId) {
    throw new ContextRefNotFound(`上下文引用不属于当前会话：${ref}`)
  }
  if (record.expiresAt && record.expiresAt <= sqliteNowAt(new Date())) {
    throw new ContextRefExpired(`上下文引用已超过保留期并被清理：${ref}`)
  }
  if (!existsSync(record.storagePath)) {
    throw new ContextRefNotFound(`上下文引用文件已丢失：${ref}`)
  }
  try {
    const document = JSON.parse(gunzipSync(readFileSync(record.storagePath)).toString('utf8')) as {
      content?: unknown
    }
    if (typeof document.content !== 'string') {
      throw new ContextRefNotFound(`上下文引用内容无效：${ref}`)
    }
    return document.content
  } catch (error) {
    if (error instanceof ContextRefError) throw error
    throw new ContextRefNotFound(`上下文引用无法读取：${ref}`)
  }
}

export function cleanupExpiredContextRefs(db: OpsDatabase, now = new Date()): number {
  let removed = 0
  for (const record of listExpiredContextRefs(db, sqliteNowAt(now), 500)) {
    try {
      if (existsSync(record.storagePath)) unlinkSync(record.storagePath)
    } catch {
      // 文件删除失败仍清理记录，避免无限堆积。
    }
    if (deleteContextRef(db, record.id)) removed += 1
  }
  return removed
}

export function enforceContextRefCapacity(
  db: OpsDatabase,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
): number {
  if (maxTotalBytes <= 0) return 0
  let total = contextRefTotalBytes(db)
  if (total <= maxTotalBytes) return 0
  let removed = 0
  for (const record of listOldestContextRefs(db, 200)) {
    if (total <= maxTotalBytes) break
    try {
      if (existsSync(record.storagePath)) unlinkSync(record.storagePath)
    } catch {
      // 忽略单个文件删除失败。
    }
    if (deleteContextRef(db, record.id)) {
      total -= Number(record.storedBytes ?? 0)
      removed += 1
    }
  }
  return removed
}

export function deleteSessionContextRefs(db: OpsDatabase, sessionId: string): number {
  let removed = 0
  for (const record of listSessionContextRefs(db, sessionId)) {
    try {
      if (existsSync(record.storagePath)) unlinkSync(record.storagePath)
    } catch {
      // 忽略单个文件删除失败。
    }
    if (deleteContextRef(db, record.id)) removed += 1
  }
  return removed
}
