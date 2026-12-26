import { createRunEventsStreamHandler, type RemoteToolExecutor } from '@ops-agent/core-app'
import { createRpcGateway, httpStatusForRpc, RpcError } from '@ops-agent/rpc'
import type { OpsDatabase } from '@ops-agent/core-db'
import type { FastifyInstance } from 'fastify'

import { HttpError } from '../views'
import { createRpcServices } from '../rpc-registry'
import type { DeviceContext } from '../device-auth'

export function registerRpcRoute(
  app: FastifyInstance,
  db: OpsDatabase,
  remoteExecutor?: RemoteToolExecutor,
): void {
  const gatewayFor = (device?: DeviceContext) => createRpcGateway({
    services: createRpcServices(db, remoteExecutor, device),
    streams: { 'runs.events': createRunEventsStreamHandler(db) },
  })

  app.post('/api/rpc/subscribe', async (request: any, reply: any) => {
    const body = request.body ?? {}
    const method = String(body.method ?? '').trim()
    if (!method) throw new HttpError(422, 'method 不能为空')
    const gateway = gatewayFor((request as any).device as DeviceContext | undefined)
    reply.hijack()
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    let subscriptionId = ''
    let closed = false
    const close = () => {
      closed = true
      if (subscriptionId) {
        const id = subscriptionId
        subscriptionId = ''
        gateway.release(id)
      }
    }
    // POST 请求读取完 body 后 request.raw 会立刻触发 close，SSE 断连必须监听响应流 reply.raw。
    reply.raw.on('close', close)
    try {
      const id = await gateway.subscribe(
        method,
        body.payload,
        (event) => {
          if (closed || reply.raw.writableEnded || reply.raw.destroyed) {
            close()
            return
          }
          reply.raw.write(`event: message\ndata: ${JSON.stringify(event)}\n\n`)
        },
        { db },
        () => {
          if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end()
        },
      )
      if (closed || reply.raw.writableEnded || reply.raw.destroyed) {
        gateway.release(id)
      } else {
        subscriptionId = id
      }
    } catch (error) {
      if (!closed && !reply.raw.writableEnded && !reply.raw.destroyed) {
        const code = error instanceof RpcError ? error.code : 'internal'
        reply.raw.write(
          `event: error\ndata: ${JSON.stringify({ code, message: error instanceof Error ? error.message : String(error) })}\n\n`,
        )
        reply.raw.end()
      }
    }
  })

  app.post('/api/rpc', async (request: any, reply: any) => {
    const body = request.body
    if (!body || typeof body !== 'object') throw new HttpError(422, 'RPC 请求体非法')
    const method = String((body as any).method ?? '').trim()
    if (!method) throw new HttpError(422, 'method 不能为空')
    const gateway = gatewayFor((request as any).device as DeviceContext | undefined)
    try {
      const result = await gateway.invoke(method, (body as any).payload, { db })
      if (Buffer.isBuffer(result)) {
        reply.header('content-type', 'application/octet-stream')
        return reply.send(result)
      }
      return { ok: true, result }
    } catch (error) {
      if (error instanceof RpcError) {
        reply.code(httpStatusForRpc(error.code))
        return {
          ok: false,
          error: {
            code: error.code,
            message: error.message,
            ...(error.details !== undefined ? { details: error.details } : {}),
          },
        }
      }
      throw error
    }
  })
}
