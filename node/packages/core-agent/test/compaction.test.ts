import { describe, expect, it } from 'vitest'

import { resolve } from 'node:path'
import {
  appendSessionEvent,
  applySchema,
  createRun,
  createSession,
  latestCompaction,
  messages,
  openDatabase,
  readSchemaFile,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { buildSessionHistory } from '../src/history'

import {
  compactContext,
  createContextCompactor,
  estimateMessageTokens,
  estimateToolSchemaTokens,
  type SourcedMessage,
} from '../src/compaction'
import type { ChatMessage } from '../src/types'

const model = {
  chat: async () => {
    throw new Error('没有来源的历史不应调用摘要模型')
  },
}

const items = (messages: ChatMessage[]): SourcedMessage[] =>
  messages.map((message) => ({ message, source: null }))

function sourcedHistory(db: OpsDatabase, sessionId: string): SourcedMessage[] {
  return (
    [
      ['user', 'OLD_ONE ' + 'x'.repeat(6000)],
      ['assistant', 'OLD_ANSWER_ONE'],
      ['user', 'OLD_TWO ' + 'y'.repeat(6000)],
      ['assistant', 'OLD_ANSWER_TWO'],
      ['user', 'CURRENT_QUESTION_NOT_SUMMARIZED'],
    ] as const
  ).map(([role, content]) => {
    const inserted = db
      .insert(messages)
      .values({ sessionId, role, content, attachmentIds: [] })
      .run()
    const event = appendSessionEvent(db, {
      sessionId,
      kind: 'message',
      role,
      content,
      payload: { message_id: Number(inserted.lastInsertRowid) },
    })
    return { message: { role, content }, source: event.id }
  })
}

describe('compaction source identity', () => {
  it('摘要请求放不下所有事件时，完整确定性摘要保留每个事件入口', async () => {
    const handle = openDatabase(':memory:')
    try {
      applySchema(handle.sqlite, readSchemaFile(resolve('..', 'contracts', 'schema.sql')))
      const db = handle.db
      const session = createSession(db, { title: '完整摘要输入' })
      const run = createRun(db, { sessionId: session.id, question: 'q', recordUserMessage: false })
      const source: SourcedMessage[] = Array.from({ length: 20 }, (_, index) => ({
        message: {
          role: index % 2 === 0 ? 'user' : 'assistant',
          content: `EVENT_${index}_ ${'x'.repeat(1000)}`,
        },
        source: index + 1,
      }))
      source.push({ message: { role: 'user', content: 'CURRENT_KEEP' }, source: 21 })
      let requests = 0
      const outcome = await compactContext({
        db,
        sessionId: session.id,
        runId: run.id,
        items: source,
        contextBudgetTokens: 1200,
        maxOutputTokens: 256,
        model: {
          async chat() {
            requests++
            throw new Error('不能发送截掉事件的摘要输入')
          },
        },
      })
      expect(requests).toBe(0)
      const checkpoint = latestCompaction(db, session.id)
      expect(checkpoint?.payload?.method).toBe('deterministic')
      const covered = Number(checkpoint?.payload?.covers_event_id)
      expect(covered).toBeGreaterThan(0)
      for (let index = 0; index < 20; index++) {
        if (index + 1 <= covered) expect(checkpoint?.content).toContain(`EVENT_${index}_`)
        else
          expect(
            outcome.items.some((item) => item.message.content?.includes(`EVENT_${index}_`)),
          ).toBe(true)
      }
      expect(covered).toBeLessThan(21)
    } finally {
      handle.sqlite.close()
    }
  })

  it('模型因输出上限截断摘要时，不用残缺摘要覆盖历史', async () => {
    const handle = openDatabase(':memory:')
    try {
      applySchema(handle.sqlite, readSchemaFile(resolve('..', 'contracts', 'schema.sql')))
      const db = handle.db
      const session = createSession(db, { title: '截断摘要' })
      const run = createRun(db, { sessionId: session.id, question: 'q', recordUserMessage: false })
      await compactContext({
        db,
        sessionId: session.id,
        runId: run.id,
        contextBudgetTokens: 1000,
        maxOutputTokens: 256,
        items: [
          { message: { role: 'user', content: 'EVENT_TO_KEEP_' + 'x'.repeat(5000) }, source: 1 },
          { message: { role: 'assistant', content: 'answer' }, source: 2 },
          { message: { role: 'user', content: 'current' }, source: 3 },
        ],
        model: {
          async chat() {
            return {
              content: 'INCOMPLETE_SUMMARY',
              finishReason: 'length',
              toolCalls: [],
              usage: { inputTokens: 1, outputTokens: 1 },
            }
          },
        },
      })
      const checkpoint = latestCompaction(db, session.id)
      expect(checkpoint?.payload?.method).toBe('deterministic')
      expect(checkpoint?.content).toContain('EVENT_TO_KEEP_')
      expect(checkpoint?.content).not.toContain('INCOMPLETE_SUMMARY')
    } finally {
      handle.sqlite.close()
    }
  })

  it('摘要模型调用的用量通过回调上报，便于计入运行预算', async () => {
    const handle = openDatabase(':memory:')
    try {
      applySchema(handle.sqlite, readSchemaFile(resolve('..', 'contracts', 'schema.sql')))
      const db = handle.db
      const session = createSession(db, { title: '摘要用量' })
      const run = createRun(db, { sessionId: session.id, question: 'q', recordUserMessage: false })
      const reported: Array<{ inputTokens: number; outputTokens: number }> = []
      await compactContext({
        db,
        sessionId: session.id,
        runId: run.id,
        contextBudgetTokens: 1000,
        maxOutputTokens: 256,
        items: [
          { message: { role: 'user', content: 'OLD_' + 'x'.repeat(5000) }, source: 1 },
          { message: { role: 'assistant', content: 'old answer' }, source: 2 },
          { message: { role: 'user', content: 'current' }, source: 3 },
        ],
        model: {
          async chat() {
            return {
              content: '摘要',
              finishReason: 'stop',
              toolCalls: [],
              usage: { inputTokens: 123, outputTokens: 45 },
            }
          },
        },
        onUsage: (usage) => reported.push(usage),
      })
      expect(reported).toEqual([{ inputTokens: 123, outputTokens: 45 }])
    } finally {
      handle.sqlite.close()
    }
  })

  it('摘要结果无法完整容纳时不截断后推进游标，保留旧消息', async () => {
    const handle = openDatabase(':memory:')
    try {
      applySchema(handle.sqlite, readSchemaFile(resolve('..', 'contracts', 'schema.sql')))
      const db = handle.db
      const session = createSession(db, { title: '输出容纳失败' })
      const run = createRun(db, { sessionId: session.id, question: 'q', recordUserMessage: false })
      const source: SourcedMessage[] = [
        { message: { role: 'user', content: 'OLD_KEEP_' + 'x'.repeat(5000) }, source: 1 },
        { message: { role: 'assistant', content: 'old answer' }, source: 2 },
        { message: { role: 'user', content: 'current' }, source: 3 },
      ]
      const outcome = await compactContext({
        db,
        sessionId: session.id,
        runId: run.id,
        items: source,
        contextBudgetTokens: 1000,
        maxOutputTokens: 256,
        model: {
          async chat() {
            return {
              content: 'oversized summary'.repeat(1000),
              toolCalls: [],
              usage: { inputTokens: 1, outputTokens: 1 },
            }
          },
        },
      })
      expect(latestCompaction(db, session.id)).toBeNull()
      expect(outcome.items.some((item) => item.message.content?.includes('OLD_KEEP_'))).toBe(true)
    } finally {
      handle.sqlite.close()
    }
  })
  it('自动召回向前插入消息后，当前问题不会被错误标记为已摘要', async () => {
    const handle = openDatabase(':memory:')
    try {
      applySchema(handle.sqlite, readSchemaFile(resolve('..', 'contracts', 'schema.sql')))
      const db = handle.db
      const session = createSession(db, { title: '压缩来源' })
      const initial = sourcedHistory(db, session.id)
      const run = createRun(db, {
        sessionId: session.id,
        question: '当前问题',
        recordUserMessage: false,
      })
      let summaryInput = ''
      const compactor = createContextCompactor({
        db,
        sessionId: session.id,
        runId: run.id,
        initialItems: initial,
        contextBudgetTokens: 1200,
        maxOutputTokens: 256,
        model: {
          async chat(request) {
            summaryInput = request.messages.map((message) => message.content ?? '').join('\n')
            return {
              content: '仅总结已提供的旧消息',
              toolCalls: [],
              usage: { inputTokens: 1, outputTokens: 1 },
            }
          },
        },
      })
      const enriched: ChatMessage[] = [
        { role: 'system', content: '召回资料' },
        ...structuredClone(initial.map((item) => item.message)),
      ]
      await compactor(enriched)
      const checkpoint = latestCompaction(db, session.id)
      const covered = Number(checkpoint?.payload?.covers_event_id ?? 0)
      expect(covered).toBeGreaterThan(0)
      expect(covered).toBeLessThan(initial.at(-1)!.source!)
      expect(summaryInput).not.toContain('CURRENT_QUESTION_NOT_SUMMARIZED')
      const history = buildSessionHistory(db, session.id)
      expect(
        history.some((item) => item.message.content?.includes('CURRENT_QUESTION_NOT_SUMMARIZED')),
      ).toBe(true)
    } finally {
      handle.sqlite.close()
    }
  })

  it('来源未知或已丢失时不能按位置推断并推进覆盖游标', async () => {
    const handle = openDatabase(':memory:')
    try {
      applySchema(handle.sqlite, readSchemaFile(resolve('..', 'contracts', 'schema.sql')))
      const db = handle.db
      const session = createSession(db, { title: '未知来源' })
      const initial = sourcedHistory(db, session.id)
      const run = createRun(db, { sessionId: session.id, question: 'q', recordUserMessage: false })
      const compactor = createContextCompactor({
        db,
        sessionId: session.id,
        runId: run.id,
        initialItems: initial,
        contextBudgetTokens: 1200,
        maxOutputTokens: 256,
        model: {
          async chat() {
            throw new Error('来源丢失不应持久化摘要')
          },
        },
      })
      const rewritten = initial.map((item) => ({
        role: item.message.role,
        content: item.message.content,
      }))
      await compactor(rewritten)
      expect(latestCompaction(db, session.id)).toBeNull()
      expect(
        buildSessionHistory(db, session.id).some((item) =>
          item.message.content?.includes('CURRENT_QUESTION_NOT_SUMMARIZED'),
        ),
      ).toBe(true)
    } finally {
      handle.sqlite.close()
    }
  })

  it('两轮压缩仍保留未摘要移除来源的覆盖屏障', async () => {
    const handle = openDatabase(':memory:')
    try {
      applySchema(handle.sqlite, readSchemaFile(resolve('..', 'contracts', 'schema.sql')))
      const db = handle.db
      const session = createSession(db, { title: '多轮屏障' })
      const run = createRun(db, { sessionId: session.id, question: 'q', recordUserMessage: false })
      const initial: SourcedMessage[] = [
        { message: { role: 'user', content: 'UNSUMMARIZED_FIVE ' + 'x'.repeat(5000) }, source: 5 },
        { message: { role: 'assistant', content: 'UNSUMMARIZED_SIX' }, source: 6 },
        { message: { role: 'user', content: 'earlier retained question' }, source: 1 },
      ]
      const summaryInputs: string[] = []
      const compactor = createContextCompactor({
        db,
        sessionId: session.id,
        runId: run.id,
        initialItems: initial,
        contextBudgetTokens: 1000,
        model: {
          async chat(request) {
            summaryInputs.push(JSON.stringify(request.messages))
            return { content: 'summary', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } }
          },
        },
      })
      const first = await compactor(initial.map((item) => item.message))
      expect(latestCompaction(db, session.id)).toBeNull()
      expect(first).toBeDefined()
      await compactor([
        ...first!,
        { role: 'assistant', content: 'x'.repeat(6000), sourceEventId: 7 },
        { role: 'user', content: 'latest question', sourceEventId: 8 },
      ])
      const covered = Number(latestCompaction(db, session.id)?.payload?.covers_event_id ?? 0)
      expect(covered).toBeLessThan(5)
      expect(summaryInputs.join('\n')).not.toContain('UNSUMMARIZED_FIVE')
      expect(summaryInputs.join('\n')).not.toContain('UNSUMMARIZED_SIX')
    } finally {
      handle.sqlite.close()
    }
  })

  it('乱序来源不能让覆盖游标越过仍保留的历史问题', async () => {
    const handle = openDatabase(':memory:')
    try {
      applySchema(handle.sqlite, readSchemaFile(resolve('..', 'contracts', 'schema.sql')))
      const db = handle.db
      const session = createSession(db, { title: '重排来源' })
      const run = createRun(db, { sessionId: session.id, question: 'q', recordUserMessage: false })
      await compactContext({
        db,
        sessionId: session.id,
        runId: run.id,
        contextBudgetTokens: 1000,
        items: [
          { message: { role: 'user', content: 'later event' + 'x'.repeat(5000) }, source: 10 },
          { message: { role: 'assistant', content: 'reply' }, source: 11 },
          { message: { role: 'user', content: 'retained earlier question' }, source: 5 },
        ],
        model: {
          async chat() {
            throw new Error('不能错误覆盖仍保留的问题')
          },
        },
      })
      expect(latestCompaction(db, session.id)).toBeNull()
    } finally {
      handle.sqlite.close()
    }
  })
})

