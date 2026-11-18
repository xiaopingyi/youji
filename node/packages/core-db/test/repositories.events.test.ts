import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  openDatabase,
  readSchemaFile,
  sessionEvents,
  type DatabaseHandle,
  type OpsDatabase,
} from '../src'
import {
  appendCompaction,
  appendSessionEvent,
  latestCompaction,
  listSessionEvents,
  listSessionEventsByRun,
  projectMessages,
} from '../src/repositories/events'
import { createSession } from '../src/repositories/sessions'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-events-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

function newSession(db: OpsDatabase, title = '事件会话'): string {
  return createSession(db, { title }).id
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('session events repository', () => {
  it('appends an event and returns the stored row', () => {
    const db = createDatabase()
    const sessionId = newSession(db)

    const row = appendSessionEvent(db, {
      sessionId,
      runId: 'run-1',
      kind: 'message',
      role: 'user',
      content: '检查磁盘',
      callId: 'call-1',
      toolName: null,
      payload: { message_id: 7 },
    })

    expect(row.id).toBeGreaterThan(0)
    expect(row.sessionId).toBe(sessionId)
    expect(row.runId).toBe('run-1')
    expect(row.kind).toBe('message')
    expect(row.role).toBe('user')
    expect(row.content).toBe('检查磁盘')
    expect(row.callId).toBe('call-1')
    expect(row.toolName).toBeNull()
    expect(row.payload).toEqual({ message_id: 7 })
    expect(row.createdAt).toBeTruthy()
    expect(row).not.toHaveProperty('session_id')
  })

  it('defaults role, content, callId, toolName and payload', () => {
    const db = createDatabase()
    const sessionId = newSession(db)

    const row = appendSessionEvent(db, { sessionId, kind: 'note' })

    expect(row.role).toBe('')
    expect(row.content).toBe('')
    expect(row.runId).toBeNull()
    expect(row.callId).toBeNull()
    expect(row.toolName).toBeNull()
    expect(row.payload).toEqual({})
  })

  it('preserves arbitrary payload structure verbatim', () => {
    const db = createDatabase()
    const sessionId = newSession(db)
    const payload = {
      nested: { items: [1, 'two', { deep: true }] },
      count: 3,
      ratio: 0.5,
      flag: false,
      text: '中文与 "quotes"',
    }

    const row = appendSessionEvent(db, {
      sessionId,
      kind: 'tool_result',
      role: 'tool',
      content: '结果',
      toolName: 'run_shell',
      payload,
    })

    expect(row.payload).toEqual(payload)
    expect((row.payload as { nested: { items: unknown[] } }).nested.items).toHaveLength(3)
  })

  it('lists events by id ascending and scopes them to the session', () => {
    const db = createDatabase()
    const sessionId = newSession(db)
    const other = newSession(db, '其他会话')

    const first = appendSessionEvent(db, {
      sessionId,
      kind: 'message',
      role: 'user',
      content: '一',
    })
    const second = appendSessionEvent(db, {
      sessionId,
      kind: 'message',
      role: 'assistant',
      content: '二',
    })
    const third = appendSessionEvent(db, {
      sessionId,
      kind: 'message',
      role: 'user',
      content: '三',
    })
    appendSessionEvent(db, { sessionId: other, kind: 'message', role: 'user', content: '不该出现' })

    const rows = listSessionEvents(db, sessionId)

    expect(rows.map((row) => row.id)).toEqual([first.id, second.id, third.id])
    expect(rows.map((row) => row.content)).toEqual(['一', '二', '三'])
    expect(rows.every((row) => row.sessionId === sessionId)).toBe(true)
  })

  it('filters events after a given id', () => {
    const db = createDatabase()
    const sessionId = newSession(db)

    const rows = [1, 2, 3, 4].map((n) =>
      appendSessionEvent(db, { sessionId, kind: 'message', role: 'user', content: `第${n}条` }),
    )

    expect(
      listSessionEvents(db, sessionId, { afterId: rows[1]!.id }).map((row) => row.content),
    ).toEqual(['第3条', '第4条'])
    expect(listSessionEvents(db, sessionId, { afterId: rows[3]!.id })).toEqual([])
  })

  it('returns the newest N events in ascending order when limit is set', () => {
    const db = createDatabase()
    const sessionId = newSession(db)

    for (let n = 1; n <= 5; n += 1) {
      appendSessionEvent(db, { sessionId, kind: 'message', role: 'user', content: `第${n}条` })
    }

    expect(listSessionEvents(db, sessionId, { limit: 2 }).map((row) => row.content)).toEqual([
      '第4条',
      '第5条',
    ])
    expect(listSessionEvents(db, sessionId, { limit: 0 })).toEqual([])
  })

  it('combines afterId with limit', () => {
    const db = createDatabase()
    const sessionId = newSession(db)

    for (let n = 1; n <= 4; n += 1) {
      appendSessionEvent(db, { sessionId, kind: 'message', role: 'user', content: `第${n}条` })
    }
    const all = listSessionEvents(db, sessionId)

    expect(
      listSessionEvents(db, sessionId, { afterId: all[0]!.id, limit: 2 }).map((row) => row.content),
    ).toEqual(['第3条', '第4条'])
    expect(
      listSessionEvents(db, sessionId, { afterId: all[1]!.id, limit: 2 }).map((row) => row.content),
    ).toEqual(['第3条', '第4条'])
  })

  it('lists events by run id, ascending and optionally after an id', () => {
    const db = createDatabase()
    const sessionId = newSession(db)

    const a = appendSessionEvent(db, {
      sessionId,
      runId: 'run-a',
      kind: 'tool_call',
      role: 'assistant',
      content: 'a1',
    })
    const b = appendSessionEvent(db, {
      sessionId,
      runId: 'run-a',
      kind: 'tool_result',
      role: 'tool',
      content: 'a2',
    })
    appendSessionEvent(db, {
      sessionId,
      runId: 'run-b',
      kind: 'tool_call',
      role: 'assistant',
      content: 'b1',
    })

    expect(listSessionEventsByRun(db, 'run-a').map((row) => row.content)).toEqual(['a1', 'a2'])
    expect(listSessionEventsByRun(db, 'run-a', a.id).map((row) => row.content)).toEqual(['a2'])
    expect(listSessionEventsByRun(db, 'run-missing')).toEqual([])
    expect(listSessionEvents(db, sessionId)).toHaveLength(3)
    expect(b.id).toBeGreaterThan(a.id)
  })

  it('appends a compaction checkpoint with summary and coverage in payload', () => {
    const db = createDatabase()
    const sessionId = newSession(db)

    const row = appendCompaction(db, sessionId, { summary: '前 10 轮摘要', coversEventId: 10 })

    expect(row.kind).toBe('compaction')
    expect(row.role).toBe('system')
    expect(row.content).toBe('前 10 轮摘要')
    expect(row.payload).toEqual({ summary: '前 10 轮摘要', covers_event_id: 10 })
  })

  it('records dropped runs on the compaction payload when provided', () => {
    const db = createDatabase()
    const sessionId = newSession(db)

    const row = appendCompaction(db, sessionId, {
      summary: '压缩',
      coversEventId: 42,
      droppedRuns: ['run-1', 'run-2'],
    })

    expect((row.payload as { dropped_run_ids: string[] }).dropped_run_ids).toEqual([
      'run-1',
      'run-2',
    ])
  })

  it('returns the newest compaction and null when there is none', () => {
    const db = createDatabase()
    const sessionId = newSession(db)

    expect(latestCompaction(db, sessionId)).toBeNull()

    appendCompaction(db, sessionId, { summary: '第一次', coversEventId: 3 })
    appendSessionEvent(db, { sessionId, kind: 'message', role: 'user', content: '之后的消息' })
    const second = appendCompaction(db, sessionId, { summary: '第二次', coversEventId: 5 })

    expect(latestCompaction(db, sessionId)?.id).toBe(second.id)
    expect(latestCompaction(db, sessionId)?.content).toBe('第二次')
  })

  it('projects user and assistant messages with their message ids', () => {
    const db = createDatabase()
    const sessionId = newSession(db)

    appendSessionEvent(db, {
      sessionId,
      runId: 'run-1',
      kind: 'message',
      role: 'user',
      content: '你好',
      payload: { message_id: 1 },
    })
    appendSessionEvent(db, {
      sessionId,
      runId: 'run-1',
      kind: 'tool_call',
      role: 'assistant',
      content: '调用工具',
      payload: { tool_calls: [] },
    })
    appendSessionEvent(db, {
      sessionId,
      runId: 'run-1',
      kind: 'tool_result',
      role: 'tool',
      content: '工具输出',
    })
    appendSessionEvent(db, {
      sessionId,
      runId: 'run-1',
      kind: 'message',
      role: 'assistant',
      content: '你好，我是助手',
      payload: { message_id: 2 },
    })
    appendCompaction(db, sessionId, { summary: '摘要', coversEventId: 4 })

    const projected = projectMessages(db, sessionId)

    expect(projected.map((item) => item.role)).toEqual(['user', 'assistant'])
    expect(projected.map((item) => item.content)).toEqual(['你好', '你好，我是助手'])
    expect(projected.map((item) => item.messageId)).toEqual([1, 2])
    expect(projected.map((item) => item.runId)).toEqual(['run-1', 'run-1'])
  })

  it('dedupes projected messages by message id while keeping first-seen order', () => {
    const db = createDatabase()
    const sessionId = newSession(db)

    appendSessionEvent(db, {
      sessionId,
      kind: 'message',
      role: 'user',
      content: '原文',
      payload: { message_id: 3 },
    })
    appendSessionEvent(db, {
      sessionId,
      kind: 'message',
      role: 'user',
      content: '重放副本',
      payload: { message_id: 3 },
    })
    appendSessionEvent(db, {
      sessionId,
      kind: 'message',
      role: 'assistant',
      content: '回答',
      payload: { message_id: 4 },
    })
    // 没有 message_id 的事件不做去重
    appendSessionEvent(db, { sessionId, kind: 'message', role: 'assistant', content: '无 id 一' })
    appendSessionEvent(db, { sessionId, kind: 'message', role: 'assistant', content: '无 id 二' })

    const projected = projectMessages(db, sessionId)

    expect(projected.map((item) => item.content)).toEqual(['原文', '回答', '无 id 一', '无 id 二'])
    expect(projected.map((item) => item.messageId)).toEqual([3, 4, null, null])
  })

  it('returns empty results for a session without events', () => {
    const db = createDatabase()
    const sessionId = newSession(db)

    expect(listSessionEvents(db, sessionId)).toEqual([])
    expect(listSessionEvents(db, sessionId, { limit: 5 })).toEqual([])
    expect(listSessionEventsByRun(db, 'run-empty')).toEqual([])
    expect(latestCompaction(db, sessionId)).toBeNull()
    expect(projectMessages(db, sessionId)).toEqual([])
    expect(listSessionEvents(db, 'missing-session')).toEqual([])
  })

  it('treats append with the same call id as idempotent', () => {
    const db = createDatabase()
    const sessionId = newSession(db)

    const first = appendSessionEvent(db, {
      sessionId,
      runId: 'run-1',
      kind: 'tool_call',
      role: 'assistant',
      content: '调用',
      callId: 'call-1',
      payload: { attempt: 1 },
    })
    const replay = appendSessionEvent(db, {
      sessionId,
      runId: 'run-1',
      kind: 'tool_call',
      role: 'assistant',
      content: '调用',
      callId: 'call-1',
      payload: { attempt: 2 },
    })

    expect(replay.id).toBe(first.id)
    expect(replay.payload).toEqual({ attempt: 1 })
    expect(listSessionEvents(db, sessionId)).toHaveLength(1)

    // 不带 run 的事件同样按 call_id 去重
    const scoped = appendSessionEvent(db, {
      sessionId,
      kind: 'message',
      role: 'user',
      content: '回填',
      callId: 'backfill:1',
    })
    const scopedReplay = appendSessionEvent(db, {
      sessionId,
      kind: 'message',
      role: 'user',
      content: '回填',
      callId: 'backfill:1',
    })
    expect(scopedReplay.id).toBe(scoped.id)
    expect(listSessionEvents(db, sessionId)).toHaveLength(2)
  })

  it('enforces the (run_id, kind, call_id) unique index at the database level', () => {
    const db = createDatabase()
    const sessionId = newSession(db)
    const values = {
      sessionId,
      runId: 'run-1',
      kind: 'tool_call',
      role: 'assistant',
      content: '调用',
      callId: 'call-dup',
      toolName: null,
      payload: {},
    }

    db.insert(sessionEvents).values(values).run()

    expect(() => db.insert(sessionEvents).values(values).run()).toThrow()
    expect(listSessionEvents(db, sessionId)).toHaveLength(1)
  })
})
