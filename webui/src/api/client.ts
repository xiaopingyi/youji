import type { AuditLogFilters } from './types'
import rpcRoutes from './rpc-routes.json'

let tokenPromise: Promise<string | null> | null = null

/**
 * 桌面端 RPC 优先：window.opsDesktop.rpcInvoke 经 MessagePort 直达 Node gateway，
 * 命中 manifest 路由时不再走本地 HTTP；未命中或传输失败自动回退 REST。
 * 设置 VITE_OPS_AGENT_TRANSPORT=http 可整体关闭（HTTP 回退验证用）。
 */
const RPC_TRANSPORT = (
  (import.meta.env.VITE_OPS_AGENT_TRANSPORT as string | undefined) ?? 'rpc'
).toLowerCase()

interface CompiledRoute {
  method: string
  pattern: RegExp
  keys: string[]
  rpc: string
}

let compiledRoutes: CompiledRoute[] | null = null

function compileRoutes(): CompiledRoute[] {
  if (compiledRoutes) return compiledRoutes
  compiledRoutes = (rpcRoutes as Array<{ method: string; path: string; rpc: string }>).map(
    (route) => {
      const keys: string[] = []
      const source = route.path
        .split('/')
        .map((segment) => {
          const match = /^\{(\w+)\}$/.exec(segment)
          if (!match) return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          keys.push(match[1])
          return '([^/]+)'
        })
        .join('/')
      return { method: route.method, pattern: new RegExp(`^${source}$`), keys, rpc: route.rpc }
    },
  )
  return compiledRoutes
}

