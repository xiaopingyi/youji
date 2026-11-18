import { getChange, listChanges, type ChangeRow, type OpsDatabase } from '@ops-agent/core-db'

export interface OpsChangesListFilter {
  workspaceId?: string
  status?: string
}

export interface OpsChangesService {
  list(filter?: OpsChangesListFilter): ChangeRow[]
  get(changeId: string): ChangeRow | null
}

/**
 * 变更读服务：只负责按过滤条件返回仓储行。
 * steps 的装配（changeView）由调用方复用同一 helper，避免复制查询。
 */
export function createOpsChangesService(db: OpsDatabase): OpsChangesService {
  return {
    list(filter = {}) {
      return listChanges(db, {
        ...(filter.workspaceId ? { workspaceId: filter.workspaceId } : {}),
        ...(filter.status ? { status: filter.status } : {}),
      })
    },
    get(changeId) {
      return getChange(db, changeId)
    },
  }
}
