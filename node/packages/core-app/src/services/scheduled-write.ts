import { desc, eq } from 'drizzle-orm'

import {
  createScheduledTask,
  deleteScheduledTask,
  getAgent,
  getAgentVersion,
  getNotificationChannel,
  getScheduledTask,
  getServerTargetByAlias,
  getWorkspace,
  runs as runsTable,
  updateScheduledTask,
  type OpsDatabase,
  type RunRow,
  type ScheduledTaskInput,
  type ScheduledTaskPatch,
  type ScheduledTaskRow,
} from '@ops-agent/core-db'

import { RpcError } from '@ops-agent/rpc'

import { CronError, nextRunAt, sqliteTime, validateCron } from './cron'
import { enqueueScheduledRun } from './scheduled-runner'
import { scheduledRunView, scheduledTaskView, type ScheduledTaskView } from './scheduled-view'

/**
 * 定时任务写入 Application Service（RPC Goal R1）。
 *
 * 覆盖 tasks 写路径、手动触发与 runs.list（按 scheduledTaskId 查历史运行）。
 * 语义对齐 Python automation 路由：cron 400 校验、绑定资源 400/404/409、
 * 启用时维护 next_run_at，手动触发真实入队 session+run。
 */

export interface ScheduledTaskRunResult {
  taskId: string
  runId: string
  sessionId: string
  status: string
}

export interface ScheduledWriteService {
  tasks: {
    create(input: ScheduledTaskInput): ScheduledTaskView
    update(taskId: string, patch: Partial<ScheduledTaskInput>): ScheduledTaskView
    remove(taskId: string): { id: string; deleted: true }
    run(taskId: string): ScheduledTaskRunResult
  }
  runs: {
    list(taskId: string): ReturnType<typeof scheduledRunView>[]
  }
}

function httpError(statusCode: number, message: string): Error {
  const code =
    statusCode === 404 ? 'not_found' : statusCode === 409 ? 'conflict' : 'invalid_argument'
  const error = new RpcError(code, message)
  // REST 侧沿用 Python 的状态码（cron 400、绑定资源 400/404/409）。
  ;(error as { statusCode?: number }).statusCode = statusCode
  return error
}

function notFound(message: string): Error {
  return httpError(404, message)
}

function invalid(message: string): Error {
  return httpError(422, message)
}

function requireText(value: string | null | undefined, message: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) throw invalid(message)
  return text
}

function checkedCron(expression: string | null | undefined): string {
  try {
    return validateCron(String(expression ?? ''))
  } catch (error) {
    if (error instanceof CronError) throw httpError(400, error.message)
    throw error
  }
}

/** Python `_agent_ref`：未发布智能体不能绑定任务。 */
function agentRef(
  db: OpsDatabase,
  agentId: string | null | undefined,
): { agentId: string | null; agentVersionId: string | null } {
  const id = typeof agentId === 'string' ? agentId.trim() : ''
  if (!id) return { agentId: null, agentVersionId: null }
  const agent = getAgent(db, id)
  if (!agent) throw notFound('智能体不存在')
  if (!agent.publishedVersionId) {
    throw httpError(409, '智能体尚未发布，无法绑定定时任务')
  }
  return { agentId: agent.id, agentVersionId: agent.publishedVersionId }
}

function workspaceRef(db: OpsDatabase, workspaceId: string | null | undefined): string | null {
  const id = typeof workspaceId === 'string' ? workspaceId.trim() : ''
  if (!id) return null
  const workspace = getWorkspace(db, id)
  if (!workspace) throw httpError(400, '工作区不存在')
  if (!workspace.enabled) throw httpError(400, '工作区已停用')
  return id
}

function projectRef(db: OpsDatabase, alias: string | null | undefined): string | null {
  const value = typeof alias === 'string' ? alias.trim() : ''
  if (!value) return null
  const target = getServerTargetByAlias(db, value)
  if (!target || !target.enabled) {
    throw httpError(400, `环境 ${value} 未配置或已禁用`)
  }
  return value
}

function channelRefs(db: OpsDatabase, values: string[] | null | undefined): string[] {
  const result: string[] = []
  for (const raw of values ?? []) {
    const channelId = String(raw).trim()
    if (!channelId || result.includes(channelId)) continue
    if (!getNotificationChannel(db, channelId)) {
      throw httpError(400, `通知渠道 ${channelId} 不存在`)
    }
    result.push(channelId)
  }
  return result
}

