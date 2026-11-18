import { describe, expect, it, vi } from 'vitest'

import { createSubscriptionRegistry } from '../src/rpc-subscriptions'

describe('subscription registry', () => {
  it('releases exactly once and is idempotent on end/cancel', () => {
    const cancel = vi.fn()
    const registry = createSubscriptionRegistry({ cancel })
    const disposer = vi.fn()
    registry.register('stream-1', 'sub-1', disposer)

    expect(registry.end('stream-1')).toBe(true)
    expect(registry.end('stream-1')).toBe(false)
    expect(registry.cancel('stream-1')).toBe(false)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(disposer).toHaveBeenCalledTimes(1)
  })

  it('replaces a duplicate registration by releasing the previous subscription', () => {
    const cancel = vi.fn()
    const registry = createSubscriptionRegistry({ cancel })
    registry.register('stream-1', 'sub-old')
    registry.register('stream-1', 'sub-new')

    expect(cancel).toHaveBeenCalledWith('sub-old')
    expect(registry.cancel('stream-1')).toBe(true)
    expect(cancel).toHaveBeenCalledWith('sub-new')
  })

  it('releaseAll clears every entry and tolerates repeated calls', () => {
    const cancel = vi.fn()
    const registry = createSubscriptionRegistry({ cancel })
    registry.register('a', 'sub-a')
    registry.register('b', 'sub-b')

    registry.releaseAll()
    registry.releaseAll()
    expect(cancel.mock.calls.map(([id]) => id).sort()).toEqual(['sub-a', 'sub-b'])
    expect(registry.cancel('a')).toBe(false)
  })

  it('keeps cleanup failures out of the idempotent path', () => {
    const registry = createSubscriptionRegistry({
      cancel() {
        throw new Error('stream already closed')
      },
    })
    registry.register('stream-1', 'sub-1', () => {
      throw new Error('disposer failed')
    })
    expect(() => registry.cancel('stream-1')).not.toThrow()
    expect(registry.cancel('stream-1')).toBe(false)
  })
})
