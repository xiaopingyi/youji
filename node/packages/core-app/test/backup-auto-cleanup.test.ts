import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createServerTarget,
  createWorkspace,
  openDatabase,
  readSchemaFile,
  recordBackup,
  updateWorkspace,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { runBackupAutoCleanup } from '../src/services/backup-auto-cleanup'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-backup-scheduler-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fakeTools(result: { isError: boolean } = { isError: false }) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  return {
    calls,
    tools: {
      call: async (name: string, args: Record<string, unknown>) => {
        calls.push({ name, args })
        return { content: 'ok', ...result }
      },
    },
  }
}

describe('backup auto cleanup', () => {
  it('按备份来源逐个触发清理，跳过停用工作区', async () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '项目' })
    const server = createServerTarget(db, { alias: 'srv-a', name: 'srv-a', authMethod: 'agent' })
    recordBackup(db, {
      workspaceId: workspace.id,
      serverId: server.id,
      sourcePath: '/etc/nginx/nginx.conf',
      sizeBytes: 100,
      sha256: 'a'.repeat(64),
    })
    const archived = createWorkspace(db, { name: '归档项目' })
    updateWorkspace(db, archived.id, {})
    recordBackup(db, {
      workspaceId: archived.id,
      serverId: server.id,
      sourcePath: '/etc/hosts',
      sizeBytes: 10,
      sha256: 'b'.repeat(64),
    })
    // 直接置为归档，模拟历史备份来源。
    const { workspaces } = await import('@ops-agent/core-db')
    const { eq } = await import('drizzle-orm')
    db.update(workspaces)
      .set({ archivedAt: '2026-01-01 00:00:00', enabled: false })
      .where(eq(workspaces.id, archived.id))
      .run()

    const fake = fakeTools()
    const result = await runBackupAutoCleanup(db, fake.tools)
    expect(result).toMatchObject({ cleaned: 1, failed: 0, skipped: 1 })
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0]).toMatchObject({
      name: 'file_backup_cleanup',
      args: {
        host: 'srv-a',
        path: '/etc/nginx/nginx.conf',
        workspace_id: workspace.id,
      },
    })
  })

  it('服务器缺失跳过，工具报错计入失败', async () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '项目' })
    recordBackup(db, {
      workspaceId: workspace.id,
      serverId: 'missing-server',
      sourcePath: '/var/log/app.log',
      sizeBytes: 10,
      sha256: 'c'.repeat(64),
    })
    const fake = fakeTools()
    expect(await runBackupAutoCleanup(db, fake.tools)).toMatchObject({
      cleaned: 0,
      failed: 0,
      skipped: 1,
    })

    const server = createServerTarget(db, { alias: 'srv-b', name: 'srv-b', authMethod: 'agent' })
    recordBackup(db, {
      workspaceId: workspace.id,
      serverId: server.id,
      sourcePath: '/etc/hosts',
      sizeBytes: 10,
      sha256: 'd'.repeat(64),
    })
    const failing = fakeTools({ isError: true })
    expect(await runBackupAutoCleanup(db, failing.tools)).toMatchObject({
      cleaned: 0,
      failed: 1,
      skipped: 1,
    })
  })
})
