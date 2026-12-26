import type { OpsDatabase } from '@ops-agent/core-db'
import type { FastifyInstance } from 'fastify'
import { getRun, listRunEvents, runEvents, runs } from '@ops-agent/core-db'
import { and, asc, eq, gt } from 'drizzle-orm'

import { projectRunHistory } from '@ops-agent/core-context'

import { SSE_KEEPALIVE, sseEventFrame } from '../sse'
import { HttpError, iso } from '../views'

/** 与 Python core.db.conversation.SNAPSHOT_NEUTRAL_KINDS 对齐。 */
export const SNAPSHOT_NEUTRAL_KINDS: ReadonlySet<string> = new Set([
  'context_usage',
  'status',
  'plan_updated',
  'approval_decided',
  'context_compacting',
  'context_compacted',
])

/** runs.status 的终态集合。 */
export const TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  'succeeded',
  'failed',
  'cancelled',
  'budget_exceeded',
])

/** Python 侧默认 5 秒轮询；Node 迁移按需求改为每秒轮询。 */
const EVENT_POLL_MS = 1000
/** 空闲轮询达到这个次数后发一次 keep-alive。 */
const HEARTBEAT_EVERY_POLLS = 15

type RunRow = typeof runs.$inferSelect
type RunEventRow = typeof runEvents.$inferSelect

export interface HistoryEvent {
  seq: number
  kind: string
  payload: Record<string, unknown>
}

/** 对齐 Python api_views._run_dict 的输出字段。 */
export function runView(row: RunRow): Record<string, unknown> {
  return {
    id: row.id,
    session_id: row.sessionId,
    status: row.status,
    question: row.question,
    question_message_id: row.questionMessageId,
    answer: row.answer ?? null,
    error: row.error ?? null,
    cancel_requested: Boolean(row.cancelRequested),
    agent_version_id: row.agentVersionId,
    parent_run_id: row.parentRunId,
    attachment_ids: row.attachmentIds ?? [],
    created_at: iso(row.createdAt),
    started_at: iso(row.startedAt),
    finished_at: iso(row.finishedAt),
  }
}

/**
 * 对齐 Python run_history_payload：
 * - 去掉 assistant_delta / tool_output_delta 这类瞬态片段；
 * - 连续 assistant_thinking 快照只保留最后一条（沿用首条的 seq）；
 * - 遇到非 SNAPSHOT_NEUTRAL_KINDS 事件重置思考段；
 * - 按 seq 升序返回。
 */
export function runHistoryPayload(events: RunEventRow[]): HistoryEvent[] {
  return projectRunHistory(events)
}

function readRun(db: OpsDatabase, runId: string): RunRow {
  const row = getRun(db, runId)
  if (!row) throw new HttpError(404, '运行不存在')
  return row
}

function listEvents(db: OpsDatabase, runId: string, afterSeq: number): RunEventRow[] {
  return listRunEvents(db, runId, afterSeq)
}

function toSeq(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(parsed) ? parsed : null
}

function resolveStart(request: any): number {
  let start = toSeq(request.query?.after) ?? 0
  const header = request.headers?.['last-event-id']
  const rawHeader = Array.isArray(header) ? header[0] : header
  const fromHeader = toSeq(rawHeader)
  if (fromHeader !== null) start = Math.max(start, fromHeader)
  return Math.max(0, start)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function registerRunRoutes(app: FastifyInstance, db: OpsDatabase): void {
  app.get('/api/runs/:runId', async (request: any) => {
    return runView(readRun(db, String(request.params.runId)))
  })

  app.get('/api/runs/:runId/events/history', async (request: any) => {
    const runId = String(request.params.runId)
    readRun(db, runId)
    const limit = Math.max(1, Math.min(Number(request.query?.limit ?? 2000) || 2000, 5000))
    return runHistoryPayload(listEvents(db, runId, 0).slice(-limit))
  })

  app.get('/api/runs/:runId/events', async (request: any, reply: any) => {
    const runId = String(request.params.runId)
    readRun(db, runId)
    const start = resolveStart(request)

    reply.hijack()
    const raw = reply.raw
    let clientClosed = false
    const onClose = () => {
      clientClosed = true
    }
    raw.on('close', onClose)
    raw.on('error', onClose)
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no',
      Connection: 'keep-alive',
    })

    try {
      let last = start
      let idlePolls = 0
      while (!clientClosed) {
        const events = listEvents(db, runId, last)
        for (const event of events) {
          last = event.seq
          raw.write(sseEventFrame(event.seq, event.kind, event.payload))
        }
        idlePolls = events.length > 0 ? 0 : idlePolls + 1
        const current = getRun(db, runId)
        if (!current || (TERMINAL_STATUSES.has(current.status) && events.length === 0)) break
        await delay(EVENT_POLL_MS)
        if (clientClosed) break
        if (idlePolls >= HEARTBEAT_EVERY_POLLS) {
          idlePolls = 0
          raw.write(SSE_KEEPALIVE)
        }
      }
    } finally {
      raw.off('close', onClose)
      raw.off('error', onClose)
      raw.end()
    }
  })
}
