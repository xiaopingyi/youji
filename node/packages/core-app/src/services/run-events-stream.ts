import { getRun, listRunEvents, TERMINAL_STATUSES, type OpsDatabase } from '@ops-agent/core-db'
import { RpcError } from '@ops-agent/rpc'

export interface StreamEmit {
  (event: { seq: number; kind: string; payload: Record<string, unknown> }): void
}

export interface RunEventsStreamOptions {
  pollMs?: number
  idleHeartbeatEvery?: number
}

/** 通用 RPC 流：从 run_events 回放并轮询，终态且无新事件后自动结束。 */
export function createRunEventsStreamHandler(
  db: OpsDatabase,
  options: RunEventsStreamOptions = {},
) {
  const pollMs = Math.max(20, options.pollMs ?? 1000)

  return async (
    payload: any,
    emit: StreamEmit,
    _context?: unknown,
    end?: () => void,
  ): Promise<() => void> => {
    const runId = String(payload?.run_id ?? '')
    if (!runId) throw new RpcError('invalid_argument', 'run_id 不能为空')
    if (!getRun(db, runId)) throw new RpcError('not_found', '运行不存在')
    let after = Math.max(0, Number(payload?.after ?? payload?.last_event_id ?? 0) || 0)
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const tick = () => {
      if (stopped) return
      const events = listRunEvents(db, runId, after)
      for (const event of events) {
        after = Math.max(after, event.seq)
        emit({
          seq: event.seq,
          kind: event.kind,
          payload: (event.payload ?? {}) as Record<string, unknown>,
        })
      }
      const run = getRun(db, runId)
      if (
        !run ||
        ((TERMINAL_STATUSES as readonly string[]).includes(run.status) && events.length === 0)
      ) {
        stopped = true
        end?.()
        return
      }
      timer = setTimeout(tick, pollMs)
    }

    // 推迟到下一宏任务首轮回放，确保 RPC subscribe 先向桌面端返回 { ok: true } 再推送事件，避免竞态丢事件。
    timer = setTimeout(tick, 0)
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
    }
  }
}
