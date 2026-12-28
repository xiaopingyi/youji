import type { OpsDatabase } from '@ops-agent/core-db'
import type { FastifyInstance } from 'fastify'
import { ACTIVE_STATUSES, getAppSettings } from '@ops-agent/core-db'
import {
  buildSessionMarkdown,
  createRunService,
  createProviderFetch,
  createSessionExtrasService,
  sessionExportFilename,
  createSessionService,
  type FeedbackInput,
  type MessageFeedbackRow,
  type SessionService,
  type TaskStateDefault,
  type TaskStateRow,
} from '@ops-agent/core-app'

import { HttpError, iso, messageViews } from '../views'
import { createModelClient } from '@ops-agent/core-agent'
import { listModelProviders, listSessionEvents } from '@ops-agent/core-db'
import { runView } from './runs'

type Body = Record<string, unknown>
const bodyOf = (request: any): Body => (request.body ?? {}) as Body

const STOPPED_STATUSES: readonly string[] = ['queued', ...ACTIVE_STATUSES]

function isActive(run: { status: string }): boolean {
  return (ACTIVE_STATUSES as readonly string[]).includes(run.status)
}

export function taskStateView(row: TaskStateRow | TaskStateDefault) {
  const view = {
    session_id: row.sessionId,
    version: row.version,
    status: row.status,
    goal: row.goal,
    constraints: row.constraints,
    decisions: row.decisions,
    plan: row.plan,
    plan_approved: row.planApproved,
    goal_status: row.goalStatus,
    goal_rounds: row.goalRounds,
    goal_max_rounds: row.goalMaxRounds,
    open_questions: row.openQuestions,
    artifacts: row.artifacts,
    summary: row.summary,
    summary_covers_event_id: row.summaryCoversEventId,
    last_event_id: row.lastEventId,
    last_run_id: row.lastRunId,
    parent_session_id: row.parentSessionId,
    forked_from_event_id: row.forkedFromEventId,
  }
  // 缺省状态没有落库行，保持历史响应里不带 updated_at。
  return row.updatedAt ? { ...view, updated_at: iso(row.updatedAt) } : view
}

function feedbackView(row: MessageFeedbackRow) {
  return {
    rating: row.rating,
    reasons: row.reasons ?? [],
    comment: row.comment ?? null,
    updated_at: iso(row.updatedAt),
  }
}

/** 服务层领域错误 -> HTTP 状态码，保持原有 404/400/422 语义。 */
function feedbackHttpError(
  sessionService: SessionService,
  sessionId: string,
  messageId: number,
  error: unknown,
): HttpError {
  const message = error instanceof Error ? error.message : ''
  if (error instanceof RangeError) {
    // 服务先校验 rating；历史路由先校验消息，这里按消息状态还原优先级。
    const target = sessionService.messages(sessionId).find((row) => row.id === messageId)
    if (!target) return new HttpError(404, '消息不存在')
    if (target.role !== 'assistant') return new HttpError(400, '只能对助手回答提交反馈')
    return new HttpError(422, message)
  }
  if (message === '消息不存在') return new HttpError(404, message)
  if (message === '只能对助手回答提交反馈') return new HttpError(400, message)
  throw error
}

