import { createReadStream, existsSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { OpsDatabase } from '@ops-agent/core-db'
import { createRemoteToolExecutor, installAgentEndpoint } from '@ops-agent/core-app'
import type { FastifyInstance } from 'fastify'
import {
  AgentAuthError,
  AgentJobError,
  appendOutputFor,
  authenticate,
  claimJobFor,
  enroll,
  heartbeat,
  jobStatusFor,
  refreshSession,
  submitResultFor,
} from '@ops-agent/core-agent'
import { getEndpoint, listEndpoints, listJobs, setJobProgress } from '@ops-agent/core-db'

import { decryptSecret, encryptSecret } from '../secret-box'
import { HttpError } from '../views'

function bearer(request: any): string {
  const header = String(request.headers?.authorization ?? '')
  const [scheme, value = ''] = header.split(' ')
  if (scheme?.toLowerCase() !== 'bearer' || !value.trim()) {
    throw new HttpError(401, '缺少 Bearer 会话令牌')
  }
  return value.trim()
}

export function endpointView(row: any): Record<string, unknown> {
  return {
    id: row.id,
    workspace_id: row.workspaceId,
    name: row.name,
    server_alias: row.serverAlias,
    status: row.status,
    token_prefix: row.tokenPrefix,
    token_expires_at: row.tokenExpiresAt,
    enrollment_prefix: row.enrollmentPrefix,
    enrollment_expires_at: row.enrollmentExpiresAt,
    enrolled_at: row.enrolledAt,
    hostname: row.hostname,
    agent_version: row.agentVersion,
    capabilities: row.capabilities ?? {},
    last_seen_at: row.lastSeenAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

export function jobView(row: any): Record<string, unknown> {
  return {
    id: row.id,
    endpoint_id: row.endpointId,
    workspace_id: row.workspaceId,
    server_alias: row.serverAlias,
    kind: row.kind,
    session_key: row.sessionKey,
    command: row.command,
    timeout_seconds: row.timeoutSeconds,
    max_output_chars: row.maxOutputChars,
    status: row.status,
    exit_code: row.exitCode,
    stdout: row.stdout,
    stderr: row.stderr,
    error: row.error,
    truncated: row.truncated,
    created_at: row.createdAt,
    claimed_at: row.claimedAt,
    finished_at: row.finishedAt,
    expires_at: row.expiresAt,
  }
}

function transportError(error: unknown): never {
  if (error instanceof HttpError) throw error
  if (error instanceof AgentAuthError) {
    throw new HttpError(error.statusCode, error.message)
  }
  if (error instanceof AgentJobError) throw new HttpError(409, error.message)
  throw new HttpError(400, error instanceof Error ? error.message : String(error))
}

function agentClientPath(): string {
  const candidates = [
    process.env.OPS_AGENT_AGENT_CLIENT,
    join(process.cwd(), 'dist', 'agent-client.mjs'),
    join(process.cwd(), '.node-backend', 'agent-client.mjs'),
    join(dirname(fileURLToPath(import.meta.url)), 'agent-client.mjs'),
    resolve(process.cwd(), 'agent-client.mjs'),
  ].filter((value): value is string => Boolean(value))
  return candidates.find((candidate) => existsSync(candidate)) ?? ''
}

export function registerAgentRoutes(app: FastifyInstance, db: OpsDatabase): void {
  const remoteExecutor = createRemoteToolExecutor({
    db,
    encrypt: encryptSecret,
    decrypt: decryptSecret,
  })

  app.post('/api/ops/agent-endpoints/install', async (request: any) => {
    const body = request.body ?? {}
    const endpointId = String(body.endpoint_id ?? '').trim()
    const serverUrl = String(body.server_url ?? '').trim()
    const enrollmentToken = String(body.enrollment_token ?? '').trim()
    if (!endpointId || !serverUrl || !enrollmentToken) {
      throw new HttpError(422, 'endpoint_id、server_url、enrollment_token 不能为空')
    }
    return installAgentEndpoint(db, remoteExecutor, {
      endpointId,
      serverUrl,
      enrollmentToken,
      agentClientPath: agentClientPath(),
    })
  })

  app.post('/api/agent/enroll', async (request: any) => {
    const body = request.body ?? {}
    try {
      const result = enroll(db, {
        token: String(body.token ?? ''),
        hostname: body.hostname ?? null,
        agentVersion: body.agent_version ?? null,
        capabilities: body.capabilities ?? null,
      })
      return {
        endpoint: endpointView(result.endpoint),
        session_token: result.sessionToken,
        expires_at: result.endpoint.tokenExpiresAt,
      }
    } catch (error) {
      transportError(error)
    }
  })

  app.post('/api/agent/heartbeat', async (request: any) => {
    const body = request.body ?? {}
    try {
      const endpoint = heartbeat(db, {
        token: bearer(request),
        hostname: body.hostname ?? null,
        agentVersion: body.agent_version ?? null,
        capabilities: body.capabilities ?? null,
      })
      return { endpoint: endpointView(endpoint) }
    } catch (error) {
      transportError(error)
    }
  })

  app.post('/api/agent/refresh', async (request: any) => {
    try {
      const result = refreshSession(db, bearer(request))
      return { endpoint: endpointView(result.endpoint), session_token: result.sessionToken }
    } catch (error) {
      transportError(error)
    }
  })

  app.get('/api/agent/me', async (request: any) => {
    try {
      const endpoint = authenticate(db, bearer(request))
      return { endpoint: endpointView(endpoint) }
    } catch (error) {
      transportError(error)
    }
  })

  app.post('/api/agent/jobs/claim', async (request: any) => {
    try {
      const token = bearer(request)
      const body =
        request.body && typeof request.body === 'object'
          ? (request.body as Record<string, unknown>)
          : {}
      const rawWait = Number(body.wait_seconds ?? 0)
      const waitMs = Number.isFinite(rawWait)
        ? Math.max(0, Math.min(Math.trunc(rawWait), 25)) * 1000
        : 0
      const deadline = Date.now() + waitMs
      let closed = false
      const onClose = () => {
        closed = true
      }
      request.raw?.once?.('close', onClose)
      try {
        while (true) {
          const job = claimJobFor(db, token)
          if (job || closed || Date.now() >= deadline) {
            return { job: job ? jobView(job) : null }
          }
          await new Promise((resolve) =>
            setTimeout(resolve, Math.min(250, Math.max(20, deadline - Date.now()))),
          )
        }
      } finally {
        request.raw?.off?.('close', onClose)
      }
    } catch (error) {
      transportError(error)
    }
  })

  app.get('/api/agent/jobs/:jobId', async (request: any) => {
    try {
      return { job: jobView(jobStatusFor(db, bearer(request), String(request.params.jobId))) }
    } catch (error) {
      transportError(error)
    }
  })

  app.get('/api/agent/jobs/:jobId/upload', async (request: any) => {
    try {
      const job = jobStatusFor(db, bearer(request), String(request.params.jobId))
      const payload = (job.payload ?? {}) as Record<string, unknown>
      return {
        remote_path: payload.remote_path ?? null,
        temp_path: payload.temp_path ?? null,
        total_bytes: Number(payload.total_bytes ?? 0),
        sha256: payload.sha256 ?? null,
        resume: Boolean(payload.resume),
        mode: Number(payload.mode ?? 0o644),
      }
    } catch (error) {
      transportError(error)
    }
  })

  app.get('/api/agent/jobs/:jobId/data', async (request: any, reply: any) => {
    try {
      const job = jobStatusFor(db, bearer(request), String(request.params.jobId))
      const payload = (job.payload ?? {}) as Record<string, unknown>
      if (job.kind !== 'file_upload' || typeof payload.local_path !== 'string') {
        throw new HttpError(404, '任务没有可下载的上传数据')
      }
      const offset = Math.max(0, Math.trunc(Number(request.query?.offset ?? 0)) || 0)
      const size = statSync(payload.local_path).size
      const start = Math.min(offset, size)
      reply.header('content-type', 'application/octet-stream')
      reply.header('content-length', String(size - start))
      return reply.send(createReadStream(payload.local_path, { start }))
    } catch (error) {
      transportError(error)
    }
  })

  app.post('/api/agent/jobs/:jobId/output', async (request: any) => {
    const body = request.body ?? {}
    try {
      const job = appendOutputFor(
        db,
        bearer(request),
        String(request.params.jobId),
        String(body.chunk ?? ''),
      )
      return { job: jobView(job) }
    } catch (error) {
      transportError(error)
    }
  })

  app.post('/api/agent/jobs/:jobId/progress', async (request: any) => {
    const body = request.body ?? {}
    try {
      const job = jobStatusFor(db, bearer(request), String(request.params.jobId))
      const total = Number((job.payload as any)?.total_bytes ?? 0)
      const uploaded = Math.max(0, Math.min(Number(body.uploaded ?? 0), total))
      return { job: jobView(setJobProgress(db, job.id, uploaded)) }
    } catch (error) {
      transportError(error)
    }
  })

  app.post('/api/agent/jobs/:jobId/result', async (request: any) => {
    const body = request.body ?? {}
    try {
      const job = submitResultFor(db, bearer(request), String(request.params.jobId), {
        status: String(body.status ?? ''),
        exitCode: body.exit_code ?? null,
        stdout: body.stdout ?? null,
        stderr: body.stderr ?? null,
        error: body.error ?? null,
        truncated: Boolean(body.truncated),
      })
      return { job: jobView(job) }
    } catch (error) {
      transportError(error)
    }
  })

  app.get('/api/ops/agent-endpoints', async (request: any) => {
    const workspaceId =
      typeof request.query?.workspace_id === 'string' ? request.query.workspace_id : undefined
    return listEndpoints(db, workspaceId ? { workspaceId } : {}).map(endpointView)
  })

  app.get('/api/ops/agent-endpoints/:endpointId', async (request: any) => {
    const row = getEndpoint(db, String(request.params.endpointId))
    if (!row) throw new HttpError(404, 'Agent 端点不存在')
    return endpointView(row)
  })

  app.get('/api/ops/agent-endpoints/:endpointId/jobs', async (request: any) => {
    const id = String(request.params.endpointId)
    if (!getEndpoint(db, id)) throw new HttpError(404, 'Agent 端点不存在')
    return listJobs(db, { endpointId: id }).map(jobView)
  })
}
