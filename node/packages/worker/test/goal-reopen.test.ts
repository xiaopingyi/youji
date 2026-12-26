import { resolve } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'

import {
  applySchema,
  createRun,
  createSession,
  listRunEvents,
  openDatabase,
  readSchemaFile,
  taskStates,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import {
  GOAL_CONTINUE_QUESTION,
  maybeGoalContinue,
  reopenGoalForUserRun,
  setGoalState,
} from '../src/goal'
import { buildRunRuntime } from '../src/runtime'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
})

function setup(goalMode = true): {
  db: OpsDatabase
  sessionId: string
  handle: DatabaseHandle
} {
  const handle = openDatabase(':memory:')
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  const session = createSession(handle.db, {
    title: '目标会话',
    goalMode,
    goalMaxRounds: 5,
  })
  return { db: handle.db, sessionId: session.id, handle }
}

function goalState(db: OpsDatabase, sessionId: string) {
  return db.select().from(taskStates).where(eq(taskStates.sessionId, sessionId)).get()
}

const partialAnswer = {
  content: '只完成了一部分',
  toolCalls: [],
  usage: { inputTokens: 1, outputTokens: 1 },
}

function runtimeFor(db: OpsDatabase) {
  return buildRunRuntime({
    db,
    model: { chat: async () => partialAnswer },
    exec: async () => ({ stdout: '', stderr: '', code: 0 }),
  })
}

describe('goal reopen on user correction', () => {
  it('完成后用户再次发消息会重开目标并触发续跑', async () => {
    const { db, sessionId } = setup()
    setGoalState(db, sessionId, { status: 'completed', rounds: 2, maxRounds: 5 })
    const run = createRun(db, { sessionId, question: '目标还没完成，请继续' })

    await runtimeFor(db).execute(run.id)

    expect(goalState(db, sessionId)).toMatchObject({ goalStatus: 'running', goalRounds: 0 })
    expect(
      listRunEvents(db, run.id).find((event) => event.kind === 'goal_reopened')?.payload,
    ).toMatchObject({ previous_status: 'completed', reason: 'user_message' })

    const continuation = maybeGoalContinue(db, run.id)
    expect(continuation?.question).toBe(GOAL_CONTINUE_QUESTION)
    expect(goalState(db, sessionId)?.goalRounds).toBe(1)
  })

  it('因达到轮次上限暂停后，用户发消息同样重开', () => {
    const { db, sessionId } = setup()
    setGoalState(db, sessionId, { status: 'paused', rounds: 5, maxRounds: 5 })
    const run = createRun(db, { sessionId, question: '继续补完' })

    reopenGoalForUserRun(db, run.id)

    expect(goalState(db, sessionId)).toMatchObject({ goalStatus: 'running', goalRounds: 0 })
    expect(
      listRunEvents(db, run.id).find((event) => event.kind === 'goal_reopened')?.payload,
    ).toMatchObject({ previous_status: 'paused' })
  })

  it('自动续跑运行不会重开已完成目标', () => {
    const { db, sessionId } = setup()
    setGoalState(db, sessionId, { status: 'completed', rounds: 2, maxRounds: 5 })
    const run = createRun(db, {
      sessionId,
      question: GOAL_CONTINUE_QUESTION,
      autoContinue: true,
      recordUserMessage: false,
    })

    reopenGoalForUserRun(db, run.id)

    expect(goalState(db, sessionId)?.goalStatus).toBe('completed')
    expect(listRunEvents(db, run.id).some((event) => event.kind === 'goal_reopened')).toBe(false)
  })

  it('非目标模式的会话不重开', () => {
    const { db, sessionId } = setup(false)
    setGoalState(db, sessionId, { status: 'completed', rounds: 2, maxRounds: 5 })
    const run = createRun(db, { sessionId, question: '随便聊聊' })

    reopenGoalForUserRun(db, run.id)

    expect(goalState(db, sessionId)?.goalStatus).toBe('completed')
  })
})
