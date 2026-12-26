import { eq } from 'drizzle-orm'

import { approvals as approvalsTable, runs as runsTable, type OpsDatabase } from '@ops-agent/core-db'

import manifest from '../../../../contracts/rpc-manifest.json'

const READ_ONLY_POST_METHODS = new Set([
  'knowledge.search.create',
  'settings.model-candidates.fetch',
  'settings.mcp-servers.discover',
])

const methodByRpc = new Map(manifest.methods.map((entry) => [entry.rpc, entry]))

/** RPC is writable unless its contract explicitly maps to a read-only HTTP operation. */
export function rpcRequiresWrite(method: string): boolean {
  const entry = methodByRpc.get(method)
  if (!entry) return true
  if (entry.http.method === 'GET' || entry.http.method === 'HEAD' || entry.http.method === 'OPTIONS') {
    return false
  }
  return !READ_ONLY_POST_METHODS.has(method)
}

/** 需要按会话写入租约校验的写方法（与 REST 桥保持一致）。 */
export const SESSION_WRITE_METHODS = new Set([
  'approvals.decision.create',
  'ops.actions.execute',
  'runs.cancel',
  'runs.interject',
  'runs.question.update',
  'runs.queued.delete',
  'sessions.context.compact',
  'sessions.delete',
  'sessions.runs.create',
  'sessions.stop',
  'sessions.update',
])

/** 从写方法参数里解析所属会话；解析不到时返回 null（只做角色校验）。 */
export function sessionIdForWrite(
  db: OpsDatabase,
  rpc: string,
  payload: Record<string, unknown>,
): string | null {
  if (rpc.startsWith('sessions.')) return String(payload.session_id ?? '') || null
  if (
    rpc === 'runs.cancel' ||
    rpc === 'runs.interject' ||
    rpc === 'runs.question.update' ||
    rpc === 'runs.queued.delete'
  ) {
    const run = db
      .select()
      .from(runsTable)
      .where(eq(runsTable.id, String(payload.run_id ?? '')))
      .get()
    return run?.sessionId ?? null
  }
  if (rpc === 'approvals.decision.create' || rpc === 'ops.actions.execute') {
    const approval = db
      .select()
      .from(approvalsTable)
      .where(eq(approvalsTable.id, String(payload.approval_id ?? '')))
      .get()
    return approval?.sessionId ?? null
  }
  return null
}
