import {
  ACTIVE_STATUSES,
  appendRunEvent,
  enqueueRunInjection,
  getAgent,
  loadExtensionPayload,
  type OpsDatabase,
} from '@ops-agent/core-db'
import type { FastifyInstance } from 'fastify'
/**
 * 运行控制路由：创建运行、活跃运行、取消运行、运行审批列表。
 *
 * 对齐 backend/src/ops_agent/api_routers/runs.py：
 * - POST /api/sessions/{id}/runs（201，session 不存在 404「会话不存在」）；
 * - GET /api/runs/active（running / waiting_approval / waiting_client_tool）；
 * - POST /api/runs/{id}/cancel（404「运行不存在」）；
 * - GET /api/runs/{id}/approvals（404 run，审批字段对齐 _approval_dict）。
 *
 * 校验失败统一 422，错误形状 {detail}（由 app 的 error handler 输出）。
 */
import { z } from 'zod'

import { createApprovalService, createRunService, createSessionService } from '@ops-agent/core-app'

import { HttpError } from '../views'
import { canWrite, checkWrite, readLease, releaseLease, renewLease, takeOverLease } from '../access-control'

/** 写操作统一守卫：角色不足或会话被他人占用时抛出带修复语义的错误。 */
function guardWrite(request: any, db: OpsDatabase, sessionId: string | null): void {
  const result = checkWrite(db, request.device, sessionId)
  if (result.allowed) return
  if (result.reason === 'lease') {
    throw new HttpError(409, result.detail ?? '该会话正由其他设备操作')
  }
  throw new HttpError(403, result.detail ?? '当前设备无权执行该操作')
}
import { approvalView } from './approvals'
import { runView } from './runs'

const createRunBody = z.object({
  question: z
    .string({ message: '问题不能为空' })
    .min(1, { message: '问题不能为空' })
    .max(4000, { message: '问题长度不能超过 4000 字符' }),
  attachment_ids: z.array(z.string()).max(10, { message: '附件数量不能超过 10 个' }).default([]),
  agent_id: z.string().nullish(),
})

const steerRunBody = z.object({
  content: z
    .string({ message: '纠偏内容不能为空' })
    .min(1, { message: '纠偏内容不能为空' })
    .max(4000, { message: '纠偏内容不能超过 4000 字符' }),
})

function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value ?? {})
  if (!result.success) {
    throw new HttpError(422, result.error.issues.map((issue) => issue.message).join('; '))
  }
  return result.data
}

export function registerRunControlRoutes(app: FastifyInstance, db: OpsDatabase): void {
  const sessionService = createSessionService(db)
  const runService = createRunService(db)
  const approvalService = createApprovalService(db)

  app.post('/api/sessions/:sessionId/runs', async (request: any, reply: any) => {
    const body = parse(createRunBody, request.body)
    const sessionId = String(request.params.sessionId)
    if (!sessionService.get(sessionId)) throw new HttpError(404, '会话不存在')
    guardWrite(request, db, sessionId)

    const question = body.question.trim()
    if (!question) throw new HttpError(422, '问题不能为空')

    let agentVersionId: string | null = null
    if (body.agent_id) {
      const agent = getAgent(db, body.agent_id)
      if (!agent) throw new HttpError(404, '智能体不存在')
      agentVersionId = agent.publishedVersionId ?? null
      if (!agentVersionId) throw new HttpError(409, '智能体尚未发布')
    }
    const run = runService.create(sessionId, {
      question,
      attachmentIds: body.attachment_ids,
      agentVersionId,
    })
    reply.code(201)
    return runView(run)
  })

  app.get('/api/runs/active', async () => runService.active().map((row) => runView(row)))

  app.post('/api/runs/:runId/cancel', async (request: any) => {
    const runId = String(request.params.runId)
    const existing = runService.get(runId)
    guardWrite(request, db, existing?.sessionId ?? null)
    const updated = runService.cancel(runId)
    if (!updated) throw new HttpError(404, '运行不存在')
    return runView(updated)
  })

  app.post('/api/runs/:runId/steer', async (request: any, reply: any) => {
    const runId = String(request.params.runId)
    const run = runService.get(runId)
    if (!run) throw new HttpError(404, '运行不存在')
    guardWrite(request, db, run.sessionId)
    if (!(ACTIVE_STATUSES as readonly string[]).includes(run.status)) {
      throw new HttpError(409, '该运行已结束，无法发送运行中纠偏指令')
    }
    const body = parse(steerRunBody, request.body)
    const content = body.content.trim()
    if (!content) throw new HttpError(422, '纠偏内容不能为空')
    const injected = enqueueRunInjection(db, {
      runId: run.id,
      sessionId: run.sessionId,
      content,
    })
    appendRunEvent(db, run.id, 'injection_queued', {
      injection_id: injected.id,
      preview: content.slice(0, 200),
    })
    reply.code(201)
    return {
      id: injected.id,
      run_id: injected.runId,
      status: injected.status,
      content: injected.content,
    }
  })

  app.get('/api/runs/:runId/approvals', async (request: any) => {
    const runId = String(request.params.runId)
    if (!runService.get(runId)) throw new HttpError(404, '运行不存在')
    return approvalService
      .listForRun(runId)
      .map((row) =>
        approvalView(row, loadExtensionPayload(db, 'approvals', row.id, 'ops.approval_policy')),
      )
  })
}

/**
 * 会话写入权相关路由。
 *
 * 前端在进入会话时查询当前 holder，据此显示"只读（XX 正在操作）"，
 * 并提供"接管"按钮让用户显式取得写入权。
 */
export function registerSessionLeaseRoutes(app: FastifyInstance, db: OpsDatabase): void {
  /**
   * 当前设备的能力。前端用它决定是否进入只读模式。
   * 真正的拦截仍在每个写操作上，这里只是让界面提前反映状态。
   */
  app.get('/api/device/capability', async (request: any) => {
    const device = request.device
    return {
      canWrite: canWrite(device),
      role: device?.role ?? null,
      deviceName: device?.name ?? null,
    }
  })

  const sessionService = createSessionService(db)

  app.get('/api/sessions/:sessionId/lease', async (request: any) => {
    const sessionId = String(request.params.sessionId)
    if (!sessionService.get(sessionId)) throw new HttpError(404, '会话不存在')
    const holder = readLease(db, sessionId)
    const device = request.device
    const mine = Boolean(holder && device && holder.deviceId === device.deviceId)
    if (mine && device) renewLease(db, sessionId, device)
    return {
      holder: mine ? readLease(db, sessionId) : holder,
      // 自己是否持有：决定前端是否禁用输入框
      mine,
      canWrite: canWrite(device),
    }
  })

  app.post('/api/sessions/:sessionId/lease/takeover', async (request: any) => {
    const sessionId = String(request.params.sessionId)
    if (!sessionService.get(sessionId)) throw new HttpError(404, '会话不存在')
    const device = request.device
    if (!canWrite(device)) throw new HttpError(403, '当前设备为只读，不能接管会话')
    const result = takeOverLease(db, sessionId, device)
    return { previous: result.previous, holder: readLease(db, sessionId) }
  })

  app.delete('/api/sessions/:sessionId/lease', async (request: any) => {
    const sessionId = String(request.params.sessionId)
    if (!sessionService.get(sessionId)) throw new HttpError(404, '会话不存在')
    const device = request.device
    if (!device) throw new HttpError(401, '需要设备授权')
    const released = releaseLease(db, sessionId, device.deviceId)
    return { released }
  })
}
