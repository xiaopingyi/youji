import type { OpsDatabase } from '@ops-agent/core-db'
import { createRunEventsStreamHandler } from '@ops-agent/core-app'
import { createRpcGateway, httpStatusForRpc, RpcError } from '@ops-agent/rpc'

import { createRpcServices } from './rpc-registry'
import { createSubscriptionRegistry } from './rpc-subscriptions'
import { loadOrCreateApiToken } from './auth'
import { findDeviceByToken, type DeviceContext } from './device-auth'
import { rpcRequiresWrite, sessionIdForWrite } from './rpc-access'
import { canWrite, checkWrite } from './access-control'

/**
 * Electron utilityProcess ↔ 主进程的 MessagePort 适配器。
 *
 * 与 Fastify 适配器共用同一份 gateway/Application Services，只做传输层：
 * 请求/响应按 id 关联，流式事件按订阅 id 推送，Buffer 结果以 ArrayBuffer 转移。
 * 未启用 MessagePort 时（独立 server/browser 模式）不会走到这里。
 */

interface ParentPortLike {
  on(event: 'message', listener: (message: { data: unknown }) => void): void
  postMessage(message: unknown, transfer?: unknown[]): void
}

interface RpcRequest {
  type: 'rpc' | 'rpc-subscribe' | 'rpc-cancel'
  id: string | number
  method?: string
  payload?: unknown
  authorization?: string
}

function errorPayload(error: unknown) {
  if (error instanceof RpcError) {
    return { code: error.code, message: error.message, status: httpStatusForRpc(error.code) }
  }
  return {
    code: 'internal' as const,
    message: error instanceof Error ? error.message : String(error),
    status: 500,
  }
}

