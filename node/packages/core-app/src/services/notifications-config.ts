/**
 * 通知渠道配置校验、掩码与序列化。
 * 对齐 Python `core/notifications.py` 的 validate_config / mask_config / merge_config 与 serialize。
 */

export class NotificationConfigError extends Error {}

export const NOTIFICATION_EVENTS = ['schedule', 'run_failed', 'alert'] as const
export type NotificationEventName = (typeof NOTIFICATION_EVENTS)[number]

const SUPPORTED_KINDS = ['dingtalk', 'wecom', 'feishu', 'slack', 'email', 'webhook']
const SUPPORTED_SEVERITIES = ['info', 'warning', 'critical']
const MASK = '***'
const RESERVED_HEADERS = new Set(['content-type', 'content-length', 'host', 'transfer-encoding'])

function fail(message: string): never {
  throw new NotificationConfigError(message)
}

function parseUrl(value: unknown): URL {
  const text = String(value ?? '').trim()
  try {
    return new URL(text)
  } catch {
    return fail('地址格式不正确')
  }
}

function dingtalkWebhook(value: unknown): string {
  const text = String(value ?? '').trim()
  const url = parseUrl(text)
  if (
    url.protocol !== 'https:' ||
    !(url.hostname === 'oapi.dingtalk.com' || url.hostname.endsWith('.dingtalk.com'))
  ) {
    fail('钉钉 Webhook 必须是 https://oapi.dingtalk.com 地址')
  }
  if (!url.pathname.startsWith('/robot/send')) fail('钉钉 Webhook 路径必须是 /robot/send')
  return text
}

function wecomWebhook(value: unknown): string {
  const text = String(value ?? '').trim()
  const url = parseUrl(text)
  if (url.protocol !== 'https:' || url.hostname !== 'qyapi.weixin.qq.com') {
    fail('企业微信 Webhook 必须是 https://qyapi.weixin.qq.com 地址')
  }
  if (!url.pathname.startsWith('/cgi-bin/webhook/send')) {
    fail('企业微信 Webhook 路径必须是 /cgi-bin/webhook/send')
  }
  if (!url.searchParams.get('key')) fail('企业微信 Webhook 缺少 key 参数')
  return text
}

function feishuWebhook(value: unknown): string {
  const text = String(value ?? '').trim()
  const url = parseUrl(text)
  if (
    url.protocol !== 'https:' ||
    !['open.feishu.cn', 'open.larksuite.com'].includes(url.hostname)
  ) {
    fail('飞书 Webhook 必须是 https://open.feishu.cn 或 https://open.larksuite.com 地址')
  }
  if (!url.pathname.startsWith('/open-apis/bot/v2/hook/')) {
    fail('飞书 Webhook 路径必须是 /open-apis/bot/v2/hook/{token}')
  }
  return text
}

function slackWebhook(value: unknown): string {
  const text = String(value ?? '').trim()
  const url = parseUrl(text)
  if (url.protocol !== 'https:' || url.hostname !== 'hooks.slack.com') {
    fail('Slack Webhook 必须是 https://hooks.slack.com/services/... 地址')
  }
  if (!url.pathname.startsWith('/services/'))
    fail('Slack Webhook 路径必须是 /services/{T}/{B}/{token}')
  return text
}

function webhookUrl(value: unknown): string {
  const text = String(value ?? '').trim()
  if (!text) fail('Webhook 地址不能为空')
  if (text.length > 2000) fail('Webhook 地址过长')
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return fail('Webhook 必须是 http:// 或 https:// 地址')
  }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) {
    fail('Webhook 必须是 http:// 或 https:// 地址')
  }
  if (url.username || url.password) fail('Webhook 地址不要内嵌用户名密码，请改用请求头')
  return text
}

