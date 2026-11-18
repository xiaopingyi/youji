import {
  getRun,
  getSession,
  latestCompaction,
  listApprovals,
  listSessionEvents,
  taskStates,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

const STATUS_MAP: Record<string, string> = {
  queued: 'queued',
  running: 'running',
  waiting_approval: 'waiting_approval',
  waiting_client_tool: 'waiting_user',
  succeeded: 'done',
  failed: 'failed',
  cancelled: 'idle',
  budget_exceeded: 'failed',
}

const TERMINAL = new Set(['done', 'failed', 'idle'])

/**
 * 运行结束/暂停后刷新 task_state：状态、摘要覆盖点、最近事件/运行与待审批事项。
 * 对齐 Python `core/task_state.apply_run_result` 的持久化字段，不重建计划本身。
 */
export function applyRunResult(db: OpsDatabase, runId: string): void {
  const run = getRun(db, runId)
  if (!run) return
  const session = getSession(db, run.sessionId)
  if (!session) return
  const existing = db.select().from(taskStates).where(eq(taskStates.sessionId, session.id)).get()
  const events = listSessionEvents(db, session.id)
  const latestEventId = events.reduce((max, event) => Math.max(max, event.id), 0)
  const compaction = latestCompaction(db, session.id)
  const pending =
    run.status === 'waiting_approval'
      ? listApprovals(db, run.id)
          .filter((approval) => approval.status === 'pending')
          .map((approval) => ({
            type: 'approval',
            tool: approval.toolName,
            summary: approval.summary,
          }))
      : []
  const status = STATUS_MAP[run.status] ?? existing?.status ?? 'idle'
  const goalStatus =
    session.goalMode && (existing?.goalStatus ?? 'idle') === 'idle'
      ? 'running'
      : (existing?.goalStatus ?? 'idle')

  if (existing) {
    db.update(taskStates)
      .set({
        status,
        goalStatus,
        goalMaxRounds: existing.goalMaxRounds || session.goalMaxRounds || 10,
        openQuestions: pending,
        ...(compaction
          ? {
              summary: compaction.content ?? existing.summary,
              summaryCoversEventId: Number(
                (compaction.payload as Record<string, unknown> | null)?.covers_event_id ?? 0,
              ),
            }
          : {}),
        lastEventId: latestEventId,
        lastRunId: run.id,
        version: existing.version + 1,
      })
      .where(eq(taskStates.sessionId, session.id))
      .run()
    return
  }

  db.insert(taskStates)
    .values({
      sessionId: session.id,
      version: 1,
      status,
      goal: session.title || null,
      constraints: [],
      decisions: [],
      plan: [],
      planApproved: false,
      goalStatus,
      goalRounds: 0,
      goalMaxRounds: session.goalMaxRounds || 10,
      openQuestions: pending,
      artifacts: [],
      summary: compaction?.content ?? null,
      summaryCoversEventId: Number(
        (compaction?.payload as Record<string, unknown> | null)?.covers_event_id ?? 0,
      ),
      lastEventId: latestEventId,
      lastRunId: run.id,
      parentSessionId: null,
      forkedFromEventId: null,
    })
    .run()
}

export function isTerminalTaskStatus(status: string): boolean {
  return TERMINAL.has(status)
}
