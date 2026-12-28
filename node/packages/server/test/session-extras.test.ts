import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  appendRunEvent,
  appendSessionEvent,
  applySchema,
  capabilityLeases,
  createRun,
  messages,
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

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-session-extras-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

function addSession(db: OpsDatabase, id = 's-1'): void {
  db.insert(sessions)
    .values({
      id,
      title: '测试会话',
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

function addMessage(db: OpsDatabase, role: string, content: string): number {
  const inserted = db
    .insert(messages)
    .values({ sessionId: 's-1', role, content, attachmentIds: [] })
    .run()
  const messageId = Number(inserted.lastInsertRowid)
  appendSessionEvent(db, {
    sessionId: 's-1',
    kind: 'message',
    role,
    content,
    payload: { message_id: messageId },
  })
  return messageId
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('session extras api', () => {
  it('lists runs for a session', async () => {
    const { db } = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '你好' })
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({ method: 'GET', url: '/api/sessions/s-1/runs' })
    expect(response.json()).toHaveLength(1)
    expect(response.json()[0]).toMatchObject({ id: run.id, status: 'queued' })
    await app.close()
  })

  it('lists and revokes leases', async () => {
    const { db } = createDatabase()
    addSession(db)
    db.insert(capabilityLeases)
      .values({
        id: 'lease-1',
        sessionId: 's-1',
        toolName: 'restart_service',
        source: 'builtin',
        host: 'web-1',
        resource: 'nginx',
        scope: {},
        label: '重启 nginx',
        createdBy: 'user',
        expiresAt: '2099-01-01 00:00:00',
        useCount: 0,
      })
      .run()
    const app = buildApp({ db, apiToken: null })
    const listed = await app.inject({ method: 'GET', url: '/api/sessions/s-1/leases' })
    expect(listed.json()).toHaveLength(1)
    const revoked = await app.inject({
      method: 'DELETE',
      url: '/api/sessions/s-1/leases/lease-1',
    })
    expect(revoked.json()).toEqual({ id: 'lease-1', revoked: true })
    const again = await app.inject({
      method: 'DELETE',
      url: '/api/sessions/s-1/leases/missing',
    })
    expect(again.statusCode).toBe(404)
    await app.close()
  })

  it('returns a snapshot with messages, runs and event history', async () => {
    const { db } = createDatabase()
    addSession(db)
    addMessage(db, 'user', '你好')
    createRun(db, { sessionId: 's-1', question: '你好' })
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({ method: 'GET', url: '/api/sessions/s-1/snapshot' })
    const snapshot = response.json()
    expect(snapshot.messages).toHaveLength(2)
    expect(snapshot.runs).toHaveLength(1)
    expect(Object.keys(snapshot.run_events)).toHaveLength(1)
    await app.close()
  })

  it('stops queued and active runs', async () => {
    const { db } = createDatabase()
    addSession(db)
    const first = createRun(db, { sessionId: 's-1', question: 'one' })
    createRun(db, { sessionId: 's-1', question: 'two' })
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({ method: 'POST', url: '/api/sessions/s-1/stop' })
    expect(response.json()).toEqual({ session_id: 's-1', stopped: 2 })
    const runs = await app.inject({ method: 'GET', url: '/api/sessions/s-1/runs' })
    expect(runs.json().every((run: any) => run.status === 'cancelled')).toBe(true)
    expect(first.id).toBeTruthy()
    await app.close()
  })

  it('returns context projection and compacts it', async () => {
    const { db } = createDatabase()
    addSession(db)
    addMessage(db, 'user', '检查磁盘')
    addMessage(db, 'assistant', '磁盘正常')
    const app = buildApp({ db, apiToken: null })
    const context = await app.inject({ method: 'GET', url: '/api/sessions/s-1/context' })
    expect(context.json()).toMatchObject({ session_id: 's-1', budget_tokens: 12000 })
    const compacted = await app.inject({
      method: 'POST',
      url: '/api/sessions/s-1/context/compact',
    })
    expect(compacted.statusCode).toBe(200)
    expect(compacted.json().compacted).toBe(true)
    const after = await app.inject({ method: 'GET', url: '/api/sessions/s-1/context' })
    expect(after.json()).toMatchObject({
      has_compaction: true,
      summary_tokens: expect.any(Number),
      raw_tokens: expect.any(Number),
      percent: expect.any(Number),
      hidden_segments: 0,
    })
    expect(after.json().last_compaction).toMatchObject({
      covers_through_event_id: expect.any(Number),
    })
    expect(after.json().segments[0]).toMatchObject({ kind: 'compaction', label: '上下文摘要' })
    await app.close()
  })

  it('returns real context usage from the latest run event', async () => {
    const { db } = createDatabase()
    addSession(db)
    addMessage(db, 'user', '检查磁盘')
    const run = createRun(db, {
      sessionId: 's-1',
      question: '检查磁盘',
      recordUserMessage: false,
    })
    appendRunEvent(db, run.id, 'context_usage', {
      model: 'caict-DeepSeek-V4.1-Flash-1017',
      prompt_tokens: 17255,
      output_tokens: 899,
      budget_tokens: 1024000,
      window_tokens: 1024000,
      percent: 1.7,
    })
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({ method: 'GET', url: '/api/sessions/s-1/context' })
    expect(response.json()).toMatchObject({
      session_id: 's-1',
      model: 'caict-DeepSeek-V4.1-Flash-1017',
      usage_source: 'run',
      used_tokens: 17255,
      budget_tokens: 1024000,
      model_window: 1024000,
    })
    expect(response.json().percent).toBeGreaterThan(1)
    await app.close()
  })

  it('exports a session as markdown', async () => {
    const { db } = createDatabase()
    addSession(db)
    addMessage(db, 'user', '你好')
    addMessage(db, 'assistant', '你好！')
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({ method: 'GET', url: '/api/sessions/s-1/export' })
    expect(response.statusCode).toBe(200)
    expect(response.headers['content-type']).toContain('text/markdown')
    expect(response.body).toContain('# 测试会话')
    expect(response.body).toContain('### 助手')
    await app.close()
  })

  it('upserts and deletes assistant feedback', async () => {
    const { db } = createDatabase()
    addSession(db)
    const messageId = addMessage(db, 'assistant', '回答')
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({
      method: 'PUT',
      url: `/api/sessions/s-1/messages/${messageId}/feedback`,
      payload: { rating: 'down', reasons: ['不准确'], comment: '再试一次' },
    })
    expect(created.json()).toMatchObject({ rating: 'down', reasons: ['不准确'] })
    const updated = await app.inject({
      method: 'PUT',
      url: `/api/sessions/s-1/messages/${messageId}/feedback`,
      payload: { rating: 'up' },
    })
    expect(updated.json()).toMatchObject({ rating: 'up', comment: null })
    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/sessions/s-1/messages/${messageId}/feedback`,
    })
    expect(deleted.json()).toEqual({ message_id: messageId, deleted: true })
    await app.close()
  })

  it('rejects feedback on user messages', async () => {
    const { db } = createDatabase()
    addSession(db)
    const messageId = addMessage(db, 'user', '问题')
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({
      method: 'PUT',
      url: `/api/sessions/s-1/messages/${messageId}/feedback`,
      payload: { rating: 'up' },
    })
    expect(response.statusCode).toBe(400)
    await app.close()
  })

  it('returns and rebuilds task state', async () => {
    const { db } = createDatabase()
    addSession(db)
    addMessage(db, 'assistant', '总结内容')
    const app = buildApp({ db, apiToken: null })
    const initial = await app.inject({ method: 'GET', url: '/api/sessions/s-1/task-state' })
    expect(initial.json()).toMatchObject({ session_id: 's-1', status: 'idle', version: 0 })
    const rebuilt = await app.inject({
      method: 'POST',
      url: '/api/sessions/s-1/task-state/rebuild',
    })
    expect(rebuilt.json()).toMatchObject({ session_id: 's-1', version: 1, summary: '总结内容' })
    await app.close()
  })

  it('returns 404 for a missing session', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({ method: 'GET', url: '/api/sessions/missing/runs' })
    expect(response.statusCode).toBe(404)
    await app.close()
  })
})
