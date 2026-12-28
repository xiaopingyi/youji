import { afterEach, describe, expect, it, vi } from 'vitest'

import { resetApiToken, setRemoteMode } from '../api/client'
import { acquireAttachmentImageUrl, clearAttachmentImageCache } from './attachmentImageCache'

afterEach(() => {
  clearAttachmentImageCache()
  setRemoteMode(false)
  resetApiToken()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function stubWindow(opsDesktop: Record<string, unknown>, protocol = 'http:') {
  vi.stubGlobal('window', { opsDesktop, location: { protocol } })
}

describe('附件图片加载缓存', () => {
  it('本机模式通过 authFetch 携带凭证请求 inline 下载并生成图片 Blob URL', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(new Uint8Array([137, 80, 78, 71]), {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        }),
    )
    vi.stubGlobal('fetch', fetchMock)
    stubWindow({ getApiToken: async () => 'local-token' })
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:image-1')
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    const attachment = { id: 'att-1', filename: 'shot.png', content_type: null }
    const first = acquireAttachmentImageUrl(attachment)
    const second = acquireAttachmentImageUrl(attachment)
    await expect(first.promise).resolves.toBe('blob:image-1')
    await expect(second.promise).resolves.toBe('blob:image-1')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/attachments/att-1/download?inline=1')
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer local-token')
    const blobArg = createObjectURL.mock.calls[0]?.[0] as Blob
    expect(blobArg.type).toBe('image/png')

    first.release()
    second.release()
    clearAttachmentImageCache()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:image-1')
  })

  it('下载失败时清理缓存并允许重试', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('missing', { status: 404 }))
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
      )
    vi.stubGlobal('fetch', fetchMock)
    stubWindow({ getApiToken: async () => 'token' })
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:retry')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    const attachment = { id: 'att-2', filename: 'a.jpg', content_type: 'image/jpeg' }
    const first = acquireAttachmentImageUrl(attachment)
    await expect(first.promise).rejects.toThrow('HTTP 404')
    first.release()

    const second = acquireAttachmentImageUrl(attachment)
    await expect(second.promise).resolves.toBe('blob:retry')
    second.release()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
