import { describe, expect, it } from 'vitest'

import {
  attachmentExtension,
  isImageAttachment,
  normalizeImageMimeType,
  resolveAttachmentImageMime,
  splitImageReferences,
} from './attachmentPreview'

describe('图片附件识别', () => {
  it('按 content_type 识别常见图片类型并规范化 MIME', () => {
    expect(isImageAttachment({ filename: 'a.bin', content_type: 'image/png' })).toBe(true)
    expect(
      isImageAttachment({ filename: 'a.bin', content_type: 'image/jpeg; charset=binary' }),
    ).toBe(true)
    expect(isImageAttachment({ filename: 'a.bin', content_type: 'image/jpg' })).toBe(true)
    expect(resolveAttachmentImageMime({ filename: 'a.bin', content_type: 'image/jpg' })).toBe(
      'image/jpeg',
    )
    expect(resolveAttachmentImageMime({ filename: 'a.bin', content_type: 'IMAGE/WEBP' })).toBe(
      'image/webp',
    )
  })

  it('content_type 缺失或为 octet-stream 时按扩展名识别 png/jpg/jpeg/webp/gif/bmp', () => {
    for (const filename of [
      'shot.png',
      'shot.JPG',
      'shot.jpeg',
      'shot.webp',
      'shot.gif',
      'shot.bmp',
    ]) {
      expect(isImageAttachment({ filename, content_type: null })).toBe(true)
      expect(isImageAttachment({ filename, content_type: 'application/octet-stream' })).toBe(true)
    }
    expect(resolveAttachmentImageMime({ filename: 'shot.JPG', content_type: null })).toBe(
      'image/jpeg',
    )
  })

  it('非图片附件与不支持的图片类型保持文件 chip', () => {
    expect(isImageAttachment({ filename: 'notes.md', content_type: 'text/markdown' })).toBe(false)
    expect(isImageAttachment({ filename: 'report.pdf', content_type: 'application/pdf' })).toBe(
      false,
    )
    expect(isImageAttachment({ filename: 'icon.svg', content_type: 'image/svg+xml' })).toBe(false)
    expect(isImageAttachment({ filename: 'archive.tar.gz', content_type: null })).toBe(false)
    expect(isImageAttachment({ filename: 'noext', content_type: null })).toBe(false)
  })

  it('attachmentExtension 处理路径与边界', () => {
    expect(attachmentExtension('dir/photo.PNG')).toBe('png')
    expect(attachmentExtension('dir\\photo.jpg')).toBe('jpg')
    expect(attachmentExtension('.hidden')).toBe('')
    expect(attachmentExtension('trailing.')).toBe('')
    expect(normalizeImageMimeType(null)).toBeNull()
  })
})

describe('消息文本中的 Image #N 引用', () => {
  it('识别 Image #1、[Image #2] 与大小写变体', () => {
    expect(splitImageReferences('请看 Image #1 和 [Image #2] 的截图')).toEqual([
      { type: 'text', value: '请看 ' },
      { type: 'image-ref', index: 1, value: 'Image #1' },
      { type: 'text', value: ' 和 ' },
      { type: 'image-ref', index: 2, value: '[Image #2]' },
      { type: 'text', value: ' 的截图' },
    ])
    expect(splitImageReferences('image#3')).toEqual([
      { type: 'image-ref', index: 3, value: 'image#3' },
    ])
  })

  it('无引用或非法编号时保持纯文本', () => {
    expect(splitImageReferences('没有引用')).toEqual([{ type: 'text', value: '没有引用' }])
    expect(splitImageReferences('Image #0 和 Image #')).toEqual([
      { type: 'text', value: 'Image #0 和 Image #' },
    ])
  })
})
