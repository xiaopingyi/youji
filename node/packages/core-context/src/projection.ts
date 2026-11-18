import type { ProjectedMessage, SessionEventLike } from './types'

/** 只有消息事件参与投影，工具调用/结果与压缩检查点不进入消息列表。 */
const MESSAGE_KIND = 'message'
const MESSAGE_ROLES = new Set(['user', 'assistant'])

export interface ProjectedContext {
  messages: ProjectedMessage[]
  estimatedTokens: number
  droppedMessages: number
}

/** payload.message_id 优先；缺失或非法时回退到事件 id。 */
function readMessageId(event: SessionEventLike): number {
  const raw = event.payload?.['message_id']
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw)
    if (Number.isFinite(parsed)) {
      return parsed
    }
  }
  return event.id
}

/**
 * 把会话事件投影成消息：只保留 user/assistant 的 message 事件，
 * 按事件 id 升序，同一 message_id 以最新事件内容为准。
 */
export function projectMessages(events: SessionEventLike[]): ProjectedMessage[] {
  const ordered = events
    .filter((event) => event.kind === MESSAGE_KIND && MESSAGE_ROLES.has(event.role))
    .slice()
    .sort((left, right) => left.id - right.id)

  const byId = new Map<number, ProjectedMessage>()
  for (const event of ordered) {
    const id = readMessageId(event)
    byId.set(id, {
      id,
      role: event.role,
      content: event.content ?? '',
      attachment_ids: [],
      run_id: event.run_id ?? null,
      created_at: event.created_at ?? null,
    })
  }

  return [...byId.values()].sort((left, right) => left.id - right.id)
}

/** 粗略估算：4 字符约 1 token。 */
export function estimateTokens(text: string): number {
  return Math.ceil((text ?? '').length / 4)
}

/**
 * 从最新消息向前保留直到预算用尽，输出仍保持原顺序。
 * 预算放不下的较新消息会被直接丢弃，不强行保留最新一条。
 */
export function projectContext(events: SessionEventLike[], budgetTokens: number): ProjectedContext {
  const projected = projectMessages(events)
  const budget = Number.isFinite(budgetTokens) ? Math.max(0, Math.floor(budgetTokens)) : 0

  const kept: ProjectedMessage[] = []
  let estimatedTokens = 0
  for (const message of [...projected].reverse()) {
    const tokens = estimateTokens(message.content)
    if (estimatedTokens + tokens > budget) {
      break
    }
    kept.unshift(message)
    estimatedTokens += tokens
  }

  return {
    messages: kept,
    estimatedTokens,
    droppedMessages: projected.length - kept.length,
  }
}

/** 确定性摘要：每条一行 `role: 前 maxChars 字`，不调用模型。 */
export function summarizeMessages(messages: ProjectedMessage[], maxChars: number): string {
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 0
  return messages.map((message) => `${message.role}: ${message.content.slice(0, limit)}`).join('\n')
}
