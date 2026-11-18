import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createRun,
  createSession,
  getRun,
  openDatabase,
  readSchemaFile,
  runEvents,
  runs,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

import { failStalledRuns } from '../src/watchdog'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-watchdog-'))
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

function queuedRun(db: OpsDatabase, title: string): string {
  const session = createSession(db, { title, permissionMode: 'auto' })
  return createRun(db, { sessionId: session.id, question: 'q' }).id
}

describe('stalled run watchdog', () => {
  it('终止长时间无进展的 running 运行', () => {
    const db = createDatabase()
    const runId = queuedRun(db, '卡死运行')
    db.update(runs)
      .set({
        status: 'running',
        startedAt: '2026-01-01 00:00:00',
        createdAt: '2026-01-01 00:00:00',
      })
      .where(eq(runs.id, runId))
      .run()
    db.update(runEvents)
      .set({ createdAt: '2026-01-01 00:00:00' })
      .where(eq(runEvents.runId, runId))
      .run()

    const now = new Date('2026-01-01T00:20:00.000Z').getTime()
    expect(failStalledRuns(db, 600, now)).toBe(1)
    const run = getRun(db, runId)
    expect(run?.status).toBe('failed')
    expect(run?.error).toContain('没有新的进展')
    expect(run?.finishedAt).toBeTruthy()
  })

  it('只处理 running，最近有进展或等待审批的运行保持不动', () => {
    const db = createDatabase()
    const fresh = queuedRun(db, '新运行')
    db.update(runs)
      .set({ status: 'running', startedAt: '2026-01-05 10:00:00' })
      .where(eq(runs.id, fresh))
      .run()

    const waiting = queuedRun(db, '等待审批')
    db.update(runs)
      .set({ status: 'waiting_approval', createdAt: '2026-01-01 00:00:00' })
      .where(eq(runs.id, waiting))
      .run()

    const now = new Date('2026-01-05T10:05:00.000Z').getTime()
    expect(failStalledRuns(db, 600, now)).toBe(0)
    expect(getRun(db, fresh)?.status).toBe('running')
    expect(getRun(db, waiting)?.status).toBe('waiting_approval')
    expect(failStalledRuns(db, 0, now)).toBe(0)
  })
})
