import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  capabilityLeases,
  messages,
  openDatabase,
  readSchemaFile,
  sessions,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import {
  clampGoalMaxRounds,
  createSession,
  deleteSession,
  getSession,
  listMessages,
  listSessions,
  markSessionRead,
  updateSession,
} from '../src/repositories/sessions'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-sessions-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

function setTimestamps(
  handle: DatabaseHandle,
  sessionId: string,
  values: { createdAt?: string; lastRunAt?: string | null; pinned?: boolean },
): void {
  handle.db.update(sessions).set(values).where(eq(sessions.id, sessionId)).run()
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('sessions repository', () => {
  it('creates a session with defaults and a uuid', () => {
    const { db } = createDatabase()

    const row = createSession(db, {})

    expect(row.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    expect(row.title).toBe('新的运维会话')
    expect(row.permissionMode).toBe('auto')
    expect(row.planApproval).toBe(false)
    expect(row.goalMode).toBe(false)
    expect(row.goalMaxRounds).toBe(10)
    expect(row.shareMemory).toBe(true)
    expect(row.pinned).toBe(false)
    expect(row.unread).toBe(false)
    expect(row.workspaceId).toBeNull()
    expect(row.lastRunStatus).toBeNull()
    expect(row.lastRunAt).toBeNull()
    expect(row.createdAt).toBeTruthy()
  })

  it('returns raw drizzle rows with camelCase keys', () => {
    const { db } = createDatabase()

    const row = createSession(db, { workspaceId: 'ws-raw' })

    expect(row.workspaceId).toBe('ws-raw')
    expect(row).not.toHaveProperty('workspace_id')
    expect(row).not.toHaveProperty('goal_max_rounds')
  })

  it('honors explicit create fields', () => {
    const { db } = createDatabase()

    const row = createSession(db, {
      title: '部署检查',
      modelProviderId: 'provider-1',
      modelEntryId: 'entry-1',
      workspaceId: 'ws-1',
      permissionMode: 'always_ask',
      planApproval: true,
      goalMode: true,
      goalMaxRounds: 42,
      shareMemory: false,
    })

    expect(row.title).toBe('部署检查')
    expect(row.modelProviderId).toBe('provider-1')
    expect(row.modelEntryId).toBe('entry-1')
    expect(row.workspaceId).toBe('ws-1')
    expect(row.permissionMode).toBe('always_ask')
    expect(row.planApproval).toBe(true)
    expect(row.goalMode).toBe(true)
    expect(row.goalMaxRounds).toBe(42)
    expect(row.shareMemory).toBe(false)
  })

  it('clamps goal_max_rounds into 1..100 on create', () => {
    const { db } = createDatabase()

    expect(clampGoalMaxRounds(undefined)).toBe(10)
    expect(clampGoalMaxRounds(null)).toBe(10)
    expect(clampGoalMaxRounds(0)).toBe(10)
    expect(clampGoalMaxRounds(-5)).toBe(1)
    expect(clampGoalMaxRounds(150)).toBe(100)
    expect(createSession(db, { goalMaxRounds: 250 }).goalMaxRounds).toBe(100)
    expect(createSession(db, { goalMaxRounds: -3 }).goalMaxRounds).toBe(1)
  })

  it('lists pinned sessions first, then by coalesce(last_run_at, created_at) desc', () => {
    const handle = createDatabase()
    const { db } = handle

    const oldPlain = createSession(db, { title: 'old-plain' })
    const recentRun = createSession(db, { title: 'recent-run' })
    const pinnedStale = createSession(db, { title: 'pinned-stale' })
    const rerun = createSession(db, { title: 'rerun' })

    setTimestamps(handle, oldPlain.id, {
      createdAt: '2026-01-01 00:00:00',
      lastRunAt: null,
    })
    setTimestamps(handle, recentRun.id, {
      createdAt: '2025-12-01 00:00:00',
      lastRunAt: '2026-01-06 00:00:00',
    })
    setTimestamps(handle, pinnedStale.id, {
      createdAt: '2025-11-01 00:00:00',
      lastRunAt: null,
      pinned: true,
    })
    setTimestamps(handle, rerun.id, {
      createdAt: '2026-01-02 00:00:00',
      lastRunAt: '2026-01-05 00:00:00',
    })

    expect(listSessions(db).map((row) => row.title)).toEqual([
      'pinned-stale',
      'recent-run',
      'rerun',
      'old-plain',
    ])
  })

  it('filters sessions by workspace', () => {
    const { db } = createDatabase()

    const first = createSession(db, { title: 'a-1', workspaceId: 'ws-a' })
    createSession(db, { title: 'a-2', workspaceId: 'ws-a' })
    createSession(db, { title: 'b-1', workspaceId: 'ws-b' })
    createSession(db, { title: 'global', workspaceId: null })

    const scoped = listSessions(db, { workspaceId: 'ws-a' })
    expect(scoped).toHaveLength(2)
    expect(scoped.every((row) => row.workspaceId === 'ws-a')).toBe(true)
    expect(scoped.some((row) => row.id === first.id)).toBe(true)

    expect(listSessions(db, { workspaceId: null })).toHaveLength(4)
    expect(listSessions(db)).toHaveLength(4)
  })

  it('gets a session by id and returns null when missing', () => {
    const { db } = createDatabase()
    const created = createSession(db, { title: '可查询' })

    expect(getSession(db, created.id)?.title).toBe('可查询')
    expect(getSession(db, 'missing-session')).toBeNull()
  })

  it('updates only the provided fields', () => {
    const { db } = createDatabase()
    const created = createSession(db, {
      title: '原会话',
      workspaceId: 'ws-1',
      permissionMode: 'auto',
      goalMode: true,
      goalMaxRounds: 20,
      shareMemory: true,
    })

    const updated = updateSession(db, created.id, { title: '新标题', pinned: true })

    expect(updated?.title).toBe('新标题')
    expect(updated?.pinned).toBe(true)
    expect(updated?.workspaceId).toBe('ws-1')
    expect(updated?.permissionMode).toBe('auto')
    expect(updated?.goalMode).toBe(true)
    expect(updated?.goalMaxRounds).toBe(20)
    expect(updated?.shareMemory).toBe(true)
  })

  it('treats an empty patch as a no-op', () => {
    const { db } = createDatabase()
    const created = createSession(db, { title: '保持不变' })

    expect(updateSession(db, created.id, {})).toEqual(created)
  })

  it('clears nullable fields and clamps goal rounds on update', () => {
    const { db } = createDatabase()
    const created = createSession(db, {
      title: '可清空',
      modelProviderId: 'provider-1',
      workspaceId: 'ws-1',
      goalMaxRounds: 20,
    })

    const cleared = updateSession(db, created.id, {
      title: null,
      modelProviderId: null,
      workspaceId: null,
    })
    expect(cleared?.title).toBeNull()
    expect(cleared?.modelProviderId).toBeNull()
    expect(cleared?.workspaceId).toBeNull()

    expect(updateSession(db, created.id, { goalMaxRounds: 500 })?.goalMaxRounds).toBe(100)
    expect(updateSession(db, created.id, { goalMaxRounds: 0 })?.goalMaxRounds).toBe(10)
  })

  it('returns null for missing sessions so the caller can emit 404', () => {
    const { db } = createDatabase()

    expect(getSession(db, 'missing-session')).toBeNull()
    expect(updateSession(db, 'missing-session', { pinned: true })).toBeNull()
    expect(markSessionRead(db, 'missing-session')).toBeNull()
    expect(deleteSession(db, 'missing-session')).toBe(false)
  })

  it('marks a session read and persists the flag', () => {
    const handle = createDatabase()
    const { db } = handle
    const created = createSession(db, { title: '未读会话' })
    handle.db.update(sessions).set({ unread: true }).where(eq(sessions.id, created.id)).run()

    expect(getSession(db, created.id)?.unread).toBe(true)

    const read = markSessionRead(db, created.id)
    expect(read?.unread).toBe(false)
    expect(getSession(db, created.id)?.unread).toBe(false)
  })

  it('deletes capability leases before the session and cascades messages', () => {
    const { db } = createDatabase()
    const created = createSession(db, { title: '待删除' })
    const other = createSession(db, { title: '保留' })

    db.insert(capabilityLeases)
      .values({
        id: 'lease-1',
        sessionId: created.id,
        runId: null,
        approvalId: null,
        toolName: 'run_shell',
        source: 'approval',
        host: 'host-1',
        resource: '/tmp',
        scope: { mode: 'read' },
        label: '测试租约',
        createdBy: 'tester',
        expiresAt: '2099-01-01 00:00:00',
        useCount: 0,
      })
      .run()
    db.insert(capabilityLeases)
      .values({
        id: 'lease-other',
        sessionId: other.id,
        runId: null,
        approvalId: null,
        toolName: 'run_shell',
        source: 'approval',
        host: 'host-1',
        resource: '/tmp',
        scope: {},
        label: '保留租约',
        createdBy: 'tester',
        expiresAt: '2099-01-01 00:00:00',
        useCount: 0,
      })
      .run()
    db.insert(messages)
      .values({
        sessionId: created.id,
        role: 'user',
        content: '会随会话删除',
        attachmentIds: [],
      })
      .run()

    expect(deleteSession(db, created.id)).toBe(true)
    expect(getSession(db, created.id)).toBeNull()
    expect(listMessages(db, created.id)).toHaveLength(0)
    expect(
      db.select().from(capabilityLeases).where(eq(capabilityLeases.sessionId, created.id)).all(),
    ).toHaveLength(0)
    expect(
      db.select().from(capabilityLeases).where(eq(capabilityLeases.sessionId, other.id)).all(),
    ).toHaveLength(1)
    expect(getSession(db, other.id)?.title).toBe('保留')
  })

  it('lists messages by id ascending and scopes them to the session', () => {
    const { db } = createDatabase()
    const created = createSession(db, { title: '消息会话' })
    const other = createSession(db, { title: '其他会话' })

    for (const [role, content] of [
      ['user', '第一句'],
      ['assistant', '第二句'],
      ['user', '第三句'],
    ] as const) {
      db.insert(messages).values({ sessionId: created.id, role, content, attachmentIds: [] }).run()
    }
    db.insert(messages)
      .values({
        sessionId: created.id,
        role: 'user',
        content: '带附件',
        attachmentIds: ['attachment-1'],
      })
      .run()
    db.insert(messages)
      .values({ sessionId: other.id, role: 'user', content: '不该出现', attachmentIds: [] })
      .run()

    const rows = listMessages(db, created.id)

    expect(rows.map((row) => row.content)).toEqual(['第一句', '第二句', '第三句', '带附件'])
    expect(rows.map((row) => row.id)).toEqual([...rows.map((row) => row.id)].sort((a, b) => a - b))
    expect(rows.every((row) => row.sessionId === created.id)).toBe(true)
    expect(rows[3]?.attachmentIds).toEqual(['attachment-1'])
    expect(listMessages(db, other.id).map((row) => row.content)).toEqual(['不该出现'])
  })

  it('returns an empty list for a session without messages', () => {
    const { db } = createDatabase()
    const created = createSession(db, {})

    expect(listMessages(db, created.id)).toEqual([])
    expect(listMessages(db, 'missing-session')).toEqual([])
  })
})