function localStamp(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
}

export function createScheduledWriteService(db: OpsDatabase): ScheduledWriteService {
  function requireTask(taskId: string): ScheduledTaskRow {
    const row = getScheduledTask(db, taskId)
    if (!row) throw notFound('定时任务不存在')
    return row
  }

  /** 入队 session+run 并回写任务最近运行信息（Python `enqueue_task_now`）。 */
  function enqueueNow(task: ScheduledTaskRow): ScheduledTaskRunResult {
    const { sessionId, run } = enqueueScheduledRun(db, task)
    return { taskId: task.id, runId: run.id, sessionId, status: run.status }
  }

  return {
    tasks: {
      create(input) {
        const name = requireText(input.name, 'name 不能为空')
        const prompt = requireText(input.prompt, 'prompt 不能为空')
        const cron = checkedCron(requireText(input.cronExpression, 'cronExpression 不能为空'))
        const agent = agentRef(db, input.agentId)
        const workspaceId = workspaceRef(db, input.workspaceId)
        const projectAlias = projectRef(db, input.projectAlias)
        const channelIds = channelRefs(db, input.notificationChannelIds)
        const enabled = input.enabled ?? true
        const row = createScheduledTask(db, {
          name,
          prompt,
          cronExpression: cron,
          agentId: agent.agentId,
          agentVersionId: agent.agentVersionId,
          workspaceId,
          projectAlias,
          notificationChannelIds: channelIds,
          enabled,
          nextRunAt: enabled ? sqliteTime(nextRunAt(cron)) : null,
        })
        return scheduledTaskView(db, row)
      },
      update(taskId, patch) {
        const current = requireTask(taskId)
        const values: ScheduledTaskPatch = {}
        if (patch.name !== undefined) values.name = requireText(patch.name, 'name 不能为空')
        if (patch.prompt !== undefined) {
          values.prompt = requireText(patch.prompt, 'prompt 不能为空')
        }
        let cron = current.cronExpression
        let cronChanged = false
        if (patch.cronExpression !== undefined) {
          cron = checkedCron(patch.cronExpression)
          values.cronExpression = cron
          cronChanged = true
        }
        if (patch.agentId !== undefined) {
          const agent = agentRef(db, patch.agentId)
          values.agentId = agent.agentId
          values.agentVersionId = agent.agentVersionId
        }
        if (patch.workspaceId !== undefined) {
          values.workspaceId = workspaceRef(db, patch.workspaceId)
        }
        if (patch.projectAlias !== undefined) {
          values.projectAlias = projectRef(db, patch.projectAlias)
        }
        if (patch.notificationChannelIds !== undefined) {
          values.notificationChannelIds = channelRefs(db, patch.notificationChannelIds)
        }
        const enabled = patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled
        if (patch.enabled !== undefined) values.enabled = enabled
        if (!enabled) {
          values.nextRunAt = null
        } else if (cronChanged || patch.enabled !== undefined || !current.nextRunAt) {
          values.nextRunAt = sqliteTime(nextRunAt(cron))
        }
        const row = updateScheduledTask(db, taskId, values)
        if (!row) throw notFound('定时任务不存在')
        return scheduledTaskView(db, row)
      },
      remove(taskId) {
        if (!deleteScheduledTask(db, taskId)) throw notFound('定时任务不存在')
        return { id: taskId, deleted: true }
      },
      run(taskId) {
        const task = requireTask(taskId)
        if (task.agentId) {
          if (!task.agentVersionId || !getAgentVersion(db, task.agentVersionId)) {
            throw httpError(409, '绑定的智能体版本不可用，请重新保存任务')
          }
        }
        workspaceRef(db, task.workspaceId)
        projectRef(db, task.projectAlias)
        return enqueueNow(task)
      },
    },
    runs: {
      list(taskId) {
        const id = requireText(taskId, 'taskId 不能为空')
        return db
          .select()
          .from(runsTable)
          .where(eq(runsTable.scheduledTaskId, id))
          .orderBy(desc(runsTable.createdAt), desc(runsTable.id))
          .all()
          .map((row) => scheduledRunView(row as RunRow))
      },
    },
  }
}