export function startParentPortRpc(
  port: ParentPortLike,
  db: OpsDatabase,
  remoteExecutor?: Parameters<typeof createRpcServices>[1],
): void {
  // 桌面流走 MessagePort，没有 HTTP 一跳，轮询可以更密；审批卡片等交互事件
  // 之前受 SSE 1s 轮询影响，体感会“卡一下”。
  const streams = { 'runs.events': createRunEventsStreamHandler(db, { pollMs: 250 }) }
  const streamGateway = createRpcGateway({
    services: createRpcServices(db, remoteExecutor),
    streams,
  })
  // 每次调用按当前设备构造 gateway，让服务层拿到 requestDevice（审批等写操作需要）。
  const gatewayFor = (device?: DeviceContext) =>
    createRpcGateway({
      services: createRpcServices(db, remoteExecutor, device),
      streams,
    })
  // 主进程 id → subscription 登记表；end/cancel 后立即失效，port 关闭时整体释放。
  const registry = createSubscriptionRegistry(streamGateway)
  let closed = false
  const apiToken = loadOrCreateApiToken()
  const resolveDevice = (authorization: unknown): DeviceContext | undefined => {
    const header = typeof authorization === 'string' ? authorization : ''
    if (apiToken && header === `Bearer ${apiToken}`) {
      return { deviceId: 'api-token', name: 'API', role: 'admin', viaDevice: false }
    }
    const token = header.startsWith('Bearer ') ? header.slice(7) : ''
    return token ? findDeviceByToken(db, token) ?? undefined : undefined
  }
  const requireDevice = (authorization: unknown): DeviceContext | undefined => {
    const device = resolveDevice(authorization)
    if (!device && apiToken) throw new RpcError('unauthenticated', '需要设备授权')
    return device
  }

  const post = (data: Record<string, unknown>, transfer?: unknown[]) => {
    if (closed) return
    try {
      port.postMessage(data, transfer)
    } catch {
      // port 已断开：静默丢弃，避免 transport 异常冒到流处理器里。
    }
  }
  const reply = (id: string | number, data: Record<string, unknown>) => {
    post({ type: 'rpc-result', id, ...data })
  }

  port.on('message', (message) => {
    const request = message?.data as RpcRequest | undefined
    if (!request || typeof request !== 'object' || request.id === undefined) return
    const id = request.id
    if (request.type === 'rpc') {
      void (async () => {
        try {
          const method = String(request.method ?? '')
          const device = requireDevice(request.authorization)
          const payload = (request.payload ?? {}) as Record<string, unknown>
          if (rpcRequiresWrite(method)) {
            const sessionId = sessionIdForWrite(db, method, payload)
            const result = checkWrite(db, device, sessionId)
            if (!result.allowed) {
              throw new RpcError(
                result.reason === 'lease' ? 'conflict' : 'permission_denied',
                result.detail ?? '当前设备无权执行操作',
              )
            }
          }
          const result = await gatewayFor(device).invoke(method, request.payload)
          if (Buffer.isBuffer(result)) {
            const buffer = result.buffer.slice(
              result.byteOffset,
              result.byteOffset + result.byteLength,
            )
            post({ type: 'rpc-result', id, ok: true, binary: buffer }, [buffer])
            return
          }
          reply(id, { ok: true, result })
        } catch (error) {
          reply(id, { ok: false, error: errorPayload(error) })
        }
      })()
      return
    }
    if (request.type === 'rpc-subscribe') {
      let device: DeviceContext | undefined
      try {
        device = requireDevice(request.authorization)
      } catch (error) {
        reply(id, { ok: false, error: errorPayload(error) })
        return
      }
      if (
        device &&
        !canWrite(device) &&
        String(request.method ?? '') !== 'runs.events'
      ) {
        reply(id, {
          ok: false,
          error: errorPayload(new RpcError('permission_denied', '当前设备为只读，不能执行操作')),
        })
        return
      }
      const key = String(id)
      // 流可能在 rpc-result 之前就自行结束（如运行已终态），也可能被 cancel 打断。
      // 用 endRequested/resultSent 两个标记把「终态先到」推迟到 result 回包之后，
      // 保证契约顺序 result(subscription_id) → event* → end。
      let endRequested = false
      let endDelivered = false
      let resultSent = false
      let stopped = false

      const deliverEnd = () => {
        if (!endRequested || !resultSent || endDelivered) return
        endDelivered = true
        // end 是终态：登记立即失效，之后该 id 不再推送任何 event。
        if (registry.end(key)) post({ type: 'rpc-end', id })
      }
      const finish = () => {
        endRequested = true
        deliverEnd()
      }

      void (async () => {
        try {
          const subscriptionId = await streamGateway.subscribe(
            String(request.method ?? ''),
            request.payload,
            // 只在未 end / 未 cancel 时推送事件。
            (event) => {
              if (stopped || endRequested) return
              post({ type: 'rpc-event', id, event })
            },
            undefined,
            finish,
          )
          // 网关侧的清理由注册表统一驱动；disposer 只负责让本闭包停止推送。
          registry.register(key, subscriptionId, () => {
            stopped = true
          })
          reply(id, { ok: true, subscription_id: subscriptionId })
          resultSent = true
          deliverEnd()
        } catch (error) {
          stopped = true
          reply(id, { ok: false, error: errorPayload(error) })
        }
      })()
      return
    }
    if (request.type === 'rpc-cancel') {
      // 幂等：未知 id、重复 cancel、end 之后 cancel 一律 cancelled=false 且不抛错。
      reply(id, { ok: true, cancelled: registry.cancel(String(id)) })
    }
  })

  // Electron 的 utilityProcess parentPort 没有 'close' 事件（MessagePortMain 侧才有），
  // 子进程侧最可靠的是 process 'disconnect'：主进程关闭通道时同步触发，此时事件循环
  // 仍可用，能真正清理网关里的流；'exit' 仅作兜底（退出阶段只能做同步清理）。
  const release = () => {
    if (closed) return
    closed = true
    registry.releaseAll()
  }
  process.once('disconnect', release)
  process.once('exit', release)
}
