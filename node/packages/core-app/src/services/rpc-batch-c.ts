import { eq } from 'drizzle-orm'

import {
  appendSessionEvent,
  createSession,
  getSession,
  getWorkspace,
  messages,
  type OpsDatabase,
  type SessionRow,
} from '@ops-agent/core-db'
import { AgentAuthError, AgentJobError } from '@ops-agent/core-agent'
import { RpcError } from '@ops-agent/rpc'
import { createAgentProtocolService } from './agent-protocol'
import { buildSessionMarkdown, sessionExportFilename } from './session-export'

/** RPC 批次 C：会话分支/导出、消息编辑、Agent 任务回报。payload 为 snake_case。 */
type P = Record<string, unknown> | undefined

const str = (p: P, k: string) => {
  const v = p?.[k]
  return typeof v === 'string' ? v : ''
}
const num = (p: P, k: string) => {
  const v = p?.[k]
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}
const strOrNull = (p: P, k: string) => {
  const v = p?.[k]
  return typeof v === 'string' ? v : null
}

function requireSession(db: OpsDatabase, p: P): SessionRow {
  const id = str(p, 'session_id')
  if (!id) throw new RpcError('invalid_argument', 'session_id 不能为空')
  const row = getSession(db, id)
  if (row === null) throw new RpcError('not_found', '会话不存在')
  return row
}

function sessionView(row: SessionRow) {
  return {
    id: row.id,
    title: row.title,
    workspace_id: row.workspaceId,
    model_provider_id: row.modelProviderId,
    model_entry_id: row.modelEntryId,
    permission_mode: row.permissionMode,
    plan_approval: row.planApproval,
    goal_mode: row.goalMode,
    goal_max_rounds: row.goalMaxRounds,
    share_memory: row.shareMemory,
    pinned: row.pinned,
    unread: row.unread,
    last_run_status: row.lastRunStatus,
    last_run_at: row.lastRunAt,
    created_at: row.createdAt,
  }
}

function callAgent<T>(fn: () => T): T {
  try {
    return fn()
  } catch (error) {
    if (error instanceof AgentAuthError) throw new RpcError('invalid_argument', error.message)
    if (error instanceof AgentJobError)
      throw new RpcError(error.message.includes('不存在') ? 'not_found' : 'conflict', error.message)
    throw error
  }
}

export function createRpcBatchCServices(
  db: OpsDatabase,
): Record<string, Record<string, (payload: any) => unknown>> {
  const agent = createAgentProtocolService(db)

  const branch = (payload?: P) => {
    const source = requireSession(db, payload)
    const created = createSession(db, {
      title: str(payload, 'title') || `分支 · ${source.title || '未命名会话'}`,
      modelProviderId: source.modelProviderId,
      modelEntryId: source.modelEntryId,
      workspaceId: source.workspaceId,
      permissionMode: source.permissionMode,
      planApproval: source.planApproval,
      goalMode: source.goalMode,
      goalMaxRounds: source.goalMaxRounds,
      shareMemory: source.shareMemory,
    })
    const rows = db
      .select()
      .from(messages)
      .where(eq(messages.sessionId, source.id))
      .orderBy(messages.id)
      .all()
    if (rows.length > 0) {
      db.insert(messages)
        .values(
          rows.map((row) => ({
            sessionId: created.id,
            role: row.role,
            content: row.content,
            attachmentIds: row.attachmentIds,
          })),
        )
        .run()
    }
    return sessionView(created)
  }

  const exportSession = (payload?: P) => {
    const session = requireSession(db, payload)
    const workspace = session.workspaceId ? getWorkspace(db, session.workspaceId) : null
    const markdown = buildSessionMarkdown(db, session, workspace?.name ?? null)
    const filename = sessionExportFilename(session.title)
    return {
      filename,
      content_type: 'text/markdown; charset=utf-8',
      encoding: 'utf-8',
      content_disposition: `attachment; filename="session-${session.id.slice(0, 8)}.md"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      bytes: Buffer.byteLength(markdown, 'utf8'),
      markdown,
    }
  }

  const editMessage = (payload?: P) => {
    const session = requireSession(db, payload)
    const messageId = num(payload, 'message_id')
    if (messageId === null) throw new RpcError('invalid_argument', 'message_id 不能为空')
    const content = str(payload, 'content').trim()
    if (!content) throw new RpcError('invalid_argument', '消息内容不能为空')
    const existing = db.select().from(messages).where(eq(messages.id, messageId)).get()
    if (!existing || existing.sessionId !== session.id)
      throw new RpcError('not_found', '消息不存在')
    db.update(messages).set({ content }).where(eq(messages.id, messageId)).run()
    const editedAt = new Date().toISOString()
    appendSessionEvent(db, {
      sessionId: session.id,
      kind: 'message_edited',
      role: existing.role,
      content,
      payload: { message_id: messageId, previous_content: existing.content, edited_at: editedAt },
    })
    return {
      id: messageId,
      session_id: session.id,
      role: existing.role,
      content,
      edited: true,
      edited_at: editedAt,
    }
  }

  const jobBase = (p?: P) => ({ token: strOrNull(p, 'token'), job_id: str(p, 'job_id') })

  return {
    sessions: { branch, export: exportSession },
    'sessions.messages': { edit: editMessage },
    'agent.jobs.output': {
      create: (p?: P) =>
        callAgent(() => agent.jobOutput({ ...jobBase(p), chunk: str(p, 'chunk') })),
    },
    'agent.jobs.progress': {
      create: (p?: P) =>
        callAgent(() => agent.jobProgress({ ...jobBase(p), uploaded: num(p, 'uploaded') ?? 0 })),
    },
    'agent.jobs.result': {
      create: (p?: P) =>
        callAgent(() =>
          agent.jobResult({
            ...jobBase(p),
            status: str(p, 'status'),
            exit_code: num(p, 'exit_code'),
            stdout: strOrNull(p, 'stdout'),
            stderr: strOrNull(p, 'stderr'),
            error: strOrNull(p, 'error'),
            truncated: Boolean(p?.truncated),
          }),
        ),
    },
  }
}
