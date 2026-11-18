/**
 * 会话事件仓储：append-only 的上下文事实，以及基于事件的读取投影。
 *
 * 对齐 backend/src/ops_agent/repositories/sessions.py 的 session event 部分：
 * - append：带 call_id 时按 (session, run, kind, call_id) 幂等，重复追加返回已存在的行
 *   （对应 Python `_append_session_event` 的 existing 分支；DB 侧还有
 *   uq_session_events_run_kind_call 唯一索引兜底）；
 * - list：id 升序；给了 limit 时取最新的 N 条再反转为升序（与 Python 一致）；
 * - compaction：kind='compaction'、role='system'，payload 带 summary / covers_event_id；
 * - projectMessages：从 kind='message' 事件还原 user/assistant 消息列表（含 message_id）。
 *
 * 返回 Drizzle 行原样（camelCase 属性）；HTTP 视图的 snake_case 映射由上层负责。
 */
import { and, asc, desc, eq, gt, isNull } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { runEvents, runs, sessionEvents, sessions } from '../schema'

export const COMPACTION_KIND = 'compaction'
export const MESSAGE_KIND = 'message'
export const PROJECTED_ROLES = ['user', 'assistant'] as const

export type SessionEventRow = typeof sessionEvents.$inferSelect
export type SessionEventPayload = Record<string, unknown>
export type ProjectedRole = (typeof PROJECTED_ROLES)[number]

export interface AppendSessionEventInput {
  sessionId: string
  kind: string
  /** 事件角色：message 用 user/assistant，compaction 用 system，工具事件自定。 */
  role?: string | null
  content?: string | null
  runId?: string | null
  callId?: string | null
  toolName?: string | null
  payload?: SessionEventPayload | null
}

export interface ListSessionEventsOptions {
  /** 只返回 id > afterId 的事件，默认 0（不过滤）。 */
  afterId?: number
  /** 只返回最新的 N 条，结果仍按 id 升序。 */
  limit?: number
}

export interface AppendCompactionInput {
  summary: string
  /** 本次摘要覆盖到的最后一条事件 id。 */
  coversEventId: number
  /** 可选：本次压缩丢弃的 run id 列表，写入 payload.dropped_run_ids。 */
  droppedRuns?: string[] | null
  runId?: string | null
  /** 摘要来源：llm / deterministic。 */
  method?: string | null
  /** 本次覆盖的事件数量与压缩前的提示词 token 估算。 */
  eventCount?: number | null
  tokensBefore?: number | null
}

export interface ProjectedMessage {
  eventId: number
  runId: string | null
  role: ProjectedRole
  content: string
  messageId: number | null
}

function getEventById(db: OpsDatabase, id: number): SessionEventRow {
  const row = db.select().from(sessionEvents).where(eq(sessionEvents.id, id)).get()
  if (row === undefined) {
    throw new Error('session event insert did not produce a row')
  }
  return row
}
/**
 * 追加一条会话事件并返回落库后的行。
 *
 * callId 非空时按 (sessionId, runId, kind, callId) 幂等：LangGraph 恢复会重放节点，
 * 重复调用返回首次写入的行，避免重复事实。
 */
export function appendSessionEvent(
  db: OpsDatabase,
  input: AppendSessionEventInput,
): SessionEventRow {
  const runId = input.runId ?? null
  const callId = input.callId ?? null

  return db.transaction((tx) => {
    if (callId !== null) {
      const existing = tx
        .select()
        .from(sessionEvents)
        .where(
          and(
            eq(sessionEvents.sessionId, input.sessionId),
            runId === null ? isNull(sessionEvents.runId) : eq(sessionEvents.runId, runId),
            eq(sessionEvents.kind, input.kind),
            eq(sessionEvents.callId, callId),
          ),
        )
        .get()
      if (existing !== undefined) {
        return existing
      }
    }

    const inserted = tx
      .insert(sessionEvents)
      .values({
        sessionId: input.sessionId,
        runId,
        kind: input.kind,
        role: input.role ?? '',
        content: input.content ?? '',
        callId,
        toolName: input.toolName ?? null,
        payload: input.payload ?? {},
      })
      .run()
    return getEventById(db, Number(inserted.lastInsertRowid))
  })
}

export function getSessionEvent(db: OpsDatabase, id: number): SessionEventRow | null {
  return (
    (db.select().from(sessionEvents).where(eq(sessionEvents.id, id)).get() as
      SessionEventRow | undefined) ?? null
  )
}

/** 按 id 升序列出会话事件；limit 取最新 N 条但返回顺序仍是升序。 */
export function listSessionEvents(
  db: OpsDatabase,
  sessionId: string,
  options: ListSessionEventsOptions = {},
): SessionEventRow[] {
  const afterId = options.afterId ?? 0
  const where = and(eq(sessionEvents.sessionId, sessionId), gt(sessionEvents.id, afterId))
  const limit = options.limit

  if (limit === undefined) {
    return db.select().from(sessionEvents).where(where).orderBy(asc(sessionEvents.id)).all()
  }
  if (limit <= 0) {
    return []
  }
  const rows = db
    .select()
    .from(sessionEvents)
    .where(where)
    .orderBy(desc(sessionEvents.id))
    .limit(limit)
    .all()
  return rows.reverse()
}

