import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  appendRunEvent,
  applySchema,
  createRun,
  finishRun,
  openDatabase,
  readSchemaFile,
  sessions,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const previousDataDir = process.env.OPS_AGENT_DATA_DIR

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-sub-'))
  dirs.push(dir)
  process.env.OPS_AGENT_DATA_DIR = join(dir, 'data')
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

function subscribe(port: number, runId: string, signal?: AbortSignal) {
  return fetch(`http://127.0.0.1:${port}/api/rpc/subscribe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'runs.events', payload: { run_id: runId } }),
    ...(signal ? { signal } : {}),
  })
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  if (previousDataDir === undefined) delete process.env.OPS_AGENT_DATA_DIR
  else process.env.OPS_AGENT_DATA_DIR = previousDataDir
})

describe('run event subscriptions', () => {
  it('两个窗口订阅不同运行，只收到各自事件', async () => {
    const db = createDatabase()
    addSession(db, 's-a')
    addSession(db, 's-b')
    const runA = createRun(db, { sessionId: 's-a', question: 'A' })
    const runB = createRun(db, { sessionId: 's-b', question: 'B' })
    appendRunEvent(db, runA.id, 'answer', { content: 'only-a' })
    appendRunEvent(db, runB.id, 'answer', { content: 'only-b' })
    finishRun(db, runA.id, { status: 'succeeded', answer: 'only-a' })
    finishRun(db, runB.id, { status: 'succeeded', answer: 'only-b' })

    const app = buildApp({ db, apiToken: null })
    const address = await app.listen({ port: 0, host: '127.0.0.1' })
    const port = Number(new URL(address).port)
    try {
      const [responseA, responseB] = await Promise.all([
        subscribe(port, runA.id),
        subscribe(port, runB.id),
      ])
      const [bodyA, bodyB] = await Promise.all([responseA.text(), responseB.text()])
      expect(bodyA).toContain('only-a')
      expect(bodyA).not.toContain('only-b')
      expect(bodyB).toContain('only-b')
      expect(bodyB).not.toContain('only-a')
    } finally {
      await app.close()
    }
  })

  it('同一运行的两个订阅者都能收到事件，取消其中一个不影响另一个', async () => {
    const db = createDatabase()
    addSession(db, 's-1')
    const run = createRun(db, { sessionId: 's-1', question: '共享' })
    appendRunEvent(db, run.id, 'answer', { content: 'shared-event' })
    finishRun(db, run.id, { status: 'succeeded', answer: 'shared-event' })

    const app = buildApp({ db, apiToken: null })
    const address = await app.listen({ port: 0, host: '127.0.0.1' })
    const port = Number(new URL(address).port)
    const controller = new AbortController()
    try {
      const cancelled = subscribe(port, run.id, controller.signal)
      const alive = subscribe(port, run.id)
      const [cancelledResponse, aliveResponse] = await Promise.all([cancelled, alive])
      controller.abort()
      await expect(cancelledResponse.text()).rejects.toThrow()
      expect(await aliveResponse.text()).toContain('shared-event')
    } finally {
      await app.close()
    }
  })
})
