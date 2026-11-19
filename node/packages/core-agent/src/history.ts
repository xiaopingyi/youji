import {
  getRun,
  latestCompaction,
  listMessages,
  listRunEvents,
  listRuns,
  listSessionEvents,
  type OpsDatabase,
  type RunRow,
} from '@ops-agent/core-db'

import type { ChatMessage } from './types'
import type { SourcedMessage } from './compaction'

function readMessageId(payload: Record<string, unknown> | null): number {
  const raw = payload?.['message_id']
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return 0
}

/**
 * 构建会话历史并记录每条消息对应的会话事件 id（供自动压缩写检查点）。
 * 最新的 compaction 检查点会注入摘要，并按其 `covers_event_id` 过滤旧消息。
 */
export interface BuildHistoryOptions {
  /** 显式带入的未完成运行（审批恢复时传当前 run）。 */
  traceRunIds?: string[]
  /** 恢复时排除已单独注入的审批调用，避免重复。 */
  excludeCallId?: string
}

const TRACE_MAX_CALLS = 60
const TRACE_MAX_CHARS = 24000
const TRACE_RESULT_MAX_CHARS = 8000

function clip(value: string, limit: number): string {
  const text = value.trim().replace(/\s+/g, ' ')
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

function redactTrace(value: string): string {
  return value
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, '[PRIVATE KEY REDACTED]')
    .replace(/((?:password|passwd|pwd|token|secret|api[_-]?key)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/(\/\/[^/\s:]+):[^@\s]+@/g, '$1:[REDACTED]@')
}

function callTarget(payload: Record<string, unknown>): string {
  const command = String(payload.command ?? '').trim()
  if (command) return clip(command, 200)
  const path = String(payload.path ?? payload.remote_path ?? '').trim()
  if (path) return clip(path, 160)
  const query = String(payload.query ?? '').trim()
  if (query) return clip(query, 120)
  return clip(JSON.stringify(payload.arguments ?? {}), 160)
}

function traceRuns(db: OpsDatabase, sessionId: string, options: BuildHistoryOptions): RunRow[] {
  if (options.traceRunIds?.length) {
    return options.traceRunIds
      .map((runId) => getRun(db, runId))
      .filter((row): row is RunRow => row !== null)
  }
  // 新的「继续」运行：带入最近未成功结束的运行，避免重复已经做过的检查。
  return listRuns(db, sessionId)
    .filter((row) => ['failed', 'cancelled', 'budget_exceeded'].includes(row.status))
    .slice(0, 2)
    .reverse()
}

function executionTrace(
  db: OpsDatabase,
  sessionId: string,
  options: BuildHistoryOptions,
): string {
  const runs = traceRuns(db, sessionId, options)
  if (runs.length === 0) return ''
  const lines: string[] = []
  let used = 0
  let calls = 0
  for (const run of runs) {
    lines.push(
      `### 运行 ${run.id.slice(0, 8)}（${run.status}）${run.error ? `：${clip(run.error, 160)}` : ''}`,
    )
    lines.push(`任务：${clip(run.question, 200)}`)
    const events = listRunEvents(db, run.id)
    for (const event of events) {
      if (event.kind !== 'agent_step') continue
      const narration = String(((event.payload ?? {}) as Record<string, unknown>).narration ?? '').trim()
      if (!narration) continue
      const line = `- 步骤说明：${clip(redactTrace(narration), 300)}`
      if (calls >= TRACE_MAX_CALLS || used + line.length > TRACE_MAX_CHARS) break
      lines.push(line)
      used += line.length
    }
    const visible = events
      .filter((event) => event.kind === 'assistant_delta')
      .map((event) => String(((event.payload ?? {}) as Record<string, unknown>).content ?? ''))
      .join('')
      .trim()
    if (visible) {
      lines.push(`上次已输出的结论：${clip(redactTrace(visible.slice(-1500)), 1500)}`)
    }
    const results = new Map<string, { ok: boolean; content: string }>()
    for (const event of events) {
      if (event.kind !== 'tool_result') continue
      const payload = (event.payload ?? {}) as Record<string, unknown>
      results.set(String(payload.id ?? ''), {
        ok: payload.ok !== false && payload.is_error !== true,
        content: String(payload.content ?? ''),
      })
    }
    for (const event of events) {
      if (event.kind !== 'tool_call') continue
      const payload = (event.payload ?? {}) as Record<string, unknown>
      const callId = String(payload.id ?? '')
      if (!callId || callId === options.excludeCallId) continue
      const name = String(payload.name ?? payload.tool ?? '').trim()
      if (!name || name === 'update_plan') continue
      const result = results.get(callId)
      const line = `- ${name} ${callTarget(payload)} => ${
        result
          ? `${result.ok ? '成功' : '失败'}：${clip(redactTrace(result.content), 220)}`
          : '未执行（等待审批或已中断）'
      }`
      if (calls >= TRACE_MAX_CALLS || used + line.length > TRACE_MAX_CHARS) break
      lines.push(line)
      used += line.length
      calls += 1
    }
    if (calls >= TRACE_MAX_CALLS || used >= TRACE_MAX_CHARS) break
  }
  return calls > 0 ? lines.join('\n') : ''
}

function executionTraceMessages(
  db: OpsDatabase,
  sessionId: string,
  options: BuildHistoryOptions,
): SourcedMessage[] {
  const items: SourcedMessage[] = []
  let used = 0
  let calls = 0
  for (const run of traceRuns(db, sessionId, options)) {
    const events = listRunEvents(db, run.id)
    const results = new Map<string, { ok: boolean; content: string }>()
    for (const event of events) {
      if (event.kind !== 'tool_result') continue
      const payload = (event.payload ?? {}) as Record<string, unknown>
      results.set(String(payload.id ?? payload.call_id ?? ''), {
        ok: payload.ok !== false && payload.is_error !== true,
        content: String(payload.content ?? ''),
      })
    }
    const callEvents = events.filter((event) => {
      if (event.kind !== 'tool_call') return false
      const payload = (event.payload ?? {}) as Record<string, unknown>
      const callId = String(payload.id ?? '')
      if (!callId || callId === options.excludeCallId) return false
      const name = String(payload.name ?? payload.tool ?? '').trim()
      return Boolean(name) && name !== 'update_plan'
    })
    // 审批恢复要保留最近查到的证据：从尾部往前收集，再按时间正序插回。
    for (const event of callEvents.slice(-TRACE_MAX_CALLS).reverse()) {
      const payload = (event.payload ?? {}) as Record<string, unknown>
      const callId = String(payload.id ?? '')
      const name = String(payload.name ?? payload.tool ?? '').trim()
      if (calls >= TRACE_MAX_CALLS) break
      const result = results.get(callId)
      const content = result
        ? `${result.ok ? '成功' : '失败'}：${redactTrace(result.content)}`
        : '未执行（审批过期或任务中断）'
      const clipped = clip(content, TRACE_RESULT_MAX_CHARS)
      if (used + clipped.length > TRACE_MAX_CHARS) break
      items.unshift(
        {
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: callId,
                name,
                arguments:
                  payload.arguments && typeof payload.arguments === 'object'
                    ? (payload.arguments as Record<string, unknown>)
                    : {},
              },
            ],
          },
          source: null,
        },
        {
          message: {
            role: 'tool',
            content: clipped,
            tool_call_id: callId,
            name,
          },
          source: null,
        },
      )
      used += clipped.length
      calls += 1
    }
    if (calls >= TRACE_MAX_CALLS || used >= TRACE_MAX_CHARS) break
  }
  return items
}

