import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { and, eq } from 'drizzle-orm'

import {
  agentJobs,
  agentSessions,
  enqueueJob,
  getEndpoint,
  getJob,
  listEndpoints,
  sqliteNow,
  type AgentEndpointRow,
  type AgentJobRow,
  type OpsDatabase,
} from '@ops-agent/core-db'

/**
 * Agent 端点接管：别名注册了 active 端点时，run 命令改为下发任务给被控端。
 * 与 Python ops/agent_transport.py 对齐：支持 shell_session 的端点复用持久 shell，
 * 其余端点走一次性 command 任务；轮询任务到终态后返回输出。
 */

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'expired', 'timeout'])
const SESSION_IDLE_SECONDS = 600

export interface AgentDispatchOptions {
  command: string
  timeoutSeconds: number
  maxOutputChars: number
  isCancelled?: () => boolean
}

export function findEndpointForAlias(db: OpsDatabase, alias: string): AgentEndpointRow | null {
  const rows = listEndpoints(db).filter((row) => row.serverAlias === alias)
  return rows.find((row) => row.status === 'active') ?? rows[0] ?? null
}

function shellSessionSupported(endpoint: AgentEndpointRow): boolean {
  const caps = endpoint.capabilities as Record<string, unknown> | null
  return Boolean(caps && caps.shell_session)
}

function activeSession(db: OpsDatabase, endpointId: string) {
  const row = db
    .select()
    .from(agentSessions)
    .where(and(eq(agentSessions.endpointId, endpointId), eq(agentSessions.status, 'active')))
    .get()
  if (!row) return null
  const raw = String(row.lastUsedAt ?? '').replace(' ', 'T')
  // SQLite 时间没有时区标记，按 UTC 解析，避免本地时区把会话判成过期。
  const lastUsed = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(raw) ? raw : `${raw}Z`)
  if (Number.isFinite(lastUsed) && Date.now() - lastUsed > SESSION_IDLE_SECONDS * 1000) {
    db.update(agentSessions)
      .set({ status: 'closed', closedAt: sqliteNow() })
      .where(eq(agentSessions.id, row.id))
      .run()
    return null
  }
  return row
}

function touchSession(db: OpsDatabase, sessionId: string): void {
  db.update(agentSessions)
    .set({ lastUsedAt: sqliteNow() })
    .where(eq(agentSessions.id, sessionId))
    .run()
}

function jobOutput(job: AgentJobRow, maxOutputChars: number): string {
  const output = `${job.stdout ?? ''}${job.stderr ?? ''}`.trim()
  const fallback = output || String(job.error ?? '').trim() || '(无输出)'
  if (fallback.length <= maxOutputChars) return fallback
  const marker = '\n...[输出已截断]'
  return `${fallback.slice(0, Math.max(0, maxOutputChars - marker.length))}${marker}`
}

async function waitJob(
  db: OpsDatabase,
  job: AgentJobRow,
  options: { timeoutSeconds: number; maxOutputChars: number; isCancelled?: () => boolean },
): Promise<AgentJobRow> {
  const deadline = Date.now() + (options.timeoutSeconds + 5) * 1000
  for (;;) {
    const current = getJob(db, job.id)
    if (!current) throw new Error('Agent 任务记录丢失')
    if (TERMINAL.has(current.status)) return current
    if (options.isCancelled?.()) {
      db.update(agentJobs)
        .set({ status: 'cancelled', finishedAt: sqliteNow() })
        .where(eq(agentJobs.id, job.id))
        .run()
      throw new Error('运行已取消，Agent 命令已终止')
    }
    if (Date.now() >= deadline) {
      throw new Error('Agent 任务超时未返回结果')
    }
    await new Promise((resolve) => setTimeout(resolve, 120))
  }
}

async function ensureSession(
  db: OpsDatabase,
  endpoint: AgentEndpointRow,
  options: { timeoutSeconds: number; isCancelled?: () => boolean },
): Promise<{ id: string }> {
  const existing = activeSession(db, endpoint.id)
  if (existing) return existing
  const sessionId = randomUUID()
  const open = enqueueJob(db, {
    endpointId: endpoint.id,
    workspaceId: endpoint.workspaceId,
    serverAlias: endpoint.serverAlias,
    command: '',
    kind: 'session_open',
    sessionKey: sessionId,
    timeoutSeconds: Math.min(Math.max(5, options.timeoutSeconds), 15),
    maxOutputChars: 1000,
  })
  const opened = await waitJob(db, open, {
    timeoutSeconds: Math.min(Math.max(5, options.timeoutSeconds), 15),
    maxOutputChars: 1000,
    isCancelled: options.isCancelled,
  })
  if (opened.status !== 'succeeded') {
    throw new Error(jobOutput(opened, 1000))
  }
  db.insert(agentSessions)
    .values({
      id: sessionId,
      endpointId: endpoint.id,
      workspaceId: endpoint.workspaceId,
      serverAlias: endpoint.serverAlias,
      status: 'active',
      lastUsedAt: sqliteNow(),
    })
    .run()
  return { id: sessionId }
}

/** 别名是否被 Agent 端点接管（停用端点也算接管，避免绕过它走 SSH）。 */
export function agentOwnsAlias(db: OpsDatabase, alias: string): AgentEndpointRow | null {
  const endpoint = findEndpointForAlias(db, alias)
  if (!endpoint) return null
  return endpoint.status === 'active' || endpoint.status === 'disabled' ? endpoint : null
}

