import { randomUUID } from 'node:crypto'
import {
  ACTIVE_STATUSES,
  appendRunEvent,
  clientToolCalls,
  getRun,
  listRuns,
  messages,
  runInjections,
  runs,
  sessionEvents,
  sessions,
  sqliteNow,
  updateRunStatus,
  type OpsDatabase,
  type RunRow,
} from '@ops-agent/core-db'
import { RpcError } from '@ops-agent/rpc'
import { and, asc, eq, or } from 'drizzle-orm'

/** RPC 批次 B：runs.interject/move/question.update/queued.delete 与 runs.client-tools.list/result.create，对齐 backend runs 路由。 */
type ToolRow = typeof clientToolCalls.$inferSelect
type Handler = (payload: any) => unknown
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const iso = (v: string | null | undefined): string | null =>
  !v
    ? null
    : /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(v)
      ? `${v.replace(' ', 'T')}+00:00`
      : v
const ms = (v: string | null): number => {
  const raw = (v ?? '').replace(' ', 'T')
  const p = Date.parse(raw.endsWith('Z') ? raw : `${raw}Z`)
  return Number.isFinite(p) ? p : Date.now()
}
const stamp = (t: number): string => new Date(t).toISOString().replace('T', ' ').replace('Z', '')
const runView = (r: RunRow): Record<string, unknown> => ({
  id: r.id,
  session_id: r.sessionId,
  status: r.status,
  question: r.question,
  answer: r.answer ?? null,
  error: r.error ?? null,
  question_message_id: r.questionMessageId,
  cancel_requested: Boolean(r.cancelRequested),
  agent_version_id: r.agentVersionId,
  parent_run_id: r.parentRunId,
  attachment_ids: r.attachmentIds ?? [],
  created_at: iso(r.createdAt),
  started_at: iso(r.startedAt),
  finished_at: iso(r.finishedAt),
})
const toolView = (r: ToolRow): Record<string, unknown> => ({
  id: r.id,
  run_id: r.runId,
  call_id: r.callId,
  tool_name: r.toolName,
  arguments: r.arguments,
  status: r.status,
  is_error: Boolean(r.isError),
  result_content: r.resultContent ?? null,
  created_at: iso(r.createdAt),
  updated_at: iso(r.updatedAt),
  consumed_at: iso(r.consumedAt),
})

