/**
 * 优雅关闭。
 *
 * 目标：容器 `docker stop`（SIGTERM）时，做到
 * 1. 先停止接收新请求（health 仍返回 draining，让负载均衡摘流量）
 * 2. 把在途 run 标记为 cancelled（区别于启动时补救的"中断/failed"）
 * 3. 清理各定时器、连接池、SQLite WAL
 * 4. 超时兜底强退，避免 Docker 10 秒后 SIGKILL 导致 WAL 未落盘
 *
 * 不引入新依赖：用 node 原生信号 + 简单状态机。
 */

import { and, eq, inArray } from 'drizzle-orm'

import { approvals, runs, sessions, type OpsDatabase } from '@ops-agent/core-db'

export type ShutdownPhase = 'running' | 'draining' | 'stopped'

let phase: ShutdownPhase = 'running'

export function shutdownPhase(): ShutdownPhase {
  return phase
}

/** 仅用于测试：把模块级状态复位，避免用例之间相互影响。 */
export function resetShutdownPhase(): void {
  phase = 'running'
}

/** readiness 探针用：draining 之后应让编排层把流量摘走。 */
export function isDraining(): boolean {
  return phase !== 'running'
}

export interface CancelInFlightResult {
  runs: number
  approvals: number
  sessions: number
}

/**
 * 把在途 run 标记为 cancelled。
 *
 * 与 `recoverInterruptedRuns` 的区别：
 * - 这里是**主动**停止（用户 docker stop / 重启），标记 cancelled 并写明原因；
 * - 启动时那个是**意外**中断（进程被杀、崩溃），标记 failed。
 * 语义分开，用户回看会话时能区分"我停的"和"它崩的"。
 */
export function cancelInFlightRuns(
  db: OpsDatabase,
  reason = '服务停止，运行已取消',
): CancelInFlightResult {
  const timestamp = new Date()
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d{3}Z$/, '')

  const inFlight = db
    .select({ id: runs.id, sessionId: runs.sessionId })
    .from(runs)
    .where(inArray(runs.status, ['queued', 'running', 'waiting_approval', 'waiting_client_tool']))
    .all()

  if (inFlight.length === 0) return { runs: 0, approvals: 0, sessions: 0 }

  const ids = inFlight.map((row) => row.id)

  db.update(runs)
    .set({ status: 'cancelled', error: reason, finishedAt: timestamp })
    .where(inArray(runs.id, ids))
    .run()

  const rejectedApprovals = db
    .update(approvals)
    .set({ status: 'rejected', decidedBy: 'system:shutdown', decidedAt: timestamp })
    .where(and(inArray(approvals.runId, ids), eq(approvals.status, 'pending')))
    .run()

  // 会话侧栏读 sessions.last_run_status，不同步会一直显示"运行中"。
  const sessionIds = [...new Set(inFlight.map((row) => row.sessionId))]
  for (const sessionId of sessionIds) {
    db.update(sessions)
      .set({ lastRunStatus: 'cancelled' })
      .where(eq(sessions.id, sessionId))
      .run()
  }

  return {
    runs: inFlight.length,
    approvals: Number(rejectedApprovals.changes ?? 0),
    sessions: sessionIds.length,
  }
}

export interface GracefulShutdownOptions {
  db: OpsDatabase
  /** 停 worker、关连接池等。应自行处理错误，不要抛。 */
  cleanup: () => Promise<void>
  /** 总超时；超过则强退。默认 8 秒（Docker 默认 10 秒 SIGKILL）。 */
  timeoutMs?: number
  log?: (message: string) => void
  exit?: (code: number) => void
}

/**
 * 注册 SIGTERM / SIGINT，返回一个可手动触发的 shutdown 函数（测试用）。
 * 重复信号只执行一次，避免清理逻辑并发跑。
 */
export function installGracefulShutdown(options: GracefulShutdownOptions): () => Promise<void> {
  const timeoutMs = options.timeoutMs ?? 8000
  const log = options.log ?? ((message: string) => console.log(message))
  const exit = options.exit ?? ((code: number) => process.exit(code))
  let running: Promise<void> | null = null

  const shutdown = async (): Promise<void> => {
    if (running !== null) return running
    running = (async () => {
      phase = 'draining'
      log('[shutdown] 收到停止信号：停止接收新任务')

      const timer = setTimeout(() => {
        log(`[shutdown] 超过 ${timeoutMs}ms 未完成，强制退出`)
        exit(1)
      }, timeoutMs)
      // 不阻止进程退出：超时兜底才是主路径。
      if (typeof timer.unref === 'function') timer.unref()

      try {
        const cancelled = cancelInFlightRuns(options.db)
        if (cancelled.runs > 0) {
          log(
            `[shutdown] 已取消 ${cancelled.runs} 个在途运行（涉及 ${cancelled.sessions} 个会话）`,
          )
        }
      } catch (error) {
        log(`[shutdown] 取消在途运行失败：${(error as Error).message}`)
      }

      try {
        await options.cleanup()
      } catch (error) {
        log(`[shutdown] 清理失败：${(error as Error).message}`)
      }

      clearTimeout(timer)
      phase = 'stopped'
      log('[shutdown] 已停止')
      exit(0)
    })()
    return running
  }

  process.on('SIGTERM', () => void shutdown())
  process.on('SIGINT', () => void shutdown())

  return shutdown
}
