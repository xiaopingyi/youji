import { join } from 'node:path'

import type { MemoryCore, MemoryContext, MemoryScopeRow } from '@ops-agent/memory-core'

export const OPS_TENANT_ID = 'default'
export const OPS_USER_ID = 'local'
export const OPS_AGENT_ID = 'youji'
export const OPS_GLOBAL_SCOPE_KEY = 'global'

export function defaultOpsContext(env: NodeJS.ProcessEnv = process.env): MemoryContext {
  return {
    tenantId: env.OPS_AGENT_TENANT_ID?.trim() || OPS_TENANT_ID,
    userId: env.OPS_AGENT_USER_ID?.trim() || OPS_USER_ID,
    agentId: env.OPS_AGENT_MEMORY_AGENT_ID?.trim() || OPS_AGENT_ID,
    permissions: { read: true, write: true },
  }
}

export function opsWorkspaceScopeKey(workspaceId: string): string {
  return `workspace:${String(workspaceId ?? '').trim()}`
}

/** 全局 AGENT scope + 每个工作区一个 scope；host 走 environment_key，不再单独建 scope。 */
export function ensureOpsGlobalScope(
  core: MemoryCore,
  ctx: MemoryContext,
  mirrorRoot?: string | null,
): MemoryScopeRow {
  const scope = core.ensureScope(ctx, { scopeKey: OPS_GLOBAL_SCOPE_KEY, visibility: 'team' })
  core.bindScope(ctx, {
    anchorType: 'AGENT',
    anchorValue: `agent:${ctx.agentId}`,
    scopeId: scope.id,
    ...(mirrorRoot ? { mirrorPath: mirrorPathFor(ctx, mirrorRoot, 'global') } : {}),
  })
  return scope
}

export function ensureOpsWorkspaceScope(
  core: MemoryCore,
  ctx: MemoryContext,
  workspaceId: string,
  mirrorRoot?: string | null,
): MemoryScopeRow {
  const scopeKey = opsWorkspaceScopeKey(workspaceId)
  const scope = core.ensureScope(ctx, { scopeKey, visibility: 'private' })
  core.bindScope(ctx, {
    anchorType: 'CUSTOM',
    anchorValue: scopeKey,
    scopeId: scope.id,
    ...(mirrorRoot ? { mirrorPath: mirrorPathFor(ctx, mirrorRoot, workspaceId) } : {}),
  })
  return scope
}

export function sanitize(value: string): string {
  return (
    String(value ?? '')
      .replace(/[^\p{L}\p{N}._-]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'default'
  )
}

/** 召回范围：工作区 scope + 全局 scope（对齐旧 includeGlobal）。 */
export function opsScopeIds(
  core: MemoryCore,
  ctx: MemoryContext,
  workspaceId: string,
): string[] {
  const ids: string[] = []
  const global = core.resolveScope(ctx, 'AGENT', `agent:${ctx.agentId}`)
  if (global) ids.push(global.scope.id)
  const workspace = core.resolveScope(
    ctx,
    'CUSTOM',
    opsWorkspaceScopeKey(workspaceId),
  )
  if (workspace) ids.push(workspace.scope.id)
  return ids
}


/** 镜像目录按 tenant/user/agent/scope 分层，避免跨用户混放。 */
export function mirrorPathFor(
  ctx: MemoryContext,
  mirrorRoot: string,
  scopeKey: string,
): string {
  return join(
    mirrorRoot,
    sanitize(ctx.tenantId),
    sanitize(ctx.userId),
    sanitize(ctx.agentId),
    sanitize(scopeKey),
  )
}
