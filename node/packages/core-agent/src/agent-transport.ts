import { createHash, randomBytes } from 'node:crypto'

import {
  appendJobOutput,
  claimJob,
  createEndpoint,
  expireJobs,
  findEndpointByEnrollmentHash,
  findEndpointByTokenHash,
  finishJob,
  getEndpoint,
  getJob,
  updateEndpoint,
  type AgentEndpointRow,
  type AgentJobRow,
  type OpsDatabase,
} from '@ops-agent/core-db'

export const ENROLLMENT_TTL_HOURS = 24
export const SESSION_TTL_HOURS = 24
export const DEFAULT_JOB_TIMEOUT_SECONDS = 15
export const DEFAULT_MAX_OUTPUT_CHARS = 20000

export class AgentAuthError extends Error {
  readonly statusCode: number
  constructor(message: string, statusCode = 401) {
    super(message)
    this.name = 'AgentAuthError'
    this.statusCode = statusCode
  }
}

export class AgentJobError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AgentJobError'
  }
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

export function issueToken(): { token: string; hash: string; prefix: string } {
  const token = randomBytes(32).toString('base64url')
  return { token, hash: hashToken(token), prefix: token.slice(0, 8) }
}

function sqliteIn(hours: number): string {
  return new Date(Date.now() + hours * 3600_000)
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
}

function normalizeNow(): string {
  return new Date()
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
}

export function createEndpointWithToken(
  db: OpsDatabase,
  input: {
    workspaceId: string
    name: string
    serverAlias: string
    ttlHours?: number | null
  },
): { endpoint: AgentEndpointRow; token: string } {
  const { token, hash, prefix } = issueToken()
  const endpoint = createEndpoint(db, {
    workspaceId: input.workspaceId,
    name: input.name,
    serverAlias: input.serverAlias,
    status: 'pending',
    enrollmentHash: hash,
    enrollmentPrefix: prefix,
    enrollmentExpiresAt:
      input.ttlHours === null
        ? null
        : sqliteIn(Math.max(1, Math.min(input.ttlHours ?? ENROLLMENT_TTL_HOURS, 720))),
  })
  return { endpoint, token }
}

export function authenticate(db: OpsDatabase, token: string | null | undefined): AgentEndpointRow {
  const raw = String(token ?? '').trim()
  if (!raw) throw new AgentAuthError('缺少 Agent 会话令牌')
  const endpoint = findEndpointByTokenHash(db, hashToken(raw))
  if (!endpoint) throw new AgentAuthError('Agent 会话令牌无效')
  if (endpoint.status === 'disabled') throw new AgentAuthError('Agent 端点已停用', 403)
  if (endpoint.status !== 'active') throw new AgentAuthError('Agent 端点尚未完成注册', 403)
  if (!endpoint.tokenExpiresAt || endpoint.tokenExpiresAt <= normalizeNow()) {
    throw new AgentAuthError('Agent 会话令牌已过期，请重新注册', 403)
  }
  return endpoint
}

export function enroll(
  db: OpsDatabase,
  input: {
    token: string
    hostname?: string | null
    agentVersion?: string | null
    capabilities?: Record<string, unknown> | null
  },
): { endpoint: AgentEndpointRow; sessionToken: string } {
  const raw = String(input.token ?? '').trim()
  if (!raw) throw new AgentAuthError('注册令牌不能为空')
  const endpoint = findEndpointByEnrollmentHash(db, hashToken(raw))
  if (!endpoint) throw new AgentAuthError('注册令牌无效或已被使用')
  if (endpoint.status === 'disabled') throw new AgentAuthError('Agent 端点已停用', 403)
  if (endpoint.enrollmentExpiresAt && endpoint.enrollmentExpiresAt <= normalizeNow()) {
    throw new AgentAuthError('注册令牌已过期，请重新签发', 403)
  }

  const session = issueToken()
  const now = normalizeNow()
  const updated = updateEndpoint(db, endpoint.id, {
    status: 'active',
    tokenHash: session.hash,
    tokenPrefix: session.prefix,
    tokenExpiresAt: sqliteIn(SESSION_TTL_HOURS),
    enrollmentHash: null,
    enrollmentPrefix: null,
    enrollmentExpiresAt: null,
    enrolledAt: now,
    lastSeenAt: now,
    hostname: input.hostname ?? endpoint.hostname,
    agentVersion: input.agentVersion ?? endpoint.agentVersion,
    capabilities: input.capabilities ?? endpoint.capabilities,
  }) as AgentEndpointRow
  return { endpoint: updated, sessionToken: session.token }
}

