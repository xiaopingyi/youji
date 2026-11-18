import {
  confirmMemoryEntry,
  createAgent,
  createLibraryItem,
  createMemoryEntry,
  createWorkspace,
  deleteAgent,
  deleteLibraryItem,
  deleteWorkspace,
  forgetMemoryEntry,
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
  type ConfirmMemoryEntryOptions,
  type CreateMemoryEntryInput,
  type CreateWorkspaceInput,
  type ForgetMemoryEntryOptions,
  type LibraryItemInput,
  type LibraryItemRow,
  type LibraryVersionRow,
  type MemoryEntryView,
  type OpsDatabase,
  type UpdateWorkspacePatch,
  type WorkspaceRow,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

import { getMemoryRuntime } from './memory-core'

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
    create(input: CreateMemoryEntryInput): MemoryEntryView
    confirm(entryId: string, options?: ConfirmMemoryEntryOptions): MemoryEntryView
    forget(entryId: string, options?: ForgetMemoryEntryOptions): MemoryEntryView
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



/** 迁移期双写：RPC 与 REST 写路径都要同步到 memory.db，切流后再删。 */
function syncCoreMemory(
  workspaceId: string,
  entry: MemoryEntryView,
  action: 'create' | 'confirm' | 'forget',
): void {
  const runtime = getMemoryRuntime()
  if (!runtime) return
  try {
    const existing = runtime.core.getMemoryByLegacyId(runtime.ctx, entry.id)
    if (action === 'forget') {
      if (existing) runtime.core.forget(runtime.ctx, existing.id, 'user_forgot')
      return
    }
    if (action === 'confirm') {
      if (existing) runtime.core.confirm(runtime.ctx, existing.id)
      return
    }
    if (existing) return
    const scopeId =
      workspaceId === 'global'
        ? runtime.core.resolveScope(runtime.ctx, 'AGENT', `agent:${runtime.ctx.agentId}`)?.scope.id
        : runtime.ensureWorkspace(workspaceId)
    if (!scopeId) return
    runtime.core.remember(runtime.ctx, {
      scopeId,
      title: entry.title?.trim() || `${entry.entity} · ${entry.predicate}`,
      content: entry.value ?? '',
      category: entry.kind === 'task_summary' ? 'task_summary' : 'domain_knowledge',
      kind: entry.kind,
      entity: entry.entity,
      predicate: entry.predicate,
      environment: entry.environmentAlias ?? null,
      keywords: entry.keywordList ?? [],
      usageScenario: entry.usageScenarios ?? [],
      source: entry.source ?? 'manual',
      sourceLevel: 'user_confirmed',
      confidence: entry.confidence ?? 1,
      legacyId: entry.id,
      opSource: 'rpc',
      evidence: [{ sourceType: 'manual', sourceId: `manual:${entry.id}`, readable: true }],
    })
  } catch (error) {
    console.warn('[memory-core] RPC 双写失败', error)
  }
}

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
      create(input) {
        requireWorkspace(requireText(input.workspaceId, 'workspaceId 不能为空'))
        const row = createMemoryEntry(db, input)
        syncCoreMemory(input.workspaceId, row, 'create')
        return row
      },
      confirm(entryId, options = {}) {
        const row = confirmMemoryEntry(db, entryId, options)
        if (!row) throw notFound('记忆不存在')
        syncCoreMemory(row.workspaceId, row, 'confirm')
        return row
      },
      forget(entryId, options = {}) {
        const row = forgetMemoryEntry(db, entryId, options)
        if (!row) throw notFound('记忆不存在')
        syncCoreMemory(row.workspaceId, row, 'forget')
        return row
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
