/* 带 Authorization 的 SSE 订阅：EventSource 不能自定义请求头，这里用 fetch 流实现。 */

import { authFetch } from './client'

export type SseEvent = {
  id: string
  event: string
  data: string
}

export type SseHandle = {
  close: () => void
}

const MAX_RETRIES = 5

function parseBlock(block: string): SseEvent | null {
  let id = ''
  let event = 'message'
  const data: string[] = []
  for (const line of block.split('\n')) {
    if (!line || line.startsWith(':')) continue
    const index = line.indexOf(':')
    const field = index === -1 ? line : line.slice(0, index)
    let value = index === -1 ? '' : line.slice(index + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'id') id = value
    else if (field === 'event') event = value
    else if (field === 'data') data.push(value)
  }
  if (!id && !data.length) return null
  return { id, event, data: data.join('\n') }
}

async function readStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: SseEvent) => void,
): Promise<void> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) {
        buffer = `${buffer}${decoder.decode()}`.replace(/\r\n/g, '\n')
        const tail = parseBlock(buffer)
        if (tail) onEvent(tail)
        break
      }
      buffer = `${buffer}${decoder.decode(value, { stream: true })}`.replace(/\r\n/g, '\n')
      let index = buffer.indexOf('\n\n')
      while (index !== -1) {
        const event = parseBlock(buffer.slice(0, index))
        buffer = buffer.slice(index + 2)
        if (event) onEvent(event)
        index = buffer.indexOf('\n\n')
      }
    }
  } finally {
    reader.releaseLock()
  }
}

export function openSse(
  url: string,
  onEvent: (event: SseEvent) => void,
  options: { onError?: (error: unknown) => void; onEnd?: () => void } = {},
): SseHandle {
  const controller = new AbortController()
  let closed = false
  let lastId = ''
  let attempt = 0
  let eofCount = 0

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms))

  const run = async () => {
    while (!closed) {
      try {
        const separator = url.includes('?') ? '&' : '?'
        const target = lastId
          ? `${url}${separator}after=${encodeURIComponent(lastId)}`
          : url
        const response = await authFetch(target, {
          headers: { Accept: 'text/event-stream' },
          signal: controller.signal,
        })
        if (!response.ok || !response.body) {
          throw new Error(`事件流连接失败（HTTP ${response.status}）`)
        }
        attempt = 0
        await readStream(response.body, (event) => {
          if (event.id) lastId = event.id
          eofCount = 0
          onEvent(event)
        })
        if (closed) return
        eofCount += 1
        if (eofCount >= 3) {
          options.onEnd?.()
          return
        }
        await sleep(1000)
      } catch (error) {
        if (closed || controller.signal.aborted) return
        options.onError?.(error)
        attempt += 1
        if (attempt >= MAX_RETRIES) {
          options.onEnd?.()
          return
        }
        await sleep(Math.min(5000, 500 * 2 ** attempt))
      }
    }
  }

  void run()
  return {
    close: () => {
      closed = true
      controller.abort()
    },
  }
}
