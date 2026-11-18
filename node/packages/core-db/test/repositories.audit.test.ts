import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  auditLogs,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '../src'
import {
  AUDIT_CSV_COLUMNS,
  appendAudit,
  auditActorId,
  auditDeviceId,
  countAudit,
  getAudit,
  listAudit,
  toCsv,
  type AppendAuditInput,
  type AuditLogRow,
} from '../src/repositories/audit'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-audit-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

function record(db: OpsDatabase, overrides: Partial<AppendAuditInput> = {}): AuditLogRow {
  return appendAudit(db, {
    category: 'execution',
    action: 'tool.requested',
    outcome: 'succeeded',
    summary: '请求执行 run_shell',
    ...overrides,
  })
}

afterEach(() => {
  delete process.env.OPS_AGENT_ACTOR_ID
  delete process.env.OPS_AGENT_DEVICE_ID
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('audit repository', () => {
  it('appends a row with uuid, timestamps and the given fields', () => {
    const db = createDatabase()

    const row = record(db, {
      category: 'configuration',
      action: 'config.update',
      outcome: 'failed',
      severity: 'warning',
      summary: '更新模型服务失败',
      sessionId: 'session-1',
      runId: 'run-1',
      resourceType: 'model-provider',
      resourceId: 'provider-1',
      source: 'api',
      errorCode: 'HTTP_500',
    })

    expect(row.id).toMatch(UUID_PATTERN)
    expect(row.requestId).toMatch(UUID_PATTERN)
    expect(row.occurredAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    expect(row.recordedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    expect(row).toMatchObject({
      category: 'configuration',
      action: 'config.update',
      outcome: 'failed',
      severity: 'warning',
      summary: '更新模型服务失败',
      sessionId: 'session-1',
      runId: 'run-1',
      resourceType: 'model-provider',
      resourceId: 'provider-1',
      source: 'api',
      errorCode: 'HTTP_500',
    })
    expect(db.select().from(auditLogs).all()).toHaveLength(1)
  })

  it('applies context defaults when no actor/device are provided', () => {
    const db = createDatabase()
    delete process.env.OPS_AGENT_ACTOR_ID
    delete process.env.OPS_AGENT_DEVICE_ID

    const row = record(db, { summary: '默认上下文' })

    expect(row.actorType).toBe('local')
    expect(row.actorId).toBe('local-user')
    expect(row.actorId).toBe(auditActorId())
    expect(row.deviceId).toBe(auditDeviceId())
    expect(row.deviceId.length).toBeGreaterThan(0)
    expect(row.severity).toBe('info')
    expect(row.source).toBe('api')
    expect(row.requestId).toMatch(UUID_PATTERN)
    expect(row.changesJson).toEqual({})
    expect(row.metadataJson).toEqual({})
    expect(row.errorCode).toBeNull()
    expect(row.sessionId).toBeNull()
    expect(row.runId).toBeNull()
    expect(row.resourceType).toBeNull()
    expect(row.resourceId).toBeNull()
  })

  it('reads actor and device from environment variables when configured', () => {
    const db = createDatabase()
    process.env.OPS_AGENT_ACTOR_ID = '  ops-bot  '
    process.env.OPS_AGENT_DEVICE_ID = 'device-7'

    const row = record(db)

    expect(row.actorId).toBe('ops-bot')
    expect(row.deviceId).toBe('device-7')
  })

  it('honours explicit context overrides and occurredAt', () => {
    const db = createDatabase()

    const row = record(db, {
      severity: 'critical',
      actorType: 'user',
      actorId: 'tester',
      deviceId: 'workstation',
      source: 'cli',
      requestId: 'req-fixed',
      occurredAt: '2026-03-04T05:06:07Z',
    })

    expect(row.occurredAt).toBe('2026-03-04 05:06:07')
    expect(row.severity).toBe('critical')
    expect(row.actorType).toBe('user')
    expect(row.actorId).toBe('tester')
    expect(row.deviceId).toBe('workstation')
    expect(row.source).toBe('cli')
    expect(row.requestId).toBe('req-fixed')
    expect(row.recordedAt >= row.occurredAt).toBe(true)
  })

  it('gets a row by id and returns null for unknown ids', () => {
    const db = createDatabase()
    const row = record(db, { summary: '按 id 读取' })

    expect(getAudit(db, row.id)?.summary).toBe('按 id 读取')
    expect(getAudit(db, 'missing')).toBeNull()
  })

  it('round-trips changes and metadata as JSON objects', () => {
    const db = createDatabase()

    const row = record(db, {
      changes: {
        before: { status: 'queued' },
        after: { status: 'running' },
        nested: { steps: [1, 2, 3], enabled: true },
      },
      metadata: {
        command_sha256: 'abc123',
        note: '中文备注',
        tags: ['ssh', 'shell'],
      },
    })

    expect(row.changesJson).toEqual({
      before: { status: 'queued' },
      after: { status: 'running' },
      nested: { steps: [1, 2, 3], enabled: true },
    })
    expect(row.metadataJson).toEqual({
      command_sha256: 'abc123',
      note: '中文备注',
      tags: ['ssh', 'shell'],
    })
  })

  it('stores summaries and metadata without redaction', () => {
    const db = createDatabase()

    const row = record(db, {
      summary: 'sudo 密码 SuperSecret! 原样保留',
      metadata: { password: 'SuperSecret!', command: 'echo SuperSecret!' },
    })

    expect(row.summary).toContain('SuperSecret!')
    expect((row.metadataJson as Record<string, unknown>).password).toBe('SuperSecret!')
  })

  it('lists rows newest occurred_at first with id as tie-breaker', () => {
    const db = createDatabase()
    const first = record(db, { occurredAt: '2026-03-01T00:00:00Z' })
    const second = record(db, { occurredAt: '2026-03-03T00:00:00Z' })
    const third = record(db, { occurredAt: '2026-03-02T00:00:00Z' })
    const tieA = record(db, { occurredAt: '2026-03-04T00:00:00Z' })
    const tieB = record(db, { occurredAt: '2026-03-04T00:00:00Z' })

    const rows = listAudit(db)

    expect(rows).toHaveLength(5)
    expect(rows.slice(0, 2).map((row) => row.id)).toEqual([tieA.id, tieB.id].sort().reverse())
    expect(rows.slice(2).map((row) => row.id)).toEqual([second.id, third.id, first.id])
  })

  it('filters by category, sessionId and outcome', () => {
    const db = createDatabase()
    record(db, {
      occurredAt: '2026-01-03T00:00:00Z',
      category: 'execution',
      sessionId: 's-1',
      outcome: 'succeeded',
    })
    record(db, {
      occurredAt: '2026-01-02T00:00:00Z',
      category: 'execution',
      sessionId: 's-2',
      outcome: 'failed',
    })
    record(db, {
      occurredAt: '2026-01-01T00:00:00Z',
      category: 'configuration',
      sessionId: 's-1',
      outcome: 'succeeded',
    })

    expect(listAudit(db, { category: 'execution' })).toHaveLength(2)
    expect(listAudit(db, { sessionId: 's-1' })).toHaveLength(2)
    expect(listAudit(db, { outcome: 'failed' })).toHaveLength(1)
    expect(listAudit(db, { category: 'execution', outcome: 'failed' })[0]?.sessionId).toBe('s-2')
    expect(
      listAudit(db, { category: 'execution', sessionId: 's-1', outcome: 'succeeded' }),
    ).toHaveLength(1)
    expect(listAudit(db, { category: 'nope' })).toEqual([])
  })

  it('paginates with limit and offset in descending order', () => {
    const db = createDatabase()
    for (let day = 1; day <= 5; day += 1) {
      record(db, { occurredAt: `2026-01-0${day}T00:00:00Z`, summary: `第 ${day} 条` })
    }

    const page = listAudit(db, { limit: 2, offset: 1 })

    expect(page.map((row) => row.summary)).toEqual(['第 4 条', '第 3 条'])
    expect(listAudit(db, { limit: 10, offset: 4 })).toHaveLength(1)
    expect(listAudit(db, { limit: 2, offset: 99 })).toEqual([])
  })

  it('counts all rows and filtered rows', () => {
    const db = createDatabase()
    record(db, { category: 'execution', outcome: 'succeeded' })
    record(db, { category: 'execution', outcome: 'failed' })
    record(db, { category: 'configuration', outcome: 'succeeded' })

    expect(countAudit(db)).toBe(3)
    expect(countAudit(db, { category: 'execution' })).toBe(2)
    expect(countAudit(db, { outcome: 'succeeded', category: 'configuration' })).toBe(1)
    expect(countAudit(db, { category: 'nope' })).toBe(0)
  })

  it('returns empty results on an empty table', () => {
    const db = createDatabase()

    expect(listAudit(db)).toEqual([])
    expect(listAudit(db, { category: 'execution', sessionId: 's-1' })).toEqual([])
    expect(countAudit(db)).toBe(0)
    expect(getAudit(db, 'missing')).toBeNull()
    expect(toCsv([])).toBe(`${AUDIT_CSV_COLUMNS.join(',')}\n`)
  })

  it('renders csv with a stable column order', () => {
    const db = createDatabase()
    const row = record(db, {
      summary: '更新模型服务',
      metadata: { method: 'PUT' },
    })

    const lines = toCsv([row]).split('\n')

    expect(lines[0]).toBe(
      'id,occurred_at,actor,device,category,action,outcome,severity,resource_type,resource_id,session_id,run_id,summary,metadata',
    )
    const cells = lines[1]!.split(',')
    expect(cells).toHaveLength(AUDIT_CSV_COLUMNS.length)
    expect(cells[0]).toBe(row.id)
    expect(cells[1]).toBe(row.occurredAt)
    expect(cells[2]).toBe(row.actorId)
    expect(cells[3]).toBe(row.deviceId)
    expect(cells[4]).toBe('execution')
    expect(cells[5]).toBe('tool.requested')
    expect(cells[6]).toBe('succeeded')
    expect(cells[7]).toBe('info')
    expect(cells[8]).toBe('')
    expect(cells[9]).toBe('')
    expect(cells[10]).toBe('')
    expect(cells[11]).toBe('')
    expect(cells[12]).toBe('更新模型服务')
    expect(cells[13]).toBe('"{""method"":""PUT""}"')
    expect(lines.at(-1)).toBe('')
  })

  it('escapes commas, quotes and newlines in csv cells', () => {
    const db = createDatabase()
    const row = record(db, {
      summary: '含逗号,和"引号"\n还有换行',
      metadata: { note: 'a,b', nested: { x: 1 } },
    })

    const csv = toCsv([row])

    expect(csv).toContain('"含逗号,和""引号""\n还有换行"')
    expect(csv).toContain('"{""note"":""a,b"",""nested"":{""x"":1}}"')
    expect(csv.startsWith(`${AUDIT_CSV_COLUMNS.join(',')}\n`)).toBe(true)
    expect(csv.endsWith('\n')).toBe(true)
  })

  it('renders null columns as empty csv cells', () => {
    const db = createDatabase()
    const row = record(db, {
      summary: '空列',
      metadata: {},
    })

    const line = toCsv([row]).split('\n')[1]!
    const cells = line.split(',')

    expect(cells[8]).toBe('')
    expect(cells[9]).toBe('')
    expect(cells[10]).toBe('')
    expect(cells[11]).toBe('')
    expect(cells[12]).toBe('空列')
    expect(cells[13]).toBe('{}')
    expect(line.startsWith(`${row.id},${row.occurredAt},`)).toBe(true)
  })
})
