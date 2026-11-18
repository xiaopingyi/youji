export interface RunHistoryEvent {
  seq: number
  kind: string
  payload: Record<string, unknown>
}

const SNAPSHOT_NEUTRAL_KINDS = new Set([
  'context_usage',
  'status',
  'plan_updated',
  'approval_decided',
  'context_compacting',
  'context_compacted',
])

/** 与 Python run_history_payload 对齐：去瞬态片段、折叠连续思考快照。 */
export function projectRunHistory(events: readonly any[]): RunHistoryEvent[] {
  const kept: RunHistoryEvent[] = []
  let thinkingSlot: number | null = null
  for (const event of events) {
    const row = {
      seq: Number(event.seq ?? 0),
      kind: String(event.kind ?? ''),
      payload: (event.payload ?? {}) as Record<string, unknown>,
    }
    if (row.kind === 'assistant_delta' || row.kind === 'tool_output_delta') continue
    if (row.kind === 'assistant_thinking') {
      if (thinkingSlot !== null) {
        const slot = kept[thinkingSlot]
        if (slot) {
          const key =
            'content' in row.payload ? 'content' : 'text' in row.payload ? 'text' : null
          if (key) {
            const previous = String(slot.payload[key] ?? '')
            const incoming = String(row.payload[key] ?? '')
            // 新快照是累计全文（以旧文开头）时直接替换；旧 Node 运行存的是增量片段，拼接恢复。
            const merged = !previous
              ? incoming
              : incoming.startsWith(previous)
                ? incoming
                : `${previous}${incoming}`
            kept[thinkingSlot] = {
              ...slot,
              payload: { ...slot.payload, ...row.payload, [key]: merged },
            }
          } else {
            kept[thinkingSlot] = { ...slot, payload: row.payload }
          }
        }
      } else {
        thinkingSlot = kept.length
        kept.push(row)
      }
      continue
    }
    if (!SNAPSHOT_NEUTRAL_KINDS.has(row.kind)) thinkingSlot = null
    kept.push(row)
  }
  return kept
}
