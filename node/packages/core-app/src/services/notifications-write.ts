import {
  createNotificationChannel,
  createNotificationRoute,
  deleteNotificationChannel,
  deleteNotificationRoute,
  getNotificationChannel,
  getServerTargetByAlias,
  getWorkspace,
  listNotificationChannels,
  listNotificationRoutes,
  listScheduledTasks,
  updateNotificationChannel,
  updateNotificationRoute,
  updateScheduledTask,
  type NotificationChannelRow,
  type NotificationRouteRow,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { RpcError } from '@ops-agent/rpc'

import {
  channelView,
  mergeNotificationConfig,
  NotificationConfigError,
  normalizeNotificationEvents,
  routeView,
  validateNotificationConfig,
  validateNotificationRouteInput,
  type NotificationChannelView,
  type NotificationRouteView,
} from './notifications-config'
import { createNotificationSendService } from './notifications-send'

/**
 * 通知渠道/路由写入 Application Service。
 * 对齐 Python automation 路由：config 对象入参、服务端加密、掩码输出、400 校验。
 */

export interface NotificationsWriteDeps {
  encrypt(value: string): string
  decrypt(value: string): string
}

export interface NotificationChannelCreateInput {
  name: string
  kind: string
  config: Record<string, unknown>
  events: string[] | null | undefined
  enabled?: boolean | null
}

export interface NotificationChannelUpdateInput {
  name?: string
  kind?: string
  config?: Record<string, unknown>
  events?: string[] | null
  enabled?: boolean | null
}

export interface NotificationRouteInput {
  name: string
  workspaceId?: string | null
  serverId?: string | null
  events: string[] | null | undefined
  minSeverity?: string | null
  metricGlob?: string | null
  channelIds: string[] | null | undefined
  enabled?: boolean | null
}

export interface NotificationsWriteService {
  channels: {
    list(): NotificationChannelView[]
    create(input: NotificationChannelCreateInput): NotificationChannelView
    update(channelId: string, patch: NotificationChannelUpdateInput): NotificationChannelView
    remove(channelId: string): { id: string; deleted: true }
    test(channelId: string): Promise<{ ok: boolean; message: string }>
  }
  routes: {
    list(): NotificationRouteView[]
    create(input: NotificationRouteInput): NotificationRouteView
    update(routeId: string, patch: Partial<NotificationRouteInput>): NotificationRouteView
    remove(routeId: string): { id: string; deleted: true }
  }
}

function httpError(statusCode: number, message: string): Error {
  const code =
    statusCode === 404 ? 'not_found' : statusCode === 409 ? 'conflict' : 'invalid_argument'
  const error = new RpcError(code, message)
  ;(error as { statusCode?: number }).statusCode = statusCode
  return error
}

function notFound(message: string): Error {
  return httpError(404, message)
}

function requireText(value: string | null | undefined, message: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) throw httpError(422, message)
  return text
}

function configError(error: unknown): Error {
  if (error instanceof NotificationConfigError) return httpError(400, error.message)
  return error instanceof Error ? error : new Error(String(error))
}

