import type { AuditLogFilters } from './types'

export async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(withBase(url), {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  })
  if (!response.ok) {
    const body = await response.text()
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
