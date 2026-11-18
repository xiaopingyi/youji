import {
  setJobProgress,
  type AgentEndpointRow,
  type AgentJobRow,
  type OpsDatabase,
} from '@ops-agent/core-db'
import {
  AgentJobError,
  appendOutputFor,
  authenticate,
  claimJobFor,
  enroll as enrollEndpoint,
  heartbeat as heartbeatEndpoint,
  jobStatusFor,
  refreshSession,
  submitResultFor,
} from '@ops-agent/core-agent'

/**
 * Agent 协议 Service（RPC Goal R1）。
 *
 * 被控端通过 RPC 完成注册、心跳、领任务与回报执行过程；
 * 方法全部接收带 token 的 payload，与 REST `/api/agent/*` 路由一一对应，
 * 因此返回 snake_case DTO，字段与 REST 视图保持一致。
 * 令牌校验与任务归属校验复用 `@ops-agent/core-agent` 的 transport 函数，
 * 鉴权失败抛 AgentAuthError，任务非法抛 AgentJobError。
 */

export interface AgentTokenPayload {
  /** Agent 会话令牌（enroll 时为一次性注册令牌）。 */
  token?: string | null
}

export interface AgentEnrollPayload extends AgentTokenPayload {
  hostname?: string | null
  agent_version?: string | null
  capabilities?: Record<string, unknown> | null
}

export type AgentHeartbeatPayload = AgentEnrollPayload

export interface AgentJobPayload extends AgentTokenPayload {
  job_id?: string
}

export interface AgentJobOutputPayload extends AgentJobPayload {
  chunk?: string
}

export interface AgentJobProgressPayload extends AgentJobPayload {
  uploaded?: number
}

export interface AgentJobResultPayload extends AgentJobPayload {
  status?: string
  exit_code?: number | null
  stdout?: string | null
  stderr?: string | null
  error?: string | null
  truncated?: boolean
}

export interface AgentEndpointView {
  id: string
  workspace_id: string
  name: string
  server_alias: string
  status: string
  token_prefix: string | null
  token_expires_at: string | null
  enrollment_prefix: string | null
  enrollment_expires_at: string | null
  enrolled_at: string | null
  hostname: string | null
  agent_version: string | null
  capabilities: Record<string, unknown>
  last_seen_at: string | null
  created_at: string
  updated_at: string
}

export interface AgentJobView {
  id: string
  endpoint_id: string
  workspace_id: string
  server_alias: string
  kind: string
  session_key: string | null
  command: string
  timeout_seconds: number
  max_output_chars: number
  status: string
  exit_code: number | null
  stdout: string | null
  stderr: string | null
  error: string | null
  truncated: boolean
  created_at: string
  claimed_at: string | null
  finished_at: string | null
  expires_at: string | null
}

/** 上传任务的 payload 清单，对应 REST `/api/agent/jobs/:jobId/upload`。 */
export interface AgentUploadManifest {
  remote_path: string | null
  temp_path: string | null
  total_bytes: number
  sha256: string | null
  resume: boolean
  mode: number
}

export interface AgentEnrollResult {
  endpoint: AgentEndpointView
  /** 新的会话令牌，明文只在这里出现一次。 */
  session_token: string
  expires_at: string | null
}

export interface AgentSessionResult {
  endpoint: AgentEndpointView
  session_token: string
}

export interface AgentJobEnvelope {
  job: AgentJobView
}

export interface AgentClaimResult {
  job: AgentJobView | null
}

export interface AgentProtocolService {
  enroll(payload?: AgentEnrollPayload): AgentEnrollResult
  heartbeat(payload?: AgentHeartbeatPayload): { endpoint: AgentEndpointView }
  refresh(payload?: AgentTokenPayload): AgentSessionResult
  me(payload?: AgentTokenPayload): { endpoint: AgentEndpointView }
  claim(payload?: AgentTokenPayload): AgentClaimResult
  jobGet(payload?: AgentJobPayload): AgentJobEnvelope
  jobOutput(payload?: AgentJobOutputPayload): AgentJobEnvelope
  jobProgress(payload?: AgentJobProgressPayload): AgentJobEnvelope
  jobResult(payload?: AgentJobResultPayload): AgentJobEnvelope
  jobUpload(payload?: AgentJobPayload): AgentUploadManifest
}

