import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { authenticate, enroll } from '@ops-agent/core-agent'
import {
  applySchema,
  claimJob,
  enqueueJob,
  openDatabase,
  readSchemaFile,
  recordBackup,
  recordFileOperation,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { createOpsEndpointsService, type OpsEndpointsService } from '../src/services/ops-endpoints'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

interface Fixture {
  db: OpsDatabase
  service: OpsEndpointsService
}

function setup(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-endpoints-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return {
    db: handle.db,
    service: createOpsEndpointsService(handle.db),
  }
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('ops endpoints service', () => {
  it('creates, lists and gets agent endpoints with a one-time enrollment token', () => {
    const { service } = setup()

    const created = service.endpoints.create({
      workspaceId: 'w1',
      name: '生产 A',
      serverAlias: 'prod-a',
      ttlHours: 12,
    })

    expect(created.endpoint).toMatchObject({
      workspaceId: 'w1',
      name: '生产 A',
      serverAlias: 'prod-a',
      status: 'pending',
    })
    expect(created.enrollmentToken).toBeTruthy()
    expect(created.endpoint.enrollmentHash).not.toBeNull()
    expect(created.endpoint.enrollmentPrefix).toBe(created.enrollmentToken.slice(0, 8))
    expect(created.endpoint.enrollmentExpiresAt).toBeTruthy()

    service.endpoints.create({ workspaceId: 'w2', name: '生产 B', serverAlias: 'prod-b' })

    expect(service.endpoints.list()).toHaveLength(2)
    expect(service.endpoints.list({ workspaceId: 'w1' })).toHaveLength(1)
    expect(service.endpoints.get(created.endpoint.id)?.name).toBe('生产 A')
    expect(service.endpoints.get('missing')).toBeNull()
  })

  it('updates endpoint status and removes an endpoint', () => {
    const { service } = setup()
    const created = service.endpoints.create({
      workspaceId: 'w1',
      name: 'A',
      serverAlias: 'a',
    })

    const disabled = service.endpoints.update(created.endpoint.id, { enabled: false })
    expect(disabled?.status).toBe('disabled')

    const renamed = service.endpoints.update(created.endpoint.id, {
      name: 'A2',
      status: 'pending',
    })
    expect(renamed).toMatchObject({ name: 'A2', status: 'pending' })
    expect(service.endpoints.update('missing', { name: 'x' })).toBeNull()

    expect(service.endpoints.remove(created.endpoint.id)).toBe(true)
    expect(service.endpoints.get(created.endpoint.id)).toBeNull()
    expect(service.endpoints.remove(created.endpoint.id)).toBe(false)
  })

  it('rotates an endpoint: closes the old token and reissues enrollment', () => {
    const { db, service } = setup()
    const created = service.endpoints.create({
      workspaceId: 'w1',
      name: 'A',
      serverAlias: 'a',
    })
    const first = enroll(db, { token: created.enrollmentToken, hostname: 'host-a' })
    expect(first.endpoint.status).toBe('active')
    expect(() => authenticate(db, first.sessionToken)).not.toThrow()

    const rotated = service.endpoints.rotate(created.endpoint.id, { ttlHours: 6 })
    expect(rotated).not.toBeNull()
    expect(rotated?.enrollmentToken).not.toBe(created.enrollmentToken)
    expect(rotated?.endpoint).toMatchObject({
      status: 'pending',
      tokenHash: null,
      tokenPrefix: null,
      tokenExpiresAt: null,
      enrolledAt: null,
    })
    expect(rotated?.endpoint.enrollmentHash).not.toBe(created.endpoint.enrollmentHash)
    expect(() => authenticate(db, first.sessionToken)).toThrow()

    const second = enroll(db, { token: rotated?.enrollmentToken ?? '' })
    expect(second.endpoint.status).toBe('active')
    expect(second.sessionToken).not.toBe(first.sessionToken)
    expect(service.endpoints.rotate('missing')).toBeNull()
  })

  it('creates, lists, updates and removes alert escalation rules', () => {
    const { service } = setup()

    const late = service.alertEscalations.create({
      name: '30 分钟升级',
      afterMinutes: 30,
      channelIds: ['ops'],
    })
    const early = service.alertEscalations.create({
      name: '5 分钟升级',
      workspaceId: 'w1',
      afterMinutes: 5,
    })

    expect(service.alertEscalations.list().map((rule) => rule.id)).toEqual([early.id, late.id])
    expect(early).toMatchObject({ afterMinutes: 5, channelIds: [], enabled: true })

    const updated = service.alertEscalations.update(early.id, {
      name: '10 分钟升级',
      afterMinutes: 10,
      channelIds: ['pager'],
      enabled: false,
    })
    expect(updated).toMatchObject({
      name: '10 分钟升级',
      afterMinutes: 10,
      channelIds: ['pager'],
      enabled: false,
    })
    expect(service.alertEscalations.update('missing', { enabled: false })).toBeNull()

    expect(service.alertEscalations.remove(late.id)).toBe(true)
    expect(service.alertEscalations.list()).toHaveLength(1)
    expect(service.alertEscalations.remove(late.id)).toBe(false)
  })

  it('builds a cleanup plan from retention options and skips pinned backups', () => {
    const { db, service } = setup()
    const records = [1, 2, 3].map((version) =>
      recordBackup(db, {
        workspaceId: 'w1',
        serverId: 'srv',
        sourcePath: '/etc/nginx/nginx.conf',
        sizeBytes: 100 * version,
        sha256: `hash-${version}`,
        version,
      }),
    )

    const plan = service.backups.cleanupPlan({ keepVersions: 2 })
    expect(plan).toHaveLength(1)
    expect(plan[0]).toMatchObject({
      version: 1,
      sourcePath: '/etc/nginx/nginx.conf',
      reason: 'versions',
    })

    expect(service.backups.pin(records[0]?.id ?? '')).toMatchObject({
      pinned: true,
      status: 'pinned',
    })
    expect(service.backups.cleanupPlan({ keepVersions: 2 })).toEqual([])
    expect(service.backups.cleanupPlan({})).toEqual([])
    expect(service.backups.pin('missing')).toBeNull()
  })

  it('returns backup records with before/after hashes for diff', () => {
    const { db, service } = setup()
    const backup = recordBackup(db, {
      workspaceId: 'w1',
      serverId: 'srv',
      sourcePath: '/srv/app/config.yml',
      sizeBytes: 42,
      sha256: 'sha-current',
      version: 1,
    })
    recordFileOperation(db, {
      workspaceId: 'w1',
      serverId: 'srv',
      path: '/srv/app/config.yml',
      operation: 'write',
      beforeHash: 'sha-before',
      afterHash: 'sha-current',
      backupId: backup.id,
      status: 'succeeded',
    })

    const diff = service.backups.diff(backup.id)
    expect(diff).toMatchObject({
      backupId: backup.id,
      sourcePath: '/srv/app/config.yml',
      sha256: 'sha-current',
      beforeHash: 'sha-before',
      afterHash: 'sha-current',
      changed: true,
    })
    expect(service.backups.diff('missing')).toBeNull()
  })

  it('lists and gets agent jobs by endpoint and status', () => {
    const { db, service } = setup()
    const { endpoint } = service.endpoints.create({
      workspaceId: 'w1',
      name: 'A',
      serverAlias: 'a',
    })
    const first = enqueueJob(db, {
      endpointId: endpoint.id,
      workspaceId: 'w1',
      serverAlias: 'a',
      command: 'uptime',
    })
    const second = enqueueJob(db, {
      endpointId: endpoint.id,
      workspaceId: 'w1',
      serverAlias: 'a',
      command: 'df -h',
    })
    const other = service.endpoints.create({
      workspaceId: 'w1',
      name: 'B',
      serverAlias: 'b',
    }).endpoint
    enqueueJob(db, {
      endpointId: other.id,
      workspaceId: 'w1',
      serverAlias: 'b',
      command: 'true',
    })

    expect(service.jobs.list()).toHaveLength(3)
    expect(service.jobs.list({ endpointId: endpoint.id })).toHaveLength(2)
    expect(service.endpoints.jobs(endpoint.id)).toHaveLength(2)
    expect(service.endpoints.jobs(endpoint.id, { limit: 1 })).toHaveLength(1)

    claimJob(db, endpoint.id)
    const claimedId = [first.id, second.id].find((id) => service.jobs.get(id)?.status !== 'queued')
    const claimed = service.jobs.list({ endpointId: endpoint.id, status: 'claimed' })
    expect(claimed).toHaveLength(1)
    expect(claimed[0]?.id).toBe(claimedId)

    expect(service.jobs.get(first.id)?.command).toBe('uptime')
    expect(service.jobs.get('missing')).toBeNull()
  })
})
