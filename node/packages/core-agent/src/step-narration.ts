import { appendRunEvent, appendSessionEvent, type OpsDatabase } from '@ops-agent/core-db'

/**
 * 每步说明同时写运行事件（用于界面分组展示）与会话事件（用于历史搜索）。
 * 只写有说明文字的步骤，避免把空步骤塞进会话历史。
 */
export function recordAgentStep(
  db: OpsDatabase,
  runId: string,
  sessionId: string,
  payload: Record<string, unknown>,
): void {
  appendRunEvent(db, runId, 'agent_step', payload)
  const narration = String(payload.narration ?? '').trim()
  if (!narration) return
  appendSessionEvent(db, {
    sessionId,
    runId,
    kind: 'agent_step',
    role: 'assistant',
    content: narration,
    payload,
  })
}
