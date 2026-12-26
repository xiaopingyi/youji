import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  approvals,
  capabilityLeases,
  devices,
  getApproval,
  getRun,
  listRunEvents,
  openDatabase,
  readSchemaFile,
  runs,
  saveExtensionPayload,
  sessions,
  type DatabaseHandle,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

import { buildApp } from '../src/app'
import { hashDeviceToken } from '../src/device-auth'
import { acquireLease, readLease } from '../src/access-control'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-approvals-'))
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

const nowScope = {
  tool: 'run_shell',
  source: 'builtin',
  host: 'web-1',
  resource: 'abc123',
  kind: 'exact_command',
  label: 'web-1 · 本次运行内重复执行同一命令',
  digest: 'abc123',
}

function seedApproval(
  db: any,
  options: {
    id?: string
    status?: string
    expiresAt?: string
    leaseScope?: Record<string, unknown> | null
    runStatus?: string
  } = {},
): string {
  const id = options.id ?? 'a-1'
  db.insert(sessions)
    .values({
      id: 's-1',
      title: '审批会话',
      permissionMode: 'auto',
      planApproval: false,
      goalMode: false,
      goalMaxRounds: 10,
      shareMemory: true,
      pinned: false,
      unread: false,
    })
    .run()
  db.insert(runs)
    .values({
      id: 'r-1',
      sessionId: 's-1',
      status: options.runStatus ?? 'waiting_approval',
      cancelRequested: false,
      autoContinue: false,
      readOnly: false,
      question: '重启 nginx',
      attachmentIds: [],
      createdAt: '2026-01-01 00:00:00',
      startedAt: '2026-01-01 00:00:01',
    })
    .run()
  db.insert(approvals)
    .values({
      id,
      runId: 'r-1',
      sessionId: 's-1',
      callId: 'call-1',
      toolName: 'run_shell',
      arguments: { command: 'systemctl restart nginx' },
      summary: '重启 nginx 服务',
      leaseScope: options.leaseScope === undefined ? nowScope : options.leaseScope,
      status: options.status ?? 'pending',
      expiresAt: options.expiresAt ?? '2099-01-01 00:00:00',
      createdAt: '2026-01-01 00:00:00',
    })
    .run()
  return id
}

function createApp(db: any, apiToken: string | null = null): any {
  return buildApp({ db, apiToken })
}

function readLeaseRows(db: any): any[] {
  return db.select().from(capabilityLeases).all()
}

function toEpoch(value: string): number {
  return Date.parse(`${value.replace(' ', 'T')}Z`)
}

