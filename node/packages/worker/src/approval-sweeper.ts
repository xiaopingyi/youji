import { listApprovedWaiting, listPendingApprovals, type OpsDatabase } from '@ops-agent/core-db'

import type { WorkerHandle } from './types'

export interface ApprovalSweeperOptions {
  db: OpsDatabase
  resume: (approvalId: string) => Promise<unknown>
  intervalMs?: number
  signal?: AbortSignal
  onError?: (error: unknown, approvalId: string) => void
}

/**
 * 扫描“已批准但运行仍在等待审批”的记录并恢复执行。
 * 用 inFlight 去重，避免同一审批在恢复期间被重复消费。
 */
export function startApprovalSweeper(options: ApprovalSweeperOptions): WorkerHandle {
  const interval = Math.max(20, options.intervalMs ?? 5000)
  const inFlight = new Map<string, string>()
  const activeRuns = new Set<string>()
  const completed = new Set<string>()
  let stopped = false
  let running = true
  let wake: (() => void) | null = null

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => {
        wake = null
        resolve()
      }, ms)
      wake = () => {
        clearTimeout(timer)
        wake = null
        resolve()
      }
    })

  const sweep = (): void => {
    if (stopped) return
    // 同一运行可能一次挂起多个审批（同轮批处理）：必须等这一批都决策完再恢复，
    // 否则先批的会恢复运行并把兄弟审批作废，后批的就会“审批状态冲突”。
    const pendingRuns = new Set<string>()
    for (const approval of listPendingApprovals(options.db)) {
      pendingRuns.add(approval.runId)
    }
    const approved = listApprovedWaiting(options.db)
    const batch = new Map<string, typeof approved>()
    for (const approval of approved) {
      if (pendingRuns.has(approval.runId)) continue
      if (inFlight.has(approval.id) || completed.has(approval.id)) continue
      if (activeRuns.has(approval.runId)) continue
      const list = batch.get(approval.runId) ?? []
      list.push(approval)
      batch.set(approval.runId, list)
    }
    for (const [runId, list] of batch) {
      const approval = list[0]!
      const siblingIds = list.map((item) => item.id)
      inFlight.set(approval.id, runId)
      activeRuns.add(runId)
      void options
        .resume(approval.id)
        .then(() => {
          // 同批已批准的兄弟审批一并标记完成，避免同一运行被恢复多次。
          for (const id of siblingIds) completed.add(id)
        })
        .catch((error) => options.onError?.(error, approval.id))
        .finally(() => {
          inFlight.delete(approval.id)
          activeRuns.delete(runId)
        })
    }
  }

  const loop = (async () => {
    while (!stopped) {
      sweep()
      if (stopped) break
      await sleep(interval)
    }
  })()

  const handle: WorkerHandle = {
    get running() {
      return running
    },
    async stop() {
      stopped = true
      wake?.()
      await loop
      while (inFlight.size > 0) {
        await sleep(10)
      }
      running = false
    },
  }

  if (options.signal) {
    if (options.signal.aborted) void handle.stop()
    else options.signal.addEventListener('abort', () => void handle.stop(), { once: true })
  }

  return handle
}
