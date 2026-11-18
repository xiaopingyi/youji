import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createRun,
  createScheduledTask,
  createSession,
  getScheduledTask,
  listNotificationChannels,
  listNotificationRoutes,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { createNotificationsWriteService } from '../src/services/notifications-write'
import { createScheduledWriteService } from '../src/services/scheduled-write'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-notifications-scheduled-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

/** 断言抛出错误的 statusCode。 */
function expectStatus(fn: () => unknown, status: number): void {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught, '期望抛出错误但未抛出').toBeInstanceOf(Error)
  expect((caught as { statusCode?: number }).statusCode).toBe(status)
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const cipher = { encrypt: (value: string) => value, decrypt: (value: string) => value }
const feishuWebhook = 'https://open.feishu.cn/open-apis/bot/v2/hook/token'

describe('notifications write service / channels', () => {
  it('创建并更新通知通道，输出掩码配置', () => {
    const db = createDatabase()
    const service = createNotificationsWriteService(db, cipher)

    const created = service.channels.create({
      name: '值班群',
      kind: 'feishu',
      config: { webhook: feishuWebhook, secret: 'sign-secret' },
      events: ['alert'],
    })
    expect(created).toMatchObject({ name: '值班群', kind: 'feishu', enabled: true })
    expect(created.config).toMatchObject({
      webhook: feishuWebhook,
      secret_set: true,
      secret: '***',
    })
    expect(listNotificationChannels(db)).toHaveLength(1)

    const updated = service.channels.update(created.id, { name: '值班大群', enabled: false })
    expect(updated).toMatchObject({ name: '值班大群', enabled: false })

    expectStatus(
      () =>
        service.channels.create({
          name: '',
          kind: 'feishu',
          config: { webhook: feishuWebhook },
          events: ['alert'],
        }),
      422,
    )
    expectStatus(
      () =>
        service.channels.create({
          name: '非法地址',
          kind: 'feishu',
          config: { webhook: 'http://example.com' },
          events: ['alert'],
        }),
      400,
    )
    expectStatus(
      () =>
        service.channels.create({
          name: '没有事件',
          kind: 'feishu',
          config: { webhook: feishuWebhook },
          events: [],
        }),
      400,
    )
  })

  it('更新时掩码密钥沿用原值', () => {
    const db = createDatabase()
    const service = createNotificationsWriteService(db, cipher)
    const created = service.channels.create({
      name: '值班群',
      kind: 'feishu',
      config: { webhook: feishuWebhook, secret: 'sign-secret' },
      events: ['alert'],
    })

    service.channels.update(created.id, {
      config: { webhook: feishuWebhook, secret: '***' },
    })
    const stored = JSON.parse(listNotificationChannels(db)[0]?.configCiphertext ?? '{}') as Record<
      string,
      unknown
    >
    expect(stored.secret).toBe('sign-secret')
  })

  it('删除通知通道并从定时任务中解绑', async () => {
    const db = createDatabase()
    const service = createNotificationsWriteService(db, cipher)
    const created = service.channels.create({
      name: '邮件',
      kind: 'email',
      config: {
        smtp_host: 'smtp.example.com',
        smtp_port: 465,
        smtp_user: 'ops@example.com',
        smtp_password: 'pass',
        mail_from: 'ops@example.com',
        mail_to: ['oncall@example.com'],
        security: 'ssl',
      },
      events: ['schedule'],
    })
    const task = createScheduledTask(db, {
      name: '巡检',
      prompt: 'p',
      cronExpression: '0 9 * * *',
      notificationChannelIds: [created.id],
    })
    expect(service.channels.remove(created.id)).toEqual({ id: created.id, deleted: true })
    expect(listNotificationChannels(db)).toHaveLength(0)
    expect(getScheduledTask(db, task.id)?.notificationChannelIds).toEqual([])
    expectStatus(() => service.channels.remove(created.id), 404)
    await expect(service.channels.test('missing-channel')).rejects.toMatchObject({
      statusCode: 404,
    })
  })
})

