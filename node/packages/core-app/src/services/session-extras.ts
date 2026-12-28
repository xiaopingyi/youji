/**
 * 会话附加能力（RPC Goal R1）：租约、快照、上下文、压缩、任务状态与消息反馈。
 *
 * 只做纯数据/投影逻辑，不含 HTTP 语义：
 * - snapshot 用事件投影出的消息，直接复用 listRuns / listRunEvents；
 * - context 走 core-context 的 projectContext（默认预算 12000）；
 * - compact 生成确定性摘要并写入 compaction 检查点；
 * - taskState 缺省结构对齐 HTTP 视图，rebuild 从消息投影重建后 upsert；
 * - feedback 仅允许助手消息，up 丢弃 reasons/comment，down 截断到 8 条原因。
 */
import {
  DEFAULT_GOAL_MAX_ROUNDS,
  appendCompaction,
  getModelProvider,
  getProviderModel,
  getSession,
  latestContextUsageEvent,
  listLeases,
  listMessages,
  listRunEvents,
  listRuns,
  listSessionEvents,
  messageFeedback,
  messages,
  projectMessages as projectStoredMessages,
  revokeLease,
  sqliteNow,
  taskStates,
  type CapabilityLeaseRow,
  type OpsDatabase,
  type ProjectedMessage,
  type RunRow,
  type SessionEventRow,
} from '@ops-agent/core-db'
import {
  estimateTokens,
  projectContext,
  projectMessages as projectEventMessages,
  projectRunHistory,
  summarizeMessages,
  type ProjectedContext,
  type ProjectedMessage as ContextProjectedMessage,
  type RunHistoryEvent,
  type SessionEventLike,
} from '@ops-agent/core-context'
import { and, eq } from 'drizzle-orm'

export type TaskStateRow = typeof taskStates.$inferSelect
export type MessageFeedbackRow = typeof messageFeedback.$inferSelect

export interface TaskStateDefault {
  sessionId: string
  version: number
  status: string
  goal: null
  constraints: unknown[]
  decisions: unknown[]
  plan: unknown[]
  planApproved: boolean
  goalStatus: string
  goalRounds: number
  goalMaxRounds: number
  openQuestions: unknown[]
  artifacts: unknown[]
  summary: null
  summaryCoversEventId: number
  lastEventId: number
  lastRunId: null
  parentSessionId: null
  forkedFromEventId: null
  updatedAt: string | null
}

export interface SessionSnapshot {
  messages: ProjectedMessage[]
  runs: RunRow[]
  run_events: Record<string, RunHistoryEvent[]>
}

export interface FeedbackInput {
  rating: string
  reasons?: unknown[] | null
  comment?: string | null
}

export interface SessionExtrasService {
  leases: {
    list(sessionId: string): CapabilityLeaseRow[]
    revoke(sessionId: string, leaseId: string, revokedBy?: string | null): CapabilityLeaseRow | null
  }
  snapshot(sessionId: string): SessionSnapshot
  context(sessionId: string, budgetTokens?: number): ProjectedContext
  inspect(sessionId: string, budgetTokens?: number): Record<string, unknown>
  compact(sessionId: string): SessionEventRow
  transcript(sessionId: string): Array<{ role: string; content: string }>
  appendCompaction(sessionId: string, summary: string): SessionEventRow
  taskState: {
    get(sessionId: string): TaskStateRow | TaskStateDefault
    rebuild(sessionId: string): TaskStateRow | null
  }
  feedback: {
    upsert(sessionId: string, messageId: number, input: FeedbackInput): MessageFeedbackRow
    remove(sessionId: string, messageId: number): boolean
  }
}

export const DEFAULT_CONTEXT_BUDGET_TOKENS = 12000
export const COMPACTION_SUMMARY_CHARS = 200

function previewText(value: string, limit = 320): string {
  const compact = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  return compact.length > limit ? `${compact.slice(0, limit)}…` : compact
}

function contextLabel(kind: string, role: string): string {
  if (kind === 'message') return role === 'user' ? '用户消息' : '助手消息'
  if (kind === 'tool_call') return '工具调用'
  if (kind === 'tool_result') return '工具结果'
  return kind || '事件'
}

