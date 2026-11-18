import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createChange,
  createWorkspace,
  decideApproval,
  getApproval,
  getChange,
  listChangeSteps,
  openDatabase,
  projectResources,
  readSchemaFile,
  updateChange,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { createRpcBatchFServices } from '../src/services/rpc-batch-f'
import type { RemoteToolExecutor } from '../src/services/remote-executor'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-actions-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  const db: OpsDatabase = handle.db
  const workspace = createWorkspace(db, { name: '项目', folders: [] })
  db.insert(projectResources)
    .values({
      id: 'pr-1',
      workspaceId: workspace.id,
      resourceType: 'server',
      resourceId: 'server-1',
      enabled: true,
    })
    .run()
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = []
  const executor: RemoteToolExecutor = {
    backupFor: async () =>
      ({
        cleanupPlan: async () => [
          { backup_id: 'b1', version: 1, path: '/x', size_bytes: 1, reason: 'retention' },
        ],
      }) as never,
    resolveServer: () => null,
    exec: async () => ({ stdout: '', stderr: '', code: 0 }),
    run: async (tool, args) => {
      calls.push({ tool, args })
      return { ok: true, content: '{"done":true}' }
    },
    close: async () => {},
  }
  const services = createRpcBatchFServices(db, executor)
  return { db, workspace, services, calls }
}

describe('ops.actions execution wiring', () => {
  it('creates a cleanup approval from a real cleanup plan', async () => {
    const { services, workspace } = setup()
    const created = (await services['ops.actions']!.create!({
      workspace_id: workspace.id,
      server_id: 'server-1',
      action: 'cleanup',
      path: '/etc/app.conf',
    })) as any

    expect(created.tool).toBe('file_backup_cleanup')
    expect(created.summary).toContain('1 个备份版本')
    expect(created.approval.status).toBe('pending')
  })

  it('rejects cleanup when the executor reports no candidates', async () => {
    const { db, workspace } = setup()
    const empty = createRpcBatchFServices(db, {
      backupFor: async () => ({ cleanupPlan: async () => [] }) as never,
      resolveServer: () => null,
      exec: async () => ({ stdout: '', stderr: '', code: 0 }),
      run: async () => ({ ok: true, content: '' }),
      close: async () => {},
    })
    await expect(
      empty['ops.actions']!.create!({
        workspace_id: workspace.id,
        server_id: 'server-1',
        action: 'cleanup',
        path: '/etc/app.conf',
      }),
    ).rejects.toMatchObject({ code: 'invalid_argument' })
  })

  it('executes an approved manual action and marks it executed', async () => {
    const { db, services, workspace, calls } = setup()
    const created = (await services['ops.actions']!.create!({
      workspace_id: workspace.id,
      server_id: 'server-1',
      action: 'backup',
      path: '/etc/app.conf',
    })) as any
    decideApproval(db, created.approval.id, {
      decision: 'approved',
      decidedBy: 'tester',
      leaseMinutes: 0,
    })

    const result = (await services['ops.actions']!.execute!({
      approval_id: created.approval.id,
    })) as any

    expect(result.ok).toBe(true)
    expect(calls).toEqual([
      {
        tool: 'file_backup_create',
        args: { host: 'server-1', path: '/etc/app.conf', workspace_id: workspace.id },
      },
    ])
    expect(getApproval(db, created.approval.id)?.status).toBe('executed')
  })

  it('does not execute a pending approval', async () => {
    const { services, workspace, calls } = setup()
    const created = (await services['ops.actions']!.create!({
      workspace_id: workspace.id,
      server_id: 'server-1',
      action: 'backup',
      path: '/etc/app.conf',
    })) as any
    await expect(
      services['ops.actions']!.execute!({ approval_id: created.approval.id }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(calls).toEqual([])
  })
})

describe('ops.changes rollback execution', () => {
  it('runs rollback steps in order and marks the change verified', async () => {
    const { db, services, calls, workspace } = setup()
    const change = createChange(db, {
      workspaceId: workspace.id,
      title: '回滚演练',
      steps: [
        {
          kind: 'rollback',
          toolName: 'restart_service',
          arguments: { host: 'server-1', service: 'nginx' },
          summary: '重启 nginx',
        },
        {
          kind: 'rollback',
          toolName: 'check_service_status',
          arguments: { host: 'server-1', service: 'nginx' },
          summary: '核验 nginx',
          readOnly: true,
        },
      ],
    })
    updateChange(db, change.id, { status: 'awaiting_rollback_approval' })

    const result = (await services['ops.changes.rollback']!.execute!({
      change_id: change.id,
    })) as any

    expect(result.status).toBe('rollback_verified')
    expect(calls.map((item) => item.tool)).toEqual(['restart_service', 'check_service_status'])
    expect(listChangeSteps(db, change.id).map((step) => step.status)).toEqual([
      'succeeded',
      'succeeded',
    ])
    expect(getChange(db, change.id)?.status).toBe('rollback_verified')
  })

  it('stops on the first failing rollback step', async () => {
    const { db, workspace } = setup()
    const change = createChange(db, {
      workspaceId: workspace.id,
      title: '回滚失败',
      steps: [
        { kind: 'rollback', toolName: 'restart_service', arguments: {}, summary: '重启' },
        { kind: 'rollback', toolName: 'check_service_status', arguments: {}, summary: '核验' },
      ],
    })
    updateChange(db, change.id, { status: 'awaiting_rollback_approval' })
    const failing = createRpcBatchFServices(db, {
      backupFor: async () => ({}) as never,
      resolveServer: () => null,
      exec: async () => ({ stdout: '', stderr: '', code: 0 }),
      run: async () => ({ ok: false, content: '远端命令失败' }),
      close: async () => {},
    })

    const result = (await failing['ops.changes.rollback']!.execute!({
      change_id: change.id,
    })) as any

    expect(result.status).toBe('failed')
    expect(listChangeSteps(db, change.id).map((step) => step.status)).toEqual(['failed', 'pending'])
  })
})
