export type PermissionMode = 'always_ask' | 'auto' | 'full'

const DEFAULT_MODE_KEY = 'ops-agent.default-permission-mode'
const FULL_CONFIRMED_KEY = 'ops-agent.full-access-confirmed'
const DEFAULT_MODE_EVENT = 'ops-agent:default-permission-mode'

export function normalizePermissionMode(value: unknown): PermissionMode {
  if (value === 'always_ask' || value === 'auto' || value === 'full') {
    return value
  }
  return 'auto'
}

export function getStoredDefaultPermissionMode(): PermissionMode {
  if (typeof window === 'undefined') return 'auto'
  try {
    return normalizePermissionMode(window.localStorage.getItem(DEFAULT_MODE_KEY))
  } catch {
    return 'auto'
  }
}

export function setStoredDefaultPermissionMode(mode: PermissionMode): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(DEFAULT_MODE_KEY, mode)
  } catch {
    // 本地存储不可用时只影响偏好缓存
  }
  window.dispatchEvent(new CustomEvent(DEFAULT_MODE_EVENT, { detail: mode }))
}

export function subscribeDefaultPermissionMode(
  handler: (mode: PermissionMode) => void,
): () => void {
  if (typeof window === 'undefined') return () => {}
  const listener = (event: Event) => {
    const value = (event as CustomEvent<PermissionMode>).detail
    handler(normalizePermissionMode(value))
  }
  window.addEventListener(DEFAULT_MODE_EVENT, listener)
  return () => window.removeEventListener(DEFAULT_MODE_EVENT, listener)
}

export function hasConfirmedFullAccess(): boolean {
  if (typeof window === 'undefined') return false
  try {
    return window.localStorage.getItem(FULL_CONFIRMED_KEY) === '1'
  } catch {
    return false
  }
}

export function markFullAccessConfirmed(): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(FULL_CONFIRMED_KEY, '1')
  } catch {
    // 忽略隐私模式下的 localStorage 限制
  }
}