describe('context compaction', () => {
  it('超出预算时折叠较早轮次的工具结果', async () => {
    const outcome = await compactContext({
      db: {} as OpsDatabase,
      sessionId: 's-1',
      runId: 'r-1',
      model,
      items: items([
        { role: 'user', content: '第一轮' },
        { role: 'tool', name: 'run_command', content: 'a'.repeat(4000) },
        { role: 'user', content: '第二轮' },
        { role: 'assistant', content: '收到' },
        { role: 'user', content: '当前问题' },
      ]),
      contextBudgetTokens: 1200,
      maxOutputTokens: 300,
    })

    expect(outcome.changed).toBe(true)
    expect(outcome.compacted).toBe(false)
    const tool = outcome.items.find((item) => item.message.role === 'tool')?.message
    expect(tool?.content).toContain('[较早工具结果已折叠]')
    expect(tool?.content?.length).toBeLessThan(1300)
    expect(outcome.items.at(-1)?.message.content).toBe('当前问题')
  })

  it('只有最近一轮超预算时截断工具结果而不丢当前问题', async () => {
    const outcome = await compactContext({
      db: {} as OpsDatabase,
      sessionId: 's-1',
      runId: 'r-1',
      model,
      items: items([
        { role: 'user', content: '当前问题' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'c1', name: 'run_command', arguments: {} }],
        },
        { role: 'tool', name: 'run_command', content: 'b'.repeat(4000) },
      ]),
      contextBudgetTokens: 1200,
      maxOutputTokens: 300,
    })

    expect(outcome.changed).toBe(true)
    const tool = outcome.items.find((item) => item.message.role === 'tool')?.message
    expect(tool?.content).toContain('…（已截断）…')
    expect(tool?.content?.length).toBeLessThanOrEqual(760)
    expect(outcome.items[0]?.message.content).toBe('当前问题')
  })

  it('估算工具 schema 与消息 token', () => {
    expect(estimateMessageTokens({ role: 'user', content: 'abcd' })).toBe(1)
    expect(
      estimateMessageTokens({
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', name: 'run_command', arguments: { command: 'df -h' } }],
      }),
    ).toBeGreaterThan(0)
    expect(
      estimateToolSchemaTokens([
        { name: 'run_command', description: '执行命令', parameters: { type: 'object' } },
      ]),
    ).toBeGreaterThan(0)
    expect(estimateToolSchemaTokens([])).toBe(0)
  })
})
