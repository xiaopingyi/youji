import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  messages,
  openDatabase,
  readSchemaFile,
  runEvents,
  runs,
  sessionEvents,
  sessions,
  type DatabaseHandle,
  type OpsDatabase,
} from '../src'
import {
  appendRunEvent,
  cancelRun,
  claimNextRun,
  createRun,
  finishRun,
  getRun,
  listRunEvents,
  listRuns,
  updateRunStatus,
} from '../src/repositories/runs'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-runs-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

function addSession(db: OpsDatabase, id: string): void {
  db.insert(sessions)
    .values({
      id,
      title: id,
      permissionMode: 'auto',
      planApproval: false,
      goalMode: false,
      goalMaxRounds: 5,
      shareMemory: true,
      pinned: false,
      unread: false,
    })
    .run()
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('runs repository', () => {
  it('creates a queued run with the user message and initial events', () => {
    const db = createDatabase()
    addSession(db, 's-1')
    const run = createRun(db, { sessionId: 's-1', question: '检查磁盘' })
    expect(run.status).toBe('queued')
    expect(run.questionMessageId).not.toBeNull()

    const msgs = db.select().from(messages).all()
    expect(msgs).toMatchObject([{ role: 'user', content: '检查磁盘' }])
    expect(db.select().from(sessionEvents).all()).toHaveLength(1)
    const events = db.select().from(runEvents).all()
    expect(events).toMatchObject([{ seq: 1, kind: 'status', payload: { status: 'queued' } }])
    expect(db.select().from(sessions).where(eq(sessions.id, 's-1')).get()?.lastRunStatus).toBe(
      'queued',
    )
  })

  it('can skip recording the user message', () => {
    const db = createDatabase()
    addSession(db, 's-1')
    const run = createRun(db, {
      sessionId: 's-1',
      question: 'continuation',
      recordUserMessage: false,
    })
    expect(run.questionMessageId).toBeNull()
    expect(db.select().from(messages).all()).toHaveLength(0)
  })

  it('reads and lists runs', () => {
    const db = createDatabase()
    addSession(db, 's-1')
    const first = createRun(db, { sessionId: 's-1', question: 'one' })
    const second = createRun(db, { sessionId: 's-1', question: 'two' })
    db.update(runs).set({ createdAt: '2026-01-01 00:00:00' }).where(eq(runs.id, first.id)).run()
    db.update(runs).set({ createdAt: '2026-02-01 00:00:00' }).where(eq(runs.id, second.id)).run()
    expect(getRun(db, first.id)?.question).toBe('one')
    expect(getRun(db, 'missing')).toBeNull()
    expect(listRuns(db, 's-1').map((run) => run.id)).toEqual([second.id, first.id])
  })

  it('claims a queued run atomically', () => {
    const db = createDatabase()
    addSession(db, 's-1')
    const run = createRun(db, { sessionId: 's-1', question: 'one' })
    const claimed = claimNextRun(db)
    expect(claimed?.id).toBe(run.id)
    expect(claimed?.status).toBe('running')
    expect(claimed?.startedAt).not.toBeNull()
    expect(listRunEvents(db, run.id).map((event) => event.seq)).toEqual([1, 2])
    expect(db.select().from(sessions).where(eq(sessions.id, 's-1')).get()?.lastRunStatus).toBe(
      'running',
    )
    expect(claimNextRun(db)).toBeNull()
  })

  it('serialises runs within one session but allows another session', () => {
    const db = createDatabase()
    addSession(db, 's-1')
    addSession(db, 's-2')
    const first = createRun(db, { sessionId: 's-1', question: 'one' })
    const second = createRun(db, { sessionId: 's-1', question: 'two' })
    const other = createRun(db, { sessionId: 's-2', question: 'other' })
    db.update(runs).set({ createdAt: '2026-01-01 00:00:00' }).where(eq(runs.id, first.id)).run()
    db.update(runs).set({ createdAt: '2026-02-01 00:00:00' }).where(eq(runs.id, second.id)).run()
    db.update(runs).set({ createdAt: '2026-03-01 00:00:00' }).where(eq(runs.id, other.id)).run()

    expect(claimNextRun(db)?.id).toBe(first.id)
    const next = claimNextRun(db)
    expect(next?.id).toBe(other.id)
    expect(getRun(db, second.id)?.status).toBe('queued')
  })

  it('claims queued runs in creation order', () => {
    const db = createDatabase()
    addSession(db, 's-1')
    addSession(db, 's-2')
    const late = createRun(db, { sessionId: 's-2', question: 'late' })
    const early = createRun(db, { sessionId: 's-1', question: 'early' })
    db.update(runs).set({ createdAt: '2026-01-01 00:00:00' }).where(eq(runs.id, early.id)).run()
    db.update(runs).set({ createdAt: '2026-02-01 00:00:00' }).where(eq(runs.id, late.id)).run()
    expect(claimNextRun(db)?.id).toBe(early.id)
  })

  it('appends events with increasing seq and supports afterSeq', () => {
    const db = createDatabase()
    addSession(db, 's-1')
    const run = createRun(db, { sessionId: 's-1', question: 'one' })
    expect(appendRunEvent(db, run.id, 'answer', { text: 'a' })).toBe(2)
    expect(appendRunEvent(db, run.id, 'answer', { text: 'b' })).toBe(3)
    expect(listRunEvents(db, run.id).map((event) => event.seq)).toEqual([1, 2, 3])
    expect(listRunEvents(db, run.id, 2).map((event) => event.seq)).toEqual([3])
  })

  it('coalesces consecutive thinking snapshots into one event', () => {
    const db = createDatabase()
    addSession(db, 's-1')
    const run = createRun(db, { sessionId: 's-1', question: 'one' })
    const first = appendRunEvent(db, run.id, 'assistant_thinking', { content: '先' })
    const second = appendRunEvent(db, run.id, 'assistant_thinking', { content: '先检查' })
    expect(second).toBe(first)
    const thinking = listRunEvents(db, run.id).filter(
      (event) => event.kind === 'assistant_thinking',
    )
    expect(thinking).toHaveLength(1)
    expect(thinking[0]?.payload).toEqual({ content: '先检查' })

    appendRunEvent(db, run.id, 'status', { status: 'running' })
    const next = appendRunEvent(db, run.id, 'assistant_thinking', { content: '新一段' })
    expect(next).toBeGreaterThan(first)
    expect(
      listRunEvents(db, run.id).filter((event) => event.kind === 'assistant_thinking'),
    ).toHaveLength(2)
  })

  it('updates run status and starts the clock when running', () => {
    const db = createDatabase()
    addSession(db, 's-1')
    const run = createRun(db, { sessionId: 's-1', question: 'one' })
    updateRunStatus(db, run.id, 'running')
    const updated = getRun(db, run.id)
    expect(updated?.status).toBe('running')
    expect(updated?.startedAt).not.toBeNull()
    expect(listRunEvents(db, run.id).at(-1)).toMatchObject({
      kind: 'status',
      payload: { status: 'running' },
    })
  })

  it('finishes a run and marks the session unread', () => {
    const db = createDatabase()
    addSession(db, 's-1')
    const run = createRun(db, { sessionId: 's-1', question: 'one' })
    finishRun(db, run.id, { status: 'succeeded', answer: 'done' })
    const finished = getRun(db, run.id)
    expect(finished?.status).toBe('succeeded')
    expect(finished?.answer).toBe('done')
    expect(finished?.finishedAt).not.toBeNull()
    expect(db.select().from(sessions).where(eq(sessions.id, 's-1')).get()?.unread).toBe(true)
  })

  it('records a failure message', () => {
    const db = createDatabase()
    addSession(db, 's-1')
    const run = createRun(db, { sessionId: 's-1', question: 'one' })
    finishRun(db, run.id, { status: 'failed', error: 'boom' })
    expect(getRun(db, run.id)?.error).toBe('boom')
  })

  it('cancels a queued run immediately', () => {
    const db = createDatabase()
    addSession(db, 's-1')
    const run = createRun(db, { sessionId: 's-1', question: 'one' })
    const cancelled = cancelRun(db, run.id)
    expect(cancelled?.status).toBe('cancelled')
    expect(cancelled?.finishedAt).not.toBeNull()
  })

  it('only requests cancellation for a running run', () => {
    const db = createDatabase()
    addSession(db, 's-1')
    const run = createRun(db, { sessionId: 's-1', question: 'one' })
    claimNextRun(db)
    const cancelled = cancelRun(db, run.id)
    expect(cancelled?.status).toBe('running')
    expect(cancelled?.cancelRequested).toBe(true)
  })

  it('leaves terminal runs unchanged', () => {
    const db = createDatabase()
    addSession(db, 's-1')
    const run = createRun(db, { sessionId: 's-1', question: 'one' })
    finishRun(db, run.id, { status: 'succeeded', answer: 'done' })
    const cancelled = cancelRun(db, run.id)
    expect(cancelled?.status).toBe('succeeded')
    expect(cancelled?.cancelRequested).toBe(false)
  })

  it('returns null for unknown runs', () => {
    const db = createDatabase()
    expect(cancelRun(db, 'missing')).toBeNull()
    expect(getRun(db, 'missing')).toBeNull()
  })

  it('WAL 快照冲突时重试而不是抛错', () => {
    let attempts = 0
    const fake = {
      transaction: () => {
        attempts += 1
        if (attempts < 3) {
          const error = new Error('database is locked') as Error & { code: string }
          error.code = 'SQLITE_BUSY_SNAPSHOT'
          throw error
        }
        return null
      },
    } as unknown as OpsDatabase
    expect(claimNextRun(fake)).toBeNull()
    expect(attempts).toBe(3)
  })
})