function webhookHeaders(value: unknown): Record<string, string> {
  let items: Array<[string, string]> = []
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    items = Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      String(key),
      String(item),
    ])
  } else if (typeof value === 'string') {
    for (const line of value.split(/\r?\n/)) {
      if (!line.trim()) continue
      const index = line.indexOf(':')
      if (index < 0) fail('请求头格式应为 Key: Value')
      items.push([line.slice(0, index).trim(), line.slice(index + 1).trim()])
    }
  } else if (value !== undefined && value !== null) {
    fail('请求头必须是对象或 Key: Value 文本')
  }
  if (items.length > 20) fail('自定义请求头最多 20 个')
  const headers: Record<string, string> = {}
  for (const [key, item] of items) {
    if (!key || key.length > 64) fail('请求头名称不合法')
    if (/\s/.test(key) || /[:：,;]/.test(key)) fail(`请求头名称不合法：${key}`)
    if (/[\r\n]/.test(item) || item.length > 500) fail(`请求头 ${key} 的值不合法`)
    const lowered = key.toLowerCase()
    if (RESERVED_HEADERS.has(lowered) || lowered.startsWith('x-ops-')) {
      fail(`请求头 ${key} 由系统保留，不能自定义`)
    }
    headers[key] = item
  }
  return headers
}

function normalizeRecipients(value: unknown): string[] {
  const raw = Array.isArray(value)
    ? value.map(String)
    : String(value ?? '')
        .replace(/[；;]/g, ',')
        .split(',')
  const recipients: string[] = []
  for (const item of raw) {
    const address = item.trim()
    if (address && address.includes('@') && !recipients.includes(address)) {
      recipients.push(address)
    }
  }
  if (recipients.length === 0) fail('至少填写一个有效的收件邮箱')
  return recipients
}

export function validateNotificationConfig(
  kind: string,
  config: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const values = { ...(config ?? {}) }
  if (!SUPPORTED_KINDS.includes(kind)) {
    fail('只支持钉钉、企业微信、飞书、Slack、邮件与 Webhook 通知')
  }
  if (kind === 'dingtalk') {
    return { webhook: dingtalkWebhook(values.webhook), secret: String(values.secret ?? '').trim() }
  }
  if (kind === 'wecom') return { webhook: wecomWebhook(values.webhook) }
  if (kind === 'slack') return { webhook: slackWebhook(values.webhook) }
  if (kind === 'feishu') {
    return { webhook: feishuWebhook(values.webhook), secret: String(values.secret ?? '').trim() }
  }
  if (kind === 'webhook') {
    const format = String(values.format ?? 'json')
      .trim()
      .toLowerCase()
    if (!['json', 'text'].includes(format)) fail('Webhook 载荷格式只能是 json 或 text')
    return {
      url: webhookUrl(values.url),
      secret: String(values.secret ?? '').trim(),
      format,
      headers: webhookHeaders(values.headers),
    }
  }
  const host = String(values.smtp_host ?? '').trim()
  if (!host) fail('SMTP 主机不能为空')
  const portValue =
    values.smtp_port === undefined || values.smtp_port === '' ? 465 : values.smtp_port
  const port = Number(portValue)
  if (!Number.isInteger(port)) fail('SMTP 端口必须是整数')
  if (port < 1 || port > 65535) fail('SMTP 端口必须在 1-65535 之间')
  const security = String(values.security ?? 'ssl')
    .trim()
    .toLowerCase()
  if (!['ssl', 'starttls', 'none'].includes(security)) {
    fail('SMTP 加密方式只能是 ssl、starttls 或 none')
  }
  const mailFrom = String(values.mail_from ?? values.smtp_user ?? '').trim()
  if (!mailFrom.includes('@')) fail('发件人邮箱格式不正确')
  return {
    smtp_host: host,
    smtp_port: port,
    smtp_user: String(values.smtp_user ?? '').trim(),
    smtp_password: String(values.smtp_password ?? ''),
    mail_from: mailFrom,
    mail_to: normalizeRecipients(values.mail_to),
    security,
  }
}

function maskUrl(text: string): string {
  return text.replace(
    /([?&](?:access_token|token|key|secret)=)[^&]*/gi,
    (_, prefix: string) => `${prefix}${MASK}`,
  )
}

