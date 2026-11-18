import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createNotificationChannel,
  createNotificationRoute,
  createRun,
  createScheduledTask,
  createSession,
  listDeliveries,
  openDatabase,
  readSchemaFile,
  recordDelivery,
  runs,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

import { notifyRunFinished } from '../src/services/notification-reports'
import {
  createNotificationService,
  type NotificationSendDeps,
} from '../src/services/notifications-send'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const servers: ReturnType<typeof createServer>[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-notify-send-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

afterEach(async () => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
  }
})

/** 起一个本地 webhook 接收器，返回地址与收到的请求体。 */
async function webhookServer(status = 200) {
  const received: Array<{ title?: string; content?: string }> = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      try {
        const parsed = JSON.parse(body) as Record<string, unknown>
        received.push({
          title: typeof parsed.title === 'string' ? parsed.title : undefined,
          content: typeof parsed.content === 'string' ? parsed.content : undefined,
        })
      } catch {
        received.push({})
      }
      response.statusCode = status
      response.end('{}')
    })
  })
  servers.push(server)
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}/hook`, received }
}

function deps(url: string): NotificationSendDeps {
  return { decrypt: () => JSON.stringify({ webhook: url, format: 'json' }) }
}

describe('notification service', () => {
  it('按显式渠道投递并记录成功投递', async () => {
    const db = createDatabase()
    const { url, received } = await webhookServer()
    const service = createNotificationService(db, deps(url))
    const channel = createNotificationChannel(db, {
      name: 'Webhook',
      kind: 'webhook',
      configCiphertext: 'cipher',
      events: ['schedule'],
    })

    const results = await service.notify('schedule', {
      title: '定时完成',
      content: '全部通过',
      channelIds: [channel.id],
    })
    expect(results).toMatchObject([{ channel_id: channel.id, ok: true }])
    expect(received).toHaveLength(1)
    expect(received[0]?.title).toBe('定时完成')

    const deliveries = listDeliveries(db, { channelId: channel.id })
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]).toMatchObject({ status: 'sent', attempts: 1, event: 'schedule' })
  })

  it('未订阅事件的渠道与停用渠道不投递', async () => {
    const db = createDatabase()
    const { url, received } = await webhookServer()
    const service = createNotificationService(db, deps(url))
    const wrongEvent = createNotificationChannel(db, {
      name: '仅告警',
      kind: 'webhook',
      configCiphertext: 'cipher',
      events: ['alert'],
    })
    const disabled = createNotificationChannel(db, {
      name: '停用',
      kind: 'webhook',
      configCiphertext: 'cipher',
      events: ['schedule'],
      enabled: false,
    })

    const results = await service.notify('schedule', {
      title: 't',
      content: 'c',
      channelIds: [wrongEvent.id, disabled.id],
    })
    expect(results).toEqual([])
    expect(received).toEqual([])
  })

  it('路由按作用域筛选渠道，级别不足时静默', async () => {
    const db = createDatabase()
    const { url, received } = await webhookServer()
    const service = createNotificationService(db, deps(url))
    const channel = createNotificationChannel(db, {
      name: '告警',
      kind: 'webhook',
      configCiphertext: 'cipher',
      events: ['alert'],
    })
    const other = createNotificationChannel(db, {
      name: '其它',
      kind: 'webhook',
      configCiphertext: 'cipher',
      events: ['alert'],
    })
    createNotificationRoute(db, {
      name: '全局',
      events: ['alert'],
      minSeverity: 'critical',
      channelIds: [channel.id],
    })

    const quiet = await service.notify('alert', {
      title: '低级别',
      content: 'c',
      severity: 'warning',
    })
    expect(quiet).toEqual([])
    expect(received).toEqual([])

    const sent = await service.notify('alert', {
      title: '高级别',
      content: 'c',
      severity: 'critical',
    })
    expect(sent).toMatchObject([{ channel_id: channel.id, ok: true }])
    expect(sent.some((item) => item.channel_id === other.id)).toBe(false)
  })

  it('发送失败记录重试时间并按到期重试', async () => {
    const db = createDatabase()
    const { url } = await webhookServer(500)
    const service = createNotificationService(db, deps(url))
    const channel = createNotificationChannel(db, {
      name: '失败渠道',
      kind: 'webhook',
      configCiphertext: 'cipher',
      events: ['schedule'],
    })

    const results = await service.notify('schedule', {
      title: 't',
      content: 'c',
      channelIds: [channel.id],
    })
    expect(results[0]?.ok).toBe(false)
    const failed = listDeliveries(db, { channelId: channel.id })[0]
    expect(failed).toMatchObject({ status: 'failed', attempts: 1 })
    expect(failed?.nextRetryAt).toBeTruthy()

    const due = recordDelivery(db, {
      channelId: channel.id,
      channelName: channel.name,
      kind: channel.kind,
      event: 'schedule',
      title: 't',
      content: 'c',
      status: 'failed',
      attempts: 1,
      nextRetryAt: '2000-01-01 00:00:00',
    })
    expect(await service.retryPending()).toBe(1)
    const retried = listDeliveries(db, { channelId: channel.id }).find((row) => row.id === due.id)
    expect(retried).toMatchObject({ status: 'failed', attempts: 2 })
  })

  it('渠道已删除时重试标记 dropped', async () => {
    const db = createDatabase()
    const service = createNotificationService(db, deps('http://127.0.0.1:9/hook'))
    const delivery = recordDelivery(db, {
      channelId: 'gone',
      channelName: '已删除',
      kind: 'webhook',
      event: 'schedule',
      title: 't',
      content: 'c',
      status: 'failed',
      attempts: 1,
    })
    expect(await service.retry(delivery.id)).toMatchObject({
      status: 'dropped',
      attempts: 1,
    })
    expect(await service.retry('missing')).toBeNull()
  })
})

describe('run-finished notifications', () => {
  it('定时任务完成后发送巡检报告到绑定渠道', async () => {
    const db = createDatabase()
    const { url, received } = await webhookServer()
    const service = createNotificationService(db, deps(url))
    const channel = createNotificationChannel(db, {
      name: 'Webhook',
      kind: 'webhook',
      configCiphertext: 'cipher',
      events: ['schedule'],
    })
    const task = createScheduledTask(db, {
      name: '每日巡检',
      prompt: '检查磁盘',
      cronExpression: '0 9 * * *',
      notificationChannelIds: [channel.id],
    })
    const session = createSession(db, { title: '定时 · 每日巡检' })
    const run = createRun(db, {
      sessionId: session.id,
      question: '检查磁盘',
      scheduledTaskId: task.id,
    })
    db.update(runs)
      .set({ status: 'succeeded', answer: '磁盘正常', finishedAt: '2026-01-05 10:00:00' })
      .where(eq(runs.id, run.id))
      .run()

    await notifyRunFinished(db, service, run.id)
    expect(received).toHaveLength(1)
    expect(received[0]?.title).toContain('定时任务完成')
    expect(received[0]?.content).toContain('磁盘正常')
    expect(listDeliveries(db, { channelId: channel.id })[0]).toMatchObject({
      status: 'sent',
      event: 'schedule',
    })
  })

  it('普通失败运行按路由发送失败报告', async () => {
    const db = createDatabase()
    const { url, received } = await webhookServer()
    const service = createNotificationService(db, deps(url))
    const channel = createNotificationChannel(db, {
      name: '失败通知',
      kind: 'webhook',
      configCiphertext: 'cipher',
      events: ['run_failed'],
    })
    createNotificationRoute(db, {
      name: '失败路由',
      events: ['run_failed'],
      channelIds: [channel.id],
    })
    const session = createSession(db, { title: '排查会话' })
    const run = createRun(db, { sessionId: session.id, question: '磁盘满' })
    db.update(runs)
      .set({ status: 'failed', error: 'ssh timeout', finishedAt: '2026-01-05 10:00:00' })
      .where(eq(runs.id, run.id))
      .run()

    await notifyRunFinished(db, service, run.id)
    expect(received).toHaveLength(1)
    expect(received[0]?.title).toBe('YOUJI 运行失败')
    expect(received[0]?.content).toContain('ssh timeout')
  })
})
