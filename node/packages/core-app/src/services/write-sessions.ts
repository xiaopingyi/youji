import {
  createSession,
  deleteSession,
  listRuns,
  markSessionRead,
  updateSession,
  type CreateSessionInput,
  type OpsDatabase,
  type SessionRow,
  type UpdateSessionPatch,
} from '@ops-agent/core-db'

import { cancelRunWithApprovals } from './runs'

/** 可被 stop 取消的运行状态：排队中、执行中、等待审批/客户端工具。 */
const STOPPABLE_STATUSES = new Set(['queued', 'running', 'waiting_approval', 'waiting_client_tool'])

export interface StopSessionResult {
  stopped: number
}

export interface WriteSessionService {
  create(input?: CreateSessionInput): SessionRow
  update(id: string, patch: UpdateSessionPatch): SessionRow | null
  remove(id: string): boolean
  markRead(id: string): SessionRow | null
  stop(sessionId: string): StopSessionResult
}

/**
 * 会话写入服务：对 core-db 会话/运行仓储的薄封装。
 *
 * 只做 create/update/remove/markRead/stop；不负责 run 创建、附件与上下文。
 */
export function createWriteSessionService(db: OpsDatabase): WriteSessionService {
  return {
    create(input = {}) {
      return createSession(db, input)
    },
    update(id, patch) {
      return updateSession(db, id, patch)
    },
    remove(id) {
      return deleteSession(db, id)
    },
    markRead(id) {
      return markSessionRead(db, id)
    },
    stop(sessionId) {
      let stopped = 0
      for (const run of listRuns(db, sessionId)) {
        if (STOPPABLE_STATUSES.has(run.status)) {
          cancelRunWithApprovals(db, run.id)
          stopped += 1
        }
      }
      return { stopped }
    },
  }
}
