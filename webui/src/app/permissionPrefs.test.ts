import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  getStoredDefaultPermissionMode,
  hasConfirmedFullAccess,
  markFullAccessConfirmed,
  normalizePermissionMode,
  setStoredDefaultPermissionMode,
  subscribeDefaultPermissionMode,
} from './permissionPrefs'

class MemoryStorage implements Storage {
  private map = new Map<string, string>()
  get length() {
    return this.map.size
  }
  clear() {
    this.map.clear()
  }
  getItem(key: string) {
    return this.map.has(key) ? (this.map.get(key) ?? null) : null
  }
  key(index: number) {
    return Array.from(this.map.keys())[index] ?? null
  }
  removeItem(key: string) {
    this.map.delete(key)
  }
  setItem(key: string, value: string) {
    this.map.set(key, String(value))
  }
}

describe('permissionPrefs', () => {
  beforeEach(() => {
    const listeners = new Map<string, Set<(event: Event) => void>>()
    const storage = new MemoryStorage()
    vi.stubGlobal('window', {
      localStorage: storage,
      addEventListener: (type: string, fn: (event: Event) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(fn)
      },
      removeEventListener: (type: string, fn: (event: Event) => void) => {
        listeners.get(type)?.delete(fn)
      },
      dispatchEvent: (event: Event) => {
        for (const fn of listeners.get(event.type) ?? []) fn(event)
        return true
      },
    })
    vi.stubGlobal(
      'CustomEvent',
      class<T> extends Event {
        detail: T
        constructor(type: string, init?: { detail?: T }) {
          super(type)
          this.detail = init?.detail as T
        }
      },
    )
  })

  it('normalizes unknown permission modes to auto', () => {
    expect(normalizePermissionMode('full')).toBe('full')
    expect(normalizePermissionMode('always_ask')).toBe('always_ask')
    expect(normalizePermissionMode('auto')).toBe('auto')
    expect(normalizePermissionMode('invalid')).toBe('auto')
    expect(normalizePermissionMode(null)).toBe('auto')
  })

  it('persists default permission mode and notifies subscribers', () => {
    const received: string[] = []
    const unsubscribe = subscribeDefaultPermissionMode((mode) => received.push(mode))
    expect(getStoredDefaultPermissionMode()).toBe('auto')
    setStoredDefaultPermissionMode('full')
    expect(getStoredDefaultPermissionMode()).toBe('full')
    expect(received).toEqual(['full'])
    unsubscribe()
  })

  it('tracks one-time full access confirmation', () => {
    expect(hasConfirmedFullAccess()).toBe(false)
    markFullAccessConfirmed()
    expect(hasConfirmedFullAccess()).toBe(true)
  })
})
