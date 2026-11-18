import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  approvals,
  capabilityLeases,
  openDatabase,
  readSchemaFile,
  runs,
  sessions,
  type DatabaseHandle,
  type OpsDatabase,
} from '../src'
import {
  APPROVAL_TTL_MINUTES,
  LEASE_DEFAULT_MINUTES,
  createApproval,
  decideApproval,
  expireStaleApprovals,
  getApproval,
  listApprovals,
  listLeases,
  revokeLease,
} from '../src/repositories/approvals'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-approvals-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

function addSession(db: OpsDatabase, id: string): void {
  db.insert(sessions)
    .values({
      id,
      title: id,
      permissionMode: 'auto',
      planApproval: false,
      goalMode: false,
      goalMaxRounds: 5,
      shareMemory: true,
      pinned: false,
      unread: false,
    })
    .run()
}

function addRun(db: OpsDatabase, sessionId: string, id: string): void {
  db.insert(runs)
    .values({
      id,
      sessionId,
      status: 'waiting_approval',
      cancelRequested: false,
      autoContinue: false,
      readOnly: false,
      question: id,
      attachmentIds: [],
    })
    .run()
}

function seed(db: OpsDatabase, sessionId = 's-1', runId = 'r-1'): void {
  addSession(db, sessionId)
  addRun(db, sessionId, runId)
}

const leaseScope = {
  tool: 'run_shell',
  source: 'builtin',
  host: 'web-01',
  resource: '/var/log',
  label: '重启 nginx',
  digest: 'abc',
}

