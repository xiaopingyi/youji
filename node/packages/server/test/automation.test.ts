import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  openDatabase,
  readSchemaFile,
  recordDelivery,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { buildApp } from '../src/app'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-automation-api-'))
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

const task = {
  name: '每日巡检',
  prompt: '巡检',
  cron_expression: '0 9 * * *',
}

describe('scheduled task api', () => {
  it('creates, lists, updates and deletes a task', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({ method: 'POST', url: '/api/scheduled-tasks', payload: task })
    expect(created.statusCode).toBe(201)
    const row = created.json()
    expect(row).toMatchObject({
      name: '每日巡检',
      enabled: true,
      cron_expression: '0 9 * * *',
    })
    expect(row.next_run_at).toBeTruthy()

    const listed = await app.inject({ method: 'GET', url: '/api/scheduled-tasks' })
    expect(listed.json()).toHaveLength(1)

    const updated = await app.inject({
      method: 'PUT',
      url: `/api/scheduled-tasks/${row.id}`,
      payload: { enabled: false },
    })
    expect(updated.json()).toMatchObject({ enabled: false, next_run_at: null })

    const runs = await app.inject({ method: 'GET', url: `/api/scheduled-tasks/${row.id}/runs` })
    expect(runs.json()).toEqual([])

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/scheduled-tasks/${row.id}`,
    })
    expect(deleted.json()).toEqual({ id: row.id, deleted: true })
    await app.close()
  })

  it('rejects invalid cron and enqueues a run on demand', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({ method: 'POST', url: '/api/scheduled-tasks', payload: task })
    const row = created.json()

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/scheduled-tasks',
      payload: { ...task, cron_expression: '* * * *' },
    })
    expect(invalid.statusCode).toBe(400)
    expect(invalid.json().detail).toContain('5 个字段')

    const run = await app.inject({
      method: 'POST',
      url: `/api/scheduled-tasks/${row.id}/run`,
    })
    expect(run.statusCode).toBe(201)
    const payload = run.json()
    expect(payload).toMatchObject({ task_id: row.id, status: 'queued' })
    expect(payload.run_id).toBeTruthy()
    expect(payload.session_id).toBeTruthy()

    const runs = await app.inject({ method: 'GET', url: `/api/scheduled-tasks/${row.id}/runs` })
    expect(runs.json()).toMatchObject([
      { id: payload.run_id, session_id: payload.session_id, status: 'queued' },
    ])
    await app.close()
  })

  it('validates required fields', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({ method: 'POST', url: '/api/scheduled-tasks', payload: {} })
    expect(response.statusCode).toBe(422)
    expect(response.json()).toEqual({ detail: 'name 不能为空' })
    await app.close()
  })

  it('returns 404 for missing tasks', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const response = await app.inject({ method: 'DELETE', url: '/api/scheduled-tasks/missing' })
    expect(response.statusCode).toBe(404)
    expect(response.json()).toEqual({ detail: '定时任务不存在' })
    await app.close()
  })
})

describe('notification channel api', () => {
  const channel = {
    name: 'Webhook',
    kind: 'webhook',
    config: { url: 'http://127.0.0.1:9/hook', format: 'json' },
    events: ['alert'],
  }

  it('creates, updates and deletes a channel', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const created = await app.inject({
      method: 'POST',
      url: '/api/notifications/channels',
      payload: channel,
    })
    expect(created.statusCode).toBe(201)
    const row = created.json()
    expect(row).toMatchObject({
      name: 'Webhook',
      enabled: true,
      config: { url: 'http://127.0.0.1:9/hook', format: 'json' },
    })
    expect(row.config_ciphertext).toBeUndefined()

    const listed = await app.inject({ method: 'GET', url: '/api/notifications/channels' })
    expect(listed.json()).toHaveLength(1)
    expect(listed.json()[0].config).toBeTruthy()

    const updated = await app.inject({
      method: 'PUT',
      url: `/api/notifications/channels/${row.id}`,
      payload: { enabled: false },
    })
    expect(updated.json()).toMatchObject({ enabled: false })

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/notifications/channels/${row.id}`,
    })
    expect(deleted.json()).toEqual({ id: row.id, deleted: true })
    await app.close()
  })

  it('validates channel fields and 404s', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/notifications/channels',
      payload: { name: 'x' },
    })
    expect(invalid.statusCode).toBe(422)
    const badUrl = await app.inject({
      method: 'POST',
      url: '/api/notifications/channels',
      payload: { ...channel, config: { url: 'not-a-url' } },
    })
    expect(badUrl.statusCode).toBe(400)
    const missing = await app.inject({
      method: 'PUT',
      url: '/api/notifications/channels/missing',
      payload: { name: 'x' },
    })
    expect(missing.statusCode).toBe(404)
    await app.close()
  })
})

describe('notification route api', () => {
  it('creates, patches and deletes a route', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null })
    const channel = (
      await app.inject({
        method: 'POST',
        url: '/api/notifications/channels',
        payload: {
          name: 'Webhook',
          kind: 'webhook',
          config: { url: 'http://127.0.0.1:9/hook' },
          events: ['alert'],
        },
      })
    ).json()
    const created = await app.inject({
      method: 'POST',
      url: '/api/notifications/routes',
      payload: {
        name: '告警',
        events: ['alert'],
        min_severity: 'warning',
        channel_ids: [channel.id],
      },
    })
    expect(created.statusCode).toBe(201)
    const row = created.json()
    expect(row).toMatchObject({ min_severity: 'warning', scope: 'global', enabled: true })

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/notifications/routes/${row.id}`,
      payload: { min_severity: 'critical' },
    })
    expect(patched.json()).toMatchObject({ min_severity: 'critical' })

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/notifications/routes/${row.id}`,
    })
    expect(deleted.json()).toEqual({ id: row.id, deleted: true })
    await app.close()
  })
})

describe('notification delivery api', () => {
  it('lists and retries deliveries', async () => {
    const { db } = createDatabase()
    const delivery = recordDelivery(db, {
      channelId: 'c1',
      channelName: '钉钉',
      kind: 'dingtalk',
      event: 'alert',
      title: 'CPU',
      content: '95%',
      status: 'failed',
      attempts: 1,
    })
    const app = buildApp({ db, apiToken: null })
    const listed = await app.inject({
      method: 'GET',
      url: '/api/notifications/deliveries?channel_id=c1',
    })
    expect(listed.json()).toHaveLength(1)
    const retried = await app.inject({
      method: 'POST',
      url: `/api/notifications/deliveries/${delivery.id}/retry`,
    })
    expect(retried.json()).toMatchObject({ status: 'dropped', attempts: 1 })
    const missing = await app.inject({
      method: 'POST',
      url: '/api/notifications/deliveries/missing/retry',
    })
    expect(missing.statusCode).toBe(404)
    await app.close()
  })
})
