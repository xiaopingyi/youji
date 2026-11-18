import { describe, expect, it } from 'vitest'

import { projectRunHistory } from '../src/run-history'
import {
  estimateTokens,
  projectContext,
  projectMessages,
  summarizeMessages,
} from '../src/projection'
import type { SessionEventLike } from '../src/types'

const event = (overrides: Partial<SessionEventLike> = {}): SessionEventLike => ({
  id: 1,
  session_id: 's1',
  run_id: 'run-1',
  kind: 'message',
  role: 'user',
  content: 'hello',
  payload: { message_id: 1 },
  created_at: '2026-11-12T00:00:00Z',
  ...overrides,
})

describe('projectMessages', () => {
  it('projects message events with their fields', () => {
    expect(
      projectMessages([
        event({ id: 1 }),
        event({
          id: 2,
          role: 'assistant',
          content: 'hi there',
          payload: { message_id: 2 },
        }),
      ]),
    ).toEqual([
      {
        id: 1,
        role: 'user',
        content: 'hello',
        attachment_ids: [],
        run_id: 'run-1',
        created_at: '2026-11-12T00:00:00Z',
      },
      {
        id: 2,
        role: 'assistant',
        content: 'hi there',
        attachment_ids: [],
        run_id: 'run-1',
        created_at: '2026-11-12T00:00:00Z',
      },
    ])
  })

  it('filters out tool, compaction and system events', () => {
    const projected = projectMessages([
      event({ id: 1, payload: { message_id: 1 } }),
      event({ id: 2, role: 'system', payload: { message_id: 2 } }),
      event({ id: 3, kind: 'tool_call', role: 'assistant', tool_name: 'run_shell' }),
      event({ id: 4, kind: 'tool_result', role: 'tool', content: 'ok' }),
      event({ id: 5, kind: 'compaction', role: 'system', content: 'summary' }),
      event({ id: 6, role: 'assistant', content: 'answer', payload: { message_id: 6 } }),
    ])
    expect(projected.map((message) => message.id)).toEqual([1, 6])
  })

  it('sorts messages by event id ascending', () => {
    const projected = projectMessages([
      event({ id: 30, content: 'third', payload: { message_id: 30 } }),
      event({ id: 10, content: 'first', payload: { message_id: 10 } }),
      event({ id: 20, content: 'second', payload: { message_id: 20 } }),
    ])
    expect(projected.map((message) => message.content)).toEqual(['first', 'second', 'third'])
  })

  it('dedupes by message_id and keeps the latest content', () => {
    const projected = projectMessages([
      event({ id: 2, content: 'draft', payload: { message_id: 7 } }),
      event({
        id: 5,
        content: 'final',
        payload: { message_id: 7 },
        created_at: '2026-11-12T00:00:05Z',
      }),
    ])
    expect(projected).toHaveLength(1)
    expect(projected[0]?.content).toBe('final')
    expect(projected[0]?.id).toBe(7)
    expect(projected[0]?.created_at).toBe('2026-11-12T00:00:05Z')
  })

  it('falls back to event id when payload.message_id is missing', () => {
    const projected = projectMessages([
      event({ id: 11, payload: null }),
      event({ id: 12, payload: {} }),
      event({ id: 13, payload: { message_id: ' ' } }),
    ])
    expect(projected.map((message) => message.id)).toEqual([11, 12, 13])
  })

  it('keeps a null run_id when the event has none', () => {
    const projected = projectMessages([event({ run_id: null })])
    expect(projected[0]?.run_id).toBeNull()
  })

  it('returns an empty list for empty events', () => {
    expect(projectMessages([])).toEqual([])
  })
})

describe('estimateTokens', () => {
  it('rounds up four characters per token', () => {
    expect(estimateTokens('')).toBe(0)
    expect(estimateTokens('abc')).toBe(1)
    expect(estimateTokens('abcd')).toBe(1)
    expect(estimateTokens('abcde')).toBe(2)
    expect(estimateTokens('你好')).toBe(1)
  })
})

describe('projectContext', () => {
  it('returns zero for an empty event list', () => {
    expect(projectContext([], 100)).toEqual({
      messages: [],
      estimatedTokens: 0,
      droppedMessages: 0,
    })
  })

  it('keeps the newest messages that fit the budget in original order', () => {
    const events = [
      event({ id: 1, content: 'a'.repeat(8), payload: { message_id: 1 } }),
      event({ id: 2, content: 'b'.repeat(8), payload: { message_id: 2 } }),
      event({ id: 3, content: 'c'.repeat(8), payload: { message_id: 3 } }),
    ]
    const result = projectContext(events, 4)
    expect(result.messages.map((message) => message.id)).toEqual([2, 3])
    expect(result.estimatedTokens).toBe(4)
    expect(result.droppedMessages).toBe(1)
  })

  it('drops every message when even the newest exceeds the budget', () => {
    const events = [event({ id: 1, content: 'x'.repeat(40), payload: { message_id: 1 } })]
    expect(projectContext(events, 5)).toEqual({
      messages: [],
      estimatedTokens: 0,
      droppedMessages: 1,
    })
  })
})

describe('summarizeMessages', () => {
  it('truncates each message to the given character count', () => {
    const messages = projectMessages([
      event({ id: 1, role: 'user', content: 'hello world', payload: { message_id: 1 } }),
      event({
        id: 2,
        role: 'assistant',
        content: 'wonderful',
        payload: { message_id: 2 },
      }),
    ])
    expect(summarizeMessages(messages, 4)).toBe('user: hell\nassistant: wond')
  })

  it('returns an empty string for no messages', () => {
    expect(summarizeMessages([], 10)).toBe('')
  })
})


describe('projectRunHistory thinking', () => {
  it('keeps cumulative snapshots and repairs legacy chunk snapshots', () => {
    const cumulative = projectRunHistory([
      { seq: 1, kind: 'assistant_thinking', payload: { content: '先' } },
      { seq: 2, kind: 'status', payload: {} },
      { seq: 3, kind: 'assistant_thinking', payload: { content: '先检查' } },
    ])
    expect(cumulative).toHaveLength(2)
    expect(cumulative[0]?.payload.content).toBe('先检查')

    const legacyChunks = projectRunHistory([
      { seq: 1, kind: 'assistant_thinking', payload: { content: '先' } },
      { seq: 2, kind: 'status', payload: {} },
      { seq: 3, kind: 'assistant_thinking', payload: { content: '检查' } },
    ])
    expect(legacyChunks[0]?.payload.content).toBe('先检查')
  })
})
