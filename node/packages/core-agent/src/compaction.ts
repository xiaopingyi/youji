import {
  appendCompaction,
  appendRunEvent,
  latestCompaction,
  type OpsDatabase,
} from '@ops-agent/core-db'

import type { AgentTool, ChatMessage, ChatRequest, ChatUsage, ModelClient } from './types'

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
  coverageCeiling?: number
  /** 摘要模型调用的用量回调；必须接入运行预算，否则压缩会绕过 Token/费用上限。 */
  onUsage?: (usage: ChatUsage, latencyMs: number) => void
}

export interface CompactionOutcome {
  items: SourcedMessage[]
  changed: boolean
  compacted: boolean
  coversEventId?: number
}

/** 文本 Token 估算：CJK 字符按 ~1 token/字，其余按 4 字符 ≈ 1 token，避免中文低估 3–5 倍。 */
function estimateTextTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (
      (code >= 0x3400 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1
    }
  }
  const rest = text.length - cjk
  return cjk + Math.ceil(rest / 4)
}

export function estimateMessageTokens(message: ChatMessage): number {
  const parts: string[] = [message.content ?? '']
  if (message.tool_calls) {
    for (const call of message.tool_calls) {
      parts.push(call.name, JSON.stringify(call.arguments ?? {}))
    }
  }
  return estimateTextTokens(parts.join(' '))
}

function estimateTotalTokens(messages: ChatMessage[]): number {
  let total = 0
  for (const message of messages) total += estimateMessageTokens(message)
  return total
}

export function estimateToolSchemaTokens(tools: readonly AgentTool[]): number {
  if (tools.length === 0) return 0
  return estimateTextTokens(
    JSON.stringify(
      tools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? '',
        parameters: tool.parameters ?? {},
      })),
    ),
  )
}

export function contextOutputReserve(budget: number, maxOutputTokens?: number): number {
  return Math.max(256, Math.min(maxOutputTokens ?? 4096, Math.max(256, Math.floor(budget / 3))))
}

