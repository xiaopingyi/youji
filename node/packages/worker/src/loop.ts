import { claimNextRun, type OpsDatabase, type RunRow } from '@ops-agent/core-db'

import { closeRemoteSessions, recordScheduledCompletion } from '@ops-agent/core-app'

import { maybeGoalContinue } from './goal'

import type { WorkerHandle, WorkerOptions } from './types'

export interface RunOnceOptions {
  db: OpsDatabase
  execute: (runId: string) => Promise<unknown>
  onError?: (error: unknown, run: RunRow) => void
  onRunFinished?: (runId: string) => void | Promise<void>
}

export async function runWorkerOnce(options: RunOnceOptions): Promise<RunRow | null> {
  const run = claimNextRun(options.db)
  if (!run) return null
  try {
    await options.execute(run.id)
    maybeGoalContinue(options.db, run.id)
  } catch (error) {
    options.onError?.(error, run)
  } finally {
    recordScheduledCompletion(options.db, run.id)
    await options.onRunFinished?.(run.id)
    closeRemoteSessions(run.id)
  }
  return run
}

export function startWorker(options: WorkerOptions): WorkerHandle {
  const concurrency = Math.max(1, options.concurrency ?? 1)
  const interval = Math.max(10, options.pollIntervalMs ?? 1000)
  const inFlight = new Set<Promise<void>>()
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

  const fill = (): void => {
    while (!stopped && inFlight.size < concurrency) {
      let run: RunRow | null
      try {
        run = claimNextRun(options.db)
      } catch (error) {
        // 数据库短暂锁定不应结束进程；下一轮轮询继续尝试。
        console.warn('[worker] 领取运行失败：', error instanceof Error ? error.message : error)
        return
      }
      if (!run) return
      let taskRef: Promise<void> | null = null
      const task: Promise<void> = (async () => {
        try {
          await options.execute(run.id)
          maybeGoalContinue(options.db, run.id)
        } catch (error) {
          options.onError?.(error, run)
        } finally {
          recordScheduledCompletion(options.db, run.id)
          try {
            await options.onRunFinished?.(run.id)
          } finally {
            closeRemoteSessions(run.id)
            if (taskRef !== null) inFlight.delete(taskRef)
          }
        }
      })()
      taskRef = task
      inFlight.add(task)
    }
  }

  const loop = (async () => {
    while (!stopped) {
      fill()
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
      await Promise.all([...inFlight])
      running = false
    },
  }

  if (options.signal) {
    if (options.signal.aborted) void handle.stop()
    else options.signal.addEventListener('abort', () => void handle.stop(), { once: true })
  }

  return handle
}
