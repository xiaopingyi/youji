import {
  appendCompaction,
  appendRunEvent,
  latestCompaction,
  type OpsDatabase,
} from '@ops-agent/core-db'

import type { AgentTool, ChatMessage, ModelClient } from './types'

/**
 * 自动上下文压缩（对齐 Python `context_engine.fit_existing_messages` +
 * `executor` 中的 context_compacting / compaction / context_compacted 流程）。
 *
 * 每次调用模型前按预算折叠旧工具结果、丢弃最早的轮次；一旦真的丢掉了
 * 已落库的历史消息，就生成摘要并写一条 compaction 检查点，后续运行按
 * `covers_event_id` 不再注入被覆盖的消息。
 */

const KEEP_RECENT_TURNS = 2
const FOLD_PREVIEW_CHARS = 1200
export const COMPACTION_MAX_CHARS = 2400
const COMPACTION_INPUT_CHARS = 24000
const COMPACTION_MAX_EVENTS = 120
const SUMMARY_PREFIX = '以下是之前对话的压缩摘要：'

export const COMPACTION_SYSTEM_PROMPT = `你是会话压缩器。把较早的对话压缩成可供后续轮次参考的摘要。
要求：
- 只保留已确认的事实、关键数字/路径/服务名、做出的决定、未解决的问题和下一步。
- 工具结果只保留结论，不要逐行复制日志；保留 ref 编号。
- 不要编造未出现的信息。
- 用中文输出 6-12 条要点，总长度不超过 1200 字。`

export interface SourcedMessage {
  message: ChatMessage
  /** 对应的会话事件 id；系统提示、循环内工具结果没有。 */
  source: number | null
}

export interface CompactionInput {
  db: OpsDatabase
  sessionId: string
  runId: string
  model: ModelClient
  items: SourcedMessage[]
  contextBudgetTokens: number
  maxOutputTokens?: number
  /** 工具 schema 占用的 token，需要从可用预算中预留。 */
  toolTokens?: number
  /** 领域专用的摘要提示词；缺省为通用版本。 */
  summaryPrompt?: string
}

export interface CompactionOutcome {
  items: SourcedMessage[]
  changed: boolean
  compacted: boolean
}

/** 粗略估算：4 字符约 1 token，工具调用参数按 JSON 计入。 */
export function estimateMessageTokens(message: ChatMessage): number {
  const parts: string[] = [message.content ?? '']
  if (message.tool_calls) {
    for (const call of message.tool_calls) {
      parts.push(call.name, JSON.stringify(call.arguments ?? {}))
    }
  }
  return Math.ceil(parts.join(' ').length / 4)
}

function estimateTotalTokens(messages: ChatMessage[]): number {
  let total = 0
  for (const message of messages) total += estimateMessageTokens(message)
  return total
}

export function estimateToolSchemaTokens(tools: readonly AgentTool[]): number {
  if (tools.length === 0) return 0
  return Math.ceil(
    JSON.stringify(
      tools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? '',
        parameters: tool.parameters ?? {},
      })),
    ).length / 4,
  )
}

function isSummaryMessage(message: ChatMessage): boolean {
  return message.role === 'system' && (message.content ?? '').startsWith(SUMMARY_PREFIX)
}

function isSystemMessage(message: ChatMessage): boolean {
  return message.role === 'system'
}

function splitTurns(items: SourcedMessage[]): SourcedMessage[][] {
  const turns: SourcedMessage[][] = []
  let current: SourcedMessage[] = []
  for (const item of items) {
    if (item.message.role === 'user' && current.length > 0) {
      turns.push(current)
      current = []
    }
    current.push(item)
  }
  if (current.length > 0) turns.push(current)
  return turns
}

