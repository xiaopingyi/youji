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
import {
  buildConversationTurns,
  interjectedMessageIdsFromRuns,
  queuedMessageIdsFromRuns,
} from './sessionTurns'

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
    Boolean(activeSessionId) && (hasSessionActivity || busy)
  const queuedRuns = useMemo(() => {
    const waiting = runs
      .filter(
        (run) =>
          run.status === 'queued' && run.question_message_id != null,
      )
      .sort((left, right) => {
        const time =
          new Date(left.created_at || 0).getTime() -
          new Date(right.created_at || 0).getTime()
        if (time !== 0) return time
        return left.id.localeCompare(right.id)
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
    () => queuedMessageIdsFromRuns(runs),
    [runs],
  )
  const interjectedMessageIds = useMemo(
    () => interjectedMessageIdsFromRuns(runs),
    [runs],
  )
  const conversationTurns = useMemo<ConversationTurn[]>(
    () =>
      buildConversationTurns(
        messages,
        runs,
        queuedMessageIds,
        interjectedMessageIds,
      ),
    [interjectedMessageIds, messages, queuedMessageIds, runs],
  )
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
    const order = new Map(workspaces.map((workspace, index) => [workspace.id, index]))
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
      .sort((a, b) => {
        if (!a.workspaceId || !b.workspaceId) {
          if (!a.workspaceId && !b.workspaceId) return 0
          return a.workspaceId ? 1 : -1
        }
        return (
          (order.get(a.workspaceId) ?? Number.MAX_SAFE_INTEGER) -
          (order.get(b.workspaceId) ?? Number.MAX_SAFE_INTEGER)
        )
      })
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
