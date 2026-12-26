import manifest from '../../../../../contracts/rpc-manifest.json'
import { createRunEventsStreamHandler } from '@ops-agent/core-app'
import { getApproval, getRun, type OpsDatabase } from '@ops-agent/core-db'
import { createRpcGateway, httpStatusForRpc, RpcError } from '@ops-agent/rpc'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'

import { BRIDGED_BODY_SCHEMAS } from './bridged-body-schemas'
import { approvals as approvalsTable, runs as runsTable } from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

import { checkWrite } from '../access-control'
import type { DeviceContext } from '../device-auth'
import { createRpcServices } from '../rpc-registry'

/**
 * 通用 REST 桥：manifest 中尚未手写 Fastify 路由的方法，按原 path/method 注册
 * 薄适配器，直接调用同一 gateway。已存在的路由保持原实现（重复注册会被跳过）。
 *
 * 这样 HTTP/浏览器适配面与 RPC 保持同源，不再为每个端点复制业务逻辑。
 */

interface ManifestEntry {
  rpc: string
  streaming: boolean
  http: { method: string; path: string }
}

const SESSION_WRITE_METHODS = new Set([
  'approvals.decision.create',
  'ops.actions.execute',
  'runs.cancel',
  'runs.interject',
  'runs.question.update',
  'runs.queued.delete',
  'sessions.context.compact',
  'sessions.delete',
  'sessions.runs.create',
  'sessions.stop',
  'sessions.update',
])

function sessionIdForWrite(db: OpsDatabase, rpc: string, payload: Record<string, unknown>): string | null {
  if (rpc.startsWith('sessions.')) return String(payload.session_id ?? '') || null
  if (rpc === 'runs.cancel' || rpc === 'runs.interject' || rpc === 'runs.question.update' || rpc === 'runs.queued.delete') {
    const run = db.select().from(runsTable).where(eq(runsTable.id, String(payload.run_id ?? ''))).get()
    return run?.sessionId ?? null
  }
  if (rpc === 'approvals.decision.create' || rpc === 'ops.actions.execute') {
    const approval = db.select().from(approvalsTable).where(eq(approvalsTable.id, String(payload.approval_id ?? ''))).get()
    return approval?.sessionId ?? null
  }
  return null
}

const pathParamsSchema = z.record(z.string(), z.string().min(1))
const jsonBodySchema = z.record(z.string(), z.unknown())

function toFastifyPath(path: string): { url: string; keys: string[] } {
  const keys: string[] = []
  const url = path.replace(/\{([A-Za-z0-9_]+)\}/g, (_match, key: string) => {
    keys.push(key)
    return `:${key}`
  })
  return { url, keys }
}

export function registerRpcRestBridge(
  app: FastifyInstance,
  db: OpsDatabase,
  remoteExecutor?: Parameters<typeof createRpcServices>[1],
): void {
  const gatewayFor = (device?: DeviceContext) => createRpcGateway({
    services: createRpcServices(db, remoteExecutor, device),
    streams: { 'runs.events': createRunEventsStreamHandler(db) },
  })
  const methods = (manifest as { methods: ManifestEntry[] }).methods
  let registered = 0
  for (const entry of methods) {
    if (entry.streaming) continue
    const { url, keys } = toFastifyPath(entry.http.path)
    const method = entry.http.method.toLowerCase()
    const handler = async (request: any, reply: any) => {
      const payload: Record<string, unknown> = {}
      const params: Record<string, string> = {}
      for (const key of keys) {
        if (request.params?.[key] !== undefined) params[key] = String(request.params[key])
      }
      const checkedParams = pathParamsSchema.safeParse(params)
      if (!checkedParams.success) {
        reply.code(422)
        return { detail: '路径参数不能为空', code: 'invalid_argument' }
      }
      if (request.query && typeof request.query === 'object') {
        Object.assign(payload, request.query)
      }
      if (request.body !== undefined && request.body !== null) {
        const isJson = String(request.headers?.['content-type'] ?? '').includes('application/json')
        if (isJson) {
          const checkedBody = jsonBodySchema.safeParse(request.body)
          if (!checkedBody.success) {
            reply.code(422)
            return { detail: '请求体必须是 JSON 对象', code: 'invalid_argument' }
          }
          Object.assign(payload, checkedBody.data)
        } else if (typeof request.body === 'object' && !Array.isArray(request.body)) {
          Object.assign(payload, request.body)
        } else {
          payload.body = request.body
        }
      }
      // URL 路径参数始终拥有最高优先级，禁止被 query 或 body 中的同名字段覆盖篡改目标资源 ID。
      Object.assign(payload, checkedParams.data)
      const schema = BRIDGED_BODY_SCHEMAS[entry.rpc]
      if (schema) {
        const checked = schema.safeParse(payload)
        if (!checked.success) {
          reply.code(422)
          return {
            detail: checked.error.issues.map((issue) => issue.message).join('; '),
            code: 'invalid_argument',
          }
        }
        Object.assign(payload, checked.data)
      }
      try {
        if (SESSION_WRITE_METHODS.has(entry.rpc)) {
          const sessionId = sessionIdForWrite(db, entry.rpc, payload)
          const result = checkWrite(db, request.device as DeviceContext | undefined, sessionId)
          if (!result.allowed) {
            reply.code(result.reason === 'lease' ? 409 : 403)
            return { detail: result.detail ?? '当前设备无权执行操作' }
          }
        }
        const result = await gatewayFor(request.device as DeviceContext | undefined).invoke(entry.rpc, payload, { db })
        if (Buffer.isBuffer(result)) {
          reply.header('content-type', 'application/octet-stream')
          return reply.send(result)
        }
        return result
      } catch (error) {
        if (error instanceof RpcError) {
          // 与 Python 兼容：数据源写语句拒绝返回 400 而不是 422。
          const status =
            entry.rpc === 'ops.data-sources.query.create' && error.code === 'invalid_argument'
              ? 400
              : httpStatusForRpc(error.code)
          reply.code(status)
          return { detail: error.message, code: error.code }
        }
        throw error
      }
    }
    if (method === 'get' || method === 'delete' || method === 'head') {
      try {
        app.route({ method: method.toUpperCase() as 'GET', url, handler })
        registered += 1
      } catch (error) {
        if (!String(error instanceof Error ? error.message : error).includes('already declared')) {
          throw error
        }
      }
      continue
    }
    try {
      app.route({ method: method.toUpperCase() as 'POST', url, handler })
      registered += 1
    } catch (error) {
      if (!String(error instanceof Error ? error.message : error).includes('already declared')) {
        throw error
      }
    }
  }
  app.log.info({ registered }, 'RPC REST bridge 已注册')
}