export async function runAgentCommand(
  db: OpsDatabase,
  alias: string,
  options: AgentDispatchOptions,
): Promise<string> {
  const endpoint = agentOwnsAlias(db, alias)
  if (!endpoint) throw new Error(`Agent 端点不存在：${alias}`)
  if (endpoint.status === 'disabled') throw new Error(`Agent 端点「${endpoint.name}」已停用`)
  let session: { id: string } | null = null
  try {
    if (shellSessionSupported(endpoint)) {
      session = await ensureSession(db, endpoint, options)
    }
    const job = enqueueJob(db, {
      endpointId: endpoint.id,
      workspaceId: endpoint.workspaceId,
      serverAlias: endpoint.serverAlias,
      command: options.command,
      kind: session ? 'session_exec' : 'command',
      ...(session ? { sessionKey: session.id } : {}),
      timeoutSeconds: options.timeoutSeconds,
      maxOutputChars: options.maxOutputChars,
    })
    const done = await waitJob(db, job, options)
    if (session) {
      if (done.status === 'succeeded') touchSession(db, session.id)
      else if (/session/i.test(String(done.error ?? ''))) {
        db.update(agentSessions)
          .set({ status: 'closed', closedAt: sqliteNow() })
          .where(eq(agentSessions.id, session.id))
          .run()
      }
    }
    if (done.status !== 'succeeded') {
      const output = jobOutput(done, options.maxOutputChars)
      throw new Error(
        `Agent 任务${done.status}${output && output !== '(无输出)' ? `：${output}` : ''}`,
      )
    }
    return jobOutput(done, options.maxOutputChars)
  } catch (error) {
    if (session) {
      try {
        const close = enqueueJob(db, {
          endpointId: endpoint.id,
          workspaceId: endpoint.workspaceId,
          serverAlias: endpoint.serverAlias,
          command: '',
          kind: 'session_close',
          sessionKey: session.id,
          timeoutSeconds: 5,
          maxOutputChars: 1000,
        })
        void waitJob(db, close, { timeoutSeconds: 5, maxOutputChars: 1000 }).catch(() => undefined)
      } catch {
        // 关闭失败不覆盖原始错误
      }
      db.update(agentSessions)
        .set({ status: 'closed', closedAt: sqliteNow() })
        .where(eq(agentSessions.id, session.id))
        .run()
    }
    throw error
  }
}

/**
 * 通过 Agent 端点上传文本文件：服务端暂存到 data 目录，任务里只暴露远端路径，
 * 文件内容由受令牌保护的 /api/agent/jobs/:id/data 按 offset 流式下发。
 */
export async function uploadToAgent(
  db: OpsDatabase,
  alias: string,
  input: {
    remotePath: string
    content?: string
    contentBase64?: string
    mode?: number
    isCancelled?: () => boolean
  },
): Promise<string> {
  const endpoint = agentOwnsAlias(db, alias)
  if (!endpoint) throw new Error(`Agent 端点不存在：${alias}`)
  if (endpoint.status === 'disabled') throw new Error(`Agent 端点「${endpoint.name}」已停用`)
  const caps = endpoint.capabilities as Record<string, unknown> | null
  if (!caps?.file_upload) throw new Error('该 Agent 端点不支持文件上传')
  const dataDir = process.env.OPS_AGENT_DATA_DIR?.trim() || join(homedir(), '.ops-agent')
  const staging = join(dataDir, 'agent-uploads')
  mkdirSync(staging, { recursive: true, mode: 0o700 })
  const localPath = join(staging, `${randomUUID()}.upload`)
  const payload = input.contentBase64
    ? Buffer.from(input.contentBase64, 'base64')
    : Buffer.from(input.content ?? '', 'utf8')
  writeFileSync(localPath, payload, { mode: 0o600 })
  chmodSync(localPath, 0o600)
  const digest = createHash('sha256').update(payload).digest('hex')
  const remotePath = input.remotePath
  const tempPath = `${remotePath}.upload-${randomBytes(4).toString('hex')}`
  try {
    const job = enqueueJob(db, {
      endpointId: endpoint.id,
      workspaceId: endpoint.workspaceId,
      serverAlias: endpoint.serverAlias,
      command: '',
      kind: 'file_upload',
      timeoutSeconds: 120,
      maxOutputChars: 2000,
      payload: {
        local_path: localPath,
        remote_path: remotePath,
        temp_path: tempPath,
        total_bytes: statSync(localPath).size,
        sha256: digest,
        resume: false,
        mode: input.mode ?? 0o644,
      },
    })
    const done = await waitJob(db, job, {
      timeoutSeconds: 120,
      maxOutputChars: 2000,
      isCancelled: input.isCancelled,
    })
    if (done.status !== 'succeeded') {
      throw new Error(jobOutput(done, 2000) || '上传失败')
    }
    return `已上传 ${payload.length} 字节到 ${remotePath}`
  } finally {
    try {
      rmSync(localPath, { force: true })
    } catch {
      // 清理失败不影响结果
    }
  }
}

/** 直接取一条端点记录（已停用也可返回），供路由层判断接管关系。 */
export function endpointForAlias(db: OpsDatabase, alias: string): AgentEndpointRow | null {
  return findEndpointForAlias(db, alias)
}

export function endpointById(db: OpsDatabase, id: string): AgentEndpointRow | null {
  return getEndpoint(db, id)
}
