import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createRun,
  createScheduledTask,
  createSession,
  getRun,
  getScheduledTask,
  openDatabase,
  readSchemaFile,
  runs,
  updateScheduledTask,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

import {
  CronError,
  nextRunAt,
  parseSqliteTime,
  sqliteTime,
  validateCron,
} from '../src/services/cron'
import { recordScheduledCompletion, tickScheduledTasks } from '../src/services/scheduled-runner'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-scheduled-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('cron 表达式', () => {
  it('校验并规范化 5 字段表达式', () => {
    expect(validateCron('  0   9 * * * ')).toBe('0 9 * * *')
    expect(validateCron('*/5 * * * *')).toBe('*/5 * * * *')
    expect(validateCron('0 9 * jan-mar mon-fri')).toBe('0 9 * jan-mar mon-fri')
    expect(() => validateCron('* * * *')).toThrow(CronError)
    expect(() => validateCron('61 * * * *')).toThrow(CronError)
    expect(() => validateCron('* * 32 * *')).toThrow(CronError)
    expect(() => validateCron('not a cron')).toThrow(CronError)
    // 2 月 31 日永远不触发，与 Python 的“触发间隔过长”一致。
    expect(() => validateCron('0 0 31 2 *')).toThrow('触发间隔过长')
  })

  it('按本地时区计算下一次触发', () => {
    const base = new Date(2026, 0, 5, 8, 30, 0)
    expect(nextRunAt('* * * * *', base).getTime()).toBe(base.getTime() + 60_000)
    expect(nextRunAt('0 9 * * *', base)).toEqual(new Date(2026, 0, 5, 9, 0, 0))
    expect(nextRunAt('0 0 1 * *', base)).toEqual(new Date(2026, 1, 1, 0, 0, 0))
    expect(nextRunAt('0 9 * * mon', new Date(2026, 0, 5, 10, 0, 0))).toEqual(
      new Date(2026, 0, 12, 9, 0, 0),
    )
  })

  it('SQLite 时间字符串按 UTC 往返', () => {
    const instant = new Date('2026-01-05T01:02:03.000Z')
    const stored = sqliteTime(instant)
    expect(stored).toBe('2026-01-05 01:02:03')
    expect(parseSqliteTime(stored)?.toISOString()).toBe('2026-01-05T01:02:03.000Z')
    expect(parseSqliteTime(null)).toBeNull()
  })
})

describe('定时任务扫描', () => {
  it('到期任务入队，未到期/停用/null 任务按口径处理', () => {
    const db = createDatabase()
    const now = new Date('2026-01-05T10:00:00.000Z')
    const due = createScheduledTask(db, {
      name: '到期',
      prompt: '检查磁盘',
      cronExpression: '*/5 * * * *',
      nextRunAt: sqliteTime(new Date(now.getTime() - 60_000)),
    })
    const future = createScheduledTask(db, {
      name: '未到期',
      prompt: '别跑',
      cronExpression: '0 12 * * *',
      nextRunAt: sqliteTime(new Date(now.getTime() + 3_600_000)),
    })
    const disabled = createScheduledTask(db, {
      name: '停用',
      prompt: '不跑',
      cronExpression: '* * * * *',
      enabled: false,
      nextRunAt: sqliteTime(new Date(now.getTime() - 60_000)),
    })
    const missing = createScheduledTask(db, {
      name: '未排期',
      prompt: '补排期',
      cronExpression: '0 9 * * *',
    })

    const created = tickScheduledTasks(db, now)
    expect(created).toHaveLength(1)

    const run = db
      .select()
      .from(runs)
      .where(eq(runs.id, created[0] as string))
      .get()
    expect(run?.scheduledTaskId).toBe(due.id)
    expect(run?.status).toBe('queued')
    expect(run?.question).toBe('检查磁盘')

    const dueAfter = getScheduledTask(db, due.id)
    expect(dueAfter?.lastRunId).toBe(created[0])
    expect(dueAfter?.lastStatus).toBe('queued')
    expect(dueAfter?.nextRunAt).toBeTruthy()
    expect(getScheduledTask(db, future.id)?.lastRunId).toBeNull()
    expect(getScheduledTask(db, disabled.id)?.lastRunId).toBeNull()
    expect(getScheduledTask(db, missing.id)?.nextRunAt).toBe(
      sqliteTime(nextRunAt('0 9 * * *', now)),
    )
  })

  it('运行结束后回写任务状态，非终态不回写', () => {
    const db = createDatabase()
    const task = createScheduledTask(db, {
      name: '完成后回写',
      prompt: 'p',
      cronExpression: '0 1 * * *',
    })
    const session = createSession(db, { title: '定时会话' })
    const run = createRun(db, {
      sessionId: session.id,
      question: 'p',
      scheduledTaskId: task.id,
    })

    recordScheduledCompletion(db, run.id)
    expect(getScheduledTask(db, task.id)?.lastStatus).toBeNull()

    db.update(runs)
      .set({
        status: 'succeeded',
        answer: 'done',
        finishedAt: '2026-01-05 10:00:00',
      })
      .where(eq(runs.id, run.id))
      .run()
    recordScheduledCompletion(db, run.id)
    const updated = getScheduledTask(db, task.id)
    expect(updated?.lastStatus).toBe('succeeded')
    expect(updated?.lastFinishedAt).toBe('2026-01-05 10:00:00')
    expect(getRun(db, run.id)?.answer).toBe('done')

    updateScheduledTask(db, task.id, { lastStatus: 'queued' })
    recordScheduledCompletion(db, 'missing-run')
    expect(getScheduledTask(db, task.id)?.lastStatus).toBe('queued')
  })
})
