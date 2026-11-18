import { eq } from 'drizzle-orm'

import {
  appendRunEvent,
  createRun,
  getRun,
  getSession,
  listRuns,
  taskStates,
  type OpsDatabase,
  type RunRow,
} from '@ops-agent/core-db'

export const GOAL_CONTINUE_QUESTION =
  '继续完成当前目标。先核对目标、验收标准和已有证据；只补未完成的部分。目标满足后调用 complete_goal 并附上验证证据。'

function readState(db: OpsDatabase, sessionId: string) {
  return db.select().from(taskStates).where(eq(taskStates.sessionId, sessionId)).get()
}

export function setGoalState(
  db: OpsDatabase,
  sessionId: string,
  input: {
    status: string
    rounds: number
    maxRounds: number
    summary?: string | null
    runId?: string | null
  },
): void {
  const existing = readState(db, sessionId)
  if (existing) {
    db.update(taskStates)
      .set({
        goalStatus: input.status,
        goalRounds: input.rounds,
        goalMaxRounds: input.maxRounds,
        ...(input.summary !== undefined ? { summary: input.summary } : {}),
        ...(input.runId ? { lastRunId: input.runId } : {}),
        version: existing.version + 1,
      })
      .where(eq(taskStates.sessionId, sessionId))
      .run()
    return
  }
  db.insert(taskStates)
    .values({
      sessionId,
      version: 1,
      status: 'idle',
      goal: null,
      constraints: [],
      decisions: [],
      plan: [],
      planApproved: false,
      goalStatus: input.status,
      goalRounds: input.rounds,
      goalMaxRounds: input.maxRounds,
      openQuestions: [],
      artifacts: [],
      summary: input.summary ?? null,
      summaryCoversEventId: 0,
      lastEventId: 0,
      lastRunId: input.runId ?? null,
      parentSessionId: null,
      forkedFromEventId: null,
    })
    .run()
}

function hasActiveRun(db: OpsDatabase, sessionId: string, excludeRunId: string): boolean {
  return listRuns(db, sessionId).some(
    (row) =>
      row.id !== excludeRunId &&
      ['queued', 'running', 'waiting_approval', 'waiting_client_tool'].includes(row.status),
  )
}

/** 目标模式：本轮成功但目标未完成时创建下一轮；completed/达上限/已有活动运行则不续跑。 */
export function maybeGoalContinue(db: OpsDatabase, runId: string): RunRow | null {
  const run = getRun(db, runId)
  if (!run || run.status !== 'succeeded') return null
  const session = getSession(db, run.sessionId)
  if (!session?.goalMode) return null
  if (hasActiveRun(db, session.id, run.id)) return null
  const state = readState(db, session.id)
  const goalStatus = state?.goalStatus ?? 'idle'
  if (goalStatus === 'completed') return null
  const maxRounds = Number(session.goalMaxRounds ?? 10) || 10
  const rounds = Number(state?.goalRounds ?? 0) || 0
  if (rounds >= maxRounds) {
    setGoalState(db, session.id, { status: 'paused', rounds, maxRounds, runId: run.id })
    appendRunEvent(db, run.id, 'goal_max_rounds', { rounds, max_rounds: maxRounds })
    return null
  }
  const continuation = createRun(db, {
    sessionId: session.id,
    question: GOAL_CONTINUE_QUESTION,
    agentVersionId: run.agentVersionId,
    autoContinue: true,
    recordUserMessage: false,
  })
  const nextRounds = rounds + 1
  setGoalState(db, session.id, {
    status: 'running',
    rounds: nextRounds,
    maxRounds,
    runId: continuation.id,
  })
  appendRunEvent(db, run.id, 'goal_continue', {
    run_id: continuation.id,
    round: nextRounds,
    max_rounds: maxRounds,
  })
  return continuation
}

/** 保存 todo 清单；计划门禁未通过时同时把 planApproved 置为 true。 */
export function setPlanState(
  db: OpsDatabase,
  sessionId: string,
  items: Array<{ title: string; status: string }>,
  approved: boolean,
): void {
  const existing = readState(db, sessionId)
  if (existing) {
    db.update(taskStates)
      .set({
        plan: items,
        planApproved: approved || existing.planApproved,
        version: existing.version + 1,
      })
      .where(eq(taskStates.sessionId, sessionId))
      .run()
    return
  }
  db.insert(taskStates)
    .values({
      sessionId,
      version: 1,
      status: 'idle',
      goal: null,
      constraints: [],
      decisions: [],
      plan: items,
      planApproved: approved,
      goalStatus: 'idle',
      goalRounds: 0,
      goalMaxRounds: 0,
      openQuestions: [],
      artifacts: [],
      summary: null,
      summaryCoversEventId: 0,
      lastEventId: 0,
      lastRunId: null,
      parentSessionId: null,
      forkedFromEventId: null,
    })
    .run()
}
