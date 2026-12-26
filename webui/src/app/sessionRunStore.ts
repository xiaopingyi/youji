/* 会话与运行状态的原子化纯函数更新：保证 messages / runs / activeRun / events 单源一致，避免漏同步。 */

import type { MessageInfo, RunEventInfo, RunInfo } from '../api'

export interface SessionRunSlice {
  messages: MessageInfo[]
  runs: RunInfo[]
}

/**
 * 预算耗尽后点击“继续”或收到新 Run 时，原子化同时更新 runs 与对应用户消息，
 * 避免 runs 已追加而 messages 缺失导致新轮次在界面上不可见。
 */
export function applyContinuedRunToSlice(
  slice: SessionRunSlice,
  run: RunInfo,
  fallbackPrompt: string,
): SessionRunSlice {
  const nextRuns = [run, ...slice.runs.filter((item) => item.id !== run.id)]
  if (run.question_message_id == null) {
    return { messages: slice.messages, runs: nextRuns }
  }
  const messageId = run.question_message_id
  const exists = slice.messages.some((item) => item.id === messageId)
  if (exists) {
    return { messages: slice.messages, runs: nextRuns }
  }
  const syntheticUser: MessageInfo = {
    id: messageId,
    role: 'user',
    content: run.question || fallbackPrompt,
    attachment_ids: run.attachment_ids ?? [],
    attachments: [],
    run_id: null,
    usage: null,
    feedback: null,
    created_at: run.created_at || new Date().toISOString(),
  }
  return {
    messages: [...slice.messages, syntheticUser],
    runs: nextRuns,
  }
}

/**
 * 收到状态事件时同步更新 activeRun 与 runs 列表，保持两处状态一致。
 */
export function applyRunStatusUpdate(
  runs: RunInfo[],
  activeRun: RunInfo | null,
  runId: string,
  status: string,
): { runs: RunInfo[]; activeRun: RunInfo | null } {
  const nextRuns = runs.map((item) =>
    item.id === runId ? { ...item, status } : item,
  )
  const nextActive =
    activeRun && activeRun.id === runId ? { ...activeRun, status } : activeRun
  return { runs: nextRuns, activeRun: nextActive }
}

/**
 * 合并单条运行事件（按 seq 去重），保证 SSE 回放与预取历史不重复追加。
 */
export function appendUniqueRunEvent(
  events: RunEventInfo[],
  next: RunEventInfo,
): RunEventInfo[] {
  if (next.seq > 0 && events.some((item) => item.seq === next.seq)) {
    return events
  }
  return [...events, next]
}
