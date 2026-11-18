import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  approvals,
  openDatabase,
  readSchemaFile,
  runs,
  sessions,
  type DatabaseHandle,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-run-control-'))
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
  sessionId?: string
  status?: string
  cancelRequested?: boolean
  createdAt?: string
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
  db.insert(runs)
    .values({
      id,
      sessionId: options.sessionId ?? 's-1',
      status: options.status ?? 'running',
      cancelRequested: options.cancelRequested ?? false,
      autoContinue: false,
      readOnly: false,
      question: '检查磁盘',
      attachmentIds: [],
      createdAt: options.createdAt ?? '2026-01-01 00:00:00',
      startedAt: options.status === 'running' ? '2026-01-01 00:00:01' : null,
    })
    .run()
  return id
}

function createApp(db: any): any {
  return buildApp({ db, apiToken: null })
}

function readRun(db: any, runId: string): any {
  return db.select().from(runs).where(eq(runs.id, runId)).get()
}

describe('run control routes', () => {
  it('creates a run for a session and returns the run view', async () => {
    const { db } = createDatabase()
    seedSession(db)
    const app = createApp(db)

    const response = await app.inject({
      method: 'POST',
      url: '/api/sessions/s-1/runs',
      payload: { question: '  检查磁盘  ', attachment_ids: ['att-1', 'att-2'] },
    })

    expect(response.statusCode).toBe(201)
    const body = response.json()
    expect(body).toMatchObject({
      session_id: 's-1',
      status: 'queued',
      question: '检查磁盘',
      answer: null,
      error: null,
      cancel_requested: false,
      attachment_ids: ['att-1', 'att-2'],
    })
    expect(typeof body.id).toBe('string')
    expect(typeof body.question_message_id).toBe('number')
    expect(body.created_at).toMatch(/\+00:00$/)
    expect(body.started_at).toBeNull()
    expect(body.finished_at).toBeNull()
    expect(readRun(db, body.id)).toMatchObject({
      sessionId: 's-1',
      status: 'queued',
      question: '检查磁盘',
    })
    await app.close()
  })

  it('returns 404 when the session does not exist', async () => {
    const { db } = createDatabase()
    const app = createApp(db)

    const response = await app.inject({
      method: 'POST',
      url: '/api/sessions/missing/runs',
      payload: { question: '检查磁盘' },
    })

    expect(response.statusCode).toBe(404)
    expect(response.json()).toEqual({ detail: '会话不存在' })
    await app.close()
  })

  it('rejects an empty or whitespace-only question with 422', async () => {
    const { db } = createDatabase()
    seedSession(db)
    const app = createApp(db)

    for (const question of ['', '   ']) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/sessions/s-1/runs',
        payload: { question },
      })
      expect(response.statusCode).toBe(422)
      expect(typeof response.json().detail).toBe('string')
    }
    await app.close()
  })

  it('rejects a question longer than 4000 characters with 422', async () => {
    const { db } = createDatabase()
    seedSession(db)
    const app = createApp(db)

    const response = await app.inject({
      method: 'POST',
      url: '/api/sessions/s-1/runs',
      payload: { question: 'a'.repeat(4001) },
    })

    expect(response.statusCode).toBe(422)
    expect(response.json().detail).toContain('4000')
    await app.close()
  })

  it('caps attachment_ids at 10', async () => {
    const { db } = createDatabase()
    seedSession(db)
    const app = createApp(db)

    const tooMany = await app.inject({
      method: 'POST',
      url: '/api/sessions/s-1/runs',
      payload: {
        question: '检查磁盘',
        attachment_ids: Array.from({ length: 11 }, (_, index) => `att-${index}`),
      },
    })
    expect(tooMany.statusCode).toBe(422)
    expect(tooMany.json().detail).toContain('10')

    const boundary = await app.inject({
      method: 'POST',
      url: '/api/sessions/s-1/runs',
      payload: {
        question: '检查磁盘',
        attachment_ids: Array.from({ length: 10 }, (_, index) => `att-${index}`),
      },
    })
    expect(boundary.statusCode).toBe(201)
    expect(boundary.json().attachment_ids).toHaveLength(10)
    await app.close()
  })

  it('lists only running, waiting_approval and waiting_client_tool runs', async () => {
    const { db } = createDatabase()
    seedSession(db)
    seedRun(db, { id: 'r-run', status: 'running', createdAt: '2026-01-01 00:00:01' })
    seedRun(db, { id: 'r-appr', status: 'waiting_approval', createdAt: '2026-01-01 00:00:02' })
    seedRun(db, {
      id: 'r-tool',
      status: 'waiting_client_tool',
      createdAt: '2026-01-01 00:00:03',
    })
    seedRun(db, { id: 'r-queued', status: 'queued', createdAt: '2026-01-01 00:00:04' })
    seedRun(db, { id: 'r-done', status: 'succeeded', createdAt: '2026-01-01 00:00:05' })
    const app = createApp(db)

    const response = await app.inject({ method: 'GET', url: '/api/runs/active' })

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.map((item: any) => item.id)).toEqual(['r-run', 'r-appr', 'r-tool'])
    expect(body.map((item: any) => item.status)).toEqual([
      'running',
      'waiting_approval',
      'waiting_client_tool',
    ])
    await app.close()
  })

  it('cancels a queued run immediately', async () => {
    const { db } = createDatabase()
    seedSession(db)
    seedRun(db, { id: 'r-queued', status: 'queued' })
    const app = createApp(db)

    const response = await app.inject({
      method: 'POST',
      url: '/api/runs/r-queued/cancel',
    })

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body).toMatchObject({
      id: 'r-queued',
      status: 'cancelled',
      cancel_requested: false,
    })
    expect(body.finished_at).toMatch(/\+00:00$/)
    expect(readRun(db, 'r-queued')).toMatchObject({ status: 'cancelled' })
    await app.close()
  })

  it('marks a running run as cancel_requested instead of cancelling it', async () => {
    const { db } = createDatabase()
    seedSession(db)
    seedRun(db, { id: 'r-running', status: 'running' })
    const app = createApp(db)

    const response = await app.inject({
      method: 'POST',
      url: '/api/runs/r-running/cancel',
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      id: 'r-running',
      status: 'running',
      cancel_requested: true,
    })
    expect(readRun(db, 'r-running')).toMatchObject({
      status: 'running',
      cancelRequested: true,
    })
    await app.close()
  })

  it('returns 404 when cancelling an unknown run', async () => {
    const { db } = createDatabase()
    const app = createApp(db)

    const response = await app.inject({
      method: 'POST',
      url: '/api/runs/missing/cancel',
    })

    expect(response.statusCode).toBe(404)
    expect(response.json()).toEqual({ detail: '运行不存在' })
    await app.close()
  })

  it('lists approvals of a run with the python-shaped fields', async () => {
    const { db } = createDatabase()
    seedSession(db)
    seedRun(db, { id: 'r-1', status: 'waiting_approval' })
    db.insert(approvals)
      .values({
        id: 'a-1',
        runId: 'r-1',
        sessionId: 's-1',
        callId: 'call-1',
        toolName: 'run_shell',
        arguments: { command: 'systemctl restart nginx' },
        summary: '重启 nginx 服务',
        leaseScope: { tool: 'run_shell', label: '本任务重复执行同一命令' },
        status: 'pending',
        expiresAt: '2099-01-01 00:00:00',
        createdAt: '2026-01-01 00:00:00',
      })
      .run()
    db.insert(approvals)
      .values({
        id: 'a-2',
        runId: 'r-1',
        sessionId: 's-1',
        callId: 'call-2',
        toolName: 'local_read',
        arguments: { path: '/etc/hosts' },
        summary: '读取本地文件',
        leaseScope: null,
        status: 'approved',
        decidedBy: 'user',
        expiresAt: '2099-01-01 00:00:00',
        createdAt: '2026-01-01 00:00:01',
      })
      .run()
    const app = createApp(db)

    const response = await app.inject({
      method: 'GET',
      url: '/api/runs/r-1/approvals',
    })

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body).toHaveLength(2)
    expect(body[0]).toMatchObject({
      id: 'a-1',
      run_id: 'r-1',
      call_id: 'call-1',
      tool_name: 'run_shell',
      arguments: { command: 'systemctl restart nginx' },
      summary: '重启 nginx 服务',
      status: 'pending',
      decided_by: null,
      lease: { eligible: true, minutes: 30 },
    })
    expect(body[1]).toMatchObject({
      id: 'a-2',
      status: 'approved',
      decided_by: 'user',
      lease: { eligible: false, minutes: 0, label: '' },
    })
    expect(body[0].created_at).toBe('2026-01-01T00:00:00+00:00')
    expect(body[0].expires_at).toBe('2099-01-01T00:00:00+00:00')
    await app.close()
  })

  it('returns 404 when listing approvals of an unknown run', async () => {
    const { db } = createDatabase()
    const app = createApp(db)

    const response = await app.inject({
      method: 'GET',
      url: '/api/runs/missing/approvals',
    })

    expect(response.statusCode).toBe(404)
    expect(response.json()).toEqual({ detail: '运行不存在' })
    await app.close()
  })
})