function foldToolResults(turn: SourcedMessage[], hot: boolean): boolean {
  let folded = false
  if (hot) return folded
  for (const item of turn) {
    if (item.message.role !== 'tool') continue
    const content = item.message.content ?? ''
    if (content.length <= FOLD_PREVIEW_CHARS) continue
    if (content.startsWith('[较早工具结果已折叠')) continue
    item.message = {
      ...item.message,
      content:
        '[较早工具结果已折叠] ' + content.slice(0, FOLD_PREVIEW_CHARS) + ' …（其余内容省略）',
    }
    folded = true
  }
  return folded
}

function truncateContent(content: string, limit = 700): string {
  if (content.length <= limit) return content
  const head = Math.floor(limit / 2)
  const tail = limit - head
  return `${content.slice(0, head)}\n…（已截断）…\n${content.slice(-tail)}`
}

function renderForSummary(item: SourcedMessage, limit: number): string {
  const content = (item.message.content ?? '').replace(/\s+/g, ' ').trim()
  const role = item.message.role
  if (role === 'tool') {
    const name = item.message.name || 'tool'
    return `工具结果 ${name}：${content.slice(0, limit)}`
  }
  if (role === 'assistant' && item.message.tool_calls?.length) {
    const names = item.message.tool_calls.map((call) => call.name).join('、')
    return `工具调用 ${names}：${content.slice(0, limit)}`
  }
  if (role === 'user') return `用户：${content.slice(0, limit)}`
  return `助手：${content.slice(0, limit)}`
}

function deterministicSummary(items: SourcedMessage[], previousSummary: string): string {
  const conversation: string[] = []
  const toolCounts = new Map<string, number>()
  const resultPreviews: string[] = []
  for (const item of items.slice(-COMPACTION_MAX_EVENTS)) {
    const content = (item.message.content ?? '').replace(/\s+/g, ' ').trim()
    const role = item.message.role
    if (role === 'user' || role === 'assistant') {
      if (content) {
        conversation.push(`${role === 'user' ? '用户' : '助手'}：${content.slice(0, 220)}`)
      }
      for (const call of item.message.tool_calls ?? []) {
        toolCounts.set(call.name, (toolCounts.get(call.name) ?? 0) + 1)
      }
      continue
    }
    if (role === 'tool') {
      const name = item.message.name || 'tool'
      toolCounts.set(name, (toolCounts.get(name) ?? 0) + 1)
      if (content) resultPreviews.push(`- ${name}：${content.slice(0, 140)}`)
    }
  }

  const parts: string[] = []
  if (previousSummary) parts.push(`[已有摘要]\n${previousSummary.trim().slice(0, 800)}`)
  if (conversation.length > 0) {
    parts.push(`[较早对话]\n${conversation.slice(-6).join('\n')}`)
  }
  if (toolCounts.size > 0) {
    const counts = [...toolCounts.entries()].map(([name, count]) => `${name}×${count}`).join('、')
    parts.push(`[工具使用]\n${counts}`)
  }
  if (resultPreviews.length > 0) {
    parts.push(`[关键工具结果]\n${resultPreviews.slice(-3).join('\n')}`)
  }
  return parts.join('\n').slice(-COMPACTION_MAX_CHARS)
}

async function summarize(
  items: SourcedMessage[],
  input: CompactionInput,
  previousSummary: string,
): Promise<{ summary: string; method: 'llm' | 'deterministic' }> {
  const rendered = items
    .slice(-COMPACTION_MAX_EVENTS)
    .map((item) => renderForSummary(item, 400))
    .filter((line) => line.trim() !== '')
    .join('\n')
    .slice(-COMPACTION_INPUT_CHARS)
  const content = previousSummary
    ? `[已有摘要]\n${previousSummary}\n\n[新增的较早事件]\n${rendered}`
    : rendered

  try {
    const response = await input.model.chat({
      messages: [
        { role: 'system', content: input.summaryPrompt ?? COMPACTION_SYSTEM_PROMPT },
        { role: 'user', content },
      ],
      temperature: 0,
      maxOutputTokens: 2000,
    })
    const text = (response.content ?? '').trim()
    if (text) return { summary: text.slice(0, COMPACTION_MAX_CHARS), method: 'llm' }
  } catch {
    // 模型不可用时回退确定性摘要，压缩本身不能中断运行。
  }
  return { summary: deterministicSummary(items, previousSummary), method: 'deterministic' }
}

