import { getAgent, loadExtensionPayload, type OpsDatabase } from '@ops-agent/core-db'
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
    const updated = runService.cancel(runId)
    if (!updated) throw new HttpError(404, '运行不存在')
    return runView(updated)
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
