/* 由消息与运行推导对话轮次；纯函数，便于每个会话标签独立计算。 */

import type { MessageInfo, RunEventInfo, RunInfo } from '../api'
import { ACTIVE_STATUSES } from '../status'
import type { ConversationTurn } from './shared'

export type PaneSnapshot = {
  messages: MessageInfo[]
  runs: RunInfo[]
  runEventHistory: Record<string, RunEventInfo[]>
}

export type TurnViewData = {
  runs: RunInfo[]
  activeRun: RunInfo | null
  events: RunEventInfo[]
  runEventHistory: Record<string, RunEventInfo[]>
  interjectionMessageByRun: Map<string, MessageInfo>
  hasSessionActivity: boolean
  canEditLastMessage: boolean
  lastUserMessageId: number | null
}

export function buildInterjectionMap(
  messages: MessageInfo[],
  runs: RunInfo[],
): Map<string, MessageInfo> {
  const byId = new Map(messages.map((item) => [item.id, item]))
  const map = new Map<string, MessageInfo>()
  for (const run of runs) {
    if (run.status !== 'interjected' || run.question_message_id == null) continue
    const message = byId.get(run.question_message_id)
    if (message) map.set(run.id, message)
  }
  return map
}

export function queuedMessageIdsFromRuns(runs: RunInfo[]): Set<number> {
  const waiting = runs
    .filter(
      (run) => run.status === 'queued' && run.question_message_id != null,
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
  return new Set(
    (blocked ? waiting : waiting.slice(1))
      .map((run) => run.question_message_id)
      .filter((id): id is number => id != null),
  )
}

export function interjectedMessageIdsFromRuns(runs: RunInfo[]): Set<number> {
  return new Set(
    runs
      .filter((run) => run.status === 'interjected')
      .map((run) => run.question_message_id)
      .filter((id): id is number => id != null),
  )
}

export function buildTurnViewData(
  snapshot: PaneSnapshot,
  options: { canEditLastMessage?: boolean; lastUserMessageId?: number | null } = {},
): TurnViewData {
  return {
    runs: snapshot.runs,
    activeRun: null,
    events: [],
    runEventHistory: snapshot.runEventHistory,
    interjectionMessageByRun: buildInterjectionMap(
      snapshot.messages,
      snapshot.runs,
    ),
    hasSessionActivity: snapshot.runs.some((run) =>
      ACTIVE_STATUSES.has(run.status),
    ),
    canEditLastMessage: options.canEditLastMessage ?? false,
    lastUserMessageId: options.lastUserMessageId ?? null,
  }
}

export function turnsFromSnapshot(snapshot: PaneSnapshot): ConversationTurn[] {
  return buildConversationTurns(
    snapshot.messages,
    snapshot.runs,
    queuedMessageIdsFromRuns(snapshot.runs),
    interjectedMessageIdsFromRuns(snapshot.runs),
  )
}

export function buildConversationTurns(
  messages: MessageInfo[],
  runs: RunInfo[],
  queuedMessageIds: Set<number>,
  interjectedMessageIds: Set<number>,
): ConversationTurn[] {
  const runById = new Map(runs.map((run) => [run.id, run]))
  const turns: ConversationTurn[] = []
  const turnByUserId = new Map<number, ConversationTurn>()
  const turnBefore = (createdAt: string | null) => {
    const stamp = createdAt ? new Date(createdAt).getTime() : Number.POSITIVE_INFINITY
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
    // 插话消息不单独成轮，稍后并入它所属的问题
    if (interjectedMessageIds.has(item.id)) continue
    const turn: ConversationTurn = {
      userId: item.id,
      user: item,
      runs: [],
      assistants: [],
      interjections: [],
    }
    turns.push(turn)
    turnByUserId.set(item.id, turn)
  }

  for (const item of messages) {
    if (item.role !== 'user' || !interjectedMessageIds.has(item.id)) continue
    const turn = turnBefore(item.created_at)
    if (turn) {
      turn.interjections.push(item)
    } else {
      turns.push({
        userId: item.id,
        user: item,
        runs: [],
        assistants: [],
        interjections: [],
      })
    }
  }

  for (const run of runs) {
    let turn =
      (run.question_message_id != null
        ? turnByUserId.get(run.question_message_id)
        : undefined) ??
      (run.question_message_id == null
        ? turnBefore(run.created_at) ?? undefined
        : undefined)
    // 兜底：若活跃/刚创建的 run 已进入 runs 但其用户消息尚未拉回 messages，
    // 临时构造对应轮次，避免新运行在界面上完全隐身无反馈。
    if (
      !turn &&
      run.question_message_id != null &&
      !queuedMessageIds.has(run.question_message_id) &&
      !interjectedMessageIds.has(run.question_message_id)
    ) {
      turn = {
        userId: run.question_message_id,
        user: {
          id: run.question_message_id,
          role: 'user',
          content: run.question,
          attachment_ids: run.attachment_ids ?? [],
          attachments: [],
          run_id: null,
          usage: null,
          feedback: null,
          created_at: run.created_at,
        },
        runs: [],
        assistants: [],
        interjections: [],
      }
      turns.push(turn)
      turnByUserId.set(run.question_message_id, turn)
    }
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
}
