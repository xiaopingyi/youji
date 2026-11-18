import type { TranscriptRef } from '@ops-agent/memory-core'

export interface RunEventLike {
  id?: number | string | null
  kind: string
  payload?: Record<string, unknown> | null
  createdAt?: string | null
}

export interface RunLike {
  id: string
  question: string
  answer?: string | null
  error?: string | null
  status: string
  startedAt?: string | null
  finishedAt?: string | null
}

export interface TranscriptBundle {
  transcript: TranscriptRef
  digest: string
  excerpt: string
}

function eventRef(event: RunEventLike): string | null {
  const payload = event.payload ?? {}
  const callId = payload.call_id ?? payload.id
  if (callId !== undefined && callId !== null && String(callId).trim()) {
    return String(callId)
  }
  if (event.id !== undefined && event.id !== null) return String(event.id)
  return null
}

/** 只用业务表 run_events 的 id/call_id 做指针，不依赖 JSONL 文件。 */
export function buildTranscriptRef(
  events: RunEventLike[],
  options: { path?: string | null } = {},
): TranscriptRef {
  const refs = events.map(eventRef).filter((ref): ref is string => Boolean(ref))
  const numericIds = events
    .map((event) => event.id)
    .filter((id): id is number => typeof id === 'number')
  return {
    path: options.path ?? null,
    startRef: refs[0] ?? null,
    endRef: refs[refs.length - 1] ?? null,
    eventStart: numericIds[0] ?? null,
    eventEnd: numericIds[numericIds.length - 1] ?? null,
  }
}

/** 生成反思输入：用户问题 + 最近工具过程 + 输出/错误。 */
export function buildRunDigest(
  events: RunEventLike[],
  run: RunLike,
  limit = 9000,
): { digest: string; excerpt: string } {
  const results = new Map<string, { ok: boolean; content: string }>()
  for (const event of events) {
    if (event.kind !== 'tool_result') continue
    const payload = event.payload ?? {}
    results.set(String(payload.id ?? payload.call_id ?? ''), {
      ok: payload.ok !== false && payload.is_error !== true,
      content: String(payload.content ?? ''),
    })
  }
  const lines: string[] = []
  let used = 0
  const calls = events.filter((event) => event.kind === 'tool_call').slice(-30)
  for (const event of calls) {
    const payload = event.payload ?? {}
    const name = String(payload.name ?? payload.tool ?? '')
    const callId = String(payload.id ?? payload.call_id ?? '')
    const result = results.get(callId)
    let target = ''
    try {
      target = JSON.stringify(payload.arguments ?? {}).slice(0, 260)
    } catch {
      target = String(payload.arguments ?? '').slice(0, 260)
    }
    const line = `- ${name} ${target} => ${
      result ? `${result.ok ? '成功' : '失败'}：${result.content.slice(0, 420)}` : '未完成'
    }`
    if (used + line.length > limit) break
    lines.push(line)
    used += line.length
  }
  const streamed = events
    .filter((event) => event.kind === 'assistant_delta')
    .map((event) => String(event.payload?.content ?? ''))
    .join('')
    .trim()
  const digest = [
    `用户问题：\n${run.question.slice(0, 2500)}`,
    lines.length > 0 ? `工具过程：\n${lines.join('\n')}` : '工具过程：无',
    streamed ? `已输出内容：\n${streamed.slice(-2500)}` : '',
    run.answer ? `最终回答：\n${run.answer.slice(0, 4000)}` : '',
    run.error ? `失败/中断原因：\n${run.error.slice(0, 1000)}` : '',
    `运行状态：${run.status}`,
  ]
    .filter(Boolean)
    .join('\n\n')
  return { digest, excerpt: streamed.slice(-1500) }
}

export function buildRunTranscript(
  events: RunEventLike[],
  run: RunLike,
  options: { path?: string | null } = {},
): TranscriptBundle {
  return {
    transcript: buildTranscriptRef(events, options),
    ...buildRunDigest(events, run),
  }
}


/** 按 transcript 指针回读事件区间（含首尾），不依赖 JSONL 文件。 */
export function sliceRunEvents(
  events: RunEventLike[],
  range: {
    eventStart?: number | null
    eventEnd?: number | null
    startRef?: string | null
    endRef?: string | null
  },
): RunEventLike[] {
  if (events.length === 0) return []
  let start = 0
  let end = events.length - 1
  if (typeof range.eventStart === 'number') {
    const index = events.findIndex(
      (event) => typeof event.id === 'number' && event.id >= (range.eventStart as number),
    )
    if (index >= 0) start = index
  } else if (range.startRef) {
    const index = events.findIndex((event) => eventRef(event) === range.startRef)
    if (index >= 0) start = index
  }
  if (typeof range.eventEnd === 'number') {
    for (let index = events.length - 1; index >= start; index -= 1) {
      const event = events[index]
      if (event && typeof event.id === 'number' && event.id <= (range.eventEnd as number)) {
        end = index
        break
      }
    }
  } else if (range.endRef) {
    const index = events.findIndex((event) => eventRef(event) === range.endRef)
    if (index >= start) end = index
  }
  if (end < start) return []
  return events.slice(start, end + 1)
}
