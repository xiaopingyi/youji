/* 会话附件：上传、粘贴与移除。 */

import {
  useCallback,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
} from 'react'
import { message } from 'antd'

import { api, type AttachmentInfo } from '../api'
import { readFileAsBase64 } from './shared'

export function useAttachmentsController(activeSessionId: string | null) {
  const [attachments, setAttachments] = useState<AttachmentInfo[]>([])
  const [uploadingFiles, setUploadingFiles] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const uploadFiles = useCallback(
    async (files: FileList | File[] | null) => {
      if (!files?.length || !activeSessionId) return
      setUploadingFiles(true)
      try {
        for (const file of Array.from(files)) {
          if (file.size > 10 * 1024 * 1024) {
            message.error(`${file.name} 超过 10MB，已跳过`)
            continue
          }
          const dataBase64 = await readFileAsBase64(file)
          const uploaded = await api.uploadAttachment(activeSessionId, {
            filename: file.name,
            content_type: file.type || null,
            data_base64: dataBase64,
          })
          setAttachments((prev) => [...prev, uploaded])
        }
      } catch (error) {
        console.error(error)
        message.error('附件上传失败')
      } finally {
        setUploadingFiles(false)
        if (fileInputRef.current) fileInputRef.current.value = ''
      }
    },
    [activeSessionId],
  )

  const handleComposerPaste = useCallback(
    (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
      const clipboard = event.clipboardData
      if (!clipboard) return
      const files: File[] = []
      for (const item of Array.from(clipboard.items || [])) {
        if (item.kind !== 'file') continue
        const file = item.getAsFile()
        if (file) files.push(file)
      }
      if (files.length === 0) {
        files.push(...Array.from(clipboard.files || []))
      }
      if (files.length === 0) return
      event.preventDefault()
      if (!activeSessionId) {
        message.warning('请先打开一个会话')
        return
      }
      const stamp = Date.now()
      const normalized = files.map((file, index) => {
        if (file.name) return file
        const type = file.type || 'application/octet-stream'
        const subtype = type.split('/')[1]?.split('+')[0] || 'bin'
        return new File(
          [file],
          `pasted-${stamp}-${index + 1}.${subtype}`,
          { type },
        )
      })
      void uploadFiles(normalized)
    },
    [activeSessionId, uploadFiles],
  )

  const removeAttachment = useCallback(async (attachmentId: string) => {
    setAttachments((prev) => prev.filter((item) => item.id !== attachmentId))
    try {
      await api.deleteAttachment(attachmentId)
    } catch (error) {
      console.error(error)
    }
  }, [])

  return {
    attachments,
    setAttachments,
    uploadingFiles,
    setUploadingFiles,
    fileInputRef,
    uploadFiles,
    handleComposerPaste,
    removeAttachment,
  }
}