export function assertRequestContextBudget(request: ChatRequest, budget: number): void {
  if (!(budget > 0)) return
  const messages = estimateTotalTokens(request.messages)
  const tools = estimateToolSchemaTokens(request.tools ?? [])
  const output = request.maxOutputTokens ?? contextOutputReserve(budget)
  if (messages + tools + output > budget) {
    throw new Error(
      `模型上下文预算不足：消息 ${messages} + 工具 ${tools} + 输出预留 ${output} > ${budget}；请求未发送`,
    )
  }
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

function deterministicSummary(
  items: SourcedMessage[],
  previousSummary: string,
  lineLimit = 80,
): string {
  const conversation: string[] = []
  const toolCounts = new Map<string, number>()
  const resultPreviews: string[] = []
  for (const item of items.slice(-COMPACTION_MAX_EVENTS)) {
    const content = (item.message.content ?? '').replace(/\s+/g, ' ').trim()
    const role = item.message.role
    if (role === 'user' || role === 'assistant') {
      if (content) {
        conversation.push(`${role === 'user' ? '用户' : '助手'}：${content.slice(0, lineLimit)}`)
      }
      for (const call of item.message.tool_calls ?? []) {
        toolCounts.set(call.name, (toolCounts.get(call.name) ?? 0) + 1)
      }
      continue
    }
    if (role === 'tool') {
      const name = item.message.name || 'tool'
      toolCounts.set(name, (toolCounts.get(name) ?? 0) + 1)
      if (content) resultPreviews.push(`- ${name}：${content.slice(0, Math.min(140, lineLimit * 2))}`)
    }
  }

  const parts: string[] = []
  if (previousSummary) parts.push(`[已有摘要]\n${previousSummary.trim()}`)
  if (conversation.length > 0) {
    parts.push(`[较早对话]\n${conversation.join('\n')}`)
  }
  if (toolCounts.size > 0) {
    const counts = [...toolCounts.entries()].map(([name, count]) => `${name}×${count}`).join('、')
    parts.push(`[工具使用]\n${counts}`)
  }
  if (resultPreviews.length > 0) {
    parts.push(`[关键工具结果]\n${resultPreviews.join('\n')}`)
  }
  const summary = parts.join('\n')
  return summary.length <= COMPACTION_MAX_CHARS ? summary : ''
}

async function summarize(
  items: SourcedMessage[],
  input: CompactionInput,
  previousSummary: string,
): Promise<{ summary: string; method: 'llm' | 'deterministic' }> {
  if (items.length > COMPACTION_MAX_EVENTS) return { summary: '', method: 'deterministic' }
  const rendered = items
    .map((item) => renderForSummary(item, 400))
    .filter((line) => line.trim() !== '')
    .join('\n')
  const content = previousSummary
    ? `[已有摘要]\n${previousSummary}\n\n[新增的较早事件]\n${rendered}`
    : rendered

  try {
    const request: ChatRequest = {
      messages: [
        { role: 'system', content: input.summaryPrompt ?? COMPACTION_SYSTEM_PROMPT },
        { role: 'user', content },
      ],
      temperature: 0,
      maxOutputTokens:
        input.contextBudgetTokens > 0
          ? Math.min(2000, contextOutputReserve(input.contextBudgetTokens, input.maxOutputTokens))
          : 2000,
    }
    if (input.contextBudgetTokens > 0) {
      const remaining = input.contextBudgetTokens - estimateTotalTokens(request.messages)
      if (remaining <= 0) throw new Error('摘要请求上下文预算不足')
      request.maxOutputTokens = Math.min(request.maxOutputTokens ?? 2000, remaining)
    }
    assertRequestContextBudget(request, input.contextBudgetTokens)
    const startedAt = Date.now()
    const response = await input.model.chat(request)
    // 无论摘要是否被采纳，Token 都已经真实消耗，必须先计入运行用量。
    input.onUsage?.(response.usage, Date.now() - startedAt)
    const text = (response.content ?? '').trim()
    if (text && response.finishReason !== 'length' && response.finishReason !== 'content_filter') {
      return { summary: text, method: 'llm' }
    }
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

  const effectiveBudget = input.contextBudgetTokens
  const reserve = contextOutputReserve(effectiveBudget, input.maxOutputTokens)
  const target = Math.max(0, effectiveBudget - reserve - (input.toolTokens ?? 0))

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
  // 单轮长排障优先折叠同轮早期工具输出，尽量保住最近 2 条刚执行完的工具结果不被暴力截断。
  if (total > target && lastTurn) {
    const toolIndices: number[] = []
    for (let i = 0; i < lastTurn.length; i += 1) {
      if (lastTurn[i]?.message.role === 'tool') toolIndices.push(i)
    }
    const olderTools = toolIndices.slice(0, Math.max(0, toolIndices.length - 2))
    for (const idx of olderTools) {
      const item = lastTurn[idx]!
      const before = estimateMessageTokens(item.message)
      item.message = { ...item.message, content: truncateContent(item.message.content ?? '', 240) }
      total -= before - estimateMessageTokens(item.message)
      changed = true
      if (total <= target) break
    }
    if (total > target) {
      for (const idx of toolIndices.slice(-2)) {
        const item = lastTurn[idx]!
        const before = estimateMessageTokens(item.message)
        item.message = { ...item.message, content: truncateContent(item.message.content ?? '', 300) }
        total -= before - estimateMessageTokens(item.message)
        changed = true
      }
    }
  }
  if (total > target && lastTurn) {
    for (const item of [...lastTurn].reverse()) {
      if (item.message.role !== 'user') continue
      const content = item.message.content ?? ''
      const before = estimateMessageTokens(item.message)
      const tokensPerChar = before / Math.max(1, content.length)
      const excessChars = Math.max(0, Math.ceil((total - target) / Math.max(0.25, tokensPerChar)) + 80)
      if (content.length > 360 && excessChars > 0) {
        const keep = Math.max(300, content.length - excessChars)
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
    const firstUncovered = [...prefix, ...kept].reduce(
      (min, item) => (item.source !== null && item.source > 0 ? Math.min(min, item.source) : min),
      Infinity,
    )
    const ceiling = Math.min(input.coverageCeiling ?? Infinity, firstUncovered - 1)
    const covered = dropped.reduce(
      (max, item) =>
        item.source !== null && item.source <= ceiling ? Math.max(max, item.source) : max,
      0,
    )
    if (covered > 0) {
      const tokensBefore = rawTotal
      const previous = latestCompaction(input.db, input.sessionId)?.content ?? ''
      const generated = await summarize(dropped, input, previous)
      const method = generated.method
      const keptPrefix = prefix.filter((item) => !isSummaryMessage(item.message))
      const remaining =
        target -
        estimateTotalTokens(keptPrefix.map((item) => item.message)) -
        estimateTotalTokens(kept.map((item) => item.message))
      let summary = generated.summary
      if (
        method === 'deterministic' &&
        summary.trim() &&
        estimateTextTokens(`${SUMMARY_PREFIX}\n${summary}`) > remaining
      ) {
        // 确定性摘要若因每行预览过长略超剩余预算，按更紧凑行长重生成，仍保留全部事件入口。
        for (const compactLimit of [48, 32, 20]) {
          const candidate = deterministicSummary(dropped, previous, compactLimit)
          if (candidate.trim() && estimateTextTokens(`${SUMMARY_PREFIX}\n${candidate}`) <= remaining) {
            summary = candidate
            break
          }
        }
      }
      if (
        !summary.trim() ||
        estimateTextTokens(`${SUMMARY_PREFIX}\n${summary}`) > remaining
      ) {
        return { items: [...prefix, ...turns.flat()], changed: true, compacted: false }
      }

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
          estimateTextTokens(`${SUMMARY_PREFIX}\n${summary}`),
        summary: summary.slice(0, 600),
      })

      const items: SourcedMessage[] = [
        ...keptPrefix,
        {
          message: { role: 'system', content: `${SUMMARY_PREFIX}\n${summary}` },
          source: null,
        },
        ...kept,
      ]
      return { items, changed: true, compacted: true, coversEventId: covered }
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
  onUsage?: (usage: ChatUsage, latencyMs: number) => void
}

/**
 * 生成每次模型调用前使用的守卫：循环新增的工具消息按无来源补齐，
 * 压缩后同步替换消息与来源，保证后续轮次不会重复摘要同一段历史。
 */
export function createContextCompactor(options: ContextCompactorOptions): (
  messages: ChatMessage[],
  context?: {
    tools: AgentTool[]
    maxOutputTokens?: number
    onUsage?: (usage: ChatUsage, latencyMs: number) => void
  },
) => Promise<ChatMessage[] | undefined> {
  let trackedSources = new Set<number>()
  let coverageCeiling = Infinity
  for (const item of options.initialItems) {
    item.message.sourceEventId = item.source
    if (item.source !== null && item.source > 0) trackedSources.add(item.source)
  }
  return async (messages, context) => {
    const reportUsage = context?.onUsage ?? options.onUsage
    if (context)
      assertRequestContextBudget(
        {
          messages: messages.filter((message) => message.role === 'system'),
          tools: context.tools,
          maxOutputTokens: context.maxOutputTokens,
        },
        options.contextBudgetTokens,
      )
    const items = messages.map((message): SourcedMessage => ({
      message,
      source: message.sourceEventId ?? null,
    }))
    const presentSources = new Set(
      items.flatMap((item) => (item.source !== null ? [item.source] : [])),
    )
    for (const source of trackedSources) {
      if (!presentSources.has(source)) coverageCeiling = Math.min(coverageCeiling, source - 1)
    }

    const outcome = await compactContext({
      db: options.db,
      sessionId: options.sessionId,
      runId: options.runId,
      model: options.model,
      items,
      coverageCeiling,
      contextBudgetTokens: options.contextBudgetTokens,
      maxOutputTokens: context?.maxOutputTokens ?? options.maxOutputTokens,
      ...(context
        ? { toolTokens: estimateToolSchemaTokens(context.tools) }
        : options.toolTokens !== undefined
          ? { toolTokens: options.toolTokens }
          : {}),
      ...(options.summaryPrompt ? { summaryPrompt: options.summaryPrompt } : {}),
      ...(reportUsage ? { onUsage: reportUsage } : {}),
    })
    trackedSources = new Set(
      outcome.items.flatMap((item) => (item.source !== null ? [item.source] : [])),
    )
    for (const source of presentSources) {
      if (!trackedSources.has(source) && source > (outcome.coversEventId ?? 0)) {
        coverageCeiling = Math.min(coverageCeiling, source - 1)
      }
    }
    for (const item of outcome.items) item.message.sourceEventId = item.source
    if (!outcome.changed) return undefined
    return outcome.items.map((item) => item.message)
  }
}
