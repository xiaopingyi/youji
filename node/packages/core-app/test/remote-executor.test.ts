import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createRun,
  createServerTarget,
  listBackups,
  openDatabase,
  readSchemaFile,
  sessions,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { createRemoteToolExecutor } from '../src/services/remote-executor'
import {
  RemoteFileError,
  type RemoteFileBackend,
  type RemoteStat,
} from '../src/services/remote-files'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

class MemoryBackend implements RemoteFileBackend {
  readonly supportsSftp = true
  readonly supportsTextIo = true
  readonly textLimitBytes = 5 * 1024 * 1024
  files = new Map<string, Buffer>()
  async stat(path: string): Promise<RemoteStat> {
    const data = this.files.get(path)
    if (!data) throw new RemoteFileError(`文件不存在：${path}`)
    return {
      path,
      size: data.length,
      mode: 0o644,
      mtime: 1,
      isFile: true,
      isDirectory: false,
    }
  }
  async exists(path: string): Promise<boolean> {
    return this.files.has(path)
  }
  async readBytes(path: string, limit: number): Promise<Buffer> {
    const data = this.files.get(path)
    if (!data) throw new RemoteFileError(`文件不存在：${path}`)
    if (data.length > limit) throw new RemoteFileError('超过读取上限')
    return data
  }
  async writeBytesAtomic(path: string, data: Buffer): Promise<void> {
    this.files.set(path, Buffer.from(data))
  }
  async delete(path: string): Promise<void> {
    this.files.delete(path)
  }
  async sha256(path: string): Promise<string> {
    const data = this.files.get(path)
    if (!data) throw new RemoteFileError(`文件不存在：${path}`)
    return createHash('sha256').update(data).digest('hex')
  }
  async copy(source: string, target: string): Promise<void> {
    const data = this.files.get(source)
    if (!data) throw new RemoteFileError(`文件不存在：${source}`)
    this.files.set(target, Buffer.from(data))
  }
  async move(source: string, target: string): Promise<void> {
    await this.copy(source, target)
    this.files.delete(source)
  }
  async freeBytes(): Promise<number> {
    return 10 * 1024 * 1024 * 1024
  }
  async close(): Promise<void> {}
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-executor-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  const db: OpsDatabase = handle.db
  const server = createServerTarget(db, {
    alias: 'web-1',
    name: 'web-1',
    address: '10.0.0.11',
    sshUser: 'ops',
    sshPort: 22,
    passwordCiphertext: 'cipher',
  })
  const backend = new MemoryBackend()
  const executor = createRemoteToolExecutor({
    db,
    encrypt: (plaintext) => `enc:${plaintext}`,
    decrypt: (payload) => (payload.startsWith('enc:') ? payload.slice(4) : 'password'),
    localRoot: join(dir, 'ops_backups'),
    backendFactory: async () => backend,
  })
  return { db, server, backend, executor, dir }
}