/**
 * 预算守卫：不修改数据库存储的历史，只生成本次请求视图。
 * 丢弃了带会话事件来源的历史消息时，同时写 compaction 检查点与运行事件。
 */
export async function compactContext(input: CompactionInput): Promise<CompactionOutcome> {
  if (!(input.contextBudgetTokens > 0)) {
    return { items: input.items, changed: false, compacted: false }
  }

  const effectiveBudget = Math.max(1000, input.contextBudgetTokens)
  const reserve = Math.max(
    256,
    Math.min(input.maxOutputTokens ?? 4096, Math.max(256, Math.floor(effectiveBudget / 3))),
  )
  const target = Math.max(240, effectiveBudget - reserve - (input.toolTokens ?? 0))

  const prefix: SourcedMessage[] = []
  const body: SourcedMessage[] = []
  for (const item of input.items) {
    if (isSystemMessage(item.message)) prefix.push(item)
    else body.push(item)
  }

  const turns = splitTurns(body)
  const turnTokens = turns.map((turn) =>
    turn.reduce((sum, item) => sum + estimateMessageTokens(item.message), 0),
  )
  const prefixTokens = estimateTotalTokens(prefix.map((item) => item.message))
  let total =
    prefixTokens + body.reduce((sum, item) => sum + estimateMessageTokens(item.message), 0)
  const rawTotal = total

  // 非最近轮次的旧工具结果先折叠，避免单条日志吃掉全部预算。
  const hotFrom = Math.max(0, turns.length - KEEP_RECENT_TURNS)
  let changed = false
  for (let index = 0; index < hotFrom; index += 1) {
    const turn = turns[index]
    if (!turn) continue
    const before = turn.reduce((sum, item) => sum + estimateMessageTokens(item.message), 0)
    if (foldToolResults(turn, false)) {
      const after = turn.reduce((sum, item) => sum + estimateMessageTokens(item.message), 0)
      total -= before - after
      turnTokens[index] = after
      changed = true
    }
  }

  if (total <= target) {
    if (!changed) return { items: input.items, changed: false, compacted: false }
    return { items: [...prefix, ...turns.flat()], changed: true, compacted: false }
  }

  let dropCount = 0
  const maxDrop = Math.max(0, turns.length - 1)
  while (dropCount < maxDrop && total > target) {
    total -= turnTokens[dropCount] ?? 0
    dropCount += 1
  }
  const dropped = turns.slice(0, dropCount).flat()
  const keptTurns = turns.slice(dropCount)

  // 仍然超预算时从最旧的保留轮次开始截断工具结果，最后才动最近一轮与当前问题。
  if (total > target) {
    for (const turn of keptTurns) {
      for (const item of turn) {
        if (item.message.role !== 'tool') continue
        const content = item.message.content ?? ''
        if (content.length <= 700) continue
        const before = estimateMessageTokens(item.message)
        item.message = { ...item.message, content: truncateContent(content) }
        total -= before - estimateMessageTokens(item.message)
        changed = true
        if (total <= target) break
      }
      if (total <= target) break
    }
  }
  const lastTurn = keptTurns.at(-1)
  if (total > target && lastTurn) {
    for (const item of lastTurn) {
      if (item.message.role !== 'tool') continue
      const before = estimateMessageTokens(item.message)
      item.message = { ...item.message, content: truncateContent(item.message.content ?? '', 300) }
      total -= before - estimateMessageTokens(item.message)
      changed = true
    }
  }
  if (total > target && lastTurn) {
    for (const item of [...lastTurn].reverse()) {
      if (item.message.role !== 'user') continue
      const content = item.message.content ?? ''
      const excessChars = Math.max(0, (total - target) * 2 + 80)
      if (content.length > excessChars + 200) {
        const keep = content.length - excessChars
        const before = estimateMessageTokens(item.message)
        item.message = {
          ...item.message,
          content:
            content.slice(0, Math.max(200, Math.floor(keep / 2))) +
            '\n…（当前问题内容因上下文预算被截断）…\n' +
            content.slice(-Math.max(100, Math.floor(keep / 2))),
        }
        total -= before - estimateMessageTokens(item.message)
        changed = true
      }
      break
    }
  }
  const kept = keptTurns.flat()

  if (dropCount > 0) {
    const covered = dropped.reduce(
      (max, item) => (item.source !== null && item.source > max ? item.source : max),
      0,
    )
    if (covered > 0) {
      const tokensBefore = rawTotal
      const previous = latestCompaction(input.db, input.sessionId)?.content ?? ''
      const { summary, method } = await summarize(dropped, input, previous)

      appendRunEvent(input.db, input.runId, 'context_compacting', {
        event_count: dropped.length,
        tokens_before: tokensBefore,
      })
      appendCompaction(input.db, input.sessionId, {
        summary,
        coversEventId: covered,
        runId: input.runId,
        method,
        eventCount: dropped.length,
        tokensBefore,
      })
      appendRunEvent(input.db, input.runId, 'context_compacted', {
        covers_through_event_id: covered,
        method,
        event_count: dropped.length,
        tokens_before: tokensBefore,
        tokens_after:
          prefixTokens +
          estimateTotalTokens(kept.map((item) => item.message)) +
          Math.ceil((SUMMARY_PREFIX.length + summary.length) / 4),
        summary: summary.slice(0, 600),
      })

      const keptPrefix = prefix.filter((item) => !isSummaryMessage(item.message))
      const items: SourcedMessage[] = [
        ...keptPrefix,
        {
          message: { role: 'system', content: `${SUMMARY_PREFIX}\n${summary}` },
          source: null,
        },
        ...kept,
      ]
      return { items, changed: true, compacted: true }
    }
    changed = true
  }

  return {
    items: [...prefix, ...kept],
    changed,
    compacted: false,
  }
}

