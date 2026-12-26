import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'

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

import { taskHandlers } from '../src/tools/task'
import type { ToolDeps } from '../src/tools/types'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-complete-goal-'))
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

describe('complete_goal evidence', () => {
  it('没有验证证据时拒绝完成，有证据时记录并完成', async () => {
    const db = createDatabase()
    const session = createSession(db, {
      title: '目标模式',
      goalMode: true,
      shareMemory: false,
    })
    const run = createRun(db, { sessionId: session.id, question: '确认服务恢复' })
    const handler = taskHandlers({ db } as unknown as ToolDeps).complete_goal!
    const ctx = { runId: run.id, approvalId: null, mcp: null }

    const missing = await handler({ name: 'complete_goal' }, { summary: '服务已恢复' }, ctx)
    expect(missing.isError).toBe(true)
    expect(missing.content).toContain('evidence 不能为空')
    expect(listRunEvents(db, run.id).some((event) => event.kind === 'goal_completed')).toBe(false)

    const done = await handler(
      { name: 'complete_goal' },
      { summary: '服务已恢复', evidence: 'curl /health 返回 200' },
      ctx,
    )
    expect(done.isError).not.toBe(true)
    const event = listRunEvents(db, run.id).find((item) => item.kind === 'goal_completed')
    expect(event?.payload).toMatchObject({
      summary: '服务已恢复',
      evidence: 'curl /health 返回 200',
    })
    expect(
      db.select().from(taskStates).where(eq(taskStates.sessionId, session.id)).get()?.goalStatus,
    ).toBe('completed')
  })
})
