import {
  createAgent,
  createLibraryItem,
  createWorkspace,
  deleteAgent,
  deleteLibraryItem,
  deleteWorkspace,
  getAgent,
  getLibraryItem,
  getWorkspace,
  publishAgent,
  publishLibraryItem,
  restoreWorkspace,
  updateAgent,
  updateLibraryItem,
  updateWorkspace,
  WorkspaceValidationError,
  workspaces,
  type AgentInput,
  type AgentRow,
  type AgentVersionRow,
  type CreateWorkspaceInput,
  type LibraryItemInput,
  type LibraryItemRow,
  type LibraryVersionRow,
  type OpsDatabase,
  type UpdateWorkspacePatch,
  type WorkspaceRow,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

import {
  ProjectMemoryError,
  confirmProjectMemory,
  forgetProjectMemory,
  projectMemoryView,
  requireMemoryRuntime,
  upsertProjectMemory,
  type ProjectMemoryView,
} from './project-memory'

/**
 * 内容写入 Application Service（RPC Goal R1）。
 *
 * 只做四类内容的写路径编排：workspaces / memories / agents / library。
 * 校验与事务语义全部沿用 core-db 仓储，本层只补两件事：
 * - 把「行不存在」统一成带 statusCode 的 404 错误；
 * - 把必须先存在的前置条件（工作区归属、条目存在）显式化。
 * 视图（snake_case）映射留在路由/网关层，不在此处。
 */

export interface WriteContentService {
  workspaces: {
    create(input: CreateWorkspaceInput): WorkspaceRow
    update(workspaceId: string, patch: UpdateWorkspacePatch): WorkspaceRow
    remove(workspaceId: string): { id: string; deleted: true }
    restore(workspaceId: string): WorkspaceRow
    reorder(ids: string[]): { ids: string[] }
  }
  memories: {
    create(workspaceId: string, body: Record<string, unknown>): ProjectMemoryView
    confirm(workspaceId: string, memoryId: string): ProjectMemoryView
    forget(workspaceId: string, memoryId: string, reason?: string | null): ProjectMemoryView
  }
  agents: {
    create(input: AgentInput): AgentRow
    update(agentId: string, patch: Partial<AgentInput>): AgentRow
    remove(agentId: string): { id: string; deleted: true }
    publish(agentId: string): AgentVersionRow
  }
  library: {
    create(input: LibraryItemInput): LibraryItemRow
    update(itemId: string, patch: Partial<LibraryItemInput>): LibraryItemRow
    remove(itemId: string): { id: string; deleted: true }
    publish(itemId: string, content?: string | null): LibraryVersionRow
  }
}



function memoryCall<T>(fn: () => T): T {
  try {
    return fn()
  } catch (error) {
    if (error instanceof ProjectMemoryError) {
      ;(error as { statusCode?: number }).statusCode = error.status
    }
    throw error
  }
}

const textOrNull = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value : null

const listOrNull = (value: unknown): string[] | null =>
  Array.isArray(value) ? value.map((item) => String(item)) : null

function notFound(message: string): Error {
  const error = new Error(message)
  ;(error as { statusCode?: number }).statusCode = 404
  return error
}

function requireText(value: string | null | undefined, message: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) {
    const error = new Error(message)
    ;(error as { statusCode?: number }).statusCode = 422
    throw error
  }
  return text
}

export function createWriteContentService(db: OpsDatabase): WriteContentService {
  function requireWorkspace(workspaceId: string): WorkspaceRow {
    const row = getWorkspace(db, workspaceId)
    if (!row) throw notFound('工作区不存在')
    return row
  }

  return {
    workspaces: {
      create(input) {
        requireText(input.name, '工作区名称不能为空')
        return createWorkspace(db, input)
      },
      update(workspaceId, patch) {
        const row = updateWorkspace(db, workspaceId, patch)
        if (!row) throw notFound('工作区不存在')
        return row
      },
      remove(workspaceId) {
        if (!deleteWorkspace(db, workspaceId)) throw notFound('工作区不存在')
        return { id: workspaceId, deleted: true }
      },
      restore(workspaceId) {
        const row = restoreWorkspace(db, workspaceId)
        if (!row) throw notFound('工作区不存在')
        return row
      },
      reorder(ids) {
        if (!Array.isArray(ids) || ids.length === 0) {
          throw new WorkspaceValidationError('ids 不能为空')
        }
        for (const id of ids) requireWorkspace(id)
        db.transaction((tx) => {
          ids.forEach((id, index) => {
            tx.update(workspaces).set({ sortOrder: index }).where(eq(workspaces.id, id)).run()
          })
        })
        return { ids }
      },
    },
    memories: {
      create(workspaceId, body) {
        if (workspaceId !== 'global') requireWorkspace(requireText(workspaceId, 'workspaceId 不能为空'))
        const runtime = requireMemoryRuntime()
        const { view } = memoryCall(() =>
          upsertProjectMemory(
            runtime,
            workspaceId,
            {
              entity: String(body.entity ?? ''),
              predicate: String(body.predicate ?? ''),
              value: String(body.value ?? ''),
              confidence: body.confidence === undefined ? null : Number(body.confidence),
              environment: textOrNull(body.environment_alias ?? body.environmentAlias),
              kind: textOrNull(body.kind),
              title: textOrNull(body.title),
              usageScenario: listOrNull(body.usage_scenario ?? body.usageScenario),
              keywords: listOrNull(body.keywords),
              source: textOrNull(body.source),
              timeliness: body.timeliness,
              opSource: 'rpc',
            },
            { mustBeNew: true },
          ),
        )
        return projectMemoryView(runtime, view)
      },
      confirm(workspaceId, memoryId) {
        const runtime = requireMemoryRuntime()
        return projectMemoryView(
          runtime,
          memoryCall(() => confirmProjectMemory(runtime, workspaceId, memoryId)),
        )
      },
      forget(workspaceId, memoryId, reason) {
        const runtime = requireMemoryRuntime()
        return projectMemoryView(
          runtime,
          memoryCall(() => forgetProjectMemory(runtime, workspaceId, memoryId, reason)),
        )
      },
    },
    agents: {
      create(input) {
        return createAgent(db, { ...input, name: requireText(input.name, '智能体名称不能为空') })
      },
      update(agentId, patch) {
        if (!getAgent(db, agentId)) throw notFound('智能体不存在')
        const row = updateAgent(db, agentId, patch)
        if (!row) throw notFound('智能体不存在')
        return row
      },
      remove(agentId) {
        if (!deleteAgent(db, agentId)) throw notFound('智能体不存在')
        return { id: agentId, deleted: true }
      },
      publish(agentId) {
        const row = publishAgent(db, agentId)
        if (!row) throw notFound('智能体不存在')
        return row
      },
    },
    library: {
      create(input) {
        requireText(input.kind, 'kind 不能为空')
        return createLibraryItem(db, { ...input, name: requireText(input.name, '名称不能为空') })
      },
      update(itemId, patch) {
        if (!getLibraryItem(db, itemId)) throw notFound('资源不存在')
        const row = updateLibraryItem(db, itemId, patch)
        if (!row) throw notFound('资源不存在')
        return row
      },
      remove(itemId) {
        if (!deleteLibraryItem(db, itemId)) throw notFound('资源不存在')
        return { id: itemId, deleted: true }
      },
      publish(itemId, content = null) {
        const row = publishLibraryItem(db, itemId, content)
        if (!row) throw notFound('资源不存在')
        return row
      },
    },
  }
}
