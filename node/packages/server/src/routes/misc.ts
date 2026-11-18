import {
  getContextRef,
  getFileCheckpoint,
  getSession,
  listFileCheckpoints,
  markFileCheckpointRestored,
  type OpsDatabase,
} from '@ops-agent/core-db'
import type { FastifyInstance } from 'fastify'
import { readFile, writeFile } from 'node:fs/promises'
import { gunzipSync } from 'node:zlib'

import { usageAlerts, usageSummary } from '@ops-agent/core-app'

import { HttpError, iso } from '../views'

export function registerMiscRoutes(app: FastifyInstance, db: OpsDatabase): void {
  app.get('/api/usage/summary', async (request: any) => {
    const sessionId =
      typeof request.query?.session_id === 'string' ? request.query.session_id : undefined
    const days = Number(request.query?.days ?? 7)
    return usageSummary(db, {
      ...(Number.isFinite(days) ? { days } : {}),
      ...(sessionId ? { sessionId } : {}),
    })
  })

  app.get('/api/usage/alerts', async () => usageAlerts(db))

  app.get('/api/context-refs/:refId', async (request: any) => {
    const row = getContextRef(db, String(request.params.refId))
    if (!row) throw new HttpError(404, '上下文引用不存在')
    let content = row.preview ?? ''
    try {
      const raw = await readFile(row.storagePath)
      content = row.storagePath.endsWith('.gz')
        ? gunzipSync(raw).toString('utf8')
        : raw.toString('utf8')
    } catch {
      content = row.preview ?? ''
    }
    return {
      id: row.id,
      session_id: row.sessionId,
      run_id: row.runId ?? null,
      kind: row.kind,
      label: row.label ?? null,
      preview: row.preview,
      size_bytes: row.sizeBytes,
      stored_bytes: row.storedBytes,
      content,
      created_at: iso(row.createdAt),
      expires_at: iso(row.expiresAt),
    }
  })

  app.get('/api/sessions/:sessionId/file-checkpoints', async (request: any) => {
    const sessionId = String(request.params.sessionId)
    if (!getSession(db, sessionId)) throw new HttpError(404, '会话不存在')
    return listFileCheckpoints(db, sessionId)
  })

  app.get('/api/file-checkpoints/:checkpointId/diff', async (request: any) => {
    const row = getFileCheckpoint(db, String(request.params.checkpointId))
    if (!row) throw new HttpError(404, '文件检查点不存在')
    return {
      id: row.id,
      path: row.path,
      operation: row.operation,
      before_exists: row.beforeExists,
      before_sha256: row.beforeSha256,
      after_sha256: row.afterSha256,
      before_content: row.beforeContent,
      size_bytes: row.sizeBytes,
      status: row.status,
      created_at: iso(row.createdAt),
    }
  })

  app.post('/api/file-checkpoints/:checkpointId/restore', async (request: any) => {
    const row = getFileCheckpoint(db, String(request.params.checkpointId))
    if (!row) throw new HttpError(404, '文件检查点不存在')
    if (process.env.OPS_AGENT_ALLOW_CHECKPOINT_RESTORE !== '1') {
      throw new HttpError(409, '文件恢复需要显式开启 OPS_AGENT_ALLOW_CHECKPOINT_RESTORE')
    }
    if (!row.beforeExists || row.beforeContent === null) {
      throw new HttpError(400, '该检查点没有可恢复的原始内容')
    }
    await writeFile(row.path, row.beforeContent, { mode: row.beforeMode ?? 0o644 })
    markFileCheckpointRestored(db, row.id)
    return { id: row.id, restored: true, path: row.path }
  })
}
