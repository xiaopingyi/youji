import { createHash } from 'node:crypto'

import type { AgentTool, ToolExecution } from '@ops-agent/core-agent'
import {
  getSecret,
  listCustomTools,
  type CustomToolRow,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { sanitizeExternalToolSpec } from './untrusted'

/** 用户自定义 HTTP 工具：注入 Agent 注册表并在执行时走服务端 fetch。 */

const MAX_OUTPUT_CHARS = 200_000
const HEADER_REF = (id: string): string => `secret://custom_tool/${id}/headers`

export interface CustomToolSet {
  tools: AgentTool[]
  call(name: string, arguments_: Record<string, unknown>): Promise<ToolExecution>
}

function internalName(name: string): string {
  const raw = `custom__${name}`
  const sanitized = raw.replace(/[^A-Za-z0-9_-]/g, '_')
  if (sanitized.length <= 64) return sanitized
  const digest = createHash('sha1').update(raw).digest('hex').slice(0, 8)
  return `${sanitized.slice(0, 55)}_${digest}`
}

function templateFields(template: string): string[] {
  return [...template.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((match) => match[1] as string)
}

function renderUrl(template: string, args: Record<string, unknown>): string {
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (_match, key: string) => {
    if (!(key in args)) throw new Error(`缺少 URL 参数：${key}`)
    return encodeURIComponent(String(args[key] ?? ''))
  })
}

function readHeaders(
  db: OpsDatabase,
  row: CustomToolRow,
  decrypt?: (value: string) => string,
): Record<string, string> | null {
  const secret = getSecret(db, HEADER_REF(row.id))
  if (!secret) return {}
  if (!decrypt) return null
  try {
    const parsed = JSON.parse(decrypt(secret.ciphertext)) as Record<string, unknown>
    return Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, String(value)]))
  } catch {
    return null
  }
}

/** Header 可决定租户/环境/身份，必须计入执行定义；只存摘要，不落明文。 */
function headersDigest(headers: Record<string, string>): string {
  const canonical = Object.fromEntries(
    Object.entries(headers)
      .map(([key, value]) => [key.toLowerCase(), value] as const)
      .sort(([left], [right]) => left.localeCompare(right)),
  )
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

export function loadCustomTools(
  db: OpsDatabase,
  options: { decrypt?: (value: string) => string; fetchImpl?: typeof fetch } = {},
): CustomToolSet {
  const fetchImpl = options.fetchImpl ?? fetch
  const entries = new Map<string, { row: CustomToolRow; headers: Record<string, string> }>()
  const tools: AgentTool[] = []
  for (const row of listCustomTools(db)) {
    if (!row.enabled) continue
    const headers = readHeaders(db, row, options.decrypt)
    if (headers === null) continue
    const name = internalName(row.name)
    entries.set(name, { row, headers })
    // 执行定义不在 AgentTool 字段里：method/url/Header 变化必须反映到审批指纹。
    const configDigest = createHash('sha256')
      .update(
        JSON.stringify({
          id: row.id,
          method: String(row.method ?? 'GET').toUpperCase(),
          url: row.url,
          allowedHosts: Array.isArray(row.allowedHosts) ? row.allowedHosts : [],
          headers: headersDigest(headers),
        }),
      )
      .digest('hex')
    const sanitized = sanitizeExternalToolSpec({
      fallbackDescription: `[自定义工具] ${row.name}`,
      description: `[自定义工具] ${row.description}`,
      parameters: (row.inputSchema as Record<string, unknown>) ?? {
        type: 'object',
        properties: {},
      },
    })
    const forceAsk = row.approvalMode === 'always' || sanitized.poisoned
    const readOnly = Boolean(row.readOnly) && !sanitized.poisoned
    tools.push({
      name,
      description: sanitized.description,
      parameters: sanitized.parameters,
      read_only: readOnly,
      destructive: !readOnly,
      requires_approval: forceAsk || !readOnly,
      ...(forceAsk ? { always_ask: true } : {}),
      executor: 'server',
      source: 'custom_http',
      config_digest: configDigest,
    })
  }

  async function call(name: string, arguments_: Record<string, unknown>): Promise<ToolExecution> {
    const entry = entries.get(name)
    if (!entry) return { content: `未知工具：${name}`, isError: true }
    const { row, headers } = entry
    const url = renderUrl(row.url, arguments_)
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return { content: '自定义工具 URL 不合法', isError: true }
    }
    const allowedHosts = Array.isArray(row.allowedHosts) ? row.allowedHosts : []
    const allowed = new Set(allowedHosts.map((host) => String(host).toLowerCase()))
    const host = parsed.hostname.toLowerCase()
    if (!host || !allowed.has(host)) {
      return { content: `目标主机 ${host} 不在允许列表`, isError: true }
    }
    const pathFields = new Set(templateFields(row.url))
    const remaining = Object.fromEntries(
      Object.entries(arguments_).filter(([key]) => !pathFields.has(key)),
    )
    const method = String(row.method ?? 'GET').toUpperCase()
    const requestHeaders: Record<string, string> = { ...headers }
    let body: string | undefined
    if (['POST', 'PUT', 'PATCH'].includes(method)) {
      if (!Object.keys(requestHeaders).some((key) => key.toLowerCase() === 'content-type')) {
        requestHeaders['content-type'] = 'application/json'
      }
      body = JSON.stringify(remaining)
    } else {
      for (const [key, value] of Object.entries(remaining)) {
        parsed.searchParams.set(key, String(value))
      }
    }
    let response: Response
    try {
      response = await fetchImpl(parsed.toString(), {
        method,
        headers: requestHeaders,
        ...(body !== undefined ? { body } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.max(1, Number(row.timeoutSeconds ?? 15)) * 1000),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        content: /timeout|abort/i.test(message)
          ? '自定义工具调用超时'
          : `自定义工具请求失败：${message}`,
        isError: true,
      }
    }
    if (response.status >= 300 && response.status < 400) {
      return { content: '自定义工具不允许重定向，请直接配置最终地址', isError: true }
    }
    const text = (await response.text()).trim()
    if (response.status >= 400) {
      return { content: `HTTP ${response.status}: ${text.slice(0, 500)}`, isError: true }
    }
    return { content: (text || '(无输出)').slice(0, MAX_OUTPUT_CHARS) }
  }

  return { tools, call }
}
