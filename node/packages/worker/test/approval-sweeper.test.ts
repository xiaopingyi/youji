import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createApproval,
  createRun,
  decideApproval,
  openDatabase,
  readSchemaFile,
  sessions,
  updateRunStatus,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { startApprovalSweeper } from '../src/approval-sweeper'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-sweeper-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

function addSession(db: OpsDatabase, id = 's-1'): void {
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

function prepare(db: OpsDatabase, decision: 'approved' | 'rejected' = 'approved', waiting = true) {
  addSession(db)
  const run = createRun(db, { sessionId: 's-1', question: '检查' })
  const approval = createApproval(db, {
    runId: run.id,
    callId: 'call-1',
    toolName: 'check_disk_usage',
    arguments: { host: 'web-1' },
    summary: '检查',
    sessionId: 's-1',
  })
  decideApproval(db, approval.id, { decision, decidedBy: 'user', leaseMinutes: 0 })
  if (waiting) {
    updateRunStatus(db, run.id, 'running')
    updateRunStatus(db, run.id, 'waiting_approval')
  } else {
    updateRunStatus(db, run.id, 'succeeded')
  }
  return { run, approval }
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('approval sweeper', () => {
  it('resumes approved approvals whose run is waiting', async () => {
    const db = createDatabase()
    const { approval } = prepare(db)
    const called: string[] = []
    const sweeper = startApprovalSweeper({
      db,
      intervalMs: 10,
      resume: async (id) => {
        called.push(id)
      },
    })
    await delay(60)
    await sweeper.stop()
    expect(called).toEqual([approval.id])
  })

  it('picks up rejected approvals so rejection is fed back to the model', async () => {
    const db = createDatabase()
    const { approval } = prepare(db, 'rejected')
    const called: string[] = []
    const sweeper = startApprovalSweeper({
      db,
      intervalMs: 10,
      resume: async (id) => {
        called.push(id)
      },
    })
    await delay(60)
    await sweeper.stop()
    expect(called).toEqual([approval.id])
  })

  it('ignores approvals whose run is no longer waiting', async () => {
    const db = createDatabase()
    prepare(db, 'approved', false)
    const called: string[] = []
    const sweeper = startApprovalSweeper({
      db,
      intervalMs: 10,
      resume: async (id) => {
        called.push(id)
      },
    })
    await delay(60)
    await sweeper.stop()
    expect(called).toEqual([])
  })

  it('does not duplicate an approval that is already resuming', async () => {
    const db = createDatabase()
    prepare(db)
    const gate = deferred()
    let calls = 0
    const sweeper = startApprovalSweeper({
      db,
      intervalMs: 10,
      resume: async () => {
        calls += 1
        await gate.promise
      },
    })
    await delay(60)
    expect(calls).toBe(1)
    gate.resolve()
    await sweeper.stop()
  })

  it('waits for in-flight resumes when stopped', async () => {
    const db = createDatabase()
    prepare(db)
    const gate = deferred()
    let finished = false
    const sweeper = startApprovalSweeper({
      db,
      intervalMs: 10,
      resume: async () => {
        await gate.promise
        finished = true
      },
    })
    await delay(40)
    const stopping = sweeper.stop()
    await delay(20)
    expect(finished).toBe(false)
    gate.resolve()
    await stopping
    expect(finished).toBe(true)
  })

  it('stops on abort', async () => {
    const db = createDatabase()
    const controller = new AbortController()
    const sweeper = startApprovalSweeper({
      db,
      intervalMs: 10,
      signal: controller.signal,
      resume: async () => undefined,
    })
    controller.abort()
    await delay(40)
    expect(sweeper.running).toBe(false)
  })

  it('waits for sibling approvals and resumes the run only once', async () => {
    const db = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '批处理' })
    const make = (callId: string) =>
      createApproval(db, {
        runId: run.id,
        callId,
        toolName: 'check_disk_usage',
        arguments: { host: 'web-1' },
        summary: '检查',
        sessionId: 's-1',
      })
    const first = make('call-1')
    const second = make('call-2')
    updateRunStatus(db, run.id, 'running')
    updateRunStatus(db, run.id, 'waiting_approval')
    decideApproval(db, first.id, { decision: 'approved', decidedBy: 'user', leaseMinutes: 0 })

    const called: string[] = []
    const sweeper = startApprovalSweeper({
      db,
      intervalMs: 10,
      resume: async (id) => {
        called.push(id)
      },
    })
    await delay(60)
    expect(called).toEqual([])

    decideApproval(db, second.id, { decision: 'approved', decidedBy: 'user', leaseMinutes: 0 })
    await delay(60)
    await sweeper.stop()
    expect(called).toHaveLength(1)
  })
})
