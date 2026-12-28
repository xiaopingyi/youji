import { useEffect, useState } from 'react'

import type { AttachmentInfo } from '../api'
import { acquireAttachmentImageUrl } from './attachmentImageCache'
import { isImageAttachment } from './attachmentPreview'

export interface AttachmentImageState {
  url: string | null
  loading: boolean
  failed: boolean
}

export function useAttachmentImageUrl(
  attachment: Pick<AttachmentInfo, 'id' | 'filename' | 'content_type'> | null | undefined,
): AttachmentImageState {
  const image = Boolean(attachment && isImageAttachment(attachment))
  const attachmentId = attachment?.id
  const filename = attachment?.filename
  const contentType = attachment?.content_type ?? null
  const [state, setState] = useState<AttachmentImageState>({
    url: null,
    loading: image,
    failed: false,
  })

  useEffect(() => {
    if (!attachmentId || !filename || !image) {
      setState({ url: null, loading: false, failed: false })
      return
    }
    let cancelled = false
    setState({ url: null, loading: true, failed: false })
    const handle = acquireAttachmentImageUrl({
      id: attachmentId,
      filename,
      content_type: contentType,
    })
    handle.promise.then(
      (url) => {
        if (!cancelled) setState({ url, loading: false, failed: false })
      },
      () => {
        if (!cancelled) setState({ url: null, loading: false, failed: true })
      },
    )
    return () => {
      cancelled = true
      handle.release()
    }
  }, [attachmentId, filename, contentType, image])

  return state
}
