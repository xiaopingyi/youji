import { afterEach, describe, expect, it, vi } from 'vitest'

import { authFetch, resetApiToken, setRemoteMode } from './client'

afterEach(() => {
  setRemoteMode(false)
  resetApiToken()
  vi.unstubAllGlobals()
})

describe('远程连接传输', () => {
  it('远程模式跳过本机 RPC，使用设备凭证走 HTTP', async () => {
    const rpcInvoke = vi.fn()
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    )
    vi.stubGlobal('window', {
      opsDesktop: {
        rpcInvoke,
        getDeviceToken: async () => 'device-token',
        getApiToken: async () => 'local-token',
      },
      location: { protocol: 'http:' },
    })
    vi.stubGlobal('fetch', fetchMock)
    setRemoteMode(true)

    const response = await authFetch('/api/sessions')
    expect(response.status).toBe(200)
    expect(rpcInvoke).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, init] = fetchMock.mock.calls[0] ?? []
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer device-token')
  })

  it('本机模式仍优先走 MessagePort RPC', async () => {
    const rpcInvoke = vi.fn(async () => ({ ok: true, result: [] }))
    const fetchMock = vi.fn()
    vi.stubGlobal('window', {
      opsDesktop: {
        rpcInvoke,
        getDeviceToken: async () => null,
        getApiToken: async () => 'local-token',
      },
      location: { protocol: 'file:' },
    })
    vi.stubGlobal('fetch', fetchMock)
    setRemoteMode(false)

    const response = await authFetch('/api/sessions')
    expect(response.status).toBe(200)
    expect(rpcInvoke).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
