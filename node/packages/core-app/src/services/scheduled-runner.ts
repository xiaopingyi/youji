import {
  createRun,
  createSession,
  getRun,
  getScheduledTask,
  listScheduledTasks,
  updateScheduledTask,
  type OpsDatabase,
  type RunRow,
  type ScheduledTaskRow,
} from '@ops-agent/core-db'

import { nextRunAt, parseSqliteTime, sqliteTime } from './cron'
import { redactText } from './redaction'

/** 定时任务入队与到期扫描；worker 与手动触发共用。 */

export const TERMINAL_RUN_STATUSES = new Set([
  'succeeded',
  'failed',
  'cancelled',
  'budget_exceeded',
])

function localStamp(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
}

export function enqueueScheduledRun(
  db: OpsDatabase,
  task: ScheduledTaskRow,
): { sessionId: string; run: RunRow } {
  const session = createSession(db, {
    title: `定时 · ${task.name} · ${localStamp()}`,
    permissionMode: 'auto',
    workspaceId: task.workspaceId,
  })
  const run = createRun(db, {
    sessionId: session.id,
    question: task.prompt,
    agentVersionId: task.agentVersionId,
    scheduledTaskId: task.id,
  })
  updateScheduledTask(db, task.id, {
    lastRunId: run.id,
    lastRunAt: sqliteTime(new Date()),
    lastStatus: 'queued',
    lastFinishedAt: null,
  })
  return { sessionId: session.id, run }
}

/** 把所有到期任务各入队一次；返回新建的 run id。 */
export function tickScheduledTasks(db: OpsDatabase, now: Date = new Date()): string[] {
  const created: string[] = []
  for (const task of listScheduledTasks(db)) {
    if (!task.enabled) continue
    const due = parseSqliteTime(task.nextRunAt)
    if (!task.nextRunAt || !due) {
      updateScheduledTask(db, task.id, {
        nextRunAt: sqliteTime(nextRunAt(task.cronExpression, now)),
      })
      continue
    }
    if (due.getTime() > now.getTime()) continue
    try {
      const { run } = enqueueScheduledRun(db, task)
      created.push(run.id)
      updateScheduledTask(db, task.id, {
        nextRunAt: sqliteTime(nextRunAt(task.cronExpression, now)),
        lastStatus: 'queued',
      })
    } catch (error) {
      updateScheduledTask(db, task.id, {
        lastStatus: 'failed',
        lastRunAt: sqliteTime(now),
        lastFinishedAt: sqliteTime(now),
        lastError: (error instanceof Error ? error.message : String(error)).slice(0, 500),
        nextRunAt: sqliteTime(nextRunAt(task.cronExpression, now)),
      })
    }
  }
  return created
}

/** 运行结束后回写定时任务状态（Python `_after_run`）。 */
export function recordScheduledCompletion(db: OpsDatabase, runId: string): void {
  const run = getRun(db, runId)
  if (!run?.scheduledTaskId || !TERMINAL_RUN_STATUSES.has(run.status)) return
  if (!getScheduledTask(db, run.scheduledTaskId)) return
  updateScheduledTask(db, run.scheduledTaskId, {
    lastStatus: run.status,
    lastFinishedAt: run.finishedAt ?? sqliteTime(new Date()),
    lastError: run.error ? redactText(run.error) : null,
  })
}
