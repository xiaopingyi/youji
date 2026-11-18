import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  openDatabase,
  readSchemaFile,
  runEvents,
  runs,
  sessions,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-runs-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface SeedRunOptions {
  id?: string
  status?: string
  answer?: string | null
  error?: string | null
}

function seedSession(db: any, id = 's-1'): void {
  db.insert(sessions)
    .values({
      id,
      title: '运维会话',
      permissionMode: 'auto',
      planApproval: false,
      goalMode: false,
      goalMaxRounds: 10,
      shareMemory: true,
      pinned: false,
      unread: false,
    })
    .run()
}

function seedRun(db: any, options: SeedRunOptions = {}): string {
  const id = options.id ?? 'r-1'
  seedSession(db)
  db.insert(runs)
    .values({
      id,
      sessionId: 's-1',
      status: options.status ?? 'running',
      cancelRequested: false,
      autoContinue: false,
      readOnly: false,
      question: '检查磁盘',
      attachmentIds: [],
      answer: options.answer ?? null,
      error: options.error ?? null,
      createdAt: '2026-01-01 00:00:00',
      startedAt: '2026-01-01 00:00:01',
    })
    .run()
  return id
}

function seedEvent(db: any, runId: string, seq: number, kind: string, payload: unknown): void {
  db.insert(runEvents)
    .values({ runId, seq, kind, payload: payload as Record<string, unknown> })
    .run()
}

describe('runs module', () => {
  it('returns 404 for a missing run', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })

    const response = await app.inject({ method: 'GET', url: '/api/runs/missing' })
    expect(response.statusCode).toBe(404)
    expect(response.json()).toEqual({ detail: '运行不存在' })

    const history = await app.inject({
      method: 'GET',
      url: '/api/runs/missing/events/history',
    })
    expect(history.statusCode).toBe(404)
    expect(history.json()).toEqual({ detail: '运行不存在' })
    await app.close()
  })

  it('returns run fields aligned with the python contract', async () => {
    const { db } = createDatabase()
    seedRun(db, { status: 'succeeded', answer: '磁盘正常', error: null })
    const app = buildApp({ db, apiToken: null })

    const response = await app.inject({ method: 'GET', url: '/api/runs/r-1' })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({
      id: 'r-1',
      session_id: 's-1',
      status: 'succeeded',
      question: '检查磁盘',
      question_message_id: null,
      answer: '磁盘正常',
      error: null,
      cancel_requested: false,
      agent_version_id: null,
      parent_run_id: null,
      attachment_ids: [],
      created_at: '2026-01-01T00:00:00+00:00',
      started_at: '2026-01-01T00:00:01+00:00',
      finished_at: null,
    })
    await app.close()
  })

  it('filters transient events and folds consecutive thinking snapshots', async () => {
    const { db } = createDatabase()
    seedRun(db)
    seedEvent(db, 'r-1', 1, 'assistant_delta', { text: '片段' })
    seedEvent(db, 'r-1', 2, 'assistant_thinking', { text: '思考' })
    seedEvent(db, 'r-1', 3, 'status', { status: 'running' })
    seedEvent(db, 'r-1', 4, 'assistant_thinking', { text: '思考一' })
    seedEvent(db, 'r-1', 5, 'tool_call', { name: 'run_shell' })
    seedEvent(db, 'r-1', 6, 'assistant_thinking', { text: '思考三' })
    seedEvent(db, 'r-1', 7, 'tool_output_delta', { text: '流式输出' })
    seedEvent(db, 'r-1', 8, 'tool_result', { ok: true })

    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({
      method: 'GET',
      url: '/api/runs/r-1/events/history',
    })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual([
      { seq: 2, kind: 'assistant_thinking', payload: { text: '思考一' } },
      { seq: 3, kind: 'status', payload: { status: 'running' } },
      { seq: 5, kind: 'tool_call', payload: { name: 'run_shell' } },
      { seq: 6, kind: 'assistant_thinking', payload: { text: '思考三' } },
      { seq: 8, kind: 'tool_result', payload: { ok: true } },
    ])
    await app.close()
  })

  it('replays stored events then ends for a terminal run', async () => {
    const { db } = createDatabase()
    seedRun(db, { status: 'succeeded' })
    seedEvent(db, 'r-1', 1, 'status', { status: 'running' })
    seedEvent(db, 'r-1', 2, 'assistant_message', { text: '完成' })

    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({ method: 'GET', url: '/api/runs/r-1/events' })
    expect(response.statusCode).toBe(200)
    expect(response.headers['content-type']).toContain('text/event-stream')
    expect(response.headers['cache-control']).toBe('no-cache')
    expect(response.headers['x-accel-buffering']).toBe('no')
    expect(response.body).toContain('id: 1\nevent: status\ndata: {"status":"running"}\n\n')
    expect(response.body).toContain('id: 2\nevent: assistant_message\ndata: {"text":"完成"}\n\n')
    expect(response.body.indexOf('id: 1')).toBeLessThan(response.body.indexOf('id: 2'))
    await app.close()
  })

  it('resumes after Last-Event-ID and after query parameter', async () => {
    const { db } = createDatabase()
    seedRun(db, { status: 'cancelled' })
    seedEvent(db, 'r-1', 1, 'status', { step: 1 })
    seedEvent(db, 'r-1', 2, 'status', { step: 2 })
    seedEvent(db, 'r-1', 3, 'status', { step: 3 })

    const app = buildApp({ db, apiToken: null })
    const resumed = await app.inject({
      method: 'GET',
      url: '/api/runs/r-1/events',
      headers: { 'last-event-id': '2' },
    })
    expect(resumed.statusCode).toBe(200)
    expect(resumed.body).not.toContain('id: 1\n')
    expect(resumed.body).not.toContain('id: 2\n')
    expect(resumed.body).toContain('id: 3\nevent: status\ndata: {"step":3}\n\n')

    const queried = await app.inject({
      method: 'GET',
      url: '/api/runs/r-1/events?after=1',
    })
    expect(queried.statusCode).toBe(200)
    expect(queried.body).not.toContain('id: 1\n')
    expect(queried.body).toContain('id: 2\n')
    expect(queried.body).toContain('id: 3\n')
    await app.close()
  })
})
