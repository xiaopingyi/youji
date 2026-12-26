import type { ChatMessage } from './types'

/**
 * 审批中断前的完整 messages 快照。
 *
 * 审批恢复如果从数据库重建，只能带上被截断的工具摘要；同一进程内直接把
 * 中断前的消息交给恢复循环，模型不会丢失刚查到的证据。跨重启时回退到
 * buildSessionHistory 的最近优先摘要。
 */
interface Snapshot {
  messages: ChatMessage[]
  createdAt: number
}

const CACHE_TTL_MS = 30 * 60_000
const MAX_TOOL_CHARS = 12_000
const DEFAULT_CONTEXT_TOKENS = 16_000

const cache = new Map<string, Snapshot>()

function estimateTokens(text: string): number {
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
  return cjk + Math.ceil((text.length - cjk) / 4)
}

function messageTokens(message: ChatMessage): number {
  const content = typeof message.content === 'string' ? message.content : ''
  const calls = message.tool_calls ? JSON.stringify(message.tool_calls) : ''
  return estimateTokens(content) + estimateTokens(calls) + 8
}

function cloneForCache(messages: ChatMessage[]): ChatMessage[] {
  const budget =
    Number(process.env.OPS_AGENT_APPROVAL_CONTEXT_TOKENS ?? DEFAULT_CONTEXT_TOKENS) ||
    DEFAULT_CONTEXT_TOKENS
  const clipped = messages.map((message) => {
    if (message.role === 'tool' && typeof message.content === 'string') {
      return {
        ...message,
        content:
          message.content.length > MAX_TOOL_CHARS
            ? `${message.content.slice(0, MAX_TOOL_CHARS)}\n…（已截断，原文 ${message.content.length} 字符）`
            : message.content,
      }
    }
    return { ...message }
  })
  const system = clipped.filter((message) => message.role === 'system')
  const rest = clipped.filter((message) => message.role !== 'system')
  let used = system.reduce((sum, message) => sum + messageTokens(message), 0)
  const kept: ChatMessage[] = []
  for (let index = rest.length - 1; index >= 0; index -= 1) {
    const message = rest[index]
    if (!message) continue
    const tokens = messageTokens(message)
    if (kept.length > 0 && used + tokens > budget) break
    kept.unshift(message)
    used += tokens
  }
  return [...system, ...kept]
}

export function rememberApprovalContext(runId: string, messages: ChatMessage[]): void {
  if (!runId || messages.length === 0) return
  cache.set(runId, { messages: cloneForCache(messages), createdAt: Date.now() })
}

/** 取出并删除快照；过期或不存在返回 null。 */
export function takeApprovalContext(runId: string): ChatMessage[] | null {
  const snapshot = cache.get(runId)
  if (!snapshot) return null
  cache.delete(runId)
  if (Date.now() - snapshot.createdAt > CACHE_TTL_MS) return null
  return snapshot.messages.map((message) => ({ ...message }))
}

export function dropApprovalContext(runId: string): void {
  cache.delete(runId)
}
