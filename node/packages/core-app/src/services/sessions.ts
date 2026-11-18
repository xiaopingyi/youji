import {
  type OpsDatabase,
  type SessionRow,
  listSessions,
  listMessages,
  getProviderModel,
  getSession,
  getWorkspace,
  type MessageRow,
  type ProviderModelRow,
  type WorkspaceRow,
} from '@ops-agent/core-db'

export interface ListSessionsInput {
  workspaceId?: string | null
  limit?: number
  offset?: number
}

export interface SessionService {
  list(input?: ListSessionsInput): SessionRow[]
  get(sessionId: string): SessionRow | null
  messages(sessionId: string): MessageRow[]
  /** 会话写入前的归属校验：工作区是否存在。 */
  workspace(workspaceId: string): WorkspaceRow | null
  /** 会话写入前的模型校验：模型条目及所属 provider。 */
  providerModel(modelEntryId: string): ProviderModelRow | null
}

export function createSessionService(db: OpsDatabase): SessionService {
  return {
    list(input = {}) {
      const limit = Math.max(1, Math.min(Number(input.limit ?? 100) || 100, 500))
      const offset = Math.max(0, Number(input.offset ?? 0) || 0)
      return listSessions(db, { workspaceId: input.workspaceId ?? null }).slice(
        offset,
        offset + limit,
      )
    },
    get(sessionId) {
      return getSession(db, sessionId)
    },
    messages(sessionId) {
      return listMessages(db, sessionId)
    },
    workspace(workspaceId) {
      return getWorkspace(db, workspaceId)
    },
    providerModel(modelEntryId) {
      return getProviderModel(db, modelEntryId)
    },
  }
}
