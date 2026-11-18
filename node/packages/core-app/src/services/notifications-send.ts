import { createHmac } from 'node:crypto'

import {
  getDelivery,
  getNotificationChannel,
  listNotificationChannels,
  listNotificationRoutes,
  listRetryableDeliveries,
  recordDelivery,
  sqliteNow,
  updateDelivery,
  type NotificationChannelRow,
  type NotificationDeliveryRow,
  type NotificationRouteRow,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { RpcError } from '@ops-agent/rpc'

import { normalizeSmtpConfig, sendMail } from './smtp'
import { redactText } from './redaction'

/**
 * 通知渠道测试外发（webhook / 钉钉 / 企业微信 / 飞书 / Slack）。
 *
 * 与 Python core/notifications.py 的 _send 路径对齐；邮件走内置 SMTP 客户端。
 * 所有请求 10s 超时，错误如实返回。
 */

const TIMEOUT_MS = 10_000

export interface NotificationSendDeps {
  decrypt(value: string): string
}

function readConfig(
  row: { configCiphertext: string },
  deps: NotificationSendDeps,
): Record<string, unknown> {
  try {
    const parsed = JSON.parse(deps.decrypt(row.configCiphertext)) as unknown
    if (!parsed || typeof parsed !== 'object') throw new Error('empty')
    return parsed as Record<string, unknown>
  } catch {
    throw new RpcError('invalid_argument', '通知配置损坏')
  }
}

function signedDingtalkUrl(webhook: string, secret: string): string {
  if (!secret) return webhook
  const timestamp = Date.now()
  const digest = createHmac('sha256', secret).update(`${timestamp}\n${secret}`).digest('base64')
  const sign = encodeURIComponent(digest)
  return `${webhook}${webhook.includes('?') ? '&' : '?'}timestamp=${timestamp}&sign=${sign}`
}

function feishuSignature(timestamp: number, secret: string): string {
  return createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64')
}

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const text = await response.text()
  let data: Record<string, unknown> = {}
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  } catch {
    data = {}
  }
  return { response, data, text }
}

