import { afterEach, describe, expect, it, vi } from 'vitest'

import { initApiBase, resetApiToken, setRemoteMode } from '../api/client'
import { acquireAttachmentImageUrl, clearAttachmentImageCache } from './attachmentImageCache'

afterEach(() => {
  clearAttachmentImageCache()
  setRemoteMode(false)
  resetApiToken()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('远程模式附件图片加载', () => {
  it('使用远程服务器地址与设备凭证加载图片', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'image/webp' },
        }),
    )
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('window', {
      opsDesktop: {
        getConnection: async () => ({ mode: 'remote', baseUrl: 'https://youji.example' }),
        getApiOrigin: async () => 'https://youji.example',
        getDeviceToken: async () => 'device-token',
        getApiToken: async () => 'local-token',
      },
      location: { protocol: 'https:' },
    })
    setRemoteMode(true)
    await initApiBase()
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:remote')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    const handle = acquireAttachmentImageUrl({
      id: 'att-r',
      filename: 'remote.webp',
      content_type: 'image/webp',
    })
    await expect(handle.promise).resolves.toBe('blob:remote')

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://youji.example/api/attachments/att-r/download?inline=1')
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer device-token')
    handle.release()
  })
})