function sqliteMs(value: string): number {
  return Date.parse(`${value.replace(' ', 'T')}Z`)
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('approvals repository', () => {
  it('creates a pending approval with uuid and ttl expiry', () => {
    const db = createDatabase()
    seed(db)
    const before = Date.now()
    const row = createApproval(db, {
      runId: 'r-1',
      callId: 'call-1',
      toolName: 'run_shell',
      arguments: { command: 'uptime' },
      summary: '重启 nginx',
      leaseScope,
    })
    expect(row.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(row.status).toBe('pending')
    expect(row.sessionId).toBe('s-1')
    expect(row.decidedBy).toBeNull()
    expect(row.decidedAt).toBeNull()
    expect(row.arguments).toEqual({ command: 'uptime' })
    expect(row.leaseScope).toMatchObject({ tool: 'run_shell' })
    const ttlMs = sqliteMs(row.expiresAt) - before
    expect(ttlMs).toBeGreaterThan((APPROVAL_TTL_MINUTES - 1) * 60_000)
    expect(ttlMs).toBeLessThan((APPROVAL_TTL_MINUTES + 1) * 60_000)
  })

  it('derives session id from the run and honours ttlMinutes', () => {
    const db = createDatabase()
    seed(db)
    const before = Date.now()
    const row = createApproval(db, {
      runId: 'r-1',
      callId: 'call-1',
      toolName: 'run_shell',
      summary: 'x',
      ttlMinutes: 5,
    })
    expect(row.sessionId).toBe('s-1')
    const ttlMs = sqliteMs(row.expiresAt) - before
    expect(ttlMs).toBeGreaterThan(4 * 60_000)
    expect(ttlMs).toBeLessThan(6 * 60_000)
  })

  it('rejects creation for unknown runs without a session', () => {
    const db = createDatabase()
    expect(() =>
      createApproval(db, {
        runId: 'missing',
        callId: 'call-1',
        toolName: 'run_shell',
        summary: 'x',
      }),
    ).toThrow(TypeError)
  })

  it('reads a single approval and returns null when missing', () => {
    const db = createDatabase()
    seed(db)
    const row = createApproval(db, {
      runId: 'r-1',
      callId: 'call-1',
      toolName: 'run_shell',
      summary: 'x',
      sessionId: 's-1',
    })
    expect(getApproval(db, row.id)).toEqual(row)
    expect(getApproval(db, 'missing')).toBeNull()
  })

  it('lists approvals by run in creation order', () => {
    const db = createDatabase()
    seed(db)
    seed(db, 's-2', 'r-2')
    const first = createApproval(db, {
      runId: 'r-1',
      callId: 'call-1',
      toolName: 'run_shell',
      summary: 'one',
    })
    const second = createApproval(db, {
      runId: 'r-1',
      callId: 'call-2',
      toolName: 'run_shell',
      summary: 'two',
    })
    createApproval(db, { runId: 'r-2', callId: 'call-9', toolName: 'run_shell', summary: 'other' })
    db.update(approvals)
      .set({ createdAt: '2026-01-01 00:00:00' })
      .where(eq(approvals.id, first.id))
      .run()
    db.update(approvals)
      .set({ createdAt: '2026-02-01 00:00:00' })
      .where(eq(approvals.id, second.id))
      .run()
    expect(listApprovals(db, 'r-1').map((row) => row.summary)).toEqual(['one', 'two'])
  })

  it('approves and creates a capability lease', () => {
    const db = createDatabase()
    seed(db)
    const row = createApproval(db, {
      runId: 'r-1',
      callId: 'call-1',
      toolName: 'run_shell',
      summary: 'x',
      leaseScope,
    })
    const result = decideApproval(db, row.id, {
      decision: 'approved',
      decidedBy: 'alice',
      leaseMinutes: 15,
    })
    expect(result.outcome).toBe('ok')
    expect(result.approval?.status).toBe('approved')
    expect(result.approval?.decidedBy).toBe('alice')
    expect(result.approval?.decidedAt).not.toBeNull()
    expect(result.lease).not.toBeNull()
    const stored = getApproval(db, row.id)
    expect(stored?.status).toBe('approved')
    expect(db.select().from(capabilityLeases).all()).toHaveLength(1)
  })

  it('rejects without creating a lease', () => {
    const db = createDatabase()
    seed(db)
    const row = createApproval(db, {
      runId: 'r-1',
      callId: 'call-1',
      toolName: 'run_shell',
      summary: 'x',
      leaseScope,
    })
    const result = decideApproval(db, row.id, {
      decision: 'rejected',
      decidedBy: 'bob',
      leaseMinutes: 30,
    })
    expect(result.outcome).toBe('ok')
    expect(result.approval?.status).toBe('rejected')
    expect(result.lease).toBeNull()
    expect(db.select().from(capabilityLeases).all()).toHaveLength(0)
  })

  it('treats a repeated decision as already_same', () => {
    const db = createDatabase()
    seed(db)
    const row = createApproval(db, {
      runId: 'r-1',
      callId: 'call-1',
      toolName: 'run_shell',
      summary: 'x',
    })
    decideApproval(db, row.id, { decision: 'approved', decidedBy: 'alice' })
    const again = decideApproval(db, row.id, { decision: 'approved', decidedBy: 'alice' })
    expect(again.outcome).toBe('already_same')
    expect(again.approval?.status).toBe('approved')
  })

  it('returns conflict when deciding against an existing decision', () => {
    const db = createDatabase()
    seed(db)
    const row = createApproval(db, {
      runId: 'r-1',
      callId: 'call-1',
      toolName: 'run_shell',
      summary: 'x',
    })
    decideApproval(db, row.id, { decision: 'approved', decidedBy: 'alice' })
    const conflict = decideApproval(db, row.id, { decision: 'rejected', decidedBy: 'bob' })
    expect(conflict.outcome).toBe('conflict')
    expect(conflict.approval?.status).toBe('approved')
    expect(conflict.lease).toBeNull()
  })

  it('returns not_found for unknown approvals', () => {
    const db = createDatabase()
    expect(decideApproval(db, 'missing', { decision: 'approved', decidedBy: 'a' })).toMatchObject({
      outcome: 'not_found',
      approval: null,
      lease: null,
    })
  })

  it('marks an expired pending approval when deciding', () => {
    const db = createDatabase()
    seed(db)
    const row = createApproval(db, {
      runId: 'r-1',
      callId: 'call-1',
      toolName: 'run_shell',
      summary: 'x',
    })
    db.update(approvals)
      .set({ expiresAt: '2000-01-01 00:00:00' })
      .where(eq(approvals.id, row.id))
      .run()
    const result = decideApproval(db, row.id, { decision: 'approved', decidedBy: 'alice' })
    expect(result.outcome).toBe('expired')
    expect(result.approval?.status).toBe('expired')
    expect(getApproval(db, row.id)?.status).toBe('expired')
  })

  it('expires stale pending approvals in bulk and returns the count', () => {
    const db = createDatabase()
    seed(db)
    const stale = createApproval(db, {
      runId: 'r-1',
      callId: 'call-1',
      toolName: 'run_shell',
      summary: 'stale',
    })
    const staleTwo = createApproval(db, {
      runId: 'r-1',
      callId: 'call-2',
      toolName: 'run_shell',
      summary: 'stale two',
    })
    const fresh = createApproval(db, {
      runId: 'r-1',
      callId: 'call-3',
      toolName: 'run_shell',
      summary: 'fresh',
      ttlMinutes: 60,
    })
    db.update(approvals)
      .set({ expiresAt: '2000-01-01 00:00:00' })
      .where(eq(approvals.id, stale.id))
      .run()
    db.update(approvals)
      .set({ expiresAt: '2000-01-01 00:00:00' })
      .where(eq(approvals.id, staleTwo.id))
      .run()

    expect(expireStaleApprovals(db, '2100-01-01 00:00:00')).toBe(3)
    expect(getApproval(db, fresh.id)?.status).toBe('expired')

    // 再用当前时间跑一次：没有新的过期行，返回 0
    const freshTwo = createApproval(db, {
      runId: 'r-1',
      callId: 'call-4',
      toolName: 'run_shell',
      summary: 'fresh two',
      ttlMinutes: 60,
    })
    expect(expireStaleApprovals(db, new Date())).toBe(0)
    expect(getApproval(db, freshTwo.id)?.status).toBe('pending')
  })

  it('writes lease fields from the approval scope', () => {
    const db = createDatabase()
    seed(db)
    const row = createApproval(db, {
      runId: 'r-1',
      callId: 'call-1',
      toolName: 'run_shell',
      summary: 'x',
      leaseScope,
    })
    const before = Date.now()
    const result = decideApproval(db, row.id, {
      decision: 'approved',
      decidedBy: 'alice',
      leaseMinutes: 15,
    })
    const lease = result.lease
    expect(lease).toMatchObject({
      sessionId: 's-1',
      runId: 'r-1',
      approvalId: row.id,
      toolName: 'run_shell',
      source: 'builtin',
      host: 'web-01',
      resource: '/var/log',
      label: '重启 nginx',
      createdBy: 'alice',
      revokedAt: null,
      revokedBy: null,
      lastUsedAt: null,
      useCount: 0,
    })
    expect(lease?.scope).toMatchObject(leaseScope)
    const ttlMs = sqliteMs(lease!.expiresAt) - before
    expect(ttlMs).toBeGreaterThan(14 * 60_000)
    expect(ttlMs).toBeLessThan(16 * 60_000)
  })

  it('defaults the lease to 30 minutes when minutes are omitted', () => {
    const db = createDatabase()
    seed(db)
    const row = createApproval(db, {
      runId: 'r-1',
      callId: 'call-1',
      toolName: 'run_shell',
      summary: 'x',
      leaseScope,
    })
    const before = Date.now()
    const result = decideApproval(db, row.id, { decision: 'approved', decidedBy: 'alice' })
    expect(result.outcome).toBe('ok')
    expect(result.lease).not.toBeNull()
    const ttlMs = sqliteMs(result.lease!.expiresAt) - before
    expect(ttlMs).toBeGreaterThan((LEASE_DEFAULT_MINUTES - 1) * 60_000)
    expect(ttlMs).toBeLessThan((LEASE_DEFAULT_MINUTES + 1) * 60_000)
  })

  it('creates no lease when minutes are zero or the approval has no scope', () => {
    const db = createDatabase()
    seed(db)
    const withScope = createApproval(db, {
      runId: 'r-1',
      callId: 'call-1',
      toolName: 'run_shell',
      summary: 'x',
      leaseScope,
    })
    const zero = decideApproval(db, withScope.id, {
      decision: 'approved',
      decidedBy: 'alice',
      leaseMinutes: 0,
    })
    expect(zero.outcome).toBe('ok')
    expect(zero.lease).toBeNull()

    const noScope = createApproval(db, {
      runId: 'r-1',
      callId: 'call-2',
      toolName: 'run_shell',
      summary: 'y',
    })
    const unsupported = decideApproval(db, noScope.id, {
      decision: 'approved',
      decidedBy: 'alice',
      leaseMinutes: 10,
    })
    expect(unsupported.outcome).toBe('lease_not_supported')
    expect(unsupported.approval?.status).toBe('pending')
    expect(db.select().from(capabilityLeases).all()).toHaveLength(0)
  })

  it('validates lease minutes within 1..60', () => {
    const db = createDatabase()
    seed(db)
    const row = createApproval(db, {
      runId: 'r-1',
      callId: 'call-1',
      toolName: 'run_shell',
      summary: 'x',
      leaseScope,
    })
    expect(() =>
      decideApproval(db, row.id, { decision: 'approved', decidedBy: 'a', leaseMinutes: 61 }),
    ).toThrow(RangeError)
    expect(() =>
      decideApproval(db, row.id, { decision: 'approved', decidedBy: 'a', leaseMinutes: -1 }),
    ).toThrow(RangeError)
    expect(() =>
      decideApproval(db, row.id, { decision: 'approved', decidedBy: 'a', leaseMinutes: 2.5 }),
    ).toThrow(RangeError)
    expect(() => decideApproval(db, row.id, { decision: 'allow', decidedBy: 'a' })).toThrow(
      TypeError,
    )

    const upper = decideApproval(db, row.id, {
      decision: 'approved',
      decidedBy: 'a',
      leaseMinutes: 60,
    })
    expect(upper.outcome).toBe('ok')
    const ttlMs = sqliteMs(upper.lease!.expiresAt) - Date.now()
    expect(ttlMs).toBeGreaterThan(59 * 60_000)
    expect(ttlMs).toBeLessThan(61 * 60_000)
  })

  it('lists leases for a session and excludes revoked ones', () => {
    const db = createDatabase()
    seed(db)
    const row = createApproval(db, {
      runId: 'r-1',
      callId: 'call-1',
      toolName: 'run_shell',
      summary: 'x',
      leaseScope,
    })
    const lease = decideApproval(db, row.id, {
      decision: 'approved',
      decidedBy: 'alice',
      leaseMinutes: 10,
    }).lease!

    expect(listLeases(db, 's-1').map((item) => item.id)).toEqual([lease.id])
    expect(listLeases(db, 's-2')).toEqual([])

    const revoked = revokeLease(db, 's-1', lease.id, { revokedBy: 'bob' })
    expect(revoked?.revokedAt).not.toBeNull()
    expect(revoked?.revokedBy).toBe('bob')
    expect(listLeases(db, 's-1')).toEqual([])
    expect(listLeases(db, 's-1', { activeOnly: false })).toHaveLength(1)
  })

  it('rejects revocation across sessions and keeps the lease active', () => {
    const db = createDatabase()
    seed(db)
    const row = createApproval(db, {
      runId: 'r-1',
      callId: 'call-1',
      toolName: 'run_shell',
      summary: 'x',
      leaseScope,
    })
    const lease = decideApproval(db, row.id, {
      decision: 'approved',
      decidedBy: 'alice',
      leaseMinutes: 10,
    }).lease!

    expect(revokeLease(db, 's-2', lease.id)).toBeNull()
    expect(revokeLease(db, 's-2', 'missing')).toBeNull()
    const stored = listLeases(db, 's-1')
    expect(stored).toHaveLength(1)
    expect(stored[0]?.revokedAt).toBeNull()
  })
})
