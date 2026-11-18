import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  backupReservations,
  fileBackups,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '../src'
import {
  cleanupPlan,
  createBackupRule,
  deleteBackup,
  deleteBackupRule,
  getBackup,
  getBackupRule,
  listBackups,
  listFileOperations,
  listReservations,
  listBackupRules,
  recordBackup,
  recordFileOperation,
  releaseReservation,
  reserveBackup,
  updateBackupRule,
  type RecordBackupInput,
} from '../src/repositories/backup'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-backup-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

function backupInput(overrides: Partial<RecordBackupInput> = {}): RecordBackupInput {
  return {
    workspaceId: 'ws-1',
    serverId: 'srv-1',
    sourcePath: '/etc/nginx/nginx.conf',
    sizeBytes: 2048,
    sha256: 'a'.repeat(64),
    ...overrides,
  }
}

function recordBackups(db: OpsDatabase, count: number, sourcePath: string): string[] {
  const ids: string[] = []
  for (let index = 0; index < count; index += 1) {
    const row = recordBackup(
      db,
      backupInput({
        sourcePath,
        sizeBytes: 100 + index,
        sha256: `${index}`.padStart(64, 'b'),
      }),
    )
    ids.push(row.id)
  }
  return ids
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('backup rules', () => {
  it('creates a rule with defaults and lists it by priority', () => {
    const db = createDatabase()

    const low = createBackupRule(db, { namePattern: 'low', priority: 200 })
    const high = createBackupRule(db, {
      namePattern: 'high',
      priority: 10,
      scope: 'path',
      workspaceId: 'ws-1',
      pathGlob: '*.conf',
      retentionVersions: 5,
      options: { compress: true },
    })

    expect(high.id).toMatch(UUID_PATTERN)
    expect(high.kind).toBe('auto')
    expect(high.destination).toBe('local')
    expect(high.enabled).toBe(true)
    expect(high.maxSizeBytes).toBe(0)
    expect(high.retentionDays).toBe(30)
    expect(high.options).toEqual({ compress: true })
    expect(high.createdAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)

    const rules = listBackupRules(db)
    expect(rules.map((rule) => rule.id)).toEqual([high.id, low.id])
  })

  it('filters rules to enabled only', () => {
    const db = createDatabase()
    createBackupRule(db, { namePattern: 'on', enabled: true })
    const off = createBackupRule(db, { namePattern: 'off', enabled: false })

    const enabled = listBackupRules(db, { enabledOnly: true })
    expect(enabled.map((rule) => rule.namePattern)).toEqual(['on'])

    expect(listBackupRules(db).map((rule) => rule.id)).toContain(off.id)
  })

  it('updates a rule partially and returns null for unknown ids', () => {
    const db = createDatabase()
    const rule = createBackupRule(db, { namePattern: 'before' })

    const updated = updateBackupRule(db, rule.id, {
      namePattern: 'after',
      priority: 7,
      enabled: false,
      retentionVersions: 3,
    })

    expect(updated).not.toBeNull()
    expect(updated?.namePattern).toBe('after')
    expect(updated?.priority).toBe(7)
    expect(updated?.enabled).toBe(false)
    expect(updated?.retentionVersions).toBe(3)
    expect(updated?.kind).toBe(rule.kind)
    expect(updated?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)

    expect(updateBackupRule(db, randomUUID(), { priority: 1 })).toBeNull()
    expect(getBackupRule(db, rule.id)?.namePattern).toBe('after')
  })

  it('deletes a rule and reports whether a row existed', () => {
    const db = createDatabase()
    const rule = createBackupRule(db, { namePattern: 'temp' })

    expect(deleteBackupRule(db, rule.id)).toBe(true)
    expect(deleteBackupRule(db, rule.id)).toBe(false)
    expect(getBackupRule(db, rule.id)).toBeNull()
    expect(listBackupRules(db)).toEqual([])
  })
})

describe('file backups', () => {
  it('records a backup row with size, hash, path and status', () => {
    const db = createDatabase()

    const row = recordBackup(
      db,
      backupInput({ ruleId: 'rule-1', runId: 'run-1', operationId: 'op-1' }),
    )

    expect(row.id).toMatch(UUID_PATTERN)
    expect(row.workspaceId).toBe('ws-1')
    expect(row.serverId).toBe('srv-1')
    expect(row.sourcePath).toBe('/etc/nginx/nginx.conf')
    expect(row.backupPath).toBe('/etc/nginx/nginx.conf.v1')
    expect(row.sizeBytes).toBe(2048)
    expect(row.sha256).toBe('a'.repeat(64))
    expect(row.status).toBe('verified')
    expect(row.pinned).toBe(false)
    expect(row.version).toBe(1)
    expect(row.ruleId).toBe('rule-1')
    expect(row.runId).toBe('run-1')
    expect(row.operationId).toBe('op-1')
    expect(row.createdAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  })

  it('increments the version per source path and honours explicit versions', () => {
    const db = createDatabase()

    const first = recordBackup(db, backupInput())
    const second = recordBackup(db, backupInput())
    const other = recordBackup(db, backupInput({ sourcePath: '/etc/hosts' }))
    const explicit = recordBackup(db, backupInput({ version: 9, status: 'pending' }))

    expect(first.version).toBe(1)
    expect(second.version).toBe(2)
    expect(other.version).toBe(1)
    expect(explicit.version).toBe(9)
    expect(explicit.status).toBe('pending')
    expect(explicit.expiresAt).toBeNull()
  })

  it('lists backups filtered by workspace, host and source path', () => {
    const db = createDatabase()
    const keep = recordBackup(db, backupInput({ backupPath: '/backup/keep' }))
    const otherWorkspace = recordBackup(db, backupInput({ workspaceId: 'ws-2' }))
    const otherHost = recordBackup(db, backupInput({ serverId: 'srv-2' }))
    const otherPath = recordBackup(db, backupInput({ sourcePath: '/etc/hosts' }))

    const byWorkspace = listBackups(db, { workspaceId: 'ws-1' })
    expect(byWorkspace.map((row) => row.id).sort()).toEqual(
      [keep.id, otherHost.id, otherPath.id].sort(),
    )

    const byHost = listBackups(db, { host: 'srv-1' })
    expect(byHost.map((row) => row.id).sort()).toEqual(
      [keep.id, otherWorkspace.id, otherPath.id].sort(),
    )

    const byPath = listBackups(db, {
      workspaceId: 'ws-1',
      serverId: 'srv-1',
      sourcePath: '/etc/hosts',
    })
    expect(byPath.map((row) => row.id)).toEqual([otherPath.id])
  })

  it('orders backups newest first and applies a limit', () => {
    const db = createDatabase()
    const ids = recordBackups(db, 3, '/var/log/app.log')

    const all = listBackups(db, { limit: 10 })
    expect(all.map((row) => row.version)).toEqual([3, 2, 1])

    const limited = listBackups(db, { limit: 2 })
    expect(limited.map((row) => row.id)).toEqual([ids[2], ids[1]])
    expect(listBackups(db, { sourcePath: '/missing' })).toEqual([])
  })

  it('returns null for an unknown backup id', () => {
    const db = createDatabase()
    expect(getBackup(db, randomUUID())).toBeNull()
  })

  it('deletes a backup row and reports existence', () => {
    const db = createDatabase()
    const row = recordBackup(db, backupInput())

    expect(deleteBackup(db, row.id)).toBe(true)
    expect(deleteBackup(db, row.id)).toBe(false)
    expect(getBackup(db, row.id)).toBeNull()
    expect(listBackups(db)).toEqual([])
  })
})

describe('backup reservations', () => {
  it('reserves space with a clamped byte count and an expiry', () => {
    const db = createDatabase()

    const reservation = reserveBackup(db, {
      serverId: 'srv-1',
      path: '/var/lib/app',
      reservedBytes: 4096,
      owner: 'agent',
    })
    const clamped = reserveBackup(db, {
      serverId: 'srv-1',
      path: '/var/lib/app',
      reservedBytes: -10,
      owner: 'agent',
      ttlSeconds: 60,
    })
    const otherServer = reserveBackup(db, {
      serverId: 'srv-2',
      path: '/srv/data',
      reservedBytes: 1,
      owner: 'agent',
    })

    expect(reservation.id).toMatch(UUID_PATTERN)
    expect(reservation.reservedBytes).toBe(4096)
    expect(reservation.expiresAt > reservation.createdAt).toBe(true)
    expect(clamped.reservedBytes).toBe(0)

    expect(
      listReservations(db, { serverId: 'srv-1' })
        .map((row) => row.id)
        .sort(),
    ).toEqual([reservation.id, clamped.id].sort())
    expect(listReservations(db, { activeOnly: true }).map((row) => row.id)).toContain(
      otherServer.id,
    )
  })

  it('releases a reservation and hides expired ones by default filter', () => {
    const db = createDatabase()
    const reservation = reserveBackup(db, {
      serverId: 'srv-1',
      path: '/var/lib/app',
      reservedBytes: 1024,
      owner: 'agent',
    })
    db.insert(backupReservations)
      .values({
        id: 'expired-reservation',
        serverId: 'srv-1',
        path: '/var/lib/app',
        reservedBytes: 512,
        owner: 'agent',
        expiresAt: '2000-01-01 00:00:00',
      })
      .run()

    expect(listReservations(db)).toHaveLength(2)
    const active = listReservations(db, { activeOnly: true })
    expect(active.map((row) => row.id)).toEqual([reservation.id])

    expect(releaseReservation(db, reservation.id)).toBe(true)
    expect(releaseReservation(db, reservation.id)).toBe(false)
    expect(listReservations(db).map((row) => row.id)).toEqual(['expired-reservation'])
  })
})

describe('file operations', () => {
  it('records and filters file operations', () => {
    const db = createDatabase()
    const pending = recordFileOperation(db, {
      workspaceId: 'ws-1',
      serverId: 'srv-1',
      path: '/etc/nginx/nginx.conf',
      operation: 'write',
      beforeHash: 'c'.repeat(64),
      backupId: 'backup-1',
      approvalId: 'approval-1',
    })
    const done = recordFileOperation(db, {
      workspaceId: 'ws-1',
      serverId: 'srv-2',
      path: '/etc/hosts',
      operation: 'delete',
      status: 'failed',
      error: 'permission denied',
    })

    expect(pending.id).toMatch(UUID_PATTERN)
    expect(pending.status).toBe('pending')
    expect(pending.beforeHash).toBe('c'.repeat(64))
    expect(pending.afterHash).toBeNull()
    expect(pending.finishedAt).toBeNull()
    expect(done.status).toBe('failed')
    expect(done.error).toBe('permission denied')
    expect(done.finishedAt).not.toBeNull()

    expect(listFileOperations(db)).toHaveLength(2)
    expect(
      listFileOperations(db, { workspaceId: 'ws-1', host: 'srv-1' }).map((row) => row.id),
    ).toEqual([pending.id])
    expect(listFileOperations(db, { path: '/etc/hosts' }).map((row) => row.id)).toEqual([done.id])
    expect(listFileOperations(db, { limit: 1 })).toHaveLength(1)
    expect(listFileOperations(db, { path: '/nope' })).toEqual([])
  })
})

describe('cleanup plan', () => {
  it('keeps the newest versions and never deletes rows', () => {
    const db = createDatabase()
    const ids = recordBackups(db, 4, '/var/log/app.log')

    const plan = cleanupPlan(db, { keepVersions: 2 })

    expect(plan.map((entry) => entry.backup.id).sort()).toEqual([ids[0], ids[1]].sort())
    expect(plan.every((entry) => entry.reason === 'versions')).toBe(true)
    expect(fileBackups_count(db)).toBe(4)
  })

  it('excludes pinned backups from candidates and from version ranking', () => {
    const db = createDatabase()
    const ids = recordBackups(db, 4, '/var/log/app.log')
    db.update(fileBackups)
      .set({ pinned: true })
      .where(eq(fileBackups.id, ids[1] as string))
      .run()

    const plan = cleanupPlan(db, { keepVersions: 2 })

    expect(plan.map((entry) => entry.backup.id)).toEqual([ids[0]])
    expect(plan.every((entry) => entry.backup.pinned === false)).toBe(true)
  })

  it('selects backups older than the day threshold by age', () => {
    const db = createDatabase()
    const fresh = recordBackup(db, backupInput({ sourcePath: '/var/log/fresh.log' }))
    const stale = recordBackup(db, backupInput({ sourcePath: '/var/log/stale.log' }))
    db.update(fileBackups)
      .set({ createdAt: '2020-01-01 00:00:00' })
      .where(eq(fileBackups.id, stale.id))
      .run()

    const plan = cleanupPlan(db, { olderThanDays: 30 })

    expect(plan.map((entry) => entry.backup.id)).toEqual([stale.id])
    expect(plan[0]?.reason).toBe('age')
    expect(plan.some((entry) => entry.backup.id === fresh.id)).toBe(false)
  })

  it('returns an empty plan without options or without candidates', () => {
    const db = createDatabase()
    expect(cleanupPlan(db, { keepVersions: 1 })).toEqual([])

    recordBackups(db, 2, '/var/log/app.log')
    expect(cleanupPlan(db, {})).toEqual([])
    expect(cleanupPlan(db, { keepVersions: 5 })).toEqual([])
    expect(cleanupPlan(db, { keepVersions: 1 })).toHaveLength(1)
  })
})

function fileBackups_count(db: OpsDatabase): number {
  return db.select().from(fileBackups).all().length
}