export function buildSessionHistory(
  db: OpsDatabase,
  sessionId: string,
  systemPrompt?: string,
  options: BuildHistoryOptions = {},
): SourcedMessage[] {
  const items: SourcedMessage[] = []
  if (systemPrompt) {
    items.push({ message: { role: 'system', content: systemPrompt }, source: null })
  }

  const compaction = latestCompaction(db, sessionId)
  const events = listSessionEvents(db, sessionId)
  const messageEventIds = new Map<number, number>()
  for (const event of events) {
    if (event.kind !== 'message') continue
    const messageId = readMessageId(event.payload as Record<string, unknown> | null)
    if (messageId > 0 && !messageEventIds.has(messageId)) {
      messageEventIds.set(messageId, event.id)
    }
  }

  let coveredMessageIds: Set<number> | null = null
  if (compaction?.content) {
    items.push({
      message: {
        role: 'system',
        content: `以下是之前对话的压缩摘要：\n${compaction.content}`,
      },
      source: null,
    })
    // 摘要已覆盖的旧消息不再注入；优先按 message_id 精确过滤，缺失时按时间兜底。
    const covered = Number(
      (compaction.payload as Record<string, unknown> | null)?.covers_event_id ?? 0,
    )
    const ids = new Set<number>()
    for (const event of listSessionEvents(db, sessionId, { afterId: covered })) {
      if (event.kind !== 'message') continue
      const messageId = readMessageId(event.payload as Record<string, unknown> | null)
      if (messageId > 0) ids.add(messageId)
    }
    if (ids.size > 0) coveredMessageIds = ids
  }

  for (const row of listMessages(db, sessionId)) {
    if (row.role !== 'user' && row.role !== 'assistant') continue
    if (compaction) {
      if (coveredMessageIds) {
        if (!coveredMessageIds.has(row.id)) continue
      } else if (compaction.createdAt && row.createdAt <= compaction.createdAt) {
        continue
      }
    }
    items.push({
      message: { role: row.role, content: row.content },
      source: messageEventIds.get(row.id) ?? null,
    })
  }
  const trace = executionTrace(db, sessionId, options)
  if (trace) {
    items.push({
      message: {
        role: 'system',
        content: [
          '以下是本会话中尚未完成或已中断的运行已经执行过的工具过程（含结果摘要）。',
          '继续任务时以这些结果为准，不要重复已经完成的检查；需要时只补查缺失信息。',
          trace,
        ].join('\n'),
      },
      source: null,
    })
  }
  // 把中断运行的已完成工具调用与结果作为真实 tool 消息注入，避免继续时重复执行。
  items.push(...executionTraceMessages(db, sessionId, options))
  return items
}
