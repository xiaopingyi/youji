import type { ToolExecution } from '@ops-agent/core-agent'
import {
  appendRunEvent,
  createRun,
  createSession,
  getAgent,
  getRun,
  getSession,
  taskStates,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

import { COMMAND_PLAN_TOOL, acknowledgePlan } from '../command-plan'
import { setGoalState, setPlanState } from '../goal'
import type { ToolDeps, ToolHandler } from './types'

export function taskHandlers(deps: ToolDeps): Record<string, ToolHandler> {
  return {
    [COMMAND_PLAN_TOOL]: async (_tool, arguments_) => {
      try {
        return { content: acknowledgePlan(arguments_) }
      } catch (error) {
        return { content: error instanceof Error ? error.message : String(error), isError: true }
      }
    },
    update_plan: async (_tool, arguments_, { runId }) =>
      updatePlan(deps.db, runId, arguments_),
    complete_goal: async (_tool, arguments_, { runId }) =>
      completeGoal(deps.db, runId, arguments_),
    dispatch_subagent: async (_tool, arguments_, { runId }) =>
      dispatchSubagent(deps.db, runId, arguments_),
    check_subagent: async (_tool, arguments_, { runId }) =>
      checkSubagent(deps.db, runId, arguments_),
  }
}

function updatePlan(
  db: OpsDatabase,
  runId: string | null,
  args: Record<string, unknown>,
): ToolExecution {
  const raw = Array.isArray(args.items) ? args.items : []
  const items = raw
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item) => ({
      title: String(item.title ?? '').trim(),
      status: String(item.status ?? 'pending'),
    }))
    .filter((item) => item.title && ['pending', 'in_progress', 'completed'].includes(item.status))
    .slice(0, 8)
  if (items.length === 0) return { content: 'items 至少包含一个有效步骤', isError: true }
  if (items.filter((item) => item.status === 'in_progress').length > 1) {
    return { content: '同一时间最多一个 in_progress 步骤', isError: true }
  }
  if (!runId) return { content: '缺少运行上下文', isError: true }
  const run = getRun(db, runId)
  const session = run ? getSession(db, run.sessionId) : null
  if (!session) return { content: '运行或会话不存在', isError: true }
  const state = db.select().from(taskStates).where(eq(taskStates.sessionId, session.id)).get()
  const gateRequired = Boolean(session.planApproval) && !Boolean(state?.planApproved)
  setPlanState(db, session.id, items, gateRequired)
  return { content: '待办清单已更新' }
}

function completeGoal(
  db: OpsDatabase,
  runId: string | null,
  args: Record<string, unknown>,
): ToolExecution {
  const summary = String(args.summary ?? '')
    .trim()
    .slice(0, 2000)
  if (!summary) return { content: 'summary 不能为空', isError: true }
  if (!runId) return { content: '缺少运行上下文', isError: true }
  const run = getRun(db, runId)
  const session = run ? getSession(db, run.sessionId) : null
  if (!run || !session) return { content: '运行或会话不存在', isError: true }
  if (!session.goalMode) return { content: '当前会话未开启目标模式', isError: true }
  appendRunEvent(db, runId, 'goal_completed', {
    summary,
    evidence: String(args.evidence ?? '')
      .trim()
      .slice(0, 4000),
  })
  const existing = db.select().from(taskStates).where(eq(taskStates.sessionId, session.id)).get()
  setGoalState(db, session.id, {
    status: 'completed',
    rounds: Number(existing?.goalRounds ?? 0),
    maxRounds: Number(existing?.goalMaxRounds ?? session.goalMaxRounds ?? 10),
    summary,
    runId,
  })
  return { content: `目标已完成：${summary}` }
}

function dispatchSubagent(
  db: OpsDatabase,
  parentRunId: string | null,
  args: Record<string, unknown>,
): ToolExecution {
  const agentId = String(args.agent_id ?? '').trim()
  const task = String(args.task ?? '').trim()
  if (!agentId || !task) return { content: 'agent_id 和 task 不能为空', isError: true }
  if (task.length > 4000) return { content: 'task 不能超过 4000 字符', isError: true }
  const agent = getAgent(db, agentId)
  if (!agent) return { content: `智能体不存在：${agentId}`, isError: true }
  if (!agent.publishedVersionId) {
    return { content: `智能体《${agent.name}》尚未发布，不能调度`, isError: true }
  }
  if (!parentRunId) return { content: '缺少父运行上下文', isError: true }
  const parent = getRun(db, parentRunId)
  const parentSession = parent ? getSession(db, parent.sessionId) : null
  if (!parentSession) return { content: '父会话不存在', isError: true }

  const childSession = createSession(db, {
    title: `子任务 · ${agent.name}`,
    modelProviderId: parentSession.modelProviderId,
    modelEntryId: parentSession.modelEntryId,
    permissionMode: parentSession.permissionMode,
    workspaceId: parentSession.workspaceId,
    shareMemory: parentSession.shareMemory,
  })
  const childRun = createRun(db, {
    sessionId: childSession.id,
    question: task,
    agentVersionId: agent.publishedVersionId,
    parentRunId,
    readOnly: parent?.readOnly ?? false,
  })
  appendRunEvent(db, parentRunId, 'subagent_dispatched', {
    agent_id: agent.id,
    agent_name: agent.name,
    child_run_id: childRun.id,
    child_session_id: childSession.id,
    task: task.slice(0, 500),
  })
  return {
    content:
      `已派发后台子智能体。\nagent：${agent.name}\nchild_run_id：${childRun.id}\n` +
      `child_session_id：${childSession.id}\n子任务会独立执行；需要结果时调用 check_subagent。`,
  }
}

function checkSubagent(
  db: OpsDatabase,
  parentRunId: string | null,
  args: Record<string, unknown>,
): ToolExecution {
  const childRunId = String(args.run_id ?? '').trim()
  if (!childRunId) return { content: 'run_id 不能为空', isError: true }
  const child = getRun(db, childRunId)
  if (!child || child.parentRunId !== parentRunId) {
    return { content: '只能查询当前运行派发的子任务', isError: true }
  }
  const lines = [
    `子任务状态：${child.status}`,
    `child_run_id：${child.id}`,
    `child_session_id：${child.sessionId}`,
  ]
  if (child.answer) lines.push(`最终答复：\n${child.answer.slice(0, 8000)}`)
  return { content: lines.join('\n') }
}
