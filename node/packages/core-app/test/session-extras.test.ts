import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  appendRunEvent,
  appendSessionEvent,
  applySchema,
  capabilityLeases,
  createRun,
  messageFeedback,
  messages,
  modelProviders,
  openDatabase,
  providerModels,
  readSchemaFile,
  runEvents,
  sessionEvents,
  sessions,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

import { createSessionExtrasService } from '../src/services/session-extras'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-session-extras-service-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

function addSession(db: OpsDatabase, id = 's-1', goalMaxRounds = 5): void {
  db.insert(sessions)
    .values({
      id,
      title: '测试会话',
      permissionMode: 'auto',
      planApproval: false,
      goalMode: false,
      goalMaxRounds,
      shareMemory: true,
      pinned: false,
      unread: false,
    })
    .run()
}

function addLease(db: OpsDatabase, id = 'lease-1', sessionId = 's-1'): void {
  db.insert(capabilityLeases)
    .values({
      id,
      sessionId,
      toolName: 'restart_service',
      source: 'builtin',
      host: 'web-1',
      resource: 'nginx',
      scope: { label: '重启 nginx' },
      label: '重启 nginx',
      createdBy: 'user',
      expiresAt: '2099-01-01 00:00:00',
      useCount: 0,
    })
    .run()
}

function addMessage(db: OpsDatabase, role: string, content: string, sessionId = 's-1'): number {
  const inserted = db.insert(messages).values({ sessionId, role, content, attachmentIds: [] }).run()
  return Number(inserted.lastInsertRowid)
}