function searchTerms(query: string): string[] {
  const lowered = query.toLowerCase().trim()
  const parts = lowered.split(/[\s,，;；:：]+/).filter(Boolean)
  const terms = [...parts]
  for (const match of lowered.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    // 整段中文用于短语命中，二元组避免依赖分词。
    terms.push(match)
    for (let index = 0; index < match.length - 1; index += 1) {
      terms.push(match.slice(index, index + 2))
    }
  }
  const unique: string[] = []
  for (const term of terms) {
    if (term.length >= 2 && !unique.includes(term)) unique.push(term)
  }
  return unique.slice(0, 16)
}

function snippetFor(content: string, terms: string[], limit = 400): string {
  const compact = content.split(/\s+/).filter(Boolean).join(' ')
  if (!compact) return ''
  const lowered = compact.toLowerCase()
  const matches = terms
    .filter((term) => lowered.includes(term))
    .map((term) => [lowered.split(term).length - 1, term.length, lowered.indexOf(term)] as const)
  if (matches.length === 0) return compact.slice(0, limit)
  const best = [...matches].sort((left, right) => right[1] - left[1] || right[0] - left[0])[0]
  const position = best?.[2] ?? 0
  let start = Math.max(0, position - Math.floor(limit / 3))
  const end = Math.min(compact.length, start + limit)
  start = Math.max(0, end - limit)
  return `${start > 0 ? '…' : ''}${compact.slice(start, end)}${end < compact.length ? '…' : ''}`
}

const SEARCH_RESULT_TOOLS = new Set(['search_session_history', 'read_context_ref'])

function isSearchToolEvent(row: SessionEventRow): boolean {
  if (row.toolName && SEARCH_RESULT_TOOLS.has(row.toolName)) return true
  if (row.kind !== 'tool_call') return false
  const calls = ((row.payload as SessionEventPayload | null)?.tool_calls ?? []) as Array<{
    function?: { name?: string }
  }>
  const names = new Set(
    calls
      .filter((call) => call && typeof call === 'object')
      .map((call) => call.function?.name ?? ''),
  )
  return names.size > 0 && [...names].every((name) => SEARCH_RESULT_TOOLS.has(name))
}

export interface SessionEventSearchHit {
  eventId: number
  runId: string | null
  kind: string
  role: string | null
  toolName: string | null
  ref: string | null
  score: number
  snippet: string
}

/** 关键词检索本会话历史（对齐 Python `search_session_events`）。 */
export function searchSessionEvents(
  db: OpsDatabase,
  sessionId: string,
  query: string,
  options: { limit?: number; excludeRunId?: string | null } = {},
): SessionEventSearchHit[] {
  const terms = searchTerms(query)
  if (terms.length === 0) return []
  const rows = listSessionEvents(db, sessionId, { limit: 3000 })
  const scored: Array<{ score: number; row: SessionEventRow }> = []
  for (const row of rows) {
    if (row.kind === 'compaction') continue
    if (isSearchToolEvent(row)) continue
    if (options.excludeRunId && row.runId === options.excludeRunId) continue
    const content = row.content ?? ''
    if (!content.trim()) continue
    const lowered = content.toLowerCase()
    const counts = terms.map((term) => lowered.split(term).length - 1)
    const matched = counts.filter((count) => count > 0).length
    if (matched === 0) continue
    const weighted = counts.reduce((sum, count) => sum + Math.min(count, 8), 0)
    const score = Number((((weighted + matched * 2) * 1000) / (1000 + content.length)).toFixed(4))
    scored.push({ score, row })
  }
  scored.sort((left, right) => right.score - left.score || right.row.id - left.row.id)
  return scored.slice(0, Math.max(1, Math.min(options.limit ?? 5, 10))).map(({ score, row }) => ({
    eventId: row.id,
    runId: row.runId,
    kind: row.kind,
    role: row.role,
    toolName: row.toolName,
    ref: ((row.payload as SessionEventPayload | null)?.ref as string | undefined) ?? null,
    score,
    snippet: snippetFor(row.content ?? '', terms, 400),
  }))
}

/** 按 run 列出事件（id 升序），可选 afterId 增量拉取。 */
export function listSessionEventsByRun(
  db: OpsDatabase,
  runId: string,
  afterId = 0,
): SessionEventRow[] {
  return db
    .select()
    .from(sessionEvents)
    .where(and(eq(sessionEvents.runId, runId), gt(sessionEvents.id, afterId)))
    .orderBy(asc(sessionEvents.id))
    .all()
}