export interface ContextCompactorOptions {
  db: OpsDatabase
  sessionId: string
  runId: string
  model: ModelClient
  contextBudgetTokens: number
  maxOutputTokens?: number
  toolTokens?: number
  initialItems: SourcedMessage[]
  summaryPrompt?: string
}

/**
 * 生成每次模型调用前使用的守卫：循环新增的工具消息按无来源补齐，
 * 压缩后同步替换消息与来源，保证后续轮次不会重复摘要同一段历史。
 */
export function createContextCompactor(
  options: ContextCompactorOptions,
): (messages: ChatMessage[]) => Promise<ChatMessage[] | undefined> {
  const items = options.initialItems.map((item) => ({ ...item }))
  return async (messages) => {
    while (items.length < messages.length) {
      const message = messages[items.length]
      if (!message) break
      items.push({ message, source: null })
    }
    if (items.length > messages.length) items.length = messages.length
    for (let index = 0; index < messages.length; index += 1) {
      const item = items[index]
      const message = messages[index]
      if (item && message) item.message = message
    }

    const outcome = await compactContext({
      db: options.db,
      sessionId: options.sessionId,
      runId: options.runId,
      model: options.model,
      items,
      contextBudgetTokens: options.contextBudgetTokens,
      ...(options.maxOutputTokens !== undefined
        ? { maxOutputTokens: options.maxOutputTokens }
        : {}),
      ...(options.toolTokens !== undefined ? { toolTokens: options.toolTokens } : {}),
      ...(options.summaryPrompt ? { summaryPrompt: options.summaryPrompt } : {}),
    })
    if (!outcome.changed) return undefined
    items.splice(0, items.length, ...outcome.items.map((item) => ({ ...item })))
    return outcome.items.map((item) => item.message)
  }
}