function compactNumber(value: unknown): number {
  const parsed = Number(value ?? 0)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function positiveNumber(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

interface SessionModelLimits {
  model: string | null
  window: number
  budget: number
}

/** 与 worker 的 contextLimitsForRun 同口径：条目预算 → 全局默认 → provider 预算 → 模型窗口。 */
function resolveSessionModelLimits(
  db: OpsDatabase,
  sessionId: string,
  fallbackBudget: number,
): SessionModelLimits {
  const session = getSession(db, sessionId)
  const entry = session?.modelEntryId ? getProviderModel(db, session.modelEntryId) : null
  const provider = entry
    ? (getModelProvider(db, entry.providerId) ??
      getModelProvider(db, session?.modelProviderId ?? ''))
    : session?.modelProviderId
      ? getModelProvider(db, session.modelProviderId)
      : null
  const window = positiveNumber(entry?.contextWindow) || positiveNumber(provider?.contextWindow)
  const requested =
    positiveNumber(entry?.contextBudgetTokens) ||
    positiveNumber(fallbackBudget) ||
    positiveNumber(provider?.contextBudgetTokens) ||
    window ||
    DEFAULT_CONTEXT_BUDGET_TOKENS
  const budget = Math.max(1000, window > 0 ? Math.min(requested, window) : requested)
  return {
    model: entry?.modelId || provider?.model || null,
    window: window > 0 ? window : budget,
    budget,
  }
}

interface LatestContextUsage {
  promptTokens: number
  budgetTokens: number
  windowTokens: number
  model: string | null
}

/** 最近一次运行的真实上下文用量；压缩后旧用量失效，回退到估算。 */
function latestContextUsage(
  db: OpsDatabase,
  sessionId: string,
  compaction: SessionEventRow | null,
): LatestContextUsage | null {
  const event = latestContextUsageEvent(db, sessionId)
  if (!event) return null
  if (compaction && compaction.createdAt >= event.createdAt) return null
  const payload = (event.payload ?? {}) as Record<string, unknown>
  const promptTokens = positiveNumber(payload.prompt_tokens)
  const windowTokens = positiveNumber(payload.window_tokens)
  const budgetTokens = positiveNumber(payload.budget_tokens) || windowTokens
  if (promptTokens <= 0 || budgetTokens <= 0) return null
  const rawModel = typeof payload.model === 'string' ? payload.model.trim() : ''
  return {
    promptTokens,
    budgetTokens,
    windowTokens: windowTokens || budgetTokens,
    model: rawModel && rawModel !== 'unknown' ? rawModel : null,
  }
}

/** 仓储行 -> core-context 的事件形状（snake_case）。 */
function toContextEvent(row: SessionEventRow): SessionEventLike {
  return {
    id: row.id,
    session_id: row.sessionId,
    run_id: row.runId,
    kind: row.kind,
    role: row.role,
    content: row.content,
    call_id: row.callId,
    tool_name: row.toolName,
    payload: (row.payload ?? {}) as Record<string, unknown>,
    created_at: row.createdAt,
  }
}

function toContextEvents(db: OpsDatabase, sessionId: string): SessionEventLike[] {
  return listSessionEvents(db, sessionId).map(toContextEvent)
}

/**
 * 会话消息投影：优先消息事件，事件缺失时回退到 messages 表，
 * 与 HTTP 读路径「事件优先、表兜底」的历史行为保持一致。
 */
function projectedTranscript(db: OpsDatabase, sessionId: string): ContextProjectedMessage[] {
  const projected = projectEventMessages(toContextEvents(db, sessionId))
  if (projected.length > 0) {
    return projected
  }
  return listMessages(db, sessionId).map((row) => ({
    id: row.id,
    role: row.role,
    content: row.content,
    attachment_ids: row.attachmentIds ?? [],
    run_id: null,
    created_at: row.createdAt,
  }))
}

function defaultTaskState(db: OpsDatabase, sessionId: string): TaskStateDefault {
  const session = getSession(db, sessionId)
  return {
    sessionId,
    version: 0,
    status: 'idle',
    goal: null,
    constraints: [],
    decisions: [],
    plan: [],
    planApproved: false,
    goalStatus: 'idle',
    goalRounds: 0,
    goalMaxRounds: session?.goalMaxRounds ?? DEFAULT_GOAL_MAX_ROUNDS,
    openQuestions: [],
    artifacts: [],
    summary: null,
    summaryCoversEventId: 0,
    lastEventId: 0,
    lastRunId: null,
    parentSessionId: null,
    forkedFromEventId: null,
    updatedAt: null,
  }
}

function getFeedbackRow(
  db: OpsDatabase,
  sessionId: string,
  messageId: number,
): MessageFeedbackRow | null {
  const row = db
    .select()
    .from(messageFeedback)
    .where(and(eq(messageFeedback.sessionId, sessionId), eq(messageFeedback.messageId, messageId)))
    .get()
  return row ?? null
}

export function createSessionExtrasService(db: OpsDatabase): SessionExtrasService {
  return {
    leases: {
      list(sessionId) {
        return listLeases(db, sessionId)
      },
      revoke(sessionId, leaseId, revokedBy = null) {
        return revokeLease(db, sessionId, leaseId, { revokedBy })
      },
    },

    snapshot(sessionId) {
      const sessionRuns = listRuns(db, sessionId)
      const runEvents: Record<string, RunHistoryEvent[]> = {}
      for (const run of sessionRuns) {
        runEvents[run.id] = projectRunHistory(listRunEvents(db, run.id))
      }
      return {
        messages: projectStoredMessages(db, sessionId),
        runs: sessionRuns,
        run_events: runEvents,
      }
    },

    context(sessionId, budgetTokens = DEFAULT_CONTEXT_BUDGET_TOKENS) {
      return projectContext(toContextEvents(db, sessionId), budgetTokens)
    },

    inspect(sessionId, budgetTokens = DEFAULT_CONTEXT_BUDGET_TOKENS) {
      const events = listSessionEvents(db, sessionId)
      const compaction = events.filter((event) => event.kind === 'compaction').at(-1) ?? null
      const covered = compactNumber(
        (compaction?.payload as Record<string, unknown> | null)?.covers_event_id,
      )
      const rawEvents = events.filter((event) => event.kind !== 'compaction')
      const live = rawEvents.filter((event) => event.id > covered)
      const summary = compaction?.content ?? ''
      const summaryTokens = estimateTokens(summary)
      const rawTokens = rawEvents.reduce((sum, event) => sum + estimateTokens(event.content), 0)
      const limits = resolveSessionModelLimits(db, sessionId, budgetTokens)
      const budget = Math.max(1000, limits.budget)
      const projected = projectContext(live.map(toContextEvent), budget)
      const segments: Array<Record<string, unknown>> = []
      if (summary) {
        segments.push({
          id: compaction?.id ?? 0,
          kind: 'compaction',
          role: 'system',
          tool_name: null,
          label: '上下文摘要',
          tokens: summaryTokens,
          preview: previewText(summary, 600),
          ref: null,
        })
      }
      for (const event of live) {
        segments.push({
          id: event.id,
          kind: event.kind,
          role: event.role,
          tool_name: event.toolName,
          label: contextLabel(event.kind, event.role),
          tokens: estimateTokens(event.content),
          preview: previewText(event.content),
          ref: (event.payload as Record<string, unknown> | null)?.ref ?? null,
        })
      }
      const hidden = Math.max(0, segments.length - 120)
      const shown = hidden > 0 ? segments.slice(-120) : segments
      const retainedLive = Math.max(0, shown.length - (summary ? 1 : 0))
      const projectedTokens = summaryTokens + projected.estimatedTokens
      const usage = latestContextUsage(db, sessionId, compaction)
      const usedTokens = usage ? usage.promptTokens : projectedTokens
      const effectiveBudget = usage ? usage.budgetTokens : budget
      const modelWindow = usage ? usage.windowTokens : limits.window
      const percent =
        effectiveBudget > 0 ? Number(((usedTokens / effectiveBudget) * 100).toFixed(6)) : 0
      return {
        event_count: rawEvents.length,
        live_event_count: live.length,
        dropped_event_count: Math.max(0, live.length - retainedLive),
        dropped_turns: 0,
        folded_results: 0,
        truncated_results: 0,
        model: usage?.model || limits.model,
        raw_tokens: rawTokens,
        projected_tokens: projectedTokens,
        used_tokens: usedTokens,
        usage_source: usage ? 'run' : 'estimate',
        summary_tokens: summaryTokens,
        budget_tokens: effectiveBudget,
        model_window: modelWindow,
        percent,
        has_compaction: Boolean(compaction),
        last_compaction: compaction
          ? {
              event_id: compaction.id,
              covers_through_event_id: covered,
              method: (compaction.payload as Record<string, unknown> | null)?.method ?? null,
              event_count:
                (compaction.payload as Record<string, unknown> | null)?.event_count ?? null,
              summary: previewText(summary, 1200),
              created_at: compaction.createdAt,
            }
          : null,
        dropped_messages: projected.droppedMessages,
        estimated_tokens: projected.estimatedTokens,
        segments: shown,
        hidden_segments: hidden,
      }
    },

    transcript(sessionId) {
      return projectedTranscript(db, sessionId).map((item) => ({
        role: item.role,
        content: item.content,
      }))
    },

    appendCompaction(sessionId, summary) {
      const events = toContextEvents(db, sessionId)
      return appendCompaction(db, sessionId, {
        summary,
        coversEventId: events.at(-1)?.id ?? 0,
      })
    },

    compact(sessionId) {
      const events = toContextEvents(db, sessionId)
      const projected = projectedTranscript(db, sessionId)
      if (projected.length === 0) {
        throw new Error('没有可压缩的消息')
      }
      const summary = summarizeMessages(projected, COMPACTION_SUMMARY_CHARS)
      const coversEventId = events.at(-1)?.id ?? 0
      return appendCompaction(db, sessionId, { summary, coversEventId })
    },

    taskState: {
      get(sessionId) {
        const row = db.select().from(taskStates).where(eq(taskStates.sessionId, sessionId)).get()
        return row ?? defaultTaskState(db, sessionId)
      },

      rebuild(sessionId) {
        const session = getSession(db, sessionId)
        if (session === null) {
          return null
        }
        const lastMessage = projectedTranscript(db, sessionId).at(-1)
        const lastEventId = listSessionEvents(db, sessionId).at(-1)?.id ?? 0
        const lastRunId = listRuns(db, sessionId)[0]?.id ?? null
        const row: typeof taskStates.$inferInsert = {
          sessionId,
          version: 1,
          status: 'idle',
          goal: null,
          constraints: [],
          decisions: [],
          plan: [],
          planApproved: false,
          goalStatus: 'idle',
          goalRounds: 0,
          goalMaxRounds: session.goalMaxRounds,
          openQuestions: [],
          artifacts: [],
          summary: lastMessage?.content ?? null,
          summaryCoversEventId: lastEventId,
          lastEventId,
          lastRunId,
          parentSessionId: null,
          forkedFromEventId: null,
        }
        const existing = db
          .select({ sessionId: taskStates.sessionId })
          .from(taskStates)
          .where(eq(taskStates.sessionId, sessionId))
          .get()
        if (existing === undefined) {
          db.insert(taskStates).values(row).run()
        } else {
          db.update(taskStates)
            .set({ ...row, updatedAt: sqliteNow() })
            .where(eq(taskStates.sessionId, sessionId))
            .run()
        }
        return db.select().from(taskStates).where(eq(taskStates.sessionId, sessionId)).get() ?? null
      },
    },

    feedback: {
      upsert(sessionId, messageId, input) {
        const rating = String(input.rating ?? '')
        if (rating !== 'up' && rating !== 'down') {
          throw new RangeError('rating 必须是 up 或 down')
        }
        const message = db
          .select()
          .from(messages)
          .where(and(eq(messages.id, messageId), eq(messages.sessionId, sessionId)))
          .get()
        if (message === undefined) {
          throw new Error('消息不存在')
        }
        if (message.role !== 'assistant') {
          throw new Error('只能对助手回答提交反馈')
        }
        const reasons =
          rating === 'down' && Array.isArray(input.reasons)
            ? input.reasons.map(String).slice(0, 8)
            : []
        const comment = rating === 'up' ? null : String(input.comment ?? '').trim() || null

        const existing = getFeedbackRow(db, sessionId, messageId)
        if (existing === null) {
          db.insert(messageFeedback)
            .values({ sessionId, messageId, rating, reasons, comment })
            .run()
        } else {
          db.update(messageFeedback)
            .set({ rating, reasons, comment, updatedAt: sqliteNow() })
            .where(eq(messageFeedback.id, existing.id))
            .run()
        }
        const row = getFeedbackRow(db, sessionId, messageId)
        if (row === null) {
          throw new Error('反馈写入后无法读取')
        }
        return row
      },

      remove(sessionId, messageId) {
        const result = db
          .delete(messageFeedback)
          .where(
            and(eq(messageFeedback.sessionId, sessionId), eq(messageFeedback.messageId, messageId)),
          )
          .run()
        return Number(result.changes ?? 0) > 0
      },
    },
  }
}
