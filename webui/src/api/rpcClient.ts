/**
 * 桌面端 RPC 客户端封装（契约见 docs/rpc-transport-contract.md，冻结 v1）。
 * 只做桥接：不解析业务、不做 Base64；二进制走 envelope.binary 的 ArrayBuffer。
 */
export type RpcErrorCode =
  | 'invalid_argument'
  | 'not_found'
  | 'conflict'
  | 'unauthenticated'
  | 'permission_denied'
  | 'unavailable'
  | 'internal'

export interface RpcErrorPayload {
  code: RpcErrorCode
  message: string
  status: 400 | 401 | 403 | 404 | 409 | 422 | 500 | 503
  details?: unknown
}

export type ResultEnvelope =
  { ok: true; result?: unknown; binary?: ArrayBuffer } | { ok: false; error: RpcErrorPayload }

export interface RpcSubscription {
  subscriptionId: string
  cancel: () => Promise<void>
}

type RpcBridge = NonNullable<Window['opsDesktop']>

// 契约冻结的状态码映射
const STATUS_BY_CODE: Record<RpcErrorCode, RpcErrorPayload['status']> = {
  invalid_argument: 422,
  not_found: 404,
  conflict: 409,
  unauthenticated: 401,
  permission_denied: 403,
  unavailable: 503,
  internal: 500,
}

export function rpcError(code: RpcErrorCode, message: string, details?: unknown): RpcErrorPayload {
  return {
    code,
    message,
    status: STATUS_BY_CODE[code],
    ...(details === undefined ? {} : { details }),
  }
}

// preload 用 { type: 'end' } 标记 rpc-end（onRpcEvent 只有 (id, event) 两个参数）
function isEndEvent(event: unknown): boolean {
  return typeof event === 'object' && event !== null && (event as { type?: unknown }).type === 'end'
}

export function createRpcClient(bridge: RpcBridge) {
  const { rpcInvoke, rpcSubscribe, rpcCancel, onRpcEvent } = bridge

  async function invoke(
    method: string,
    payload: Record<string, unknown> = {},
  ): Promise<ResultEnvelope> {
    if (!rpcInvoke) return rpcErrorEnvelope('当前环境未提供 RPC 通道')
    try {
      const envelope = (await rpcInvoke(method, payload)) as ResultEnvelope | null | undefined
      if (!envelope || typeof envelope !== 'object' || typeof envelope.ok !== 'boolean') {
        return rpcErrorEnvelope('RPC 响应格式无效')
      }
      return envelope
    } catch (error) {
      return rpcErrorEnvelope(error instanceof Error ? error.message : 'RPC 调用失败')
    }
  }

  async function subscribe(
    method: string,
    payload: Record<string, unknown>,
    onEvent: (event: unknown) => void,
    onEnd?: () => void,
  ): Promise<RpcSubscription> {
    if (!rpcSubscribe || !rpcCancel || !onRpcEvent) {
      throw new Error('当前环境未提供 RPC 订阅通道')
    }
    // 先挂监听缓冲早期事件，避免服务端在 reply({ ok: true }) 之前同步回放导致首屏事件或 rpc-end 丢失。
    let subscriptionId = ''
    let active = true
    const buffered: Array<{ id: string; event: unknown }> = []
    let off: () => void = () => undefined
    const finish = () => {
      if (!active) return
      active = false
      off()
      onEnd?.()
    }
    off = onRpcEvent((id, event) => {
      if (!subscriptionId) {
        buffered.push({ id, event })
        return
      }
      if (id !== subscriptionId) return
      if (isEndEvent(event)) finish()
      else onEvent(event)
    })
    let response: Awaited<ReturnType<typeof rpcSubscribe>>
    try {
      response = await rpcSubscribe(method, payload ?? {})
    } catch (error) {
      active = false
      off()
      throw error
    }
    subscriptionId = typeof response?.id === 'string' ? response.id : ''
    if (!response?.ok || !subscriptionId) {
      active = false
      off()
      throw new Error(response?.error?.message ?? 'RPC 订阅失败')
    }
    for (const item of buffered) {
      if (!active) break
      if (item.id !== subscriptionId) continue
      if (isEndEvent(item.event)) finish()
      else onEvent(item.event)
    }
    buffered.length = 0
    const cancel = async () => {
      if (!active) return
      active = false
      off()
      // 取消失败不影响本地释放：后端在 port 关闭时会释放该 port 上全部订阅
      await rpcCancel(subscriptionId).catch(() => undefined)
    }
    return { subscriptionId, cancel }
  }

  return {
    bridge,
    transport: bridge.transport ?? 'rpc',
    available: Boolean(rpcInvoke),
    invoke,
    subscribe,
  }
}

function rpcErrorEnvelope(message: string): ResultEnvelope {
  return { ok: false, error: rpcError('unavailable', message) }
}
