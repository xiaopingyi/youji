import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { message } from 'antd'
import {
  CloseOutlined,
  DownloadOutlined,
  FileTextOutlined,
  PictureOutlined,
} from '@ant-design/icons'

import { api, type AttachmentInfo } from '../api'
import { downloadAttachmentFile } from '../app/attachmentDownload'
import { isImageAttachment, splitImageReferences } from '../app/attachmentPreview'
import { formatFileSize } from '../app/format'
import { useAttachmentImageUrl } from '../app/useAttachmentImage'

function handleChipDownload(
  event: ReactMouseEvent<HTMLAnchorElement>,
  attachment: AttachmentInfo,
) {
  event.preventDefault()
  void downloadAttachmentFile(attachment).catch((error) => {
    console.error(error)
    message.error('附件下载失败')
  })
}

function AttachmentChipContent({ attachment }: { attachment: AttachmentInfo }) {
  return (
    <>
      <FileTextOutlined />
      <span>{attachment.filename}</span>
      <small>{formatFileSize(attachment.size)}</small>
    </>
  )
}

function AttachmentLightbox({
  attachment,
  url,
  onClose,
}: {
  attachment: AttachmentInfo
  url: string
  onClose: () => void
}) {
  const closeRef = useRef<HTMLButtonElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    closeRef.current?.focus()
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      onCloseRef.current()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      document.body.style.overflow = previousOverflow
      if (previousFocus?.isConnected) previousFocus.focus()
    }
  }, [])

  return createPortal(
    <div
      className="attachment-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={`图片预览：${attachment.filename}`}
      onClick={(event) => {
        if (event.target === event.currentTarget) onCloseRef.current()
      }}
    >
      <div className="attachment-lightbox-panel">
        <div className="attachment-lightbox-header">
          <span className="attachment-lightbox-title" title={attachment.filename}>
            {attachment.filename}
          </span>
          <div className="attachment-lightbox-actions">
            <button
              type="button"
              className="attachment-lightbox-action"
              title="下载原图"
              aria-label="下载原图"
              onClick={() => {
                void downloadAttachmentFile(attachment).catch((error) => {
                  console.error(error)
                  message.error('附件下载失败')
                })
              }}
            >
              <DownloadOutlined />
            </button>
            <button
              ref={closeRef}
              type="button"
              className="attachment-lightbox-action"
              onClick={() => onCloseRef.current()}
              title="关闭预览"
              aria-label="关闭预览"
            >
              <CloseOutlined />
            </button>
          </div>
        </div>
        <div className="attachment-lightbox-body">
          <img src={url} alt={attachment.filename} draggable={false} />
        </div>
      </div>
    </div>,
    document.body,
  )
}

export function AttachmentLightboxHost({
  attachment,
  onClose,
}: {
  attachment: AttachmentInfo | null
  onClose: () => void
}) {
  const { url } = useAttachmentImageUrl(attachment)
  if (!attachment || !url) return null
  return <AttachmentLightbox attachment={attachment} url={url} onClose={onClose} />
}

export function MessageImageAttachment({
  attachment,
  index,
  active,
  onHoverChange,
  onOpen,
}: {
  attachment: AttachmentInfo
  index: number
  active: boolean
  onHoverChange: (hovered: boolean) => void
  onOpen: () => void
}) {
  const { url, loading, failed: loadFailed } = useAttachmentImageUrl(attachment)
  const [decodeFailed, setDecodeFailed] = useState(false)
  const failed = loadFailed || decodeFailed

  useEffect(() => {
    setDecodeFailed(false)
  }, [url])

  if (failed) {
    return (
      <a
        className={`attachment-chip message-image-fallback${active ? ' is-active' : ''}`}
        href={api.attachmentDownloadUrl(attachment.id)}
        download={attachment.filename}
        onClick={(event) => handleChipDownload(event, attachment)}
        onMouseEnter={() => onHoverChange(true)}
        onMouseLeave={() => onHoverChange(false)}
        onFocus={() => onHoverChange(true)}
        onBlur={() => onHoverChange(false)}
        title={`Image #${index} · ${attachment.filename}`}
      >
        <AttachmentChipContent attachment={attachment} />
      </a>
    )
  }

  return (
    <button
      type="button"
      className={`message-image-thumb${active ? ' is-active' : ''}${
        loading || !url ? ' is-loading' : ''
      }`}
      onClick={() => {
        if (url) onOpen()
      }}
      disabled={!url}
      onMouseEnter={() => onHoverChange(true)}
      onMouseLeave={() => onHoverChange(false)}
      onFocus={() => onHoverChange(true)}
      onBlur={() => onHoverChange(false)}
      title={`Image #${index} · ${attachment.filename}`}
      aria-label={`预览 Image #${index} ${attachment.filename}`}
      data-image-index={index}
    >
      {url ? (
        <img
          src={url}
          alt={attachment.filename}
          draggable={false}
          onError={() => setDecodeFailed(true)}
        />
      ) : (
        <span className="attachment-image-placeholder" aria-hidden="true">
          <FileTextOutlined />
        </span>
      )}
      <span className="attachment-image-index" aria-hidden="true">
        #{index}
      </span>
    </button>
  )
}

