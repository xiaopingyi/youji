import { tickScheduledTasks } from '@ops-agent/core-app'
import type { OpsDatabase } from '@ops-agent/core-db'

import type { WorkerHandle } from './types'

/** 周期性扫描到期定时任务并入队（Python worker 每 15s 一次）。 */
export function startScheduler(options: {
  db: OpsDatabase
  intervalMs?: number
  onError?: (error: unknown) => void
}): WorkerHandle {
  const interval = Math.max(1000, options.intervalMs ?? 15_000)
  let stopped = false
  let running = true
  const timer = setInterval(() => {
    if (stopped) return
    try {
      tickScheduledTasks(options.db)
    } catch (error) {
      options.onError?.(error)
    }
  }, interval)
  timer.unref?.()
  running = true

  return {
    get running() {
      return running
    },
    async stop() {
      stopped = true
      running = false
      clearInterval(timer)
    },
  }
}