describe('notifications write service / routes', () => {
  it('创建、更新并删除通知路由', () => {
    const db = createDatabase()
    const service = createNotificationsWriteService(db, cipher)

    const channel = service.channels.create({
      name: '值班群',
      kind: 'feishu',
      config: { webhook: feishuWebhook },
      events: ['alert'],
    })
    const route = service.routes.create({
      name: 'CPU 告警',
      events: ['alert'],
      minSeverity: 'warning',
      metricGlob: 'cpu.*',
      channelIds: [channel.id as string],
    })
    expect(route).toMatchObject({ name: 'CPU 告警', min_severity: 'warning', scope: 'global' })
    expect(listNotificationRoutes(db)).toHaveLength(1)

    const updated = service.routes.update(route.id as string, {
      minSeverity: 'critical',
      enabled: false,
    })
    expect(updated).toMatchObject({ min_severity: 'critical', enabled: false })

    expectStatus(
      () =>
        service.routes.create({
          name: '缺失渠道',
          events: ['alert'],
          channelIds: ['missing'],
        }),
      400,
    )
    expect(service.routes.remove(route.id as string)).toEqual({
      id: route.id,
      deleted: true,
    })
    expectStatus(() => service.routes.update(route.id as string, { name: 'x' }), 404)
  })
})

describe('scheduled write service / tasks', () => {
  it('创建并更新定时任务', () => {
    const db = createDatabase()
    const service = createScheduledWriteService(db)

    const created = service.tasks.create({
      name: '每日巡检',
      prompt: '检查磁盘',
      cronExpression: '0 9 * * *',
    })
    expect(created).toMatchObject({
      name: '每日巡检',
      enabled: true,
      cron_expression: '0 9 * * *',
    })
    expect(created.next_run_at).toBeTruthy()

    const updated = service.tasks.update(created.id, {
      cronExpression: '0 10 * * *',
      enabled: false,
    })
    expect(updated).toMatchObject({
      cron_expression: '0 10 * * *',
      enabled: false,
      next_run_at: null,
    })

    expectStatus(
      () => service.tasks.create({ name: '', prompt: 'x', cronExpression: '* * * * *' }),
      422,
    )
    expectStatus(() => service.tasks.update('missing-task', { name: 'x' }), 404)
  })

  it('删除定时任务', () => {
    const db = createDatabase()
    const service = createScheduledWriteService(db)

    const created = service.tasks.create({
      name: '临时任务',
      prompt: 'p',
      cronExpression: '*/5 * * * *',
    })
    expect(service.tasks.remove(created.id)).toEqual({ id: created.id, deleted: true })
    expectStatus(() => service.tasks.remove(created.id), 404)
  })

  it('手动触发真实入队 session 与 run', () => {
    const db = createDatabase()
    const service = createScheduledWriteService(db)

    const created = service.tasks.create({
      name: '立即跑',
      prompt: 'p',
      cronExpression: '0 0 * * *',
    })
    const result = service.tasks.run(created.id)
    expect(result).toMatchObject({ taskId: created.id, status: 'queued' })
    expect(result.runId).toBeTruthy()
    expect(result.sessionId).toBeTruthy()
    const refreshed = service.tasks.update(created.id, {})
    expect(refreshed.last_run_id).toBe(result.runId)
    expect(refreshed.last_status).toBe('queued')
    expectStatus(() => service.tasks.run('missing-task'), 404)
  })

  it('按 scheduledTaskId 列出运行记录', () => {
    const db = createDatabase()
    const service = createScheduledWriteService(db)
    const session = createSession(db, { title: '定时会话' })

    const first = service.tasks.create({ name: 'A', prompt: 'a', cronExpression: '0 1 * * *' })
    const second = service.tasks.create({ name: 'B', prompt: 'b', cronExpression: '0 2 * * *' })
    const run = createRun(db, {
      sessionId: session.id,
      question: 'run-a',
      scheduledTaskId: first.id,
    })
    createRun(db, { sessionId: session.id, question: 'run-b', scheduledTaskId: second.id })

    const runs = service.runs.list(first.id)
    expect(runs).toHaveLength(1)
    expect(runs[0]?.id).toBe(run.id)
    expect(runs[0]?.session_id).toBe(session.id)
    expect(service.runs.list('missing-task')).toHaveLength(0)
    expectStatus(() => service.runs.list(''), 422)
  })
})
