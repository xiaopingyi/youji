import {
  getRun,
  getScheduledTask,
  getSession,
  getWorkspace,
  type OpsDatabase,
} from '@ops-agent/core-db'

import type { createNotificationService } from './notifications-send'
import { redactText } from './redaction'

/** 与 Python `format_schedule_report` / `format_failure_report` 对齐。 */

function utcStamp(value: string | null | undefined): string {
  if (!value) return '-'
  const normalized = value.includes('T') ? value : value.replace(' ', 'T')
  const date = new Date(/(?:Z|[+-]\d{2}:\d{2})$/.test(normalized) ? normalized : `${normalized}Z`)
  if (Number.isNaN(date.getTime())) return '-'
  const pad = (item: number): string => String(item).padStart(2, '0')
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(
    date.getUTCHours(),
  )}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`
}

export function formatScheduleReport(input: {
  taskName: string
  status: string
  workspaceName?: string | null
  projectAlias?: string | null
  answer?: string | null
  error?: string | null
  runId: string
  finishedAt?: string | null
}): { title: string; content: string } {
  const statusText =
    input.status === 'succeeded'
      ? '成功'
      : input.status === 'failed'
        ? '失败'
        : input.status === 'cancelled'
          ? '已取消'
          : input.status
  const title = `定时任务${input.status === 'succeeded' ? '完成' : '异常'}：${input.taskName}`
  const lines = [
    `- 任务：${input.taskName}`,
    `- 状态：${statusText}`,
    `- 工作区：${input.workspaceName || '未绑定'}`,
    `- 环境：${input.projectAlias || '全部'}`,
    `- 完成时间：${utcStamp(input.finishedAt)}`,
    `- 运行 ID：${input.runId}`,
  ]
  if (input.error) {
    lines.push('', '错误信息：', input.error.slice(0, 1500))
  } else if (input.answer) {
    lines.push('', '巡检结论：', input.answer.slice(0, 3000))
  }
  lines.push('', '—— 由YOUJI自动发送')
  return { title, content: lines.join('\n') }
}

export function formatFailureReport(input: {
  sessionTitle?: string | null
  question: string
  error?: string | null
  runId: string
  finishedAt?: string | null
}): { title: string; content: string } {
  const title = 'YOUJI 运行失败'
  const lines = [
    `- 会话：${input.sessionTitle || '未命名会话'}`,
    `- 问题：${input.question.slice(0, 300)}`,
    `- 完成时间：${utcStamp(input.finishedAt)}`,
    `- 运行 ID：${input.runId}`,
    '',
    '错误信息：',
    (input.error || '未知错误').slice(0, 1500),
    '',
    '—— 由YOUJI自动发送',
  ]
  return { title, content: lines.join('\n') }
}

type NotificationService = ReturnType<typeof createNotificationService>

/** 运行结束后的通知：定时任务发巡检报告，其余失败运行按路由发送失败报告。 */
export async function notifyRunFinished(
  db: OpsDatabase,
  service: NotificationService,
  runId: string,
): Promise<void> {
  const run = getRun(db, runId)
  if (!run || !['succeeded', 'failed', 'cancelled'].includes(run.status)) return
  if (run.scheduledTaskId) {
    const task = getScheduledTask(db, run.scheduledTaskId)
    if (!task) return
    const workspace = task.workspaceId ? getWorkspace(db, task.workspaceId) : null
    const report = formatScheduleReport({
      taskName: task.name,
      status: run.status,
      workspaceName: workspace?.name ?? null,
      projectAlias: task.projectAlias,
      answer: run.answer,
      error: run.error ? redactText(run.error) : null,
      runId: run.id,
      finishedAt: run.finishedAt,
    })
    await service.notify('schedule', {
      ...report,
      channelIds: (task.notificationChannelIds as string[] | null) ?? [],
    })
    return
  }
  if (run.status !== 'failed') return
  const session = getSession(db, run.sessionId)
  const report = formatFailureReport({
    sessionTitle: session?.title ?? null,
    question: run.question,
    error: run.error ? redactText(run.error) : null,
    runId: run.id,
    finishedAt: run.finishedAt,
  })
  await service.notify('run_failed', report)
}