/** 写一条压缩检查点：kind='compaction'，summary 同时进 content 与 payload。 */
export function appendCompaction(
  db: OpsDatabase,
  sessionId: string,
  input: AppendCompactionInput,
): SessionEventRow {
  const payload: SessionEventPayload = {
    summary: input.summary,
    covers_event_id: input.coversEventId,
  }
  if (input.droppedRuns !== undefined && input.droppedRuns !== null) {
    payload.dropped_run_ids = [...input.droppedRuns]
  }
  if (input.method) payload.method = input.method
  if (input.eventCount !== undefined && input.eventCount !== null) {
    payload.event_count = input.eventCount
  }
  if (input.tokensBefore !== undefined && input.tokensBefore !== null) {
    payload.tokens_before = input.tokensBefore
  }
  return appendSessionEvent(db, {
    sessionId,
    kind: COMPACTION_KIND,
    role: 'system',
    content: input.summary,
    runId: input.runId ?? null,
    payload,
  })
}

/** 最新一条压缩检查点（id 最大），没有则返回 null。 */
export function latestCompaction(db: OpsDatabase, sessionId: string): SessionEventRow | null {
  const row = db
    .select()
    .from(sessionEvents)
    .where(and(eq(sessionEvents.sessionId, sessionId), eq(sessionEvents.kind, COMPACTION_KIND)))
    .orderBy(desc(sessionEvents.id))
    .limit(1)
    .get()
  return row ?? null
}

/**
 * 从 kind='message' 事件投影 user/assistant 消息列表。
 *
 * - 只取 role 为 user/assistant 的消息事件（工具、压缩检查点不参与）；
 * - 按事件 id 升序；
 * - 同一 payload.message_id 只保留首次出现的事件（重放/回填产生的重复事实去重）。
 */
export function projectMessages(db: OpsDatabase, sessionId: string): ProjectedMessage[] {
  const rows = db
    .select()
    .from(sessionEvents)
    .where(and(eq(sessionEvents.sessionId, sessionId), eq(sessionEvents.kind, MESSAGE_KIND)))
    .orderBy(asc(sessionEvents.id))
    .all()

  const seen = new Set<number>()
  const projected: ProjectedMessage[] = []
  for (const row of rows) {
    if (!isProjectedRole(row.role)) continue
    const rawMessageId = (row.payload as SessionEventPayload | null)?.message_id
    const messageId =
      typeof rawMessageId === 'number' && Number.isFinite(rawMessageId) ? rawMessageId : null
    if (messageId !== null) {
      if (seen.has(messageId)) continue
      seen.add(messageId)
    }
    projected.push({
      eventId: row.id,
      runId: row.runId,
      role: row.role,
      content: row.content,
      messageId,
    })
  }
  return projected
}

function isProjectedRole(role: string): role is ProjectedRole {
  return (PROJECTED_ROLES as readonly string[]).includes(role)
}

export interface RecentCommand {
  command: string
  host: string | null
  at: string
}

/**
 * 同一主机最近的命令调用（由旧到新），供 AI 风险复核使用。
 * 只读 `tool_call` 运行事件；传入 workspaceId 时限定同一项目，避免跨项目泄露。
 */
export function recentCommandHistory(
  db: OpsDatabase,
  host: string | null,
  options: { limit?: number; workspaceId?: string | null } = {},
): RecentCommand[] {
  const limit = Math.max(1, Math.min(Math.trunc(options.limit ?? 6), 20))
  const condition = options.workspaceId
    ? and(eq(runEvents.kind, 'tool_call'), eq(sessions.workspaceId, options.workspaceId))
    : eq(runEvents.kind, 'tool_call')
  const rows = db
    .select({ payload: runEvents.payload, createdAt: runEvents.createdAt })
    .from(runEvents)
    .innerJoin(runs, eq(runEvents.runId, runs.id))
    .innerJoin(sessions, eq(runs.sessionId, sessions.id))
    .where(condition)
    .orderBy(desc(runEvents.id))
    .limit(800)
    .all()

  const items: RecentCommand[] = []
  for (const row of rows) {
    const payload = (row.payload ?? {}) as Record<string, unknown>
    const calls = Array.isArray(payload.tool_calls)
      ? (payload.tool_calls as Array<Record<string, unknown>>)
      : [{ name: payload.name, arguments: payload.arguments }]
    for (const call of calls) {
      const name = String(call.name ?? '')
      if (name !== 'run_command' && name !== 'run_shell') continue
      const raw = call.arguments
      let arguments_: Record<string, unknown> = {}
      if (typeof raw === 'string') {
        try {
          arguments_ = JSON.parse(raw) as Record<string, unknown>
        } catch {
          arguments_ = {}
        }
      } else if (raw && typeof raw === 'object') {
        arguments_ = raw as Record<string, unknown>
      }
      const command = String(arguments_.command ?? '').trim()
      if (!command) continue
      const commandHost = String(arguments_.host ?? '').trim() || null
      if (host && commandHost && commandHost !== host) continue
      items.push({ command, host: commandHost, at: String(row.createdAt ?? '') })
    }
  }
  return items.reverse().slice(-limit)
}
