import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createApproval,
  createRun,
  finishRun,
  getApproval,
  getRun,
  getSession,
  listRunEvents,
  openDatabase,
  readSchemaFile,
  sessions,
  updateRunStatus,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { createWriteSessionService } from '../src/services/write-sessions'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-write-sessions-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('write session service', () => {
  it('creates a session with the default title', () => {
    const { db } = createDatabase()
    const service = createWriteSessionService(db)

    const row = service.create()

    expect(row.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    expect(row.title).toBe('新的运维会话')
    expect(row.permissionMode).toBe('auto')
    expect(row.unread).toBe(false)
  })

  it('updates only the provided fields', () => {
    const { db } = createDatabase()
    const service = createWriteSessionService(db)
    const created = service.create({ title: '原会话', workspaceId: 'ws-1', goalMode: true })

    const updated = service.update(created.id, { title: '新标题', pinned: true })

    expect(updated?.title).toBe('新标题')
    expect(updated?.pinned).toBe(true)
    expect(updated?.workspaceId).toBe('ws-1')
    expect(updated?.goalMode).toBe(true)
  })

  it('marks a session read', () => {
    const { db } = createDatabase()
    const service = createWriteSessionService(db)
    const created = service.create({ title: '未读会话' })
    db.update(sessions).set({ unread: true }).where(eq(sessions.id, created.id)).run()

    expect(getSession(db, created.id)?.unread).toBe(true)

    const read = service.markRead(created.id)

    expect(read?.unread).toBe(false)
    expect(getSession(db, created.id)?.unread).toBe(false)
  })

  it('stops queued runs and reports the count', () => {
    const { db } = createDatabase()
    const service = createWriteSessionService(db)
    const created = service.create({ title: '待停止' })
    const run = createRun(db, { sessionId: created.id, question: '队列中' })

    expect(run.status).toBe('queued')

    const result = service.stop(created.id)

    expect(result).toEqual({ stopped: 1 })
    expect(getRun(db, run.id)?.status).toBe('cancelled')
  })

  it('rejects pending approvals when the run is stopped', () => {
    const { db } = createDatabase()
    const service = createWriteSessionService(db)
    const created = service.create({ title: '等待审批' })
    const run = createRun(db, { sessionId: created.id, question: '重启 nginx' })
    const approval = createApproval(db, {
      runId: run.id,
      callId: 'call-1',
      toolName: 'workspace_shell',
      arguments: { command: 'systemctl restart nginx' },
      summary: '重启 nginx',
    })
    updateRunStatus(db, run.id, 'waiting_approval')

    expect(service.stop(created.id)).toEqual({ stopped: 1 })

    expect(getRun(db, run.id)?.status).toBe('cancelled')
    expect(getApproval(db, approval.id)?.status).toBe('rejected')
    expect(getApproval(db, approval.id)?.decidedBy).toBe('system:stop')
    const events = listRunEvents(db, run.id)
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'approval_decided',
          payload: expect.objectContaining({ approval_id: approval.id, decision: 'rejected' }),
        }),
      ]),
    )
  })

  it('does not count terminal runs when stopping', () => {
    const { db } = createDatabase()
    const service = createWriteSessionService(db)
    const created = service.create({ title: '混合状态' })
    const done = createRun(db, { sessionId: created.id, question: '已完成' })
    finishRun(db, done.id, { status: 'succeeded', answer: 'ok' })

    const result = service.stop(created.id)

    expect(result).toEqual({ stopped: 0 })
    expect(getRun(db, done.id)?.status).toBe('succeeded')
  })

  it('removes a session so it no longer exists', () => {
    const { db } = createDatabase()
    const service = createWriteSessionService(db)
    const created = service.create({ title: '待删除' })

    expect(service.remove(created.id)).toBe(true)
    expect(getSession(db, created.id)).toBeNull()
    expect(service.remove(created.id)).toBe(false)
  })
})
