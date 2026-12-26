import { describe, expect, it } from 'vitest'

import type { MessageInfo, RunEventInfo, RunInfo } from '../api'
import {
  appendUniqueRunEvent,
  applyContinuedRunToSlice,
  applyRunStatusUpdate,
} from './sessionRunStore'

function makeRun(overrides: Partial<RunInfo> & { id: string }): RunInfo {
  return {
    session_id: 's1',
    status: 'running',
    question: '继续执行',
    question_message_id: 2,
    answer: null,
    error: null,
    cancel_requested: false,
    agent_version_id: null,
    attachment_ids: [],
    created_at: '2026-11-24T10:00:00.000Z',
    started_at: '2026-11-24T10:00:00.000Z',
    finished_at: null,
    ...overrides,
  }
}

function makeMessage(overrides: Partial<MessageInfo> & { id: number }): MessageInfo {
  return {
    role: 'user',
    content: 'hi',
    attachment_ids: [],
    attachments: [],
    run_id: null,
    usage: null,
    feedback: null,
    created_at: '2026-11-24T10:00:00.000Z',
    ...overrides,
  }
}

describe('sessionRunStore', () => {
  it('applyContinuedRunToSlice 原子化同步 runs 与缺失的用户消息，且不重复插入', () => {
    const prev = {
      messages: [makeMessage({ id: 1, content: '第一轮问题' })],
      runs: [makeRun({ id: 'r1', status: 'budget_exceeded', question_message_id: 1 })],
    }
    const nextRun = makeRun({
      id: 'r2',
      status: 'running',
      question: '请继续',
      question_message_id: 2,
    })

    const updated = applyContinuedRunToSlice(prev, nextRun, '兜底提示')
    expect(updated.runs.map((r) => r.id)).toEqual(['r2', 'r1'])
    expect(updated.messages.map((m) => m.id)).toEqual([1, 2])
    expect(updated.messages[1]?.content).toBe('请继续')

    // 幂等校验：再次调用不会重复插入同一条用户消息或 run
    const twice = applyContinuedRunToSlice(updated, nextRun, '兜底提示')
    expect(twice.runs).toHaveLength(2)
    expect(twice.messages).toHaveLength(2)
  })

  it('applyRunStatusUpdate 同步推进 activeRun 与 runs 列表状态', () => {
    const r1 = makeRun({ id: 'r1', status: 'waiting_approval' })
    const r2 = makeRun({ id: 'r2', status: 'succeeded' })
    const res = applyRunStatusUpdate([r1, r2], r1, 'r1', 'running')
    expect(res.activeRun?.status).toBe('running')
    expect(res.runs[0]?.status).toBe('running')
    expect(res.runs[1]?.status).toBe('succeeded')
  })

  it('appendUniqueRunEvent 按 seq 去重，避免预取历史与 SSE 回放重复', () => {
    const e1: RunEventInfo = { seq: 1, kind: 'status', payload: { status: 'running' } }
    const e2: RunEventInfo = { seq: 2, kind: 'tool_call', payload: { id: 'c1' } }
    const list1 = appendUniqueRunEvent([e1], e1)
    expect(list1).toHaveLength(1)
    const list2 = appendUniqueRunEvent(list1, e2)
    expect(list2).toHaveLength(2)
  })
})
