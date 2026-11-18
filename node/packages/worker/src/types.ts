export interface WorkerOptions {
  db: any
  execute: (runId: string) => Promise<unknown>
  concurrency?: number
  pollIntervalMs?: number
  signal?: AbortSignal
  onError?: (error: unknown, run: unknown) => void
  /** 运行进入终态后回调（用于定时任务报告与失败通知）。 */
  onRunFinished?: (runId: string) => void | Promise<void>
}

export interface WorkerHandle {
  stop(): Promise<void>
  readonly running: boolean
}