export function maskNotificationConfig(
  kind: string,
  config: Record<string, unknown>,
): Record<string, unknown> {
  if (['dingtalk', 'wecom', 'feishu', 'slack'].includes(kind)) {
    const masked: Record<string, unknown> = {
      webhook: maskUrl(String(config.webhook ?? '')),
      secret_set: Boolean(config.secret),
    }
    if (config.secret) masked.secret = MASK
    if (kind === 'wecom' || kind === 'slack') delete masked.secret
    return masked
  }
  if (kind === 'webhook') {
    const headers = (config.headers as Record<string, unknown> | undefined) ?? {}
    const masked: Record<string, unknown> = {
      url: maskUrl(String(config.url ?? '')),
      format: config.format ?? 'json',
      secret_set: Boolean(config.secret),
      headers: Object.fromEntries(Object.keys(headers).map((key) => [key, MASK])),
    }
    if (config.secret) masked.secret = MASK
    return masked
  }
  return {
    smtp_host: config.smtp_host,
    smtp_port: config.smtp_port,
    smtp_user: config.smtp_user,
    mail_from: config.mail_from,
    mail_to: config.mail_to ?? [],
    security: config.security,
    password_set: Boolean(config.smtp_password),
  }
}

/** 更新时掩码/空值视为沿用原配置。 */
export function mergeNotificationConfig(
  kind: string,
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  const values = { ...incoming }
  if (['dingtalk', 'wecom', 'feishu', 'slack'].includes(kind)) {
    const webhook = String(values.webhook ?? '')
    if (!webhook || webhook.includes(MASK)) values.webhook = existing.webhook
    const secret = String(values.secret ?? '')
    if (!secret || secret === MASK) values.secret = existing.secret
  } else if (kind === 'webhook') {
    const url = String(values.url ?? '')
    if (!url || url.includes(MASK)) values.url = existing.url
    const secret = String(values.secret ?? '')
    if (!secret || secret === MASK) values.secret = existing.secret
    const previous = (existing.headers as Record<string, unknown> | undefined) ?? {}
    const merged: Record<string, string> = {}
    for (const [key, item] of Object.entries(webhookHeaders(values.headers))) {
      if (item === MASK) {
        if (key in previous) merged[key] = String(previous[key])
      } else {
        merged[key] = item
      }
    }
    values.headers = merged
  } else if (kind === 'email') {
    const password = String(values.smtp_password ?? '')
    if (!password || password === MASK) values.smtp_password = existing.smtp_password
  }
  return validateNotificationConfig(kind, values)
}

/** 对齐 Python `_iso`：SQLite UTC 字符串 → 带 +00:00 的 ISO。 */
export function iso(value: string | null | undefined): string | null {
  if (!value) return null
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)) {
    return `${value.replace(' ', 'T')}+00:00`
  }
  return value
}

export interface NotificationChannelRowLike {
  id: string
  name: string
  kind: string
  enabled: boolean
  events: unknown
  configCiphertext: string
  createdAt: string | null
  updatedAt: string | null
}

export interface NotificationRouteRowLike {
  id: string
  name: string
  workspaceId: string | null
  serverId: string | null
  events: unknown
  metricGlob: string | null
  minSeverity: string | null
  channelIds: unknown
  enabled: boolean
  createdAt: string | null
  updatedAt: string | null
}

export interface NotificationDeliveryRowLike {
  id: string
  channelId: string
  channelName: string
  kind: string
  event: string
  title: string
  status: string
  attempts: number
  responseCode: number | null
  error: string | null
  nextRetryAt: string | null
  createdAt: string | null
  updatedAt: string | null
}

export interface NotificationChannelView {
  id: string
  name: string
  kind: string
  enabled: boolean
  events: string[]
  config: Record<string, unknown>
  created_at: string | null
  updated_at: string | null
}