export function registerSessionExtrasRoutes(app: FastifyInstance, db: OpsDatabase): void {
  const sessionService = createSessionService(db)
  const extras = createSessionExtrasService(db)
  const runService = createRunService(db)

  const sessionOrThrow = (id: string) => {
    const session = sessionService.get(id)
    if (!session) throw new HttpError(404, '会话不存在')
    return session
  }

  app.get('/api/sessions/:sessionId/runs', async (request: any) => {
    const id = String(request.params.sessionId)
    sessionOrThrow(id)
    return runService.listForSession(id).map(runView)
  })

  app.get('/api/sessions/:sessionId/leases', async (request: any) => {
    const id = String(request.params.sessionId)
    sessionOrThrow(id)
    return extras.leases.list(id)
  })

  app.delete('/api/sessions/:sessionId/leases/:leaseId', async (request: any) => {
    const sessionId = String(request.params.sessionId)
    sessionOrThrow(sessionId)
    const lease = extras.leases.revoke(sessionId, String(request.params.leaseId))
    if (!lease) throw new HttpError(404, '授权租约不存在')
    return { id: lease.id, revoked: true }
  })

  app.get('/api/sessions/:sessionId/snapshot', async (request: any) => {
    const id = String(request.params.sessionId)
    sessionOrThrow(id)
    const snapshot = extras.snapshot(id)
    return {
      messages: messageViews(db, sessionService.messages(id), id),
      runs: snapshot.runs.map(runView),
      run_events: snapshot.run_events,
    }
  })

  app.post('/api/sessions/:sessionId/stop', async (request: any) => {
    const id = String(request.params.sessionId)
    sessionOrThrow(id)
    let stopped = 0
    for (const run of runService.listForSession(id)) {
      if (STOPPED_STATUSES.includes(run.status)) {
        runService.cancel(run.id)
        stopped += 1
      }
    }
    return { session_id: id, stopped }
  })

  app.get('/api/sessions/:sessionId/context', async (request: any) => {
    const id = String(request.params.sessionId)
    sessionOrThrow(id)
    const budget = getAppSettings(db).contextMaxTokens
    return {
      session_id: id,
      ...extras.inspect(id, budget),
      active_run: runService.listForSession(id).some(isActive),
    }
  })

  app.post('/api/sessions/:sessionId/context/compact', async (request: any) => {
    const id = String(request.params.sessionId)
    sessionOrThrow(id)
    if (runService.listForSession(id).some(isActive)) {
      throw new HttpError(409, '会话有运行中的任务，完成后再压缩上下文')
    }
    const transcript = extras.transcript(id)
    if (transcript.length === 0) throw new HttpError(400, '没有可压缩的消息')
    let summary = ''
    let method: 'llm' | 'deterministic' = 'llm'
    try {
      const providers = listModelProviders(db).filter((provider) => provider.enabled)
      const provider = providers.find((item) => item.isDefault) ?? providers[0]
      if (!provider) throw new Error('未配置模型服务')
      const client = createModelClient({
        baseUrl: provider.baseUrl,
        model: provider.model,
        protocol: provider.protocol,
        fetchImpl: createProviderFetch(provider.proxyMode),
        ...(process.env.OPS_AGENT_API_KEY ? { apiKey: process.env.OPS_AGENT_API_KEY } : {}),
      })
      const text = transcript
        .slice(-80)
        .map((item) => `${item.role}: ${item.content}`)
        .join('\n')
        .slice(0, 12000)
      const response = await client.chat({
        messages: [
          {
            role: 'system',
            content: '你是上下文压缩器。用不超过 200 字总结对话，保留关键结论、决策与未决问题。',
          },
          { role: 'user', content: text },
        ],
        maxOutputTokens: 400,
        temperature: 0.1,
      })
      summary = String(response.content ?? '').trim()
      if (!summary) throw new Error('模型未返回摘要')
    } catch {
      method = 'deterministic'
      summary = extras.compact(id).content ?? ''
    }
    const event = method === 'llm' ? extras.appendCompaction(id, summary) : extras.compact(id)
    const payload = event.payload as { covers_event_id?: number } | null
    return {
      session_id: id,
      compacted: true,
      method,
      summary,
      covers_event_id: payload?.covers_event_id ?? 0,
      message: event.content,
    }
  })

  app.get('/api/sessions/:sessionId/export', async (request: any, reply: any) => {
    const id = String(request.params.sessionId)
    const session = sessionOrThrow(id)
    const body = buildSessionMarkdown(db, session)
    const filename = sessionExportFilename(session.title)
    reply.header('content-type', 'text/markdown; charset=utf-8')
    reply.header(
      'content-disposition',
      `attachment; filename="session-${id.slice(0, 8)}.md"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    )
    return body
  })

  app.put('/api/sessions/:sessionId/messages/:messageId/feedback', async (request: any) => {
    const sessionId = String(request.params.sessionId)
    sessionOrThrow(sessionId)
    const messageId = Number(request.params.messageId)
    const body = bodyOf(request)
    const input: FeedbackInput = {
      rating: body.rating as string,
      reasons: body.reasons as unknown[] | null | undefined,
      comment: body.comment as string | null | undefined,
    }
    let row: MessageFeedbackRow
    try {
      row = extras.feedback.upsert(sessionId, messageId, input)
    } catch (error) {
      throw feedbackHttpError(sessionService, sessionId, messageId, error)
    }
    return feedbackView(row)
  })

  app.delete('/api/sessions/:sessionId/messages/:messageId/feedback', async (request: any) => {
    const sessionId = String(request.params.sessionId)
    sessionOrThrow(sessionId)
    const messageId = Number(request.params.messageId)
    extras.feedback.remove(sessionId, messageId)
    return { message_id: messageId, deleted: true }
  })

  app.get('/api/sessions/:sessionId/task-state', async (request: any) => {
    const id = String(request.params.sessionId)
    sessionOrThrow(id)
    return taskStateView(extras.taskState.get(id))
  })

  app.post('/api/sessions/:sessionId/task-state/rebuild', async (request: any) => {
    const id = String(request.params.sessionId)
    sessionOrThrow(id)
    const row = extras.taskState.rebuild(id)
    if (!row) throw new HttpError(404, '会话不存在')
    return taskStateView(row)
  })
}
