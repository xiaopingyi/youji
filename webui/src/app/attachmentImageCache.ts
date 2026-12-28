import { api, type AttachmentInfo } from '../api'
import { authFetch } from '../api/client'
import { resolveAttachmentImageMime } from './attachmentPreview'

type ImageAttachment = Pick<AttachmentInfo, 'id' | 'filename' | 'content_type'>

interface CacheEntry {
  promise: Promise<string>
  url: string | null
  refs: number
}

const MAX_IDLE_ENTRIES = 40
const cache = new Map<string, CacheEntry>()

async function fetchAttachmentImageUrl(attachment: ImageAttachment): Promise<string> {
  const response = await authFetch(api.attachmentDownloadUrl(attachment.id, { inline: true }))
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const raw = await response.blob()
  const mime = resolveAttachmentImageMime(attachment)
  const blob = mime && raw.type !== mime ? new Blob([raw], { type: mime }) : raw
  return URL.createObjectURL(blob)
}

function evictIdleEntries(): void {
  let idle = 0
  for (const entry of cache.values()) {
    if (entry.refs === 0) idle += 1
  }
  if (idle <= MAX_IDLE_ENTRIES) return
  for (const [id, entry] of cache) {
    if (idle <= MAX_IDLE_ENTRIES) break
    if (entry.refs > 0) continue
    cache.delete(id)
    idle -= 1
    if (entry.url) {
      URL.revokeObjectURL(entry.url)
    } else {
      void entry.promise.then((url) => URL.revokeObjectURL(url)).catch(() => undefined)
    }
  }
}

export function acquireAttachmentImageUrl(attachment: ImageAttachment): {
  promise: Promise<string>
  release: () => void
} {
  let entry = cache.get(attachment.id)
  if (entry) {
    cache.delete(attachment.id)
    cache.set(attachment.id, entry)
  } else {
    const created: CacheEntry = {
      promise: Promise.resolve(''),
      url: null,
      refs: 0,
    }
    created.promise = fetchAttachmentImageUrl(attachment).then(
      (url) => {
        created.url = url
        return url
      },
      (error) => {
        if (cache.get(attachment.id) === created) cache.delete(attachment.id)
        throw error
      },
    )
    cache.set(attachment.id, created)
    entry = created
  }
  const target = entry
  target.refs += 1
  let released = false
  return {
    promise: target.promise,
    release: () => {
      if (released) return
      released = true
      target.refs = Math.max(0, target.refs - 1)
      evictIdleEntries()
    },
  }
}

export function clearAttachmentImageCache(): void {
  for (const entry of cache.values()) {
    if (entry.url) {
      URL.revokeObjectURL(entry.url)
    } else {
      void entry.promise.then((url) => URL.revokeObjectURL(url)).catch(() => undefined)
    }
  }
  cache.clear()
}