export function MessageFileAttachment({ attachment }: { attachment: AttachmentInfo }) {
  return (
    <a
      className="attachment-chip"
      href={api.attachmentDownloadUrl(attachment.id)}
      download={attachment.filename}
      onClick={(event) => handleChipDownload(event, attachment)}
    >
      <AttachmentChipContent attachment={attachment} />
    </a>
  )
}

function ImageReferenceChip({
  index,
  active,
  onHoverChange,
  onOpen,
}: {
  index: number
  active: boolean
  onHoverChange: (hovered: boolean) => void
  onOpen: () => void
}) {
  return (
    <button
      type="button"
      className={`image-ref-chip${active ? ' is-active' : ''}`}
      onMouseEnter={() => onHoverChange(true)}
      onMouseLeave={() => onHoverChange(false)}
      onFocus={() => onHoverChange(true)}
      onBlur={() => onHoverChange(false)}
      onClick={(event) => {
        event.stopPropagation()
        onOpen()
      }}
      title={`查看 Image #${index}`}
      aria-label={`查看 Image #${index}`}
    >
      <PictureOutlined />
      <span>Image #{index}</span>
    </button>
  )
}

export function MessageTextWithImageRefs({
  content,
  images,
  activeAttachmentId,
  onHoverAttachment,
  onOpenAttachment,
}: {
  content: string
  images: AttachmentInfo[]
  activeAttachmentId: string | null
  onHoverAttachment: (attachmentId: string, hovered: boolean) => void
  onOpenAttachment: (attachment: AttachmentInfo) => void
}) {
  const tokens = useMemo(() => splitImageReferences(content), [content])
  return (
    <>
      {tokens.map((token, index) => {
        if (token.type === 'text') return <Fragment key={index}>{token.value}</Fragment>
        const attachment = images[token.index - 1]
        if (!attachment) return <Fragment key={index}>{token.value}</Fragment>
        return (
          <ImageReferenceChip
            key={index}
            index={token.index}
            active={activeAttachmentId === attachment.id}
            onHoverChange={(hovered) => onHoverAttachment(attachment.id, hovered)}
            onOpen={() => onOpenAttachment(attachment)}
          />
        )
      })}
    </>
  )
}

function ComposerImageAttachment({
  attachment,
  index,
  onRemove,
}: {
  attachment: AttachmentInfo
  index: number
  onRemove: (attachmentId: string) => void
}) {
  const { url, loading, failed: loadFailed } = useAttachmentImageUrl(attachment)
  const [decodeFailed, setDecodeFailed] = useState(false)
  const [previewOpen, setPreviewOpen] = useState(false)
  const failed = loadFailed || decodeFailed

  useEffect(() => {
    setDecodeFailed(false)
  }, [url])

  if (failed) {
    return (
      <span className="attachment-chip">
        <AttachmentChipContent attachment={attachment} />
        <button
          type="button"
          className="attachment-remove"
          onClick={() => onRemove(attachment.id)}
          title="移除附件"
          aria-label={`移除附件 ${attachment.filename}`}
        >
          <CloseOutlined />
        </button>
      </span>
    )
  }

  return (
    <span
      className="composer-image-attachment"
      title={`Image #${index} · ${attachment.filename} · ${formatFileSize(attachment.size)}`}
    >
      <button
        type="button"
        className={`composer-image-thumb${loading || !url ? ' is-loading' : ''}`}
        onClick={() => {
          if (url) setPreviewOpen(true)
        }}
        disabled={!url}
        title={`预览 Image #${index} ${attachment.filename}`}
        aria-label={`预览 Image #${index} ${attachment.filename}`}
      >
        {url ? (
          <img
            src={url}
            alt={attachment.filename}
            draggable={false}
            onError={() => setDecodeFailed(true)}
          />
        ) : (
          <span className="attachment-image-placeholder" aria-hidden="true">
            <FileTextOutlined />
          </span>
        )}
        <span className="attachment-image-index" aria-hidden="true">
          #{index}
        </span>
      </button>
      <button
        type="button"
        className="attachment-remove composer-image-remove"
        onClick={() => onRemove(attachment.id)}
        title="移除附件"
        aria-label={`移除附件 ${attachment.filename}`}
      >
        <CloseOutlined />
      </button>
      {previewOpen && url ? (
        <AttachmentLightbox
          attachment={attachment}
          url={url}
          onClose={() => setPreviewOpen(false)}
        />
      ) : null}
    </span>
  )
}

export function ComposerAttachmentItem({
  attachment,
  imageIndex = 1,
  onRemove,
}: {
  attachment: AttachmentInfo
  imageIndex?: number
  onRemove: (attachmentId: string) => void
}) {
  if (!isImageAttachment(attachment)) {
    return (
      <span className="attachment-chip">
        <AttachmentChipContent attachment={attachment} />
        <button
          type="button"
          className="attachment-remove"
          onClick={() => onRemove(attachment.id)}
          title="移除附件"
          aria-label={`移除附件 ${attachment.filename}`}
        >
          <CloseOutlined />
        </button>
      </span>
    )
  }
  return (
    <ComposerImageAttachment
      attachment={attachment}
      index={imageIndex}
      onRemove={onRemove}
    />
  )
}
