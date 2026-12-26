import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  applySchema,
  messages,
  openDatabase,
  readSchemaFile,
  sessions,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-server-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

afterEach(() => {
  vi.unstubAllEnvs()
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const auth = { authorization: 'Bearer test-token' }

describe('node api skeleton', () => {
  it('serves the health contract without auth', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: 'test-token' })
    const response = await app.inject({ method: 'GET', url: '/api/health' })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ status: 'ok' })
    await app.close()
  })

  it('requires a bearer token on business routes', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: 'test-token' })
    const denied = await app.inject({ method: 'GET', url: '/api/sessions' })
    expect(denied.statusCode).toBe(401)
    // 401 响应需带 `bootstrapped`：前端据此区分"跳绑定页"与"等待主设备批准"。
    expect(denied.json()).toMatchObject({ bootstrapped: false })
    expect(denied.json().detail).toBeTruthy()

    const allowed = await app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: auth,
    })
    expect(allowed.statusCode).toBe(200)
    await app.close()
  })
})

describe('sessions module', () => {
  it('creates, lists, updates and deletes a session', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })

    const created = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { permission_mode: 'auto' },
    })
    expect(created.statusCode).toBe(201)
    const session = created.json()
    expect(session.title).toBe('新的运维会话')
    expect(session.permission_mode).toBe('auto')
    expect(session.plan_approval).toBe(false)
    expect(session.created_at).toMatch(/\+00:00$/)

    const updated = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${session.id}`,
      payload: { title: '迁移会话', pinned: true, permission_mode: 'full' },
    })
    expect(updated.statusCode).toBe(200)
    expect(updated.json()).toMatchObject({
      id: session.id,
      title: '迁移会话',
      pinned: true,
      permission_mode: 'full',
    })

    const listed = await app.inject({ method: 'GET', url: '/api/sessions' })
    expect(listed.statusCode).toBe(200)
    expect(listed.json()).toHaveLength(1)

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/sessions/${session.id}`,
    })
    expect(deleted.statusCode).toBe(200)
    expect(deleted.json()).toEqual({ id: session.id, deleted: true })

    const missing = await app.inject({
      method: 'GET',
      url: `/api/sessions/${session.id}/messages`,
    })
    expect(missing.statusCode).toBe(404)
    expect(missing.json()).toEqual({ detail: '会话不存在' })
    await app.close()
  })

  it('returns messages with the frozen field contract', async () => {
    const { db } = createDatabase()
    db.insert(sessions)
      .values({
        id: 's-1',
        title: 'node backend',
        permissionMode: 'auto',
        planApproval: false,
        goalMode: false,
        goalMaxRounds: 5,
        shareMemory: false,
        pinned: false,
        unread: true,
      })
      .run()
    db.insert(messages)
      .values({ sessionId: 's-1', role: 'user', content: '检查磁盘', attachmentIds: [] })
      .run()

    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({ method: 'GET', url: '/api/sessions/s-1/messages' })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject([
      {
        role: 'user',
        content: '检查磁盘',
        attachment_ids: [],
        attachments: [],
        run_id: null,
        usage: null,
        feedback: null,
      },
    ])
    await app.close()
  })

  it('orders pinned sessions before recent activity', async () => {
    const { db } = createDatabase()
    for (const [id, pinned, createdAt] of [
      ['older', false, '2026-01-01 00:00:00'],
      ['newer', false, '2026-02-01 00:00:00'],
      ['pinned', true, '2025-01-01 00:00:00'],
    ] as const) {
      db.insert(sessions)
        .values({
          id,
          title: id,
          permissionMode: 'auto',
          planApproval: false,
          goalMode: false,
          goalMaxRounds: 5,
          shareMemory: true,
          pinned,
          unread: false,
          createdAt,
        })
        .run()
    }
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({ method: 'GET', url: '/api/sessions' })
    expect(response.json().map((item: { id: string }) => item.id)).toEqual([
      'pinned',
      'newer',
      'older',
    ])
    await app.close()
  })
})

describe('ops monitoring settings', () => {
  it('persists the runtime auto-sampling switch', async () => {
    vi.stubEnv('OPS_AGENT_MONITORING_ENABLED', '')
    vi.stubEnv('OPS_AGENT_MONITORING_INTERVAL_SECONDS', '')
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })

    const initial = await app.inject({ method: 'GET', url: '/api/ops/monitoring/settings' })
    expect(initial.statusCode).toBe(200)
    expect(initial.json()).toMatchObject({
      enabled: false,
      runtime_enabled: false,
      env_enabled: false,
      interval_seconds: 60,
    })

    const update = await app.inject({
      method: 'PUT',
      url: '/api/ops/monitoring/settings',
      payload: { enabled: true },
    })
    expect(update.statusCode).toBe(200)
    expect(update.json()).toMatchObject({ enabled: true, runtime_enabled: true })

    const reread = await app.inject({ method: 'GET', url: '/api/ops/monitoring/settings' })
    expect(reread.json()).toMatchObject({ enabled: true, runtime_enabled: true })

    const invalid = await app.inject({
      method: 'PUT',
      url: '/api/ops/monitoring/settings',
      payload: { enabled: 'yes' },
    })
    expect(invalid.statusCode).toBe(422)
    await app.close()
  })
})
