import { createRunEventsStreamHandler } from '@ops-agent/core-app'
import { createRpcGateway, httpStatusForRpc, RpcError } from '@ops-agent/rpc'
import type { OpsDatabase } from '@ops-agent/core-db'
import type { FastifyInstance } from 'fastify'

import { HttpError } from '../views'
import { createRpcServices } from '../rpc-registry'

export function registerRpcRoute(app: FastifyInstance, db: OpsDatabase): void {
  const gateway = createRpcGateway({
    services: createRpcServices(db),
    streams: { 'runs.events': createRunEventsStreamHandler(db) },
  })

  app.post('/api/rpc/subscribe', async (request: any, reply: any) => {
    const body = request.body ?? {}
    const method = String(body.method ?? '').trim()
    if (!method) throw new HttpError(422, 'method 不能为空')
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    let subscriptionId = ''
    const close = () => {
      if (subscriptionId) gateway.release(subscriptionId)
    }
    request.raw.on('close', close)
    try {
      subscriptionId = await gateway.subscribe(
        method,
        body.payload,
        (event) => {
          reply.raw.write(`event: message\ndata: ${JSON.stringify(event)}\n\n`)
        },
        { db },
        () => {
          if (!reply.raw.writableEnded) reply.raw.end()
        },
      )
    } catch (error) {
      const code = error instanceof RpcError ? error.code : 'internal'
      reply.raw.write(
        `event: error\ndata: ${JSON.stringify({ code, message: error instanceof Error ? error.message : String(error) })}\n\n`,
      )
      reply.raw.end()
    }
  })

  app.post('/api/rpc', async (request: any, reply: any) => {
    const body = request.body
    if (!body || typeof body !== 'object') throw new HttpError(422, 'RPC 请求体非法')
    const method = String((body as any).method ?? '').trim()
    if (!method) throw new HttpError(422, 'method 不能为空')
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
