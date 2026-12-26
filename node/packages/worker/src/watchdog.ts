import {
  appendRunEvent,
  cancelRun,
  finishRun,
  latestRunEventAt,
  listActiveRuns,
  type OpsDatabase,
} from '@ops-agent/core-db'

import type { WorkerHandle } from './types'

/** 解析 SQLite UTC 时间字符串（无时区后缀按 UTC）。 */
function parseUtc(value: string | null | undefined): number | null {
  if (!value) return null
  const normalized = value.includes('T') ? value : value.replace(' ', 'T')
  const date = new Date(/(?:Z|[+-]\d{2}:\d{2})$/.test(normalized) ? normalized : `${normalized}Z`)
  return Number.isNaN(date.getTime()) ? null : date.getTime()
}

/**
 * 终止长时间没有进展的 running 运行（Python `fail_stalled_runs`）。
 * 只处理 running；等待审批/客户端工具的运行由各自超时机制收尾。
 */
export function failStalledRuns(
  db: OpsDatabase,
  staleSeconds: number,
  now: number = Date.now(),
): number {
  if (staleSeconds <= 0) return 0
  let failed = 0
  for (const run of listActiveRuns(db)) {
    if (run.status !== 'running') continue
    const lastAt =
      parseUtc(latestRunEventAt(db, run.id)) ?? parseUtc(run.startedAt) ?? parseUtc(run.createdAt)
    if (lastAt === null) continue
    const idleSeconds = (now - lastAt) / 1000
    if (idleSeconds < staleSeconds) continue
    const minutes = Math.max(1, Math.floor(staleSeconds / 60))
    const message = `运行超过 ${minutes} 分钟没有新的进展，已自动停止`
    try {
      // 先标记 cancelRequested 让在途循环/工具尽快中止，再落终态，避免后台继续执行后覆写状态。
      cancelRun(db, run.id)
      appendRunEvent(db, run.id, 'error', { message })
      finishRun(db, run.id, { status: 'failed', error: message })
      failed += 1
    } catch {
      // 单条收尾失败不影响其他运行。
    }
  }
  return failed
}

/** 每 20s 扫描一次卡死运行（Python watchdog 口径）。 */
export function startStaleRunWatchdog(options: {
  db: OpsDatabase
  staleSeconds?: number
  intervalMs?: number
  onError?: (error: unknown) => void
}): WorkerHandle {
  const staleSeconds = Math.max(0, options.staleSeconds ?? 600)
  const interval = Math.max(1000, options.intervalMs ?? 20_000)
  let stopped = false
  let running = true
  const timer = setInterval(() => {
    if (stopped || staleSeconds <= 0) return
    try {
      failStalledRuns(options.db, staleSeconds)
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
