import type { OpsDatabase } from '@ops-agent/core-db'
import type { FastifyInstance } from 'fastify'
import { deleteScheduledTask, listDeliveries, listScheduledTasks } from '@ops-agent/core-db'
import {
  createNotificationService,
  createNotificationsWriteService,
  createScheduledWriteService,
  deliveryView,
  scheduledTaskView,
} from '@ops-agent/core-app'

import { decryptSecret, encryptSecret } from '../secret-box'

import { HttpError } from '../views'

type Body = Record<string, unknown>

const bodyOf = (request: any): Body => (request.body ?? {}) as Body

function required(body: Body, key: string): string {
  const value = String(body[key] ?? '').trim()
  if (!value) throw new HttpError(422, `${key} 不能为空`)
  return value
}

/** REST/RPC 的 snake_case 载荷 → Application Service 的 camelCase 入参。 */
function scheduledInput(body: Body): Record<string, unknown> {
  return {
    ...(body.name !== undefined ? { name: String(body.name) } : {}),
    ...(body.prompt !== undefined ? { prompt: String(body.prompt) } : {}),
    ...(body.cron_expression !== undefined ? { cronExpression: String(body.cron_expression) } : {}),
    ...(body.agent_id !== undefined ? { agentId: body.agent_id as string | null } : {}),
    ...(body.workspace_id !== undefined ? { workspaceId: body.workspace_id as string | null } : {}),
    ...(body.project_alias !== undefined
      ? { projectAlias: body.project_alias as string | null }
      : {}),
    ...(body.notification_channel_ids !== undefined
      ? { notificationChannelIds: body.notification_channel_ids as string[] }
      : {}),
    ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
  }
}

export function registerAutomationRoutes(app: FastifyInstance, db: OpsDatabase): void {
  const scheduled = createScheduledWriteService(db)
  const notifications = createNotificationService(db, { decrypt: decryptSecret })
  const notificationsWrite = createNotificationsWriteService(db, {
    encrypt: encryptSecret,
    decrypt: decryptSecret,
  })

  app.get('/api/scheduled-tasks', async (request: any) => {
    const workspaceId =
      typeof request.query?.workspace_id === 'string' ? request.query.workspace_id : undefined
    return listScheduledTasks(db, workspaceId ? { workspaceId } : {}).map((task) =>
      scheduledTaskView(db, task),
    )
  })

  app.post('/api/scheduled-tasks', async (request: any, reply: any) => {
    const task = scheduled.tasks.create(scheduledInput(bodyOf(request)) as any)
    reply.code(201)
    return task
  })

  app.put('/api/scheduled-tasks/:taskId', async (request: any) => {
    return scheduled.tasks.update(
      String(request.params.taskId),
      scheduledInput(bodyOf(request)) as any,
    )
  })

  app.post('/api/scheduled-tasks/:taskId/run', async (request: any, reply: any) => {
    const result = scheduled.tasks.run(String(request.params.taskId))
    reply.code(201)
    return {
      task_id: result.taskId,
      run_id: result.runId,
      session_id: result.sessionId,
      status: result.status,
    }
  })

  app.delete('/api/scheduled-tasks/:taskId', async (request: any) => {
    const id = String(request.params.taskId)
    if (!deleteScheduledTask(db, id)) throw new HttpError(404, '定时任务不存在')
    return { id, deleted: true }
  })

  app.get('/api/scheduled-tasks/:taskId/runs', async (request: any) => {
    return scheduled.runs.list(String(request.params.taskId))
  })

  app.get('/api/notifications/channels', async () => notificationsWrite.channels.list())

  app.post('/api/notifications/channels', async (request: any, reply: any) => {
    const body = bodyOf(request)
    const channel = notificationsWrite.channels.create({
      name: String(body.name ?? ''),
      kind: String(body.kind ?? ''),
      config: (body.config ?? {}) as Record<string, unknown>,
      events: (body.events ?? []) as string[],
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
    })
    reply.code(201)
    return channel
  })

  app.put('/api/notifications/channels/:channelId', async (request: any) => {
    const body = bodyOf(request)
    return notificationsWrite.channels.update(String(request.params.channelId), {
      ...(body.name !== undefined ? { name: String(body.name) } : {}),
      ...(body.kind !== undefined ? { kind: String(body.kind) } : {}),
      ...(body.config !== undefined ? { config: body.config as Record<string, unknown> } : {}),
      ...(body.events !== undefined ? { events: body.events as string[] } : {}),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
    })
  })

  app.delete('/api/notifications/channels/:channelId', async (request: any) => {
    return notificationsWrite.channels.remove(String(request.params.channelId))
  })

  app.post('/api/notifications/channels/:channelId/test', async (request: any) => {
    return notificationsWrite.channels.test(String(request.params.channelId))
  })

  app.get('/api/notifications/routes', async () => notificationsWrite.routes.list())

  app.post('/api/notifications/routes', async (request: any, reply: any) => {
    const body = bodyOf(request)
    const route = notificationsWrite.routes.create({
      name: String(body.name ?? ''),
      ...(body.workspace_id !== undefined
        ? { workspaceId: body.workspace_id as string | null }
        : {}),
      ...(body.server_id !== undefined ? { serverId: body.server_id as string | null } : {}),
      events: (body.events ?? []) as string[],
      ...(body.min_severity !== undefined
        ? { minSeverity: body.min_severity as string | null }
        : {}),
      ...(body.metric_glob !== undefined ? { metricGlob: body.metric_glob as string | null } : {}),
      channelIds: (body.channel_ids ?? []) as string[],
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
    })
    reply.code(201)
    return route
  })

  app.patch('/api/notifications/routes/:routeId', async (request: any) => {
    const body = bodyOf(request)
    return notificationsWrite.routes.update(String(request.params.routeId), {
      ...(body.name !== undefined ? { name: String(body.name) } : {}),
      ...(body.workspace_id !== undefined
        ? { workspaceId: body.workspace_id as string | null }
        : {}),
      ...(body.server_id !== undefined ? { serverId: body.server_id as string | null } : {}),
      ...(body.events !== undefined ? { events: body.events as string[] } : {}),
      ...(body.min_severity !== undefined
        ? { minSeverity: body.min_severity as string | null }
        : {}),
      ...(body.metric_glob !== undefined ? { metricGlob: body.metric_glob as string | null } : {}),
      ...(body.channel_ids !== undefined ? { channelIds: body.channel_ids as string[] } : {}),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
    })
  })

  app.delete('/api/notifications/routes/:routeId', async (request: any) => {
    return notificationsWrite.routes.remove(String(request.params.routeId))
  })

  app.get('/api/notifications/deliveries', async (request: any) => {
    const channelId =
      typeof request.query?.channel_id === 'string' ? request.query.channel_id : undefined
    const status = typeof request.query?.status === 'string' ? request.query.status : undefined
    const event = typeof request.query?.event === 'string' ? request.query.event : undefined
    const limit = Number(request.query?.limit ?? 50)
    return listDeliveries(db, {
      ...(channelId ? { channelId } : {}),
      ...(status ? { status } : {}),
      ...(event ? { event } : {}),
      ...(Number.isFinite(limit) ? { limit } : {}),
    }).map(deliveryView)
  })

  app.post('/api/notifications/deliveries/:deliveryId/retry', async (request: any) => {
    const delivery = await notifications.retry(String(request.params.deliveryId))
    if (!delivery) throw new HttpError(404, '通知投递不存在')
    return deliveryView(delivery)
  })
}
