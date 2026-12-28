import { describe, expect, it } from 'vitest'

const { probeRemote } = await import('../electron/connection-probe.cjs')

function jsonResponse(data: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  }
}

function fakeFetch(handler: (url: string, init?: { headers?: Record<string, string> }) => unknown) {
  const calls: Array<{ url: string; headers?: Record<string, string> }> = []
  const fetchImpl = async (url: string, init?: { headers?: Record<string, string> }) => {
    calls.push({ url, headers: init?.headers })
    return handler(url, init)
  }
  return { fetchImpl, calls }
}

describe('远程服务器探测', () => {
  it('服务器可达且凭证有效时返回 ok', async () => {
    const { fetchImpl, calls } = fakeFetch((url) => {
      if (url.endsWith('/api/device-access/status')) {
        return jsonResponse({ bootstrapped: true, deviceCount: 2 })
      }
      return jsonResponse([])
    })
    const result = await probeRemote({
      baseUrl: 'https://youji.example.com/',
      token: 'device-token',
      fetchImpl,
    })
    expect(result).toMatchObject({
      state: 'ok',
      reachable: true,
      authenticated: true,
      bootstrapped: true,
      deviceCount: 2,
      status: 200,
    })
    expect(calls[0].url).toBe('https://youji.example.com/api/device-access/status')
    expect(calls[1].url).toBe('https://youji.example.com/api/sessions')
    expect(calls[1].headers?.Authorization).toBe('Bearer device-token')
  })

  it('凭证被撤销或无效时返回 unauthorized', async () => {
    const { fetchImpl } = fakeFetch((url) => {
      if (url.endsWith('/api/device-access/status')) {
        return jsonResponse({ bootstrapped: true, deviceCount: 1 })
      }
      return jsonResponse({ detail: 'unauthorized' }, 401)
    })
    const result = await probeRemote({
      baseUrl: 'http://192.168.1.226:8787',
      token: 'revoked-token',
      fetchImpl,
    })
    expect(result).toMatchObject({
      state: 'unauthorized',
      reachable: true,
      authenticated: false,
      status: 401,
    })
    expect(result.message).toContain('凭证')
  })

  it('没有保存凭证但服务器已初始化时返回 needs-auth', async () => {
    const { fetchImpl, calls } = fakeFetch(() =>
      jsonResponse({ bootstrapped: true, deviceCount: 1 }),
    )
    const result = await probeRemote({
      baseUrl: 'http://192.168.1.226:8787',
      token: null,
      fetchImpl,
    })
    expect(result).toMatchObject({
      state: 'needs-auth',
      reachable: true,
      authenticated: false,
      bootstrapped: true,
    })
    expect(calls).toHaveLength(1)
  })

  it('服务器尚未绑定设备时返回 uninitialized', async () => {
    const { fetchImpl } = fakeFetch(() =>
      jsonResponse({ bootstrapped: false, deviceCount: 0 }),
    )
    const result = await probeRemote({
      baseUrl: 'http://192.168.1.226:8787',
      token: null,
      fetchImpl,
    })
    expect(result).toMatchObject({
      state: 'uninitialized',
      reachable: true,
      bootstrapped: false,
    })
  })

  it('网络错误或超时时返回 unreachable 并区分超时文案', async () => {
    const network = fakeFetch(() => {
      throw new TypeError('fetch failed')
    })
    const unreachable = await probeRemote({
      baseUrl: 'http://192.168.1.226:8787',
      token: 't',
      fetchImpl: network.fetchImpl,
    })
    expect(unreachable).toMatchObject({ state: 'unreachable', reachable: false })
    expect(unreachable.message).toBe('请检查地址与网络或服务器是否已启动')

    const timeout = fakeFetch(() => {
      const error = new Error('The operation was aborted due to timeout')
      error.name = 'TimeoutError'
      throw error
    })
    const timedOut = await probeRemote({
      baseUrl: 'http://192.168.1.226:8787',
      token: 't',
      fetchImpl: timeout.fetchImpl,
    })
    expect(timedOut).toMatchObject({ state: 'unreachable', reachable: false })
    expect(timedOut.message).toBe('连接超时')
  })

  it('地址不是 YOUJI 服务时返回 invalid', async () => {
    const notFound = fakeFetch(() => jsonResponse({ detail: 'not found' }, 404))
    const missing = await probeRemote({
      baseUrl: 'https://example.com',
      token: null,
      fetchImpl: notFound.fetchImpl,
    })
    expect(missing).toMatchObject({ state: 'invalid', reachable: true, status: 404 })

    const html = fakeFetch(() => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('not json')
      },
    }))
    const notJson = await probeRemote({
      baseUrl: 'https://example.com',
      token: null,
      fetchImpl: html.fetchImpl,
    })
    expect(notJson).toMatchObject({ state: 'invalid', reachable: true })
    expect(notJson.message).toContain('YOUJI')

    const wrongShape = fakeFetch(() => jsonResponse({ hello: 'world' }))
    const shape = await probeRemote({
      baseUrl: 'https://example.com',
      token: null,
      fetchImpl: wrongShape.fetchImpl,
    })
    expect(shape).toMatchObject({ state: 'invalid', reachable: true })
  })

  it('地址缺少协议时直接返回 invalid，不发请求', async () => {
    const { fetchImpl, calls } = fakeFetch(() => jsonResponse({}))
    const result = await probeRemote({
      baseUrl: '192.168.1.226:8787',
      token: null,
      fetchImpl,
    })
    expect(result).toMatchObject({ state: 'invalid', reachable: false })
    expect(calls).toHaveLength(0)
  })

  it('凭证校验接口返回 5xx 时返回 error', async () => {
    const { fetchImpl } = fakeFetch((url) => {
      if (url.endsWith('/api/device-access/status')) {
        return jsonResponse({ bootstrapped: true, deviceCount: 1 })
      }
      return jsonResponse({ detail: 'boom' }, 500)
    })
    const result = await probeRemote({
      baseUrl: 'http://192.168.1.226:8787',
      token: 't',
      fetchImpl,
    })
    expect(result).toMatchObject({ state: 'error', reachable: true, status: 500 })
  })
})
