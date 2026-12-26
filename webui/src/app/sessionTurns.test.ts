import { describe, expect, it } from 'vitest'

import type { MessageInfo, RunInfo } from '../api'
import {
  buildConversationTurns,
  buildInterjectionMap,
  buildTurnViewData,
  interjectedMessageIdsFromRuns,
  queuedMessageIdsFromRuns,
  turnsFromSnapshot,
} from './sessionTurns'

function makeMessage(overrides: Partial<MessageInfo> & { id: number; role: 'user' | 'assistant' }): MessageInfo {
  return {
    content: '',
    attachment_ids: [],
    attachments: [],
    run_id: null,
    usage: null,
    feedback: null,
    created_at: '2026-11-24T10:00:00.000Z',
    ...overrides,
  }
}

function makeRun(overrides: Partial<RunInfo> & { id: string; status: string }): RunInfo {
  return {
    session_id: 's-1',
    question: '排查问题',
    question_message_id: null,
    answer: null,
    error: null,
    cancel_requested: false,
    agent_version_id: null,
    attachment_ids: [],
    created_at: '2026-11-24T10:00:00.000Z',
    started_at: null,
    finished_at: null,
    ...overrides,
  }
}

describe('sessionTurns 状态机与轮次推导', () => {
  it('预算继续后若新 run 先于 messages 到达，仍兜底构造轮次展示执行过程（不隐身）', () => {
    const messages: MessageInfo[] = [
      makeMessage({ id: 10, role: 'user', content: '继续吧', created_at: '2026-11-24T10:00:00.000Z' }),
    ]
    const runs: RunInfo[] = [
      makeRun({
        id: 'run-budget',
        status: 'budget_exceeded',
        question: '继续吧',
        question_message_id: 10,
        created_at: '2026-11-24T10:00:01.000Z',
      }),
      // 新续跑 run 已写入 runs，但其 question_message_id=11 尚未同步到 messages
      makeRun({
        id: 'run-continued',
        status: 'running',
        question: '请基于上一轮已有结果继续完成任务，不要重复已经完成的检查。',
        question_message_id: 11,
        created_at: '2026-11-24T10:05:00.000Z',
      }),
    ]

    const turns = turnsFromSnapshot({ messages, runs, runEventHistory: {} })
    expect(turns).toHaveLength(2)
    expect(turns[1]?.userId).toBe(11)
    expect(turns[1]?.user.content).toContain('继续完成任务')
    expect(turns[1]?.runs.map((entry) => entry.run.id)).toEqual(['run-continued'])
  })

  it('插话消息（interjected）不单独成轮，归入所属运行轮次并可按 runId 映射', () => {
    const messages: MessageInfo[] = [
      makeMessage({ id: 1, role: 'user', content: '查 nginx', created_at: '2026-11-24T10:00:00.000Z' }),
      makeMessage({ id: 2, role: 'user', content: '改查 redis', created_at: '2026-11-24T10:00:10.000Z' }),
    ]
    const runs: RunInfo[] = [
      makeRun({
        id: 'run-main',
        status: 'running',
        question: '查 nginx',
        question_message_id: 1,
        created_at: '2026-11-24T10:00:01.000Z',
      }),
      makeRun({
        id: 'run-steer',
        status: 'interjected',
        question: '改查 redis',
        question_message_id: 2,
        created_at: '2026-11-24T10:00:11.000Z',
      }),
    ]

    const interjectMap = buildInterjectionMap(messages, runs)
    expect(interjectMap.get('run-steer')?.content).toBe('改查 redis')

    const turns = buildConversationTurns(
      messages,
      runs,
      queuedMessageIdsFromRuns(runs),
      interjectedMessageIdsFromRuns(runs),
    )
    expect(turns).toHaveLength(1)
    expect(turns[0]?.user.content).toBe('查 nginx')
    expect(turns[0]?.interjections.map((m) => m.content)).toEqual(['改查 redis'])
  })

  it('存在活跃/待审批任务时排队消息隐藏在队列区；无活跃任务时队首留在对话中', () => {
    const blockedRuns: RunInfo[] = [
      makeRun({ id: 'r1', status: 'waiting_approval', question_message_id: 1 }),
      makeRun({ id: 'r2', status: 'queued', question_message_id: 2, created_at: '2026-11-24T10:01:00.000Z' }),
    ]
    expect([...queuedMessageIdsFromRuns(blockedRuns)]).toEqual([2])

    const idleRuns: RunInfo[] = [
      makeRun({ id: 'r1', status: 'succeeded', question_message_id: 1 }),
      makeRun({ id: 'r2', status: 'queued', question_message_id: 2, created_at: '2026-11-24T10:01:00.000Z' }),
      makeRun({ id: 'r3', status: 'queued', question_message_id: 3, created_at: '2026-11-24T10:02:00.000Z' }),
    ]
    expect([...queuedMessageIdsFromRuns(idleRuns)]).toEqual([3])
  })

  it('hasSessionActivity 准确区分活跃态（含 waiting_approval）与终态（含 budget_exceeded）', () => {
    const waiting = buildTurnViewData({
      messages: [],
      runs: [makeRun({ id: 'r1', status: 'waiting_approval' })],
      runEventHistory: {},
    })
    expect(waiting.hasSessionActivity).toBe(true)

    const budgetStopped = buildTurnViewData({
      messages: [],
      runs: [makeRun({ id: 'r1', status: 'budget_exceeded' })],
      runEventHistory: {},
    })
    expect(budgetStopped.hasSessionActivity).toBe(false)
  })
})