describe('remote tool executor', () => {
  it('resolves servers by id and alias', () => {
    const { server, executor } = setup()
    expect(executor.resolveServer(server.id)?.alias).toBe('web-1')
    expect(executor.resolveServer('web-1')?.id).toBe(server.id)
    expect(executor.resolveServer('missing')).toBeNull()
  })

  it('validates ad-hoc jump hosts for run_command', async () => {
    const { executor } = setup()
    for (const [jumps, message] of [
      [['missing'], '跳板服务器不在授权列表'],
      [['web-1'], '跳板不能包含目标自身'],
      [['web-1', 'web-1'], 'jump_hosts 不能重复'],
    ] as const) {
      const result = await executor.run('run_command', {
        host: 'web-1',
        command: 'uptime',
        jump_hosts: [...jumps],
      })
      expect(result.ok).toBe(false)
      expect(result.content).toContain(message)
    }
  })

  it('rejects ad-hoc jump chains outside the authorized target list', async () => {
    const { executor } = setup()
    await expect(executor.exec('web-1', 'uptime', 1000, ['missing'])).rejects.toThrow(
      '跳板服务器不在授权列表',
    )
    await expect(executor.exec('web-1', 'uptime', 1000, ['web-1'])).rejects.toThrow(
      '跳板不能包含目标自身',
    )
  })

  it('returns ok=false instead of throwing for unknown hosts and tools', async () => {
    const { executor } = setup()
    await expect(
      executor.run('remote_file_stat', { host: 'missing', path: '/a' }),
    ).resolves.toMatchObject({ ok: false })
    await expect(
      executor.run('run_diagnostic', { host: 'web-1', check: 'memory' }),
    ).resolves.toMatchObject({ ok: false })
  })

  it('writes, reads, stats and backs up a remote text file', async () => {
    const { executor, backend, db, server } = setup()

    const written = await executor.run('remote_file_write', {
      host: 'web-1',
      workspace_id: 'w1',
      path: '/etc/app.conf',
      content: 'listen 80\n',
    })
    expect(written.ok).toBe(true)
    expect(backend.files.get('/etc/app.conf')?.toString()).toBe('listen 80\n')

    const read = await executor.run('remote_file_read', {
      host: 'web-1',
      path: '/etc/app.conf',
    })
    expect(read).toMatchObject({ ok: true, content: 'listen 80\n' })

    const stat = await executor.run('remote_file_stat', {
      host: 'web-1',
      path: '/etc/app.conf',
    })
    expect(stat.ok).toBe(true)
    expect(JSON.parse(stat.content)).toMatchObject({ size: 10, is_file: true })

    const created = await executor.run('file_backup_create', {
      host: 'web-1',
      workspace_id: 'w1',
      path: '/etc/app.conf',
    })
    expect(created.ok).toBe(true)
    const payload = JSON.parse(created.content) as { backup_id: string; version: number }
    expect(payload.version).toBe(1)
    expect(listBackups(db, { serverId: server.id })).toHaveLength(1)

    const list = await executor.run('file_backup_list', {
      host: 'web-1',
      workspace_id: 'w1',
      path: '/etc/app.conf',
    })
    expect(JSON.parse(list.content)).toHaveLength(1)

    backend.files.set('/etc/app.conf', Buffer.from('listen 81\n'))
    const diff = await executor.run('file_backup_diff', {
      host: 'web-1',
      workspace_id: 'w1',
      backup_id: payload.backup_id,
    })
    expect(diff.ok).toBe(true)
    expect(diff.content).toContain('+listen 81')

    const restored = await executor.run('file_backup_restore', {
      host: 'web-1',
      workspace_id: 'w1',
      backup_id: payload.backup_id,
    })
    expect(restored.ok).toBe(true)
    expect(backend.files.get('/etc/app.conf')?.toString()).toBe('listen 80\n')
  })

  it('deletes a file only after creating a backup', async () => {
    const { executor, backend } = setup()
    await executor.run('remote_file_write', {
      host: 'web-1',
      workspace_id: 'w1',
      path: '/opt/old.txt',
      content: 'old',
    })
    const deleted = await executor.run('remote_file_delete', {
      host: 'web-1',
      workspace_id: 'w1',
      path: '/opt/old.txt',
    })
    expect(deleted.ok).toBe(true)
    expect(backend.files.has('/opt/old.txt')).toBe(false)
  })

  it('requires a workspace for every write path', async () => {
    const { executor } = setup()
    const result = await executor.run('remote_file_write', {
      host: 'web-1',
      path: '/etc/app.conf',
      content: 'x',
    })
    expect(result.ok).toBe(false)
    expect(result.content).toContain('workspace_id')
  })

  it('falls back to the session workspace when workspace_id is omitted', async () => {
    const { db, executor } = setup()
    db.insert(sessions)
      .values({
        id: 's-1',
        title: 's-1',
        permissionMode: 'auto',
        planApproval: false,
        goalMode: false,
        goalMaxRounds: 5,
        shareMemory: true,
        pinned: false,
        unread: false,
        workspaceId: 'w1',
      })
      .run()
    const run = createRun(db, { sessionId: 's-1', question: '写配置' })

    const result = await executor.run(
      'remote_file_write',
      { host: 'web-1', path: '/etc/new.conf', content: 'x' },
      { runId: run.id },
    )
    expect(result.ok).toBe(true)
  })

  it('refuses sensitive paths before any transport call', async () => {
    const { executor, backend } = setup()
    backend.files.set('/root/id_rsa', Buffer.from('key'))
    const result = await executor.run('remote_file_read', {
      host: 'web-1',
      path: '/root/id_rsa',
    })
    expect(result.ok).toBe(false)
    expect(result.content).toContain('敏感文件')
  })

  it('plans and runs backup cleanup', async () => {
    const { executor, backend, db, server } = setup()
    backend.files.set('/etc/app.conf', Buffer.from('v1'))
    await executor.run('file_backup_create', {
      host: 'web-1',
      workspace_id: 'w1',
      path: '/etc/app.conf',
    })
    backend.files.set('/etc/app.conf', Buffer.from('v2'))
    await executor.run('file_backup_create', {
      host: 'web-1',
      workspace_id: 'w1',
      path: '/etc/app.conf',
    })

    const { updateBackupRule, listBackupRules } = await import('@ops-agent/core-db')
    const rule = listBackupRules(db).find((item) => item.kind === 'text')!
    updateBackupRule(db, rule.id, { retentionVersions: 1 })

    const plan = await executor.run('file_backup_cleanup_plan', {
      host: 'web-1',
      workspace_id: 'w1',
      path: '/etc/app.conf',
    })
    expect(plan.ok).toBe(true)
    expect(JSON.parse(plan.content)).toHaveLength(1)

    const cleaned = await executor.run('file_backup_cleanup', {
      host: 'web-1',
      workspace_id: 'w1',
      path: '/etc/app.conf',
    })
    expect(cleaned.ok).toBe(true)
    expect(listBackups(db, { serverId: server.id })).toHaveLength(1)
  })

  it('reports explicit timeout and exit-code details instead of bare empty output', async () => {
    const { db, dir, backend } = setup()
    createServerTarget(db, {
      alias: 'jump-1',
      name: 'jump-1',
      address: '10.0.0.10',
      sshUser: 'ops',
      sshPort: 22,
      passwordCiphertext: 'cipher',
    })
    let nextResult: { stdout: string; stderr: string; code: number | null; timedOut?: boolean } = {
      stdout: '',
      stderr: '',
      code: null,
      timedOut: true,
    }
    const executor = createRemoteToolExecutor({
      db,
      encrypt: (plaintext) => `enc:${plaintext}`,
      decrypt: (payload) => (payload.startsWith('enc:') ? payload.slice(4) : 'password'),
      localRoot: join(dir, 'ops_backups'),
      backendFactory: async () => backend,
      execFactory: () => async () => nextResult,
    })

    const jumpTimeout = await executor.run('run_shell', {
      host: 'web-1',
      jump_hosts: ['jump-1'],
      command: 'sleep 999',
      timeout_seconds: 120,
    })
    expect(jumpTimeout.ok).toBe(false)
    expect(jumpTimeout.content).toContain('120s 超时未结束，已终止')

    nextResult = { stdout: 'step 1 ok\n', stderr: '', code: null, timedOut: true }
    const directTimeout = await executor.run('run_shell', {
      host: 'web-1',
      command: 'sleep 999',
      timeout_seconds: 45,
    })
    expect(directTimeout.ok).toBe(false)
    expect(directTimeout.content).toContain('step 1 ok')
    expect(directTimeout.content).toContain('45s 超时未结束，已终止')

    nextResult = { stdout: '', stderr: '', code: 2, timedOut: false }
    const silentFail = await executor.run('run_shell', {
      host: 'web-1',
      jump_hosts: ['jump-1'],
      command: 'false',
      timeout_seconds: 30,
    })
    expect(silentFail.ok).toBe(false)
    expect(silentFail.content).toContain('退出码 2')
  })
})