export function createRpcBatchBServices(
  db: OpsDatabase,
): Record<string, Record<string, (payload: any) => unknown>> {
  const notFound = (): never => {
    throw new RpcError('not_found', '运行不存在')
  }
  const requireRun = (id: string): RunRow => (id ? getRun(db, id) : null) ?? notFound()
  const requireQueued = (p: any, message: string): RunRow => {
    const run = getRun(db, text(p?.run_id))
    return run?.status === 'queued'
      ? run
      : (() => {
          throw new RpcError('conflict', message)
        })()
  }
  const activeRunOf = (excludeId: string, sessionId: string): RunRow | null =>
    listRuns(db, sessionId).find(
      (r) => r.id !== excludeId && (ACTIVE_STATUSES as readonly string[]).includes(r.status),
    ) ?? null
  const findCall = (runId: string, callId: string): ToolRow | null =>
    (db
      .select()
      .from(clientToolCalls)
      .where(and(eq(clientToolCalls.runId, runId), eq(clientToolCalls.callId, callId)))
      .get() as ToolRow | undefined) ?? null
  const queuedRuns = (sessionId: string): RunRow[] =>
    db
      .select()
      .from(runs)
      .where(and(eq(runs.sessionId, sessionId), eq(runs.status, 'queued')))
      .orderBy(asc(runs.createdAt), asc(runs.id))
      .all() as RunRow[]

  const interject: Handler = (p) => {
    const queued = requireRun(text(p?.run_id))
    if (queued.status === 'interjected')
      return {
        run: runView(queued),
        active_run: runView(activeRunOf(queued.id, queued.sessionId) ?? queued),
      }
    if (queued.status !== 'queued')
      throw new RpcError(
        'conflict',
        queued.status === 'running'
          ? '这条等待消息已经开始执行，无需插话'
          : '这条消息已经结束，无法插话',
      )
    const active = activeRunOf(queued.id, queued.sessionId)
    if (!active) throw new RpcError('conflict', '当前没有运行中的任务，消息将继续排队执行')
    db.transaction((tx) => {
      tx.insert(runInjections)
        .values({
          id: randomUUID(),
          runId: active.id,
          sessionId: active.sessionId,
          sourceRunId: queued.id,
          content: queued.question,
          status: 'pending',
        })
        .run()
      tx.update(runs)
        .set({ status: 'interjected', finishedAt: sqliteNow() })
        .where(eq(runs.id, queued.id))
        .run()
    })
    appendRunEvent(db, queued.id, 'status', { status: 'interjected' })
    appendRunEvent(db, queued.id, 'interjected', { into_run_id: active.id })
    appendRunEvent(db, active.id, 'injection_queued', {
      source_run_id: queued.id,
      preview: queued.question.slice(0, 200),
    })
    return { run: runView({ ...queued, status: 'interjected' }), active_run: runView(active) }
  }
  const move: Handler = (p) => {
    const direction = text(p?.direction)
    if (direction !== 'up' && direction !== 'down')
      throw new RpcError('invalid_argument', 'direction 必须是 up 或 down')
    const run = requireQueued(p, '只有等待中的消息可以调整顺序')
    const queued = queuedRuns(run.sessionId),
      index = queued.findIndex((r) => r.id === run.id),
      target = direction === 'up' ? index - 1 : index + 1
    if (index < 0 || target < 0 || target >= queued.length) return queued.map(runView)
    const at = queued[index]!
    queued[index] = queued[target]!
    queued[target] = at
    const base = Math.min(...queued.map((r) => ms(r.createdAt)))
    db.transaction((tx) =>
      queued.forEach((r, i) => {
        tx.update(runs)
          .set({ createdAt: stamp(base + i) })
          .where(eq(runs.id, r.id))
          .run()
      }),
    )
    appendRunEvent(db, run.id, 'queue_moved', { direction })
    return queued.map(runView)
  }
  const update: Handler = (p) => {
    const run = requireQueued(p, '只有等待中的消息可以编辑'),
      content = text(p?.content)
    if (!content) throw new RpcError('invalid_argument', '消息内容不能为空')
    db.transaction((tx) => {
      tx.update(runs).set({ question: content }).where(eq(runs.id, run.id)).run()
      if (run.questionMessageId)
        tx.update(messages).set({ content }).where(eq(messages.id, run.questionMessageId)).run()
      tx.update(sessionEvents)
        .set({ content })
        .where(
          and(
            eq(sessionEvents.runId, run.id),
            eq(sessionEvents.kind, 'message'),
            eq(sessionEvents.role, 'user'),
          ),
        )
        .run()
    })
    appendRunEvent(db, run.id, 'question_edited', { content: content.slice(0, 500) })
    return runView({ ...run, question: content })
  }
  const removeQueued: Handler = (p) => {
    const run = requireQueued(p, '只有等待中的消息可以删除')
    db.transaction((tx) => {
      tx.delete(sessionEvents).where(eq(sessionEvents.runId, run.id)).run()
      tx.delete(runInjections)
        .where(or(eq(runInjections.runId, run.id), eq(runInjections.sourceRunId, run.id)))
        .run()
      if (run.questionMessageId)
        tx.delete(messages).where(eq(messages.id, run.questionMessageId)).run()
      tx.delete(runs).where(eq(runs.id, run.id)).run()
      const remaining = tx
        .select()
        .from(runs)
        .where(eq(runs.sessionId, run.sessionId))
        .all() as RunRow[]
      const latest = remaining.sort((a, b) => ms(b.createdAt) - ms(a.createdAt))[0]
      tx.update(sessions)
        .set({
          lastRunStatus: latest?.status ?? null,
          lastRunAt: latest ? (latest.finishedAt ?? latest.createdAt) : null,
        })
        .where(eq(sessions.id, run.sessionId))
        .run()
    })
    return { id: run.id, deleted: true }
  }
  const listTools: Handler = (p) => {
    const run = requireRun(text(p?.run_id))
    return (
      db
        .select()
        .from(clientToolCalls)
        .where(eq(clientToolCalls.runId, run.id))
        .orderBy(asc(clientToolCalls.createdAt), asc(clientToolCalls.id))
        .all() as ToolRow[]
    ).map(toolView)
  }
  const createResult: Handler = (p) => {
    const run = requireRun(text(p?.run_id))
    const callId = text(p?.call_id)
    if (!callId) throw new RpcError('invalid_argument', 'call_id 不能为空')
    const content = typeof p?.content === 'string' ? p.content : '',
      isError = Boolean(p?.is_error),
      existing = findCall(run.id, callId)
    if (run.status !== 'waiting_client_tool') {
      // SSE 重连/回放会重复上报：已处理过的调用直接回放原结果
      if (existing && (existing.status === 'completed' || existing.status === 'consumed'))
        return toolView(existing)
      throw new RpcError('conflict', '运行当前不在等待客户端工具结果')
    }
    if (!existing || existing.status !== 'pending')
      throw new RpcError('conflict', '客户端工具调用不存在或已处理')
    db.update(clientToolCalls)
      .set({ status: 'completed', resultContent: content, isError, updatedAt: sqliteNow() })
      .where(eq(clientToolCalls.id, existing.id))
      .run()
    appendRunEvent(db, run.id, 'client_tool_result', { call_id: callId, ok: !isError, content })
    updateRunStatus(db, run.id, 'queued')
    return toolView(findCall(run.id, callId) ?? existing)
  }
  return {
    runs: { interject, move },
    'runs.question': { update },
    'runs.queued': { delete: removeQueued },
    'runs.client-tools': { list: listTools },
    'runs.client-tools.result': { create: createResult },
  }
}
