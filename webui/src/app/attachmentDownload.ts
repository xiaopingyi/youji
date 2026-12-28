import { api, type AttachmentInfo } from '../api'
import { authFetch } from '../api/client'

export async function downloadAttachmentFile(
  attachment: Pick<AttachmentInfo, 'id' | 'filename'>,
): Promise<void> {
  const response = await authFetch(api.attachmentDownloadUrl(attachment.id))
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const blob = await response.blob()
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = attachment.filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
