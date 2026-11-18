import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  openDatabase,
  readSchemaFile,
  recordBackup,
  recordFileOperation,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { createOpsBackupService, type OpsBackupService } from '../src/services/ops-backup'
import {
  createOpsRemediationService,
  type OpsRemediationService,
} from '../src/services/ops-remediation'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

interface Fixture {
  db: OpsDatabase
  sqlite: DatabaseHandle['sqlite']
  backup: OpsBackupService
  remediation: OpsRemediationService
}

function setup(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-backup-remediation-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return {
    db: handle.db,
    sqlite: handle.sqlite,
    backup: createOpsBackupService(handle.db),
    remediation: createOpsRemediationService(handle.db),
  }
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('ops backup service', () => {
  it('creates a backup rule with repository defaults', () => {
    const { backup } = setup()
    const rule = backup.rules.create({
      workspaceId: 'w1',
      namePattern: 'nginx-{date}.tar.gz',
      pathGlob: '/etc/nginx/**',
    })

    expect(rule).toMatchObject({
      workspaceId: 'w1',
      namePattern: 'nginx-{date}.tar.gz',
      scope: 'global',
      kind: 'auto',
      destination: 'local',
      retentionVersions: 10,
      retentionDays: 30,
      enabled: true,
    })
    expect(backup.rules.get(rule.id)?.id).toBe(rule.id)
    expect(backup.rules.list()).toHaveLength(1)
  })

  it('updates and removes a backup rule, and filters by enabled state', () => {
    const { backup } = setup()
    const first = backup.rules.create({ namePattern: 'a-{date}', priority: 5 })
    const second = backup.rules.create({ namePattern: 'b-{date}', enabled: false })

    const updated = backup.rules.update(first.id, {
      retentionVersions: 3,
      enabled: false,
    })
    expect(updated).toMatchObject({ retentionVersions: 3, enabled: false })
    expect(backup.rules.list({ enabledOnly: true })).toHaveLength(0)

    expect(backup.rules.remove(second.id)).toBe(true)
    expect(backup.rules.list()).toHaveLength(1)
    expect(backup.rules.update(second.id, { namePattern: 'x' })).toBeNull()
  })

  it('lists recorded backups by host and removes one by id', () => {
    const { backup, db } = setup()
    const rule = backup.rules.create({ namePattern: 'db-{date}' })
    const older = recordBackup(db, {
      workspaceId: 'w1',
      serverId: 'web-1',
      sourcePath: '/etc/nginx/nginx.conf',
      sizeBytes: 1024,
      sha256: 'a'.repeat(64),
      ruleId: rule.id,
    })
    recordBackup(db, {
      workspaceId: 'w1',
      serverId: 'web-1',
      sourcePath: '/etc/nginx/nginx.conf',
      sizeBytes: 2048,
      sha256: 'b'.repeat(64),
    })
    recordBackup(db, {
      workspaceId: 'w1',
      serverId: 'db-1',
      sourcePath: '/var/lib/pgsql/postgresql.conf',
      sizeBytes: 4096,
      sha256: 'c'.repeat(64),
    })

    expect(backup.backups.list({ workspaceId: 'w1' })).toHaveLength(3)
    const webBackups = backup.backups.list({ host: 'web-1', limit: 1 })
    expect(webBackups).toHaveLength(1)
    expect(webBackups[0]?.serverId).toBe('web-1')
    expect(webBackups[0]?.version).toBe(2)

    expect(backup.backups.get(older.id)?.sha256).toBe('a'.repeat(64))
    expect(backup.backups.remove(older.id)).toBe(true)
    expect(backup.backups.get(older.id)).toBeNull()
  })

  it('reserves capacity and releases an active reservation', () => {
    const { backup } = setup()
    const reservation = backup.reservations.create({
      serverId: 'web-1',
      path: '/var/backups/app.tar.gz',
      reservedBytes: 5_000,
      owner: 'worker-1',
    })
    expect(reservation).toMatchObject({
      serverId: 'web-1',
      reservedBytes: 5_000,
      owner: 'worker-1',
    })

    expect(backup.reservations.list({ serverId: 'web-1', activeOnly: true })).toHaveLength(1)
    expect(backup.reservations.list({ serverId: 'db-1' })).toHaveLength(0)

    expect(backup.reservations.release(reservation.id)).toBe(true)
    expect(backup.reservations.list()).toHaveLength(0)
    expect(backup.reservations.release(reservation.id)).toBe(false)
  })

  it('lists file operations for a server', () => {
    const { backup, db } = setup()
    recordFileOperation(db, {
      workspaceId: 'w1',
      serverId: 'web-1',
      path: '/etc/nginx/nginx.conf',
      operation: 'delete',
      status: 'succeeded',
      afterHash: 'd'.repeat(64),
    })
    recordFileOperation(db, {
      workspaceId: 'w1',
      serverId: 'db-1',
      path: '/var/lib/pgsql/postgresql.conf',
      operation: 'modify',
    })

    const operations = backup.operations.list({ host: 'web-1' })
    expect(operations).toHaveLength(1)
    expect(operations[0]).toMatchObject({ operation: 'delete', status: 'succeeded' })
  })
})

describe('ops remediation service', () => {
  it('creates a policy with safe defaults', () => {
    const { remediation } = setup()
    const policy = remediation.policies.create({
      workspaceId: 'w1',
      name: '重启 nginx',
      toolName: 'restart_service',
      metric: 'process_down',
    })

    expect(policy).toMatchObject({
      workspaceId: 'w1',
      name: '重启 nginx',
      toolName: 'restart_service',
      enabled: true,
      dryRun: true,
      autoApprove: false,
      maxAttemptsPerHour: 3,
      cooldownMinutes: 30,
      consecutiveFailures: 0,
    })
    expect(remediation.policies.get(policy.id)?.id).toBe(policy.id)
    expect(remediation.policies.list({ workspaceId: 'w1' })).toHaveLength(1)
    expect(remediation.policies.list({ workspaceId: 'w2' })).toHaveLength(0)
  })

  it('updates, removes and resets a policy', () => {
    const { remediation, sqlite } = setup()
    const policy = remediation.policies.create({
      workspaceId: 'w1',
      name: '扩容磁盘',
      toolName: 'resize_volume',
    })

    const updated = remediation.policies.update(policy.id, {
      enabled: false,
      dryRun: false,
      cooldownMinutes: 60,
      disabledReason: '连续失败熔断',
    })
    expect(updated).toMatchObject({
      enabled: false,
      dryRun: false,
      cooldownMinutes: 60,
      disabledReason: '连续失败熔断',
    })

    sqlite
      .prepare(
        `update auto_remediation_policies
            set consecutive_failures = ?, last_triggered_at = ?, last_change_id = ?
          where id = ?`,
      )
      .run(4, '2026-01-01 00:00:00', 'change-1', policy.id)

    const reset = remediation.policies.reset(policy.id)
    expect(reset).toMatchObject({
      consecutiveFailures: 0,
      disabledReason: null,
      lastTriggeredAt: null,
      lastChangeId: null,
    })

    expect(remediation.policies.remove(policy.id)).toBe(true)
    expect(remediation.policies.get(policy.id)).toBeNull()
    expect(remediation.policies.reset(policy.id)).toBeNull()
  })
})
