import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createRun,
  openDatabase,
  readSchemaFile,
  runs,
  sessions,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'
import { runWorkerOnce, startWorker } from '../src/loop'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-worker-'))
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

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('runWorkerOnce', () => {
  it('returns null when there is nothing to claim', async () => {
    const db = createDatabase()
    expect(await runWorkerOnce({ db, execute: async () => undefined })).toBeNull()
  })

  it('claims a run and executes it', async () => {
    const db = createDatabase()
    addSession(db, 's-1')
    const run = createRun(db, { sessionId: 's-1', question: 'one' })
    const executed: string[] = []
    const claimed = await runWorkerOnce({
      db,
      execute: async (runId) => {
        executed.push(runId)
      },
    })
    expect(claimed?.id).toBe(run.id)
    expect(executed).toEqual([run.id])
  })

  it('reports execution errors without throwing', async () => {
    const db = createDatabase()
    addSession(db, 's-1')
    const run = createRun(db, { sessionId: 's-1', question: 'one' })
    const errors: unknown[] = []
    const claimed = await runWorkerOnce({
      db,
      execute: async () => {
        throw new Error('boom')
      },
      onError: (error) => errors.push(error),
    })
    expect(claimed?.id).toBe(run.id)
    expect(errors).toHaveLength(1)
  })
})

describe('startWorker', () => {
  it('drains queued runs up to the concurrency limit', async () => {
    const db = createDatabase()
    for (const id of ['s-1', 's-2', 's-3']) addSession(db, id)
    for (const id of ['s-1', 's-2', 's-3']) createRun(db, { sessionId: id, question: id })
    const executed: string[] = []
    const worker = startWorker({
      db,
      concurrency: 3,
      pollIntervalMs: 10,
      execute: async (runId) => {
        executed.push(runId)
      },
    })
    await delay(80)
    await worker.stop()
    expect(executed).toHaveLength(3)
    expect(worker.running).toBe(false)
  })

  it('never exceeds the concurrency limit', async () => {
    const db = createDatabase()
    for (const id of ['s-1', 's-2', 's-3', 's-4']) {
      addSession(db, id)
      createRun(db, { sessionId: id, question: id })
    }
    const gate = deferred()
    let active = 0
    let peak = 0
    const worker = startWorker({
      db,
      concurrency: 2,
      pollIntervalMs: 10,
      execute: async () => {
        active += 1
        peak = Math.max(peak, active)
        await gate.promise
        active -= 1
      },
    })
    await delay(80)
    expect(peak).toBe(2)
    gate.resolve()
    await delay(60)
    await worker.stop()
    expect(peak).toBeLessThanOrEqual(2)
  })

  it('keeps one run per session in flight', async () => {
    const db = createDatabase()
    addSession(db, 's-1')
    addSession(db, 's-2')
    createRun(db, { sessionId: 's-1', question: 'one' })
    createRun(db, { sessionId: 's-1', question: 'two' })
    createRun(db, { sessionId: 's-2', question: 'other' })
    const activeBySession = new Map<string, number>()
    let maxSameSession = 0
    const worker = startWorker({
      db,
      concurrency: 2,
      pollIntervalMs: 10,
      execute: async (runId) => {
        const row = db.select().from(runs).where(eq(runs.id, runId)).get()
        const key = row?.sessionId ?? ''
        const current = (activeBySession.get(key) ?? 0) + 1
        activeBySession.set(key, current)
        maxSameSession = Math.max(maxSameSession, current)
        await delay(20)
        activeBySession.set(key, current - 1)
      },
    })
    await delay(150)
    await worker.stop()
    expect(maxSameSession).toBeLessThanOrEqual(1)
  })

  it('waits for in-flight work when stopped', async () => {
    const db = createDatabase()
    addSession(db, 's-1')
    createRun(db, { sessionId: 's-1', question: 'one' })
    const gate = deferred()
    let finished = false
    const worker = startWorker({
      db,
      pollIntervalMs: 10,
      execute: async () => {
        await gate.promise
        finished = true
      },
    })
    await delay(40)
    const stopping = worker.stop()
    await delay(20)
    expect(finished).toBe(false)
    gate.resolve()
    await stopping
    expect(finished).toBe(true)
  })

  it('does not claim new runs after stop', async () => {
    const db = createDatabase()
    addSession(db, 's-1')
    const executed: string[] = []
    const worker = startWorker({
      db,
      pollIntervalMs: 10,
      execute: async (runId) => {
        executed.push(runId)
      },
    })
    await worker.stop()
    createRun(db, { sessionId: 's-1', question: 'late' })
    await delay(40)
    expect(executed).toEqual([])
  })

  it('stops when the abort signal fires', async () => {
    const db = createDatabase()
    const controller = new AbortController()
    const worker = startWorker({
      db,
      pollIntervalMs: 10,
      signal: controller.signal,
      execute: async () => undefined,
    })
    controller.abort()
    await delay(40)
    expect(worker.running).toBe(false)
  })

  it('picks up runs created after start', async () => {
    const db = createDatabase()
    addSession(db, 's-1')
    const executed: string[] = []
    const worker = startWorker({
      db,
      pollIntervalMs: 10,
      execute: async (runId) => {
        executed.push(runId)
      },
    })
    await delay(30)
    const run = createRun(db, { sessionId: 's-1', question: 'late' })
    await delay(60)
    await worker.stop()
    expect(executed).toEqual([run.id])
  })
})