async function send(
  kind: string,
  config: Record<string, unknown>,
  title: string,
  content: string,
): Promise<number | null> {
  if (kind === 'email') {
    let smtp
    try {
      smtp = normalizeSmtpConfig(config)
    } catch (error) {
      throw new RpcError('invalid_argument', error instanceof Error ? error.message : String(error))
    }
    try {
      await sendMail(smtp, title, content)
    } catch (error) {
      throw new RpcError(
        'unavailable',
        error instanceof Error ? error.message.slice(0, 300) : String(error),
      )
    }
    return null
  }
  const webhook = String(config.webhook ?? config.url ?? '').trim()
  if (!webhook) throw new RpcError('invalid_argument', '通知配置缺少 webhook')
  if (kind === 'webhook') {
    const timestamp = String(Math.floor(Date.now() / 1000))
    const format = String(config.format ?? 'json')
    const body =
      format === 'text'
        ? `### ${title}\n\n${content}`
        : JSON.stringify({ source: 'ops-agent', event: '', title, content, timestamp })
    const headers: Record<string, string> = {
      'content-type':
        format === 'text' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
      'x-ops-timestamp': timestamp,
      ...((config.headers as Record<string, string> | undefined) ?? {}),
    }
    const secret = String(config.secret ?? '')
    if (secret) {
      headers['x-ops-signature'] =
        `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`
    }
    const response = await fetch(webhook, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (response.status >= 400) {
      throw new RpcError('unavailable', `Webhook 返回 HTTP ${response.status}`)
    }
    return response.status
  }
  if (kind === 'dingtalk') {
    const { data, response } = await postJson(
      signedDingtalkUrl(webhook, String(config.secret ?? '')),
      {
        msgtype: 'markdown',
        markdown: { title, text: `### ${title}\n\n${content}` },
      },
    )
    if (Number(data.errcode ?? 0) !== 0) {
      throw new RpcError('unavailable', `钉钉返回错误：${String(data.errmsg ?? 'unknown')}`)
    }
    return response.status
  }
  if (kind === 'wecom') {
    const { data, response } = await postJson(webhook, {
      msgtype: 'markdown',
      markdown: { content: `**${title}**\n${content}`.slice(0, 4000) },
    })
    if (Number(data.errcode ?? 0) !== 0) {
      throw new RpcError('unavailable', `企业微信返回错误：${String(data.errmsg ?? 'unknown')}`)
    }
    return response.status
  }
  if (kind === 'feishu') {
    const timestamp = Math.floor(Date.now() / 1000)
    const secret = String(config.secret ?? '')
    const payload: Record<string, unknown> = {
      msg_type: 'text',
      content: { text: `${title}\n${content}`.slice(0, 20_000) },
    }
    if (secret) {
      payload.timestamp = String(timestamp)
      payload.sign = feishuSignature(timestamp, secret)
    }
    const { data, response } = await postJson(webhook, payload)
    const code = data.code ?? data.StatusCode
    if (code !== undefined && code !== null && Number(code) !== 0) {
      throw new RpcError('unavailable', `飞书返回错误：${String(data.msg ?? code)}`)
    }
    return response.status
  }
  if (kind === 'slack') {
    const { response, text } = await postJson(webhook, {
      text: `*${title}*\n${content}`.slice(0, 3500),
    })
    if (response.status >= 400) {
      throw new RpcError('unavailable', `Slack 返回 HTTP ${response.status}：${text.slice(0, 200)}`)
    }
    return response.status
  }
  throw new RpcError('invalid_argument', `不支持的通知类型：${kind}`)
}

export interface ChannelDelivery {
  channel_id: string
  kind: string
  ok: boolean
  error?: string
}

/** 按显式渠道发送同一消息；单个渠道失败不影响其他渠道。 */
export async function notifyChannels(
  db: OpsDatabase,
  deps: NotificationSendDeps,
  channelIds: string[],
  title: string,
  content: string,
): Promise<ChannelDelivery[]> {
  const deliveries: ChannelDelivery[] = []
  for (const channelId of channelIds) {
    const channel = getNotificationChannel(db, channelId)
    if (!channel) {
      deliveries.push({
        channel_id: channelId,
        kind: 'unknown',
        ok: false,
        error: '通知渠道不存在',
      })
      continue
    }
    try {
      const config = readConfig(channel, deps)
      await send(channel.kind, config, title, content)
      deliveries.push({ channel_id: channelId, kind: channel.kind, ok: true })
    } catch (error) {
      deliveries.push({
        channel_id: channelId,
        kind: channel.kind,
        ok: false,
        error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
      })
    }
  }
  return deliveries
}

export type NotificationEvent = 'schedule' | 'run_failed' | 'alert'

export interface NotifyOptions {
  title: string
  content: string
  channelIds?: string[]
  workspaceId?: string | null
  serverId?: string | null
  severity?: string | null
  metric?: string | null
}

export interface NotifyResult {
  channel_id: string
  name: string
  ok: boolean
  error?: string
  next_retry_at?: string | null
}

const MAX_DELIVERY_ATTEMPTS = 5
const BACKOFF_BASE_SECONDS = 60
const BACKOFF_CAP_SECONDS = 3600
const SEVERITY_ORDER: Record<string, number> = { info: 0, warning: 1, critical: 2 }

function backoffSeconds(attempts: number): number {
  return Math.min(BACKOFF_BASE_SECONDS * 2 ** Math.max(0, attempts - 1), BACKOFF_CAP_SECONDS)
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`)
}

/** 与 Python `_resolve_channel_ids` 一致：命中最具体作用域的路由；无覆盖返回 null（默认全发）。 */
function resolveChannelIds(
  routes: NotificationRouteRow[],
  event: NotificationEvent,
  scope: {
    workspaceId?: string | null
    serverId?: string | null
    severity?: string | null
    metric?: string | null
  },
): Set<string> | null {
  if (routes.length === 0) return null
  const actualRank = SEVERITY_ORDER[String(scope.severity ?? 'info')] ?? 0
  let bestRank: [number, number] = [0, 0]
  let selected = new Set<string>()
  let scopeHit = false
  for (const route of routes) {
    if (!route.enabled) continue
    if (!((route.events as string[] | null) ?? []).includes(event)) continue
    let tier: number
    if (route.serverId) {
      if (!scope.serverId || route.serverId !== scope.serverId) continue
      tier = 3
    } else if (route.workspaceId) {
      if (!scope.workspaceId || route.workspaceId !== scope.workspaceId) continue
      tier = 2
    } else {
      tier = 1
    }
    scopeHit = true
    const metricGlob = String(route.metricGlob ?? '').trim()
    if (metricGlob) {
      if (event !== 'alert' || !scope.metric || !globToRegex(metricGlob).test(scope.metric)) {
        continue
      }
    }
    if (event === 'alert') {
      const minRank = SEVERITY_ORDER[String(route.minSeverity ?? 'info')] ?? 0
      if (actualRank < minRank) continue
    }
    const rank: [number, number] = [tier, metricGlob ? 1 : 0]
    const channels = new Set((route.channelIds as string[] | null) ?? [])
    if (rank[0] > bestRank[0] || (rank[0] === bestRank[0] && rank[1] > bestRank[1])) {
      bestRank = rank
      selected = channels
    } else if (rank[0] === bestRank[0] && rank[1] === bestRank[1]) {
      for (const id of channels) selected.add(id)
    }
  }
  if (!scopeHit) return null
  return selected
}

interface DeliverOutcome {
  ok: boolean
  responseCode: number | null
  error: string | null
  attempts: number
}

export function createNotificationService(db: OpsDatabase, deps: NotificationSendDeps) {
  async function deliver(
    record: NotificationChannelRow,
    title: string,
    content: string,
    attempts: number,
  ): Promise<DeliverOutcome> {
    try {
      const responseCode = await send(record.kind, readConfig(record, deps), title, content)
      return { ok: true, responseCode, error: null, attempts }
    } catch (error) {
      return {
        ok: false,
        responseCode:
          typeof (error as { responseCode?: number }).responseCode === 'number'
            ? (error as { responseCode: number }).responseCode
            : null,
        error: redactText(error instanceof Error ? error.message : String(error)).slice(0, 300),
        attempts,
      }
    }
  }

  async function notifyDetailed(
    event: NotificationEvent,
    options: NotifyOptions,
  ): Promise<NotifyResult[]> {
    let records = listNotificationChannels(db)
    if (options.channelIds !== undefined) {
      const allowed = new Set(options.channelIds)
      records = records.filter((record) => allowed.has(record.id))
    } else {
      const routed = resolveChannelIds(listNotificationRoutes(db), event, options)
      if (routed !== null) records = records.filter((record) => routed.has(record.id))
    }
    const results: NotifyResult[] = []
    const now = new Date()
    for (const record of records) {
      if (!record.enabled || !((record.events as string[] | null) ?? []).includes(event)) continue
      const outcome = await deliver(record, options.title, options.content, 1)
      const status = outcome.ok ? 'sent' : 'failed'
      const nextRetryAt =
        !outcome.ok && outcome.attempts < MAX_DELIVERY_ATTEMPTS
          ? new Date(now.getTime() + backoffSeconds(outcome.attempts) * 1000)
          : null
      recordDelivery(db, {
        channelId: record.id,
        channelName: record.name,
        kind: record.kind,
        event,
        title: redactText(options.title).slice(0, 200),
        content: redactText(options.content).slice(0, 8000),
        status,
        attempts: outcome.attempts,
        responseCode: outcome.responseCode,
        error: outcome.error,
        nextRetryAt: nextRetryAt ? sqliteNowAt(nextRetryAt) : null,
      })
      results.push({
        channel_id: record.id,
        name: record.name,
        ok: outcome.ok,
        ...(outcome.error ? { error: outcome.error } : {}),
        ...(nextRetryAt ? { next_retry_at: nextRetryAt.toISOString() } : {}),
      })
    }
    return results
  }

  async function retryDeliveryById(deliveryId: string): Promise<NotificationDeliveryRow | null> {
    const delivery = getDelivery(db, deliveryId)
    if (!delivery) return null
    const channel = getNotificationChannel(db, delivery.channelId)
    if (!channel || !channel.enabled) {
      return updateDelivery(db, deliveryId, {
        status: 'dropped',
        nextRetryAt: null,
        error: '通知渠道已删除或停用',
      })
    }
    const attempts = delivery.attempts + 1
    const outcome = await deliver(channel, delivery.title, delivery.content, attempts)
    const nextRetryAt =
      !outcome.ok && attempts < MAX_DELIVERY_ATTEMPTS
        ? sqliteNowAt(new Date(Date.now() + backoffSeconds(attempts) * 1000))
        : null
    return updateDelivery(db, deliveryId, {
      attempts,
      status: outcome.ok ? 'sent' : 'failed',
      responseCode: outcome.responseCode,
      error: outcome.error,
      nextRetryAt,
    })
  }

  return {
    notify: (event: NotificationEvent, options: NotifyOptions) => notifyDetailed(event, options),
    retry: (deliveryId: string) => retryDeliveryById(deliveryId),
    async retryPending(limit = 50): Promise<number> {
      const due = listRetryableDeliveries(db, sqliteNow(), limit)
      let retried = 0
      for (const delivery of due) {
        if (delivery.attempts >= MAX_DELIVERY_ATTEMPTS) continue
        await retryDeliveryById(delivery.id)
        retried += 1
      }
      return retried
    },
  }
}

function sqliteNowAt(value: Date): string {
  return value
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')
}

export function createNotificationSendService(db: OpsDatabase, deps: NotificationSendDeps) {
  return {
    'notifications.channels': {
      async test(payload: Record<string, unknown> | undefined) {
        const channelId = String(payload?.channel_id ?? '').trim()
        if (!channelId) throw new RpcError('invalid_argument', 'channel_id 不能为空')
        const channel = getNotificationChannel(db, channelId)
        if (!channel) throw new RpcError('not_found', '通知渠道不存在')
        const config = readConfig(channel, deps)
        const title = '[YOUJI] 通知渠道测试'
        const content = `渠道：${channel.name}\n类型：${channel.kind}\n时间：${new Date().toISOString()}\n如果你收到这条消息，说明通知链路已打通。`
        await send(channel.kind, config, title, content)
        return { ok: true, message: '测试消息已发送' }
      },
    },
  }
}
