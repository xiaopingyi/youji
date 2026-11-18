import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createNotificationChannel,
  createNotificationRoute,
  createScheduledTask,
  deleteNotificationChannel,
  deleteNotificationRoute,
  deleteScheduledTask,
  getNotificationChannel,
  getScheduledTask,
  listDeliveries,
  listNotificationChannels,
  listNotificationRoutes,
  listScheduledTasks,
  markScheduledRun,
  openDatabase,
  readSchemaFile,
  recordDelivery,
  retryDelivery,
  updateNotificationChannel,
  updateNotificationRoute,
  updateScheduledTask,
  type DatabaseHandle,
  type OpsDatabase,
} from '../src'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-automation-'))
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

describe('scheduled tasks', () => {
  const input = { name: '每日巡检', prompt: '巡检', cronExpression: '0 9 * * *' }

  it('creates a task with defaults', () => {
    const db = createDatabase()
    const task = createScheduledTask(db, input)
    expect(task).toMatchObject({
      name: '每日巡检',
      cronExpression: '0 9 * * *',
      enabled: true,
      notificationChannelIds: [],
    })
  })

  it('lists and filters tasks', () => {
    const db = createDatabase()
    createScheduledTask(db, { ...input, name: 'a', workspaceId: 'w1' })
    createScheduledTask(db, { ...input, name: 'b', workspaceId: 'w2' })
    expect(listScheduledTasks(db)).toHaveLength(2)
    expect(listScheduledTasks(db, { workspaceId: 'w1' })).toHaveLength(1)
  })

  it('updates and deletes a task', () => {
    const db = createDatabase()
    const task = createScheduledTask(db, input)
    expect(updateScheduledTask(db, task.id, { enabled: false })).toMatchObject({ enabled: false })
    expect(deleteScheduledTask(db, task.id)).toBe(true)
    expect(getScheduledTask(db, task.id)).toBeNull()
    expect(updateScheduledTask(db, task.id, { name: 'x' })).toBeNull()
  })

  it('records the last run outcome', () => {
    const db = createDatabase()
    const task = createScheduledTask(db, input)
    const updated = markScheduledRun(db, task.id, {
      runId: 'run-1',
      status: 'succeeded',
      nextRunAt: '2026-01-02 09:00:00',
    })
    expect(updated).toMatchObject({
      lastRunId: 'run-1',
      lastStatus: 'succeeded',
      nextRunAt: '2026-01-02 09:00:00',
    })
    expect(updated?.lastRunAt).toBeTruthy()
  })
})

describe('notification channels', () => {
  const input = { name: '钉钉', kind: 'dingtalk', configCiphertext: 'cipher' }

  it('creates, lists, updates and deletes a channel', () => {
    const db = createDatabase()
    const channel = createNotificationChannel(db, input)
    expect(channel).toMatchObject({ name: '钉钉', kind: 'dingtalk', enabled: true, events: [] })
    expect(listNotificationChannels(db)).toHaveLength(1)
    expect(updateNotificationChannel(db, channel.id, { enabled: false })).toMatchObject({
      enabled: false,
    })
    expect(deleteNotificationChannel(db, channel.id)).toBe(true)
    expect(getNotificationChannel(db, channel.id)).toBeNull()
  })

  it('returns null for missing channels', () => {
    const db = createDatabase()
    expect(getNotificationChannel(db, 'missing')).toBeNull()
    expect(updateNotificationChannel(db, 'missing', { name: 'x' })).toBeNull()
    expect(deleteNotificationChannel(db, 'missing')).toBe(false)
  })
})

describe('notification routes', () => {
  const input = { name: '告警路由', events: ['alert'], channelIds: ['c1'] }

  it('creates, updates and deletes a route', () => {
    const db = createDatabase()
    const route = createNotificationRoute(db, input)
    expect(route).toMatchObject({
      name: '告警路由',
      minSeverity: 'warning',
      enabled: true,
      channelIds: ['c1'],
    })
    expect(listNotificationRoutes(db)).toHaveLength(1)
    expect(updateNotificationRoute(db, route.id, { minSeverity: 'critical' })).toMatchObject({
      minSeverity: 'critical',
    })
    expect(deleteNotificationRoute(db, route.id)).toBe(true)
    expect(updateNotificationRoute(db, 'missing', { name: 'x' })).toBeNull()
  })
})

describe('notification deliveries', () => {
  const input = {
    channelId: 'c1',
    channelName: '钉钉',
    kind: 'dingtalk',
    event: 'alert',
    title: 'CPU 告警',
    content: 'CPU 95%',
  }

  it('records and lists deliveries', () => {
    const db = createDatabase()
    const delivery = recordDelivery(db, input)
    expect(delivery).toMatchObject({ status: 'pending', attempts: 0 })
    expect(listDeliveries(db)).toHaveLength(1)
    expect(listDeliveries(db, { channelId: 'c1' })).toHaveLength(1)
    expect(listDeliveries(db, { channelId: 'c2' })).toHaveLength(0)
  })

  it('retries a delivery by incrementing attempts', () => {
    const db = createDatabase()
    const delivery = recordDelivery(db, { ...input, status: 'failed', attempts: 2 })
    const retried = retryDelivery(db, delivery.id)
    expect(retried).toMatchObject({ status: 'pending', attempts: 3 })
    expect(retryDelivery(db, 'missing')).toBeNull()
  })
})