function addMessageEvent(
  db: OpsDatabase,
  role: string,
  content: string,
  messageId: number,
  runId: string | null = null,
  sessionId = 's-1',
): number {
  return appendSessionEvent(db, {
    sessionId,
    runId,
    kind: 'message',
    role,
    content,
    payload: { message_id: messageId },
  }).id
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('session extras service', () => {
  it('lists active leases for a session', () => {
    const { db } = createDatabase()
    addSession(db)
    addLease(db)
    addLease(db, 'lease-2', 'other-session')
    const service = createSessionExtrasService(db)

    const leases = service.leases.list('s-1')

    expect(leases).toHaveLength(1)
    expect(leases[0]).toMatchObject({
      id: 'lease-1',
      sessionId: 's-1',
      toolName: 'restart_service',
    })
    expect(service.leases.list('missing')).toEqual([])
  })

  it('revokes a lease and hides it from the active list', () => {
    const { db } = createDatabase()
    addSession(db)
    addLease(db)
    const service = createSessionExtrasService(db)

    const revoked = service.leases.revoke('s-1', 'lease-1', 'tester')

    expect(revoked).not.toBeNull()
    expect(revoked?.revokedAt).toBeTruthy()
    expect(revoked?.revokedBy).toBe('tester')
    expect(service.leases.list('s-1')).toEqual([])
    expect(service.leases.revoke('s-1', 'missing')).toBeNull()
    expect(service.leases.revoke('other-session', 'lease-1')).toBeNull()
  })

  it('returns a snapshot with projected messages, runs and run history', () => {
    const { db } = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '你好' })
    addMessageEvent(db, 'assistant', '你好！', 2, run.id)
    const service = createSessionExtrasService(db)

    const snapshot = service.snapshot('s-1')

    expect(snapshot.messages.map((message) => message.role)).toEqual(['user', 'assistant'])
    expect(snapshot.messages.map((message) => message.content)).toEqual(['你好', '你好！'])
    expect(snapshot.runs).toHaveLength(1)
    expect(snapshot.runs[0]?.id).toBe(run.id)
    expect(snapshot.run_events[run.id]?.some((event) => event.kind === 'status')).toBe(true)
  })

  it('projects context events within the token budget', () => {
    const { db } = createDatabase()
    addSession(db)
    addMessageEvent(db, 'user', '你好', 1)
    addMessageEvent(db, 'assistant', '你好！', 2)
    const service = createSessionExtrasService(db)

    const context = service.context('s-1')

    expect(context.messages.map((message) => message.content)).toEqual(['你好', '你好！'])
    expect(context.droppedMessages).toBe(0)
    expect(context.estimatedTokens).toBeGreaterThan(0)

    const tight = service.context('s-1', 1)

    expect(tight.messages).toHaveLength(1)
    expect(tight.messages[0]?.content).toBe('你好！')
    expect(tight.droppedMessages).toBe(1)
  })

  it('compacts into a deterministic summary event', () => {
    const { db } = createDatabase()
    addSession(db)
    addMessageEvent(db, 'user', '检查磁盘', 1)
    const lastEventId = addMessageEvent(db, 'assistant', '磁盘正常', 2)
    const service = createSessionExtrasService(db)

    const event = service.compact('s-1')

    expect(event.kind).toBe('compaction')
    expect(event.role).toBe('system')
    expect(event.content).toBe('user: 检查磁盘\nassistant: 磁盘正常')
    expect(event.payload).toMatchObject({ covers_event_id: lastEventId })
    expect(service.compact('s-1').content).toBe(event.content)
    expect(() => service.compact('empty-session')).toThrow('没有可压缩的消息')
  })

  it('returns a default task state when none exists', () => {
    const { db } = createDatabase()
    addSession(db)
    const service = createSessionExtrasService(db)

    const state = service.taskState.get('s-1')

    expect(state).toMatchObject({
      sessionId: 's-1',
      version: 0,
      status: 'idle',
      goalMaxRounds: 5,
      planApproved: false,
      updatedAt: null,
    })
    expect(state.summary).toBeNull()
  })

  it('rebuilds and upserts task state from projected messages', () => {
    const { db } = createDatabase()
    addSession(db)
    const run = createRun(db, { sessionId: 's-1', question: '问题' })
    const lastEventId = addMessageEvent(db, 'assistant', '总结内容', 2, run.id)
    const service = createSessionExtrasService(db)

    const rebuilt = service.taskState.rebuild('s-1')

    expect(rebuilt).toMatchObject({
      sessionId: 's-1',
      version: 1,
      status: 'idle',
      summary: '总结内容',
      lastEventId,
      summaryCoversEventId: lastEventId,
      lastRunId: run.id,
    })

    addMessageEvent(db, 'assistant', '更新的总结', 3, run.id)
    const again = service.taskState.rebuild('s-1')
    expect(again?.summary).toBe('更新的总结')
    expect(service.taskState.get('s-1')).toMatchObject({ version: 1, summary: '更新的总结' })
    expect(service.taskState.rebuild('missing')).toBeNull()
  })

  it('upserts and removes assistant feedback', () => {
    const { db } = createDatabase()
    addSession(db)
    const messageId = addMessage(db, 'assistant', '回答')
    const service = createSessionExtrasService(db)

    const down = service.feedback.upsert('s-1', messageId, {
      rating: 'down',
      reasons: ['不准确', 42],
      comment: ' 再试一次 ',
    })
    expect(down).toMatchObject({ rating: 'down', reasons: ['不准确', '42'], comment: '再试一次' })

    const up = service.feedback.upsert('s-1', messageId, {
      rating: 'up',
      reasons: ['忽略'],
      comment: '忽略',
    })
    expect(up).toMatchObject({ rating: 'up', reasons: [], comment: null })
    expect(
      db.select().from(messageFeedback).where(eq(messageFeedback.messageId, messageId)).all(),
    ).toHaveLength(1)

    expect(service.feedback.remove('s-1', messageId)).toBe(true)
    expect(service.feedback.remove('s-1', messageId)).toBe(false)
  })

  it('rejects feedback for non-assistant messages and invalid ratings', () => {
    const { db } = createDatabase()
    addSession(db)
    const userMessageId = addMessage(db, 'user', '问题')
    const service = createSessionExtrasService(db)

    expect(() => service.feedback.upsert('s-1', userMessageId, { rating: 'up' })).toThrow(
      '只能对助手回答提交反馈',
    )
    expect(() => service.feedback.upsert('s-1', 999, { rating: 'up' })).toThrow('消息不存在')
    expect(() => service.feedback.upsert('s-1', userMessageId, { rating: 'sideways' })).toThrow(
      'rating 必须是 up 或 down',
    )
  })

  it('inspect falls back to projected estimate when no run usage exists', () => {
    const { db } = createDatabase()
    addSession(db)
    addMessageEvent(db, 'user', 'a'.repeat(400), 1)
    const service = createSessionExtrasService(db)

    const info = service.inspect('s-1', 1000)

    expect(info).toMatchObject({
      usage_source: 'estimate',
      used_tokens: 100,
      projected_tokens: 100,
      budget_tokens: 1000,
      model_window: 1000,
      percent: 10,
    })
  })

  it('inspect prefers latest run context_usage prompt tokens and window', () => {
    const { db } = createDatabase()
    addSession(db)
    addMessageEvent(db, 'user', 'a'.repeat(400), 1)
    const run = createRun(db, {
      sessionId: 's-1',
      question: '问题',
      recordUserMessage: false,
    })
    appendRunEvent(db, run.id, 'context_usage', {
      model: 'caict-DeepSeek-V4.1-Flash-1017',
      prompt_tokens: 17255,
      output_tokens: 899,
      budget_tokens: 1024000,
      window_tokens: 1024000,
      percent: 1.7,
    })
    const service = createSessionExtrasService(db)

    const info = service.inspect('s-1', 1048000)

    expect(info).toMatchObject({
      model: 'caict-DeepSeek-V4.1-Flash-1017',
      usage_source: 'run',
      used_tokens: 17255,
      projected_tokens: 100,
      budget_tokens: 1024000,
      model_window: 1024000,
    })
    expect(info.percent).toBeCloseTo(1.6851, 4)
    expect(info.percent).toBeGreaterThan(0)
  })

  it('inspect uses the latest context_usage event across runs', () => {
    const { db } = createDatabase()
    addSession(db)
    const first = createRun(db, {
      sessionId: 's-1',
      question: 'one',
      recordUserMessage: false,
    })
    appendRunEvent(db, first.id, 'context_usage', {
      prompt_tokens: 1000,
      budget_tokens: 10000,
      window_tokens: 10000,
    })
    const second = createRun(db, {
      sessionId: 's-1',
      question: 'two',
      recordUserMessage: false,
    })
    appendRunEvent(db, second.id, 'context_usage', {
      prompt_tokens: 2500,
      budget_tokens: 10000,
      window_tokens: 10000,
    })
    const service = createSessionExtrasService(db)

    const info = service.inspect('s-1', 10000)

    expect(info.used_tokens).toBe(2500)
    expect(info.percent).toBe(25)
  })

  it('inspect falls back to estimate after a newer compaction', () => {
    const { db } = createDatabase()
    addSession(db)
    addMessageEvent(db, 'user', 'a'.repeat(400), 1)
    const run = createRun(db, {
      sessionId: 's-1',
      question: '问题',
      recordUserMessage: false,
    })
    appendRunEvent(db, run.id, 'context_usage', {
      prompt_tokens: 17255,
      budget_tokens: 1024000,
      window_tokens: 1024000,
    })
    db.update(runEvents)
      .set({ createdAt: '2026-12-28 06:00:00' })
      .where(eq(runEvents.runId, run.id))
      .run()
    const compaction = appendSessionEvent(db, {
      sessionId: 's-1',
      kind: 'compaction',
      role: 'system',
      content: '摘要',
      payload: { covers_event_id: 1 },
    })
    db.update(sessionEvents)
      .set({ createdAt: '2026-12-28 06:10:00' })
      .where(eq(sessionEvents.id, compaction.id))
      .run()
    const service = createSessionExtrasService(db)

    const stale = service.inspect('s-1', 1024000)

    expect(stale.usage_source).toBe('estimate')
    expect(stale.used_tokens).toBe(stale.projected_tokens)
    expect(stale.used_tokens).toBeLessThan(17255)

    const next = createRun(db, {
      sessionId: 's-1',
      question: '继续',
      recordUserMessage: false,
    })
    appendRunEvent(db, next.id, 'context_usage', {
      prompt_tokens: 5000,
      budget_tokens: 1024000,
      window_tokens: 1024000,
    })
    db.update(runEvents)
      .set({ createdAt: '2026-12-28 06:20:00' })
      .where(eq(runEvents.runId, next.id))
      .run()

    const fresh = service.inspect('s-1', 1024000)

    expect(fresh.usage_source).toBe('run')
    expect(fresh.used_tokens).toBe(5000)
  })

  it('inspect resolves model window and budget from session model entry', () => {
    const { db } = createDatabase()
    addSession(db)
    db.insert(modelProviders)
      .values({
        id: 'p-1',
        name: 'CAICT',
        baseUrl: 'https://example.test/v1',
        protocol: 'openai',
        model: 'default-model',
        contextWindow: 128000,
        maxOutputTokens: 4096,
        contextBudgetTokens: 0,
        contextSource: 'default',
        inputPricePerMillion: 0,
        outputPricePerMillion: 0,
        supportsToolListChange: false,
        isDefault: true,
        enabled: true,
      })
      .run()
    db.insert(providerModels)
      .values({
        id: 'm-1',
        providerId: 'p-1',
        modelId: 'caict-DeepSeek-V4.1-Flash-1017',
        displayName: 'DeepSeek',
        protocol: 'openai',
        contextWindow: 1024000,
        maxOutputTokens: 4096,
        contextBudgetTokens: 0,
        contextSource: 'imported',
        inputPricePerMillion: 0,
        outputPricePerMillion: 0,
        reasoningMode: 'none',
        reasoningBudgetTokens: 0,
        enabled: true,
        isDefault: true,
      })
      .run()
    db.update(sessions)
      .set({ modelEntryId: 'm-1', modelProviderId: 'p-1' })
      .where(eq(sessions.id, 's-1'))
      .run()
    const service = createSessionExtrasService(db)

    const info = service.inspect('s-1', 1048000)

    expect(info).toMatchObject({
      model: 'caict-DeepSeek-V4.1-Flash-1017',
      usage_source: 'estimate',
      budget_tokens: 1024000,
      model_window: 1024000,
    })

    db.update(providerModels)
      .set({ contextBudgetTokens: 50000 })
      .where(eq(providerModels.id, 'm-1'))
      .run()

    const limited = service.inspect('s-1', 1048000)

    expect(limited).toMatchObject({ budget_tokens: 50000, model_window: 1024000 })
  })
})
