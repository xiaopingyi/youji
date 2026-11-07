import type { AuditLogFilters } from './types'

let tokenPromise: Promise<string | null> | null = null

function resolveApiToken(): Promise<string | null> {
  const bridge = window.opsDesktop
  if (bridge?.getApiToken) {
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
  const token = await getApiToken()
  const headers = new Headers(options.headers)
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const target = /^https?:\/\//i.test(url) ? url : withBase(url)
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

// 浏览器里走 Vite 代理（相对路径）；Electron 以 file:// 加载时直连本机 API
const CONFIGURED_API_BASE = import.meta.env.VITE_API_BASE as string | undefined
const API_BASE =
  CONFIGURED_API_BASE ??
  (typeof window !== 'undefined' && window.location.protocol === 'file:'
    ? 'http://127.0.0.1:8787'
    : '')

export function withBase(path: string): string {
  return `${API_BASE}${path}`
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