describe('approvals module', () => {
  it('approves a pending approval and returns the python-shaped view', async () => {
    const { db } = createDatabase()
    seedApproval(db, { leaseScope: null })
    const app = createApp(db)

    const response = await app.inject({
      method: 'POST',
      url: '/api/approvals/a-1/decision',
      payload: { decision: 'approved' },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      id: 'a-1',
      run_id: 'r-1',
      call_id: 'call-1',
      tool_name: 'run_shell',
      arguments: { command: 'systemctl restart nginx' },
      summary: '重启 nginx 服务',
      status: 'approved',
      decided_by: 'user',
      lease: { eligible: false, minutes: 0, label: '' },
      created_at: '2026-01-01T00:00:00+00:00',
      expires_at: '2099-01-01T00:00:00+00:00',
    })
    expect(response.json().decided_at).toMatch(/\+00:00$/)
    expect(readLeaseRows(db)).toHaveLength(0)
    expect(listRunEvents(db, 'r-1').map((event) => event.kind)).toContain('approval_decided')
    expect(db.select().from(sessions).where(eq(sessions.id, 's-1')).get()?.lastRunStatus).toBe(
      'running',
    )
    await app.close()
  })

  it('rejects approval decisions from a viewer device', async () => {
    const { db } = createDatabase()
    seedApproval(db, { leaseScope: null })
    db.insert(devices)
      .values({
        id: 'viewer-device',
        name: '只读手机',
        tokenHash: hashDeviceToken('viewer-token'),
        role: 'viewer',
        status: 'active',
        requestsSeen: 1,
        createdAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
      })
      .run()
    const app = createApp(db, 'server-api-token')

    const response = await app.inject({
      method: 'POST',
      url: '/api/approvals/a-1/decision',
      headers: { authorization: 'Bearer viewer-token' },
      payload: { decision: 'approved' },
    })

    expect(response.statusCode).toBe(403)
    expect(response.json()).toMatchObject({ detail: '当前设备为只读，不能执行操作' })
    expect(getRun(db, 'r-1')?.status).toBe('waiting_approval')
    await app.close()
  })

  it('allows an operator device to decide and acquire the session lease', async () => {
    const { db } = createDatabase()
    seedApproval(db, { leaseScope: null })
    const token = 'operator-token'
    db.insert(devices)
      .values({
        id: 'operator-device',
        name: 'Mac',
        tokenHash: hashDeviceToken(token),
        role: 'operator',
        status: 'active',
        requestsSeen: 1,
        createdAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
      })
      .run()
    const app = createApp(db, 'server-api-token')

    const response = await app.inject({
      method: 'POST',
      url: '/api/approvals/a-1/decision',
      headers: { authorization: `Bearer ${token}` },
      payload: { decision: 'approved' },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ status: 'approved' })
    expect(readLease(db, 's-1')?.deviceId).toBe('operator-device')
    await app.close()
  })

  it('returns 409 when another device holds the session lease', async () => {
    const { db } = createDatabase()
    seedApproval(db, { leaseScope: null })
    const token = 'operator-token'
    db.insert(devices)
      .values({
        id: 'operator-device',
        name: 'Mac',
        tokenHash: hashDeviceToken(token),
        role: 'operator',
        status: 'active',
        requestsSeen: 1,
        createdAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
      })
      .run()
    acquireLease(db, 's-1', { deviceId: 'other-device', name: '手机', role: 'admin', viaDevice: true })
    const app = createApp(db, 'server-api-token')

    const response = await app.inject({
      method: 'POST',
      url: '/api/approvals/a-1/decision',
      headers: { authorization: `Bearer ${token}` },
      payload: { decision: 'approved' },
    })

    expect(response.statusCode).toBe(409)
    expect(response.json().detail).toContain('手机')
    expect(getApproval(db, 'a-1')?.status).toBe('pending')
    await app.close()
  })

  it('returns AI risk review fields from approval extension payload', async () => {
    const { db } = createDatabase()
    seedApproval(db)
    saveExtensionPayload(db, 'approvals', 'a-1', 'ops.approval_policy', {
      dangerous: true,
      risk_level: 'critical',
      risk_label: '非常危险',
      risk_source: 'policy+ai',
      risk_guidance: '灾难级或不可逆操作。',
      risk_review: { status: 'ok', risk: 'critical', recommendation: 'deny' },
    })
    const app = createApp(db)
    const response = await app.inject({ method: 'GET', url: '/api/runs/r-1/approvals' })
    expect(response.statusCode).toBe(200)
    expect(response.json()[0]).toMatchObject({
      id: 'a-1',
      dangerous: true,
      risk_level: 'critical',
      risk_label: '非常危险',
      risk_source: 'policy+ai',
      risk_review: { status: 'ok', risk: 'critical' },
    })
    await app.close()
  })

  it('rejects a pending approval without creating a lease', async () => {
    const { db } = createDatabase()
    seedApproval(db)
    const app = createApp(db)

    const response = await app.inject({
      method: 'POST',
      url: '/api/approvals/a-1/decision',
      payload: { decision: 'rejected' },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ status: 'rejected', decided_by: 'user' })
    expect(readLeaseRows(db)).toHaveLength(0)
    // 拒绝后保留 waiting_approval 由恢复扫描回传给模型继续总结/给替代方案，侧栏同步切回 running
    expect(getRun(db, 'r-1')?.status).toBe('waiting_approval')
    expect(db.select().from(sessions).where(eq(sessions.id, 's-1')).get()?.lastRunStatus).toBe(
      'running',
    )
    const events = listRunEvents(db, 'r-1')
    expect(events.map((event) => event.kind)).toContain('approval_decided')
    await app.close()
  })

  it('returns 404 for an unknown approval', async () => {
    const { db } = createDatabase()
    const app = createApp(db)

    const response = await app.inject({
      method: 'POST',
      url: '/api/approvals/missing/decision',
      payload: { decision: 'approved' },
    })

    expect(response.statusCode).toBe(404)
    expect(response.json()).toEqual({ detail: '审批不存在' })
    await app.close()
  })

  it('returns 409 when deciding twice', async () => {
    const { db } = createDatabase()
    seedApproval(db)
    const app = createApp(db)

    const first = await app.inject({
      method: 'POST',
      url: '/api/approvals/a-1/decision',
      payload: { decision: 'rejected' },
    })
    expect(first.statusCode).toBe(200)

    const second = await app.inject({
      method: 'POST',
      url: '/api/approvals/a-1/decision',
      payload: { decision: 'approved' },
    })
    expect(second.statusCode).toBe(409)
    expect(second.json().detail).toContain('不能重复决策')
    await app.close()
  })

  it('returns 409 for an expired approval', async () => {
    const { db } = createDatabase()
    seedApproval(db, { expiresAt: '2020-01-01 00:00:00' })
    const app = createApp(db)

    const response = await app.inject({
      method: 'POST',
      url: '/api/approvals/a-1/decision',
      payload: { decision: 'approved' },
    })

    expect(response.statusCode).toBe(409)
    expect(response.json()).toEqual({ detail: '审批已过期，需要重新发起' })
    const row = db.select().from(approvals).where(eqApprovalId('a-1')).get()
    expect(row!.status).toBe('expired')
    expect(readLeaseRows(db)).toHaveLength(0)
    await app.close()
  })

  it('rejects lease minutes outside 0..60 and treats 0 as one-time', async () => {
    const { db } = createDatabase()
    seedApproval(db)
    const app = createApp(db)

    for (const leaseMinutes of [-1, 61]) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/approvals/a-1/decision',
        payload: { decision: 'approved', lease_minutes: leaseMinutes },
      })
      expect(response.statusCode).toBe(400)
      expect(response.json()).toEqual({ detail: '请求非法' })
    }
    const oneTime = await app.inject({
      method: 'POST',
      url: '/api/approvals/a-1/decision',
      payload: { decision: 'approved', lease_minutes: 0 },
    })
    expect(oneTime.statusCode).toBe(200)
    expect(readLeaseRows(db)).toHaveLength(0)
    await app.close()
  })

  it('creates a capability lease aligned with the python columns', async () => {
    const { db } = createDatabase()
    seedApproval(db)
    const app = createApp(db)

    const response = await app.inject({
      method: 'POST',
      url: '/api/approvals/a-1/decision',
      payload: { decision: 'approved', lease_minutes: 10 },
    })

    expect(response.statusCode).toBe(200)
    const leases = readLeaseRows(db)
    expect(leases).toHaveLength(1)
    expect(leases[0]).toMatchObject({
      sessionId: 's-1',
      runId: 'r-1',
      approvalId: 'a-1',
      toolName: 'run_shell',
      source: 'builtin',
      host: 'web-1',
      resource: 'abc123',
      scope: nowScope,
      label: nowScope.label,
      createdBy: 'user',
      useCount: 0,
    })
    const minutes = (toEpoch(leases[0].expiresAt) - toEpoch(leases[0].createdAt)) / 60_000
    expect(minutes).toBe(10)
    await app.close()
  })

  it('defaults the lease to 30 minutes when lease_minutes is omitted', async () => {
    const { db } = createDatabase()
    seedApproval(db)
    const app = createApp(db)

    const response = await app.inject({
      method: 'POST',
      url: '/api/approvals/a-1/decision',
      payload: { decision: 'approved' },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json().lease).toEqual({
      eligible: true,
      minutes: 30,
      label: nowScope.label,
    })
    const leases = readLeaseRows(db)
    expect(leases).toHaveLength(1)
    const minutes = (toEpoch(leases[0].expiresAt) - toEpoch(leases[0].createdAt)) / 60_000
    expect(minutes).toBe(30)
    await app.close()
  })

  it('returns 409 when a lease is requested but unsupported', async () => {
    const { db } = createDatabase()
    seedApproval(db, { leaseScope: null })
    const app = createApp(db)

    const response = await app.inject({
      method: 'POST',
      url: '/api/approvals/a-1/decision',
      payload: { decision: 'approved', lease_minutes: 10 },
    })

    expect(response.statusCode).toBe(409)
    expect(response.json()).toEqual({
      detail: '该操作不支持授权租约，请选择仅本次批准',
    })
    const row = db.select().from(approvals).where(eqApprovalId('a-1')).get()
    expect(row!.status).toBe('pending')
    expect(readLeaseRows(db)).toHaveLength(0)
    await app.close()
  })

  it('reopens an expired approval without stopping the run', async () => {
    const { db } = createDatabase()
    seedApproval(db, { status: 'expired', expiresAt: '2020-01-01 00:00:00' })
    db.update(approvals)
      .set({ decidedBy: 'user', decidedAt: '2026-01-01 00:00:00' })
      .where(eqApprovalId('a-1'))
      .run()
    const app = createApp(db)

    const response = await app.inject({
      method: 'POST',
      url: '/api/approvals/a-1/reopen',
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      id: 'a-1',
      status: 'pending',
      decided_by: null,
    })
    expect(Date.parse(String(response.json().expires_at))).toBeGreaterThan(Date.now())
    expect(getRun(db, 'r-1')?.status).toBe('waiting_approval')
    const events = listRunEvents(db, 'r-1')
    expect(events.filter((event) => event.kind === 'approval_required')).toHaveLength(1)
    expect(events.at(-1)?.payload).toMatchObject({
      approval_id: 'a-1',
      call_id: 'call-1',
      tool: 'run_shell',
    })
    await app.close()
  })

  it('refuses to reopen once the run is no longer waiting', async () => {
    const { db } = createDatabase()
    seedApproval(db, { status: 'expired', runStatus: 'cancelled' })
    const app = createApp(db)

    const response = await app.inject({
      method: 'POST',
      url: '/api/approvals/a-1/reopen',
    })

    expect(response.statusCode).toBe(409)
    expect(response.json()).toEqual({ detail: '任务已停止，请先继续任务后再重新发起审批' })
    await app.close()
  })

  it('refuses a pending decision after the run stopped', async () => {
    const { db } = createDatabase()
    seedApproval(db, { runStatus: 'cancelled' })
    const app = createApp(db)

    const response = await app.inject({
      method: 'POST',
      url: '/api/approvals/a-1/decision',
      payload: { decision: 'approved' },
    })

    expect(response.statusCode).toBe(409)
    expect(response.json()).toEqual({ detail: '任务已停止，该审批已失效' })
    expect(db.select().from(approvals).where(eqApprovalId('a-1')).get()?.status).toBe('pending')
    expect(readLeaseRows(db)).toHaveLength(0)
    await app.close()
  })
})

function eqApprovalId(id: string): any {
  return eq(approvals.id, id)
}
