import manifestJson from '../../../../contracts/rpc-manifest.json'
import { RpcError, type RpcErrorCode } from './errors'

export interface RpcManifestEntry {
  rpc: string
  service: string
  operation: string
  streaming: boolean
}

export interface RpcManifest {
  methods: RpcManifestEntry[]
}

export type RpcMethodHandler = (payload: any, context: unknown) => Promise<unknown> | unknown
export type RpcServiceRegistry = Record<string, Record<string, RpcMethodHandler>>
export type RpcStreamHandler = (
  payload: any,
  emit: (event: unknown) => void,
  context: unknown,
  end?: () => void,
) => Promise<() => void> | (() => void)

export interface RpcGatewayOptions {
  manifest?: RpcManifest
  services: RpcServiceRegistry
  streams?: Record<string, RpcStreamHandler>
}

export interface RpcErrorPayload {
  code: RpcErrorCode
  message: string
  details?: unknown
}

export interface RpcGateway {
  invoke(method: string, payload: unknown, context?: unknown): Promise<unknown>
  subscribe(
    method: string,
    payload: unknown,
    emit: (event: unknown) => void,
    context?: unknown,
    onEnd?: () => void,
  ): Promise<string>
  ack(subscriptionId: string): void
  cancel(subscriptionId: string): void
  release(subscriptionId: string): void
}

const DEFAULT_MANIFEST = manifestJson as RpcManifest

export function createRpcGateway(options: RpcGatewayOptions): RpcGateway {
  const manifest = options.manifest ?? DEFAULT_MANIFEST
  const entries = new Map(manifest.methods.map((entry) => [entry.rpc, entry]))
  const subscriptions = new Map<string, () => void>()
  let nextSubscriptionId = 1

  function handlerFor(entry: RpcManifestEntry): RpcMethodHandler {
    const service = options.services[entry.service]
    const handler = service?.[entry.operation]
    if (!handler) {
      throw new RpcError('unavailable', `RPC 方法尚未迁移到 Application Service：${entry.rpc}`, {
        service: entry.service,
        operation: entry.operation,
      })
    }
    return handler
  }

  return {
    async invoke(method, payload, context) {
      const entry = entries.get(method)
      if (!entry) throw new RpcError('not_found', `未知 RPC 方法：${method}`)
      if (entry.streaming) {
        throw new RpcError('invalid_argument', `流式方法必须使用 subscribe：${method}`)
      }
      return handlerFor(entry)(payload, context)
    },

    async subscribe(method, payload, emit, context, onEnd) {
      const entry = entries.get(method)
      if (!entry) throw new RpcError('not_found', `未知 RPC 方法：${method}`)
      if (!entry.streaming) {
        throw new RpcError('invalid_argument', `非流式方法不能 subscribe：${method}`)
      }
      const stream = options.streams?.[method]
      if (!stream) {
        throw new RpcError('unavailable', `RPC 流尚未迁移：${method}`)
      }
      const id = `sub-${nextSubscriptionId++}`
      const cleanup = await stream(payload, emit, context, onEnd)
      subscriptions.set(id, () => cleanup())
      return id
    },

    ack() {
      // 当前事件按 seq 去重；ack 保留给未来背压确认。
    },

    cancel(subscriptionId) {
      const cleanup = subscriptions.get(subscriptionId)
      if (cleanup) cleanup()
      subscriptions.delete(subscriptionId)
    },

    release(subscriptionId) {
      const cleanup = subscriptions.get(subscriptionId)
      if (cleanup) cleanup()
      subscriptions.delete(subscriptionId)
    },
  }
}