function endpointView(row: AgentEndpointRow): AgentEndpointView {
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
    capabilities: (row.capabilities as Record<string, unknown> | null) ?? {},
    last_seen_at: row.lastSeenAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

function jobView(row: AgentJobRow): AgentJobView {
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

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function finiteNumber(value: unknown, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function uploadManifest(job: AgentJobRow): AgentUploadManifest {
  const payload = (job.payload ?? {}) as Record<string, unknown>
  return {
    remote_path: stringOrNull(payload.remote_path),
    temp_path: stringOrNull(payload.temp_path),
    total_bytes: finiteNumber(payload.total_bytes, 0),
    sha256: stringOrNull(payload.sha256),
    resume: Boolean(payload.resume),
    mode: finiteNumber(payload.mode, 0o644),
  }
}

export function createAgentProtocolService(db: OpsDatabase): AgentProtocolService {
  return {
    enroll(payload = {}) {
      const result = enrollEndpoint(db, {
        token: String(payload.token ?? ''),
        hostname: payload.hostname ?? null,
        agentVersion: payload.agent_version ?? null,
        capabilities: payload.capabilities ?? null,
      })
      return {
        endpoint: endpointView(result.endpoint),
        session_token: result.sessionToken,
        expires_at: result.endpoint.tokenExpiresAt,
      }
    },

    heartbeat(payload = {}) {
      const endpoint = heartbeatEndpoint(db, {
        token: payload.token ?? null,
        hostname: payload.hostname ?? null,
        agentVersion: payload.agent_version ?? null,
        capabilities: payload.capabilities ?? null,
      })
      return { endpoint: endpointView(endpoint) }
    },

    refresh(payload = {}) {
      const result = refreshSession(db, payload.token ?? null)
      return {
        endpoint: endpointView(result.endpoint),
        session_token: result.sessionToken,
      }
    },

    me(payload = {}) {
      return { endpoint: endpointView(authenticate(db, payload.token ?? null)) }
    },

    claim(payload = {}) {
      const job = claimJobFor(db, payload.token ?? null)
      return { job: job ? jobView(job) : null }
    },

    jobGet(payload = {}) {
      const job = jobStatusFor(db, payload.token ?? null, String(payload.job_id ?? ''))
      return { job: jobView(job) }
    },

    jobOutput(payload = {}) {
      const job = appendOutputFor(
        db,
        payload.token ?? null,
        String(payload.job_id ?? ''),
        String(payload.chunk ?? ''),
      )
      return { job: jobView(job) }
    },

    jobProgress(payload = {}) {
      const job = jobStatusFor(db, payload.token ?? null, String(payload.job_id ?? ''))
      const manifest = uploadManifest(job)
      const uploaded = Math.max(
        0,
        Math.min(finiteNumber(payload.uploaded, 0), manifest.total_bytes),
      )
      const updated = setJobProgress(db, job.id, uploaded)
      if (!updated) throw new AgentJobError('任务不存在或不属于当前端点')
      return { job: jobView(updated) }
    },

    jobResult(payload = {}) {
      const job = submitResultFor(db, payload.token ?? null, String(payload.job_id ?? ''), {
        status: String(payload.status ?? ''),
        exitCode: payload.exit_code ?? null,
        stdout: payload.stdout ?? null,
        stderr: payload.stderr ?? null,
        error: payload.error ?? null,
        truncated: Boolean(payload.truncated),
      })
      return { job: jobView(job) }
    },

    jobUpload(payload = {}) {
      const job = jobStatusFor(db, payload.token ?? null, String(payload.job_id ?? ''))
      return uploadManifest(job)
    },
  }
}
