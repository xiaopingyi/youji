import type { AttachmentInfo } from '../api'

const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
}

const SUPPORTED_IMAGE_MIMES = new Set(Object.values(IMAGE_MIME_BY_EXTENSION))

export function attachmentExtension(filename: string): string {
  const name = filename.trim().split(/[\\/]/).pop() ?? ''
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return ''
  return name.slice(dot + 1).toLowerCase()
}

export function normalizeImageMimeType(contentType: string | null | undefined): string | null {
  if (!contentType) return null
  const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? ''
  if (mime === 'image/jpg' || mime === 'image/pjpeg') return 'image/jpeg'
  return SUPPORTED_IMAGE_MIMES.has(mime) ? mime : null
}

export function resolveAttachmentImageMime(
  attachment: Pick<AttachmentInfo, 'filename' | 'content_type'>,
): string | null {
  return (
    normalizeImageMimeType(attachment.content_type) ??
    IMAGE_MIME_BY_EXTENSION[attachmentExtension(attachment.filename)] ??
    null
  )
}

export function isImageAttachment(
  attachment: Pick<AttachmentInfo, 'filename' | 'content_type'>,
): boolean {
  return resolveAttachmentImageMime(attachment) !== null
}

export type ImageReferenceToken =
  | { type: 'text'; value: string }
  | { type: 'image-ref'; index: number; value: string }

const IMAGE_REFERENCE_PATTERN = /\[Image\s*#\s*(\d+)\]|Image\s*#\s*(\d+)/gi

export function splitImageReferences(content: string): ImageReferenceToken[] {
  const tokens: ImageReferenceToken[] = []
  const pushText = (value: string) => {
    if (!value) return
    const last = tokens[tokens.length - 1]
    if (last?.type === 'text') last.value += value
    else tokens.push({ type: 'text', value })
  }
  let lastIndex = 0
  for (const match of content.matchAll(IMAGE_REFERENCE_PATTERN)) {
    const start = match.index ?? 0
    if (start > lastIndex) {
      pushText(content.slice(lastIndex, start))
    }
    const index = Number(match[1] ?? match[2] ?? 0)
    if (Number.isFinite(index) && index > 0) {
      tokens.push({ type: 'image-ref', index, value: match[0] })
    } else {
      pushText(match[0])
    }
    lastIndex = start + match[0].length
  }
  if (lastIndex < content.length) {
    pushText(content.slice(lastIndex))
  }
  return tokens
}