export function heartbeat(
  db: OpsDatabase,
  input: {
    token: string | null | undefined
    hostname?: string | null
    agentVersion?: string | null
    capabilities?: Record<string, unknown> | null
  },
): AgentEndpointRow {
  const endpoint = authenticate(db, input.token)
  return updateEndpoint(db, endpoint.id, {
    lastSeenAt: normalizeNow(),
    ...(input.hostname ? { hostname: input.hostname.slice(0, 255) } : {}),
    ...(input.agentVersion ? { agentVersion: input.agentVersion.slice(0, 64) } : {}),
    ...(input.capabilities != null ? { capabilities: input.capabilities } : {}),
  }) as AgentEndpointRow
}

export function refreshSession(
  db: OpsDatabase,
  token: string | null | undefined,
): { endpoint: AgentEndpointRow; sessionToken: string } {
  const endpoint = authenticate(db, token)
  const session = issueToken()
  const updated = updateEndpoint(db, endpoint.id, {
    tokenHash: session.hash,
    tokenPrefix: session.prefix,
    tokenExpiresAt: sqliteIn(SESSION_TTL_HOURS),
    lastSeenAt: normalizeNow(),
  }) as AgentEndpointRow
  return { endpoint: updated, sessionToken: session.token }
}

export function claimJobFor(db: OpsDatabase, token: string | null | undefined): AgentJobRow | null {
  const endpoint = authenticate(db, token)
  expireJobs(db)
  return claimJob(db, endpoint.id)
}

export function jobStatusFor(
  db: OpsDatabase,
  token: string | null | undefined,
  jobId: string,
): AgentJobRow {
  const endpoint = authenticate(db, token)
  const job = getJob(db, jobId)
  if (!job || job.endpointId !== endpoint.id) {
    throw new AgentJobError('任务不存在或不属于当前端点')
  }
  return job
}

export function appendOutputFor(
  db: OpsDatabase,
  token: string | null | undefined,
  jobId: string,
  chunk: string,
): AgentJobRow {
  jobStatusFor(db, token, jobId)
  return appendJobOutput(db, jobId, chunk) as AgentJobRow
}

export function submitResultFor(
  db: OpsDatabase,
  token: string | null | undefined,
  jobId: string,
  input: {
    status: string
    exitCode?: number | null
    stdout?: string | null
    stderr?: string | null
    error?: string | null
    truncated?: boolean
  },
): AgentJobRow {
  const job = jobStatusFor(db, token, jobId)
  if (['succeeded', 'failed', 'timeout', 'cancelled'].includes(job.status)) return job
  if (job.status !== 'claimed') {
    throw new AgentJobError(`任务状态不允许上报结果：${job.status}`)
  }
  let status = String(input.status ?? '')
    .trim()
    .toLowerCase()
  if (!['succeeded', 'failed', 'timeout', 'cancelled'].includes(status)) {
    throw new AgentJobError('结果状态必须是 succeeded、failed 或 timeout')
  }
  if (status === 'succeeded' && input.exitCode != null && input.exitCode !== 0) {
    status = 'failed'
  }
  const limit = Math.max(1, job.maxOutputChars)
  const truncate = (value: string | null | undefined): [string | null, boolean] => {
    if (value == null) return [null, false]
    if (value.length <= limit) return [value, false]
    return [`${value.slice(0, Math.max(0, limit - 12))}\n...[输出已截断]`, true]
  }
  const [stdout, cutOut] = truncate(input.stdout)
  const [stderr, cutErr] = truncate(input.stderr)
  const [error, cutError] = truncate(input.error)
  return finishJob(db, jobId, {
    status,
    exitCode: input.exitCode ?? null,
    stdout,
    stderr,
    error: status === 'timeout' && !error ? '被控端执行超时' : error,
    truncated: Boolean(input.truncated) || cutOut || cutErr || cutError,
  }) as AgentJobRow
}

export function getEndpointOrThrow(db: OpsDatabase, id: string): AgentEndpointRow {
  const endpoint = getEndpoint(db, id)
  if (!endpoint) throw new AgentJobError('Agent 端点不存在')
  return endpoint
}
