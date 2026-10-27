/* 会话视图派生：活动会话、对话轮次、分组与检查器数据。 */

import { useMemo } from 'react'

import type {
  AttachmentInfo,
  AvailableModelInfo,
  ExternalToolsConfig,
  MessageInfo,
  RunEventInfo,
  RunInfo,
  ServerTargetInfo,
  SessionInfo,
  SettingsStatus,
  WorkspaceInfo,
} from '../api'
import { buildRunPlan } from '../runPlan'
import { ACTIVE_STATUSES } from '../status'
import {
  PERMISSION_OPTIONS,
  type ConversationRunGroup,
  type ConversationTurn,
  type MessageHistoryTurn,
} from './shared'

export function useSessionViews({
  sessions,
  activeSessionId,
  runs,
  activeRun,
  events,
  messages,
  busy,
  question,
  sessionStatusFilter,
  workspaces,
  workspaceId,
  projectAlias,
  projects,
  attachments,
  selectedRunId,
  sessionModelId,
  models,
  setupStatus,
  externalTools,
  permissionMode,
  runEventHistory,
}: {
  sessions: SessionInfo[]
  activeSessionId: string | null
  runs: RunInfo[]
  activeRun: RunInfo | null
  events: RunEventInfo[]
  messages: MessageInfo[]
  busy: boolean
  question: string
  sessionStatusFilter: 'all' | 'active' | 'unread'
  workspaces: WorkspaceInfo[]
  workspaceId: string | null
  projectAlias: string
  projects: ServerTargetInfo[]
  attachments: AttachmentInfo[]
  selectedRunId: string | null
  sessionModelId: string
  models: AvailableModelInfo[]
  setupStatus: SettingsStatus | null
  externalTools: ExternalToolsConfig | null
  permissionMode: string
  runEventHistory: Record<string, RunEventInfo[]>
}) {
  const activeSession = sessions.find((session) => session.id === activeSessionId) ?? null
  const activeRunInSession =
    runs.find(
      (run) =>
        run.status === 'running' ||
        run.status === 'waiting_approval' ||
        run.status === 'waiting_client_tool',
    ) ?? null
  const hasActiveOrQueuedRuns = runs.some(
    (run) =>
      run.status === 'queued' ||
      run.status === 'running' ||
      run.status === 'waiting_approval' ||
      run.status === 'waiting_client_tool',
  )
  const activeRunPlan = useMemo(
    () => buildRunPlan(events, activeRun),
    [activeRun, events],
  )
  const lastUserMessageId = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index].role === 'user') return messages[index].id
    }
    return null
  }, [messages])
  const lastUserRun = useMemo(
    () =>
      lastUserMessageId === null
        ? null
        : runs.find(
            (run) => run.question_message_id === lastUserMessageId,
          ) ?? null,
    [lastUserMessageId, runs],
  )
  const canEditLastMessage = Boolean(
    lastUserMessageId !== null &&
      !hasActiveOrQueuedRuns &&
      lastUserRun?.status === 'cancelled',
  )
  const hasSessionActivity =
    Boolean(activeRun && ACTIVE_STATUSES.has(activeRun.status)) ||
    runs.some((run) => ACTIVE_STATUSES.has(run.status))
  const showStopAction =
    Boolean(activeSessionId) &&
    (hasSessionActivity || busy) &&
    !question.trim()
  const queuedRuns = useMemo(() => {
    const waiting = runs
      .filter(
        (run) =>
          run.status === 'queued' && run.question_message_id != null,
      )
      .sort((left, right) => {
        const leftSeq = left.question_message_id ?? 0
        const rightSeq = right.question_message_id ?? 0
        if (leftSeq !== rightSeq) return leftSeq - rightSeq
        return (
          new Date(left.created_at || 0).getTime() -
          new Date(right.created_at || 0).getTime()
        )
      })
    // 没有真正在跑的任务时，队首 queued 就是即将执行的当前消息，直接留在对话里
    const blocked = runs.some(
      (run) =>
        run.status === 'running' ||
        run.status === 'waiting_approval' ||
        run.status === 'waiting_client_tool',
    )
    return blocked ? waiting : waiting.slice(1)
  }, [runs])
  const queuedMessageIds = useMemo(
    () =>
      new Set(
        queuedRuns
          .map((run) => run.question_message_id)
          .filter((id): id is number => id != null),
      ),
    [queuedRuns],
  )
  const conversationTurns = useMemo<ConversationTurn[]>(() => {
    const runById = new Map(runs.map((run) => [run.id, run]))
    const turns: ConversationTurn[] = []
    const turnByUserId = new Map<number, ConversationTurn>()
    const turnBefore = (createdAt: string | null) => {
      const stamp = createdAt
        ? new Date(createdAt).getTime()
        : Number.POSITIVE_INFINITY
      let target: ConversationTurn | null = null
      for (const turn of turns) {
        const turnStamp = turn.user.created_at
          ? new Date(turn.user.created_at).getTime()
          : 0
        if (turnStamp <= stamp) target = turn
      }
      return target
    }

    for (const item of messages) {
      if (queuedMessageIds.has(item.id) || item.role !== 'user') continue
      const turn: ConversationTurn = {
        userId: item.id,
        user: item,
        runs: [],
        assistants: [],
      }
      turns.push(turn)
      turnByUserId.set(item.id, turn)
    }

    for (const run of runs) {
      const turn =
        (run.question_message_id != null
          ? turnByUserId.get(run.question_message_id)
          : undefined) ??
        (run.question_message_id == null
          ? turnBefore(run.created_at) ?? undefined
          : undefined)
      if (turn) turn.runs.push({ run, assistants: [] })
    }
    for (const turn of turns) {
      turn.runs.sort(
        (left, right) =>
          new Date(left.run.created_at || 0).getTime() -
          new Date(right.run.created_at || 0).getTime(),
      )
    }

    for (const item of messages) {
      if (item.role !== 'assistant') continue
      const run = item.run_id ? runById.get(item.run_id) : undefined
      const turn =
        (run?.question_message_id != null
          ? turnByUserId.get(run.question_message_id)
          : undefined) ??
        (run ? turnBefore(run.created_at) ?? undefined : undefined) ??
        turns[turns.length - 1]
      if (!turn) continue
      const group = run
        ? turn.runs.find((entry) => entry.run.id === run.id)
        : undefined
      if (group) group.assistants.push(item)
      else turn.assistants.push(item)
    }

    return turns
  }, [messages, queuedMessageIds, runs])
  const historyTurns = useMemo<MessageHistoryTurn[]>(
    () =>
      conversationTurns.map((turn) => {
        const assistants = [...turn.assistants]
        turn.runs.forEach((entry) => assistants.push(...entry.assistants))
        assistants.sort((left, right) => left.id - right.id)
        return {
          userId: turn.userId,
          user: turn.user,
          assistant: assistants[assistants.length - 1] ?? null,
        }
      }),
    [conversationTurns],
  )
  const sessionCounts = useMemo(
    () => ({
      all: sessions.length,
      active: sessions.filter(
        (session) =>
          session.last_run_status &&
          ACTIVE_STATUSES.has(session.last_run_status),
      ).length,
      unread: sessions.filter((session) => session.unread).length,
    }),
    [sessions],
  )
  const filteredSessions = useMemo(() => {
    let scoped = sessions
    if (sessionStatusFilter === 'active') {
      scoped = scoped.filter(
        (session) =>
          session.last_run_status &&
          ACTIVE_STATUSES.has(session.last_run_status),
      )
    } else if (sessionStatusFilter === 'unread') {
      scoped = scoped.filter((session) => session.unread)
    }
    return scoped
  }, [sessions, sessionStatusFilter])
  const sessionGroups = useMemo(() => {
    const grouped = new Map<
      string,
      { workspaceId: string | null; sessions: SessionInfo[] }
    >()
    for (const session of filteredSessions) {
      const workspaceId = session.workspace_id || null
      const key = workspaceId || '__unassigned__'
      const entry = grouped.get(key)
      if (entry) entry.sessions.push(session)
      else grouped.set(key, { workspaceId, sessions: [session] })
    }
    const order = new Map<string, number>()
    filteredSessions.forEach((session, index) => {
      const key = session.workspace_id || '__unassigned__'
      if (!order.has(key)) order.set(key, index)
    })
    return [...grouped.entries()]
      .map(([key, entry]) => {
        const workspace = entry.workspaceId
          ? workspaces.find((item) => item.id === entry.workspaceId) ?? null
          : null
        return {
          key,
          workspaceId: entry.workspaceId,
          workspace,
          name:
            workspace?.name ||
            (entry.workspaceId ? `未知工作区 · ${entry.workspaceId}` : '未归类'),
          sessions: entry.sessions,
        }
      })
      .sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0))
  }, [filteredSessions, workspaces])
  const contextWorkspaceId = activeSession ? activeSession.workspace_id : workspaceId
  const activeWorkspace =
    workspaces.find((workspace) => workspace.id === contextWorkspaceId) ?? null
  const activeWorkspaceLabel = activeWorkspace?.name || (contextWorkspaceId ? contextWorkspaceId : '未归类')
  const activeEnvironment = projectAlias
    ? projects.find((project) => project.alias === projectAlias) ?? null
    : null
  const sessionAttachments = useMemo(() => {
    const byId = new Map<string, AttachmentInfo>()
    for (const attachment of attachments) byId.set(attachment.id, attachment)
    for (const item of messages) {
      for (const attachment of item.attachments) byId.set(attachment.id, attachment)
    }
    return Array.from(byId.values())
  }, [attachments, messages])

  const inspectedRun = runs.find((run) => run.id === selectedRunId) || activeRun
  const inspectedEvents = inspectedRun?.id === activeRun?.id
    ? events
    : inspectedRun ? runEventHistory[inspectedRun.id] || [] : []


  return {
    activeSession,
    activeRunInSession,
    hasActiveOrQueuedRuns,
    activeRunPlan,
    lastUserMessageId,
    lastUserRun,
    canEditLastMessage,
    hasSessionActivity,
    showStopAction,
    queuedRuns,
    queuedMessageIds,
    conversationTurns,
    historyTurns,
    sessionCounts,
    filteredSessions,
    sessionGroups,
    contextWorkspaceId,
    activeWorkspace,
    activeWorkspaceLabel,
    activeEnvironment,
    sessionAttachments,
    inspectedRun,
    inspectedEvents,
  }
}