export function createNotificationsWriteService(
  db: OpsDatabase,
  deps: NotificationsWriteDeps,
): NotificationsWriteService {
  const sender = createNotificationSendService(db, { decrypt: deps.decrypt })

  function requireChannel(channelId: string): NotificationChannelRow {
    const row = getNotificationChannel(db, channelId)
    if (!row) throw notFound('通知渠道不存在')
    return row
  }

  function routeInput(input: Partial<NotificationRouteInput>) {
    try {
      return validateNotificationRouteInput(
        { channels: new Set(listNotificationChannels(db).map((row) => row.id)) },
        {
          events: input.events,
          minSeverity: input.minSeverity,
          metricGlob: input.metricGlob,
          channelIds: input.channelIds ?? [],
        },
      )
    } catch (error) {
      throw configError(error)
    }
  }

  function workspaceRef(workspaceId: string | null | undefined): string | null {
    const value = typeof workspaceId === 'string' ? workspaceId.trim() : ''
    if (!value) return null
    if (!getWorkspace(db, value)) throw notFound('项目不存在')
    return value
  }

  function serverRef(alias: string | null | undefined): string | null {
    const value = typeof alias === 'string' ? alias.trim() : ''
    if (!value) return null
    if (!getServerTargetByAlias(db, value)) throw httpError(400, `服务器 ${value} 未配置`)
    return value
  }

  return {
    channels: {
      list() {
        return listNotificationChannels(db).map((row) => channelView(row, deps.decrypt))
      },
      create(input) {
        const name = requireText(input.name, 'name 不能为空')
        const kind = requireText(input.kind, 'kind 不能为空')
        let config: Record<string, unknown>
        let events: string[]
        try {
          config = validateNotificationConfig(kind, input.config)
          events = normalizeNotificationEvents(input.events)
        } catch (error) {
          throw configError(error)
        }
        const row = createNotificationChannel(db, {
          name,
          kind,
          configCiphertext: deps.encrypt(JSON.stringify(config)),
          events,
          enabled: input.enabled ?? true,
        })
        return channelView(row, deps.decrypt)
      },
      update(channelId, patch) {
        const existing = requireChannel(channelId)
        const kind =
          patch.kind !== undefined ? requireText(patch.kind, 'kind 不能为空') : existing.kind
        const updates: Parameters<typeof updateNotificationChannel>[2] = {}
        if (patch.name !== undefined) updates.name = requireText(patch.name, 'name 不能为空')
        if (patch.kind !== undefined) updates.kind = kind
        if (patch.events !== undefined) {
          try {
            updates.events = normalizeNotificationEvents(patch.events)
          } catch (error) {
            throw configError(error)
          }
        }
        if (patch.config !== undefined) {
          let stored: Record<string, unknown> = {}
          try {
            stored = JSON.parse(deps.decrypt(existing.configCiphertext)) as Record<string, unknown>
          } catch {
            throw httpError(400, '通知配置损坏')
          }
          let merged: Record<string, unknown>
          try {
            merged = mergeNotificationConfig(kind, stored, patch.config)
          } catch (error) {
            throw configError(error)
          }
          updates.configCiphertext = deps.encrypt(JSON.stringify(merged))
        }
        if (patch.enabled !== undefined) updates.enabled = Boolean(patch.enabled)
        const row = updateNotificationChannel(db, channelId, updates)
        if (!row) throw notFound('通知渠道不存在')
        return channelView(row, deps.decrypt)
      },
      remove(channelId) {
        if (!deleteNotificationChannel(db, channelId)) throw notFound('通知渠道不存在')
        for (const task of listScheduledTasks(db)) {
          const ids = (task.notificationChannelIds as string[] | null) ?? []
          if (ids.includes(channelId)) {
            updateScheduledTask(db, task.id, {
              notificationChannelIds: ids.filter((item) => item !== channelId),
            })
          }
        }
        return { id: channelId, deleted: true }
      },
      async test(channelId) {
        requireChannel(channelId)
        try {
          await sender['notifications.channels'].test({ channel_id: channelId })
        } catch (error) {
          if (error instanceof RpcError) throw httpError(400, error.message)
          throw error
        }
        return { ok: true, message: '测试消息已发送' }
      },
    },
    routes: {
      list() {
        return listNotificationRoutes(db).map((row: NotificationRouteRow) => routeView(row))
      },
      create(input) {
        const name = requireText(input.name, 'name 不能为空')
        const validated = routeInput(input)
        const row = createNotificationRoute(db, {
          name,
          workspaceId: workspaceRef(input.workspaceId),
          serverId: serverRef(input.serverId),
          events: validated.events,
          minSeverity: validated.minSeverity,
          metricGlob: validated.metricGlob,
          channelIds: validated.channelIds,
          enabled: input.enabled ?? true,
        })
        return routeView(row)
      },
      update(routeId, patch) {
        const existing = listNotificationRoutes(db).find((row) => row.id === routeId)
        if (!existing) throw notFound('通知路由不存在')
        const merged: Partial<NotificationRouteInput> = {
          events: patch.events !== undefined ? patch.events : ((existing.events as string[]) ?? []),
          minSeverity: patch.minSeverity !== undefined ? patch.minSeverity : existing.minSeverity,
          metricGlob: patch.metricGlob !== undefined ? patch.metricGlob : existing.metricGlob,
          channelIds:
            patch.channelIds !== undefined
              ? patch.channelIds
              : ((existing.channelIds as string[]) ?? []),
        }
        const validated = routeInput(merged)
        const row = updateNotificationRoute(db, routeId, {
          ...(patch.name !== undefined ? { name: requireText(patch.name, 'name 不能为空') } : {}),
          ...(patch.workspaceId !== undefined
            ? { workspaceId: workspaceRef(patch.workspaceId) }
            : {}),
          ...(patch.serverId !== undefined ? { serverId: serverRef(patch.serverId) } : {}),
          events: validated.events,
          minSeverity: validated.minSeverity,
          metricGlob: validated.metricGlob,
          channelIds: validated.channelIds,
          ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
        })
        if (!row) throw notFound('通知路由不存在')
        return routeView(row)
      },
      remove(routeId) {
        if (!deleteNotificationRoute(db, routeId)) throw notFound('通知路由不存在')
        return { id: routeId, deleted: true }
      },
    },
  }
}