export interface NotificationRouteView {
  id: string
  name: string
  scope: 'global' | 'project' | 'server'
  workspace_id: string | null
  server_id: string | null
  events: string[]
  metric_glob: string | null
  min_severity: string | null
  channel_ids: string[]
  enabled: boolean
  created_at: string | null
  updated_at: string | null
}

export function channelView(
  row: NotificationChannelRowLike,
  decrypt: (value: string) => string,
): NotificationChannelView {
  let config: Record<string, unknown> = {}
  try {
    config = JSON.parse(decrypt(row.configCiphertext)) as Record<string, unknown>
  } catch {
    config = {}
  }
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    enabled: row.enabled,
    events: (row.events as string[] | null) ?? [],
    config: maskNotificationConfig(row.kind, config),
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
  }
}

export function routeView(row: NotificationRouteRowLike): NotificationRouteView {
  return {
    id: row.id,
    name: row.name,
    scope: row.serverId ? 'server' : row.workspaceId ? 'project' : 'global',
    workspace_id: row.workspaceId,
    server_id: row.serverId,
    events: (row.events as string[] | null) ?? [],
    metric_glob: row.metricGlob,
    min_severity: row.minSeverity,
    channel_ids: (row.channelIds as string[] | null) ?? [],
    enabled: row.enabled,
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
  }
}

export function deliveryView(row: NotificationDeliveryRowLike): Record<string, unknown> {
  return {
    id: row.id,
    channel_id: row.channelId,
    channel_name: row.channelName,
    kind: row.kind,
    event: row.event,
    title: row.title,
    status: row.status,
    attempts: row.attempts,
    response_code: row.responseCode,
    error: row.error,
    next_retry_at: iso(row.nextRetryAt),
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
  }
}

export function normalizeNotificationEvents(events: unknown): NotificationEventName[] {
  const result: NotificationEventName[] = []
  for (const raw of Array.isArray(events) ? events : []) {
    const value = String(raw).trim() as NotificationEventName
    if (NOTIFICATION_EVENTS.includes(value) && !result.includes(value)) result.push(value)
  }
  if (result.length === 0) fail('至少选择一个通知事件')
  return result
}

export async function resolveStoredConfig(
  kind: string,
  configCiphertext: string,
  decrypt: (value: string) => string,
): Promise<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(decrypt(configCiphertext)) as unknown
    if (!parsed || typeof parsed !== 'object') throw new Error('empty')
    return parsed as Record<string, unknown>
  } catch {
    throw new NotificationConfigError('通知配置损坏')
  }
}

export function validateNotificationRouteInput(
  db: {
    channels: Set<string>
  },
  input: {
    events?: unknown
    minSeverity?: string | null
    metricGlob?: string | null
    channelIds?: string[]
    workspaceId?: string | null
    serverId?: string | null
  },
): {
  events: NotificationEventName[]
  minSeverity: string
  metricGlob: string | null
  channelIds: string[]
} {
  const events = (Array.isArray(input.events) ? input.events : []).map(String)
  const unknown = events.filter((item) => !NOTIFICATION_EVENTS.includes(item as never))
  if (unknown.length > 0) fail(`不支持的通知事件：${unknown.join(', ')}`)
  if (events.length === 0) fail('至少选择一个通知事件')
  const severity = String(input.minSeverity ?? 'info')
  if (!SUPPORTED_SEVERITIES.includes(severity)) fail('级别只能是 info/warning/critical')
  const metricGlob = String(input.metricGlob ?? '').trim() || null
  if (metricGlob && metricGlob.length > 200) fail('指标过滤最长 200 字符')
  if (metricGlob && /\s/.test(metricGlob)) fail('指标过滤不能包含空格')
  const channelIds = [...new Set((input.channelIds ?? []).map(String).filter(Boolean))]
  if (channelIds.length === 0) fail('至少选择一个通知渠道')
  const missing = channelIds.filter((id) => !db.channels.has(id))
  if (missing.length > 0) fail(`通知渠道不存在：${missing.join(', ')}`)
  return {
    events: events as NotificationEventName[],
    minSeverity: severity,
    metricGlob,
    channelIds,
  }
}
