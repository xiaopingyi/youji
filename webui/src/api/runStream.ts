/* 运行事件流入口：桌面端优先走 MessagePort RPC 订阅，浏览器/纯 HTTP 模式回退 SSE。 */
import { isRemoteConnection, withBase } from './client'
import { createRpcClient } from './rpcClient'
import { openSse, type SseEvent, type SseHandle } from './sse'

interface RpcRunEvent {
  seq?: number
  kind?: string
  payload?: unknown
}

export function openRunStream(
  runId: string,
  onEvent: (event: SseEvent) => void,
  options: { onError?: (error: unknown) => void; onEnd?: () => void } = {},
): SseHandle {
  const bridge = typeof window === 'undefined' ? undefined : window.opsDesktop
  const useRpc =
    !isRemoteConnection() &&
    Boolean(bridge?.rpcInvoke && bridge?.rpcSubscribe && bridge?.rpcCancel && bridge?.onRpcEvent) &&
    bridge?.transport !== 'http'
  const sseUrl = withBase(`/api/runs/${encodeURIComponent(runId)}/events`)
  if (!useRpc || !bridge) return openSse(sseUrl, onEvent, options)

  let closed = false
  let received = false
  let sse: SseHandle | null = null
  let subscription: { cancel: () => Promise<void> } | null = null
  const client = createRpcClient(bridge)

  void client
    .subscribe(
      'runs.events',
      { run_id: runId },
      (event) => {
        if (closed) return
        const item = event as RpcRunEvent
        if (!item || typeof item.kind !== 'string') return
        received = true
        onEvent({
          id: String(item.seq ?? ''),
          event: item.kind,
          data: JSON.stringify(item.payload ?? {}),
        })
      },
      () => {
        if (!closed) options.onEnd?.()
      },
    )
    .then((handle) => {
      if (closed) void handle.cancel()
      else subscription = handle
    })
    .catch((error: unknown) => {
      if (closed) return
      if (received) {
        options.onError?.(error)
        return
      }
      // RPC 流不可用（旧内核、端口未就绪）：静默退回 SSE，不影响调用方。
      sse = openSse(sseUrl, onEvent, options)
    })

  return {
    close: () => {
      closed = true
      void subscription?.cancel()
      sse?.close()
    },
  }
}