function parseBody(body: RequestInit['body']): Record<string, unknown> {
  if (typeof body !== 'string' || !body.trim()) return {}
  try {
    const parsed = JSON.parse(body) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

async function tryRpcFetch(url: string, options: RequestInit): Promise<Response | null> {
  const bridge = typeof window === 'undefined' ? undefined : window.opsDesktop
  // 远程模式没有本机 MessagePort 后端，全部走 HTTP/SSE。
  if (isRemoteConnection()) return null
  if (!bridge?.rpcInvoke || RPC_TRANSPORT === 'http' || bridge.transport === 'http') return null
  const method = (options.method ?? 'GET').toUpperCase()
  let parsed: URL
  try {
    parsed = new URL(url, 'http://127.0.0.1')
  } catch {
    return null
  }
  const route = compileRoutes().find(
    (item) => item.method === method && item.pattern.test(parsed.pathname),
  )
  if (!route) return null
  const match = route.pattern.exec(parsed.pathname)
  const payload: Record<string, unknown> = {}
  route.keys.forEach((key, index) => {
    payload[key] = decodeURIComponent(match?.[index + 1] ?? '')
  })
  parsed.searchParams.forEach((value, key) => {
    payload[key] = value
  })
  Object.assign(payload, parseBody(options.body))
  try {
    const envelope = (await bridge.rpcInvoke(route.rpc, payload)) as
      | { ok: true; result?: unknown; binary?: ArrayBuffer }
      | { ok: false; error?: { code?: string; status?: number; message?: string } }
    if (!envelope || typeof envelope !== 'object') return null
    if (!envelope.ok) {
      const status = envelope.error?.status ?? 500
      return new Response(
        JSON.stringify({ detail: envelope.error?.message ?? 'RPC 调用失败', code: envelope.error?.code }),
        { status, headers: { 'content-type': 'application/json' } },
      )
    }
    if (envelope.binary) {
      return new Response(envelope.binary, {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      })
    }
    return new Response(envelope.result === undefined ? 'null' : JSON.stringify(envelope.result), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  } catch {
    // MessagePort 不可用或后端重启中：回退 HTTP，不把传输错误暴露给调用方。
    return null
  }
}

function resolveApiToken(): Promise<string | null> {
  const bridge = window.opsDesktop
  if (bridge?.getApiToken) {
    // 远程模式下设备凭证优先：本机 api-token 对远程后端无效。
    if (remoteMode && bridge.getDeviceToken) {
      return bridge.getDeviceToken().then(
        (token) => token || null,
        () => null,
      )
    }
    return bridge.getApiToken().then(
      (token) => token || null,
      () => null,
    )
  }
  const configured = import.meta.env.VITE_API_TOKEN as string | undefined
  return Promise.resolve(configured || null)
}

export function getApiToken(): Promise<string | null> {
  tokenPromise ??= resolveApiToken()
  return tokenPromise
}

export function resetApiToken(): void {
  tokenPromise = null
}

export async function authFetch(
  url: string,
  options: RequestInit = {},
  allowRetry = true,
): Promise<Response> {
  const target = /^https?:\/\//i.test(url) ? url : withBase(url)
  const viaRpc = await tryRpcFetch(target, options)
  if (viaRpc) return viaRpc
  const token = await getApiToken()
  const headers = new Headers(options.headers)
  if (token) headers.set('Authorization', `Bearer ${token}`)
  let response: Response
  try {
    response = await fetch(target, { ...options, headers })
  } catch {
    throw new Error('无法连接后端服务（可能正在重启），请稍后重试')
  }
  if (response.status === 401 && allowRetry) {
    // token 文件可能被后端重启后轮换，重取一次再试
    resetApiToken()
    return authFetch(url, options, false)
  }
  return response
}

export async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  new Headers(options?.headers).forEach((value, key) => headers.set(key, value))
  const response = await authFetch(url, { ...options, headers })
  if (!response.ok) {
    const body = (await response.text()).trim()
    // 代理层在后端重启时返回空 500/502，提示成「未就绪」而不是让用户误以为数据有问题
    if (response.status >= 500 && (!body || body.startsWith('<') || body.startsWith('Error'))) {
      throw new Error('后端服务暂时不可用（可能正在重启），请稍后重试')
    }
    throw new Error(`${response.status} ${body}`)
  }
  return (await response.json()) as T
}

/**
 * 后端地址。
 *
 * 三种来源，优先级从高到低：
 * 1. 桌面端连远程服务器：由主进程从 connection.json 给出（启动时已确定）
 * 2. 构建期 VITE_API_BASE（自定义部署）
 * 3. 浏览器走相对路径（同源/Vite 代理）；Electron 本机模式连 127.0.0.1
 *
 * 注意：不能在模块顶层同步读取 —— IPC 是异步的，而 withBase 被大量同步调用。
 * 所以启动时先 `await initApiBase()`（见 main.tsx），之后所有调用都能拿到正确值。
 */
const CONFIGURED_API_BASE = import.meta.env.VITE_API_BASE as string | undefined
let resolvedApiBase: string | null = null

function fallbackApiBase(): string {
  if (CONFIGURED_API_BASE) return CONFIGURED_API_BASE
  if (typeof window !== 'undefined' && window.location.protocol === 'file:') {
    return 'http://127.0.0.1:8787'
  }
  return ''
}

/** 启动时调用一次：桌面端向主进程确认实际后端地址。 */
export async function initApiBase(): Promise<void> {
  if (resolvedApiBase !== null) return
  const bridge = typeof window === 'undefined' ? undefined : window.opsDesktop
  if (bridge?.getApiOrigin) {
    try {
      const origin = await bridge.getApiOrigin()
      resolvedApiBase = typeof origin === 'string' && origin ? origin.replace(/\/+$/, '') : fallbackApiBase()
      return
    } catch {
      // IPC 失败时退回默认，不让整个应用起不来。
    }
  }
  resolvedApiBase = fallbackApiBase()
}

export function withBase(path: string): string {
  // 未调用 initApiBase 时（测试、旧入口）退回同步可得的默认值。
  return `${resolvedApiBase ?? fallbackApiBase()}${path}`
}

/** 当前是否连接远程服务器（决定是否携带设备凭证、是否隐藏本机专属功能）。 */
let remoteMode = false

export function isRemoteConnection(): boolean {
  return remoteMode
}

export function setRemoteMode(value: boolean): void {
  remoteMode = value
}

export function auditQuery(
  params: AuditLogFilters & { page?: number; limit?: number; format?: string },
): string {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      query.set(key, String(value))
    }
  }
  return query.toString()
}
