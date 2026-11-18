import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  listBackups,
  listBackupRules,
  listFileOperations,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import {
  DEFAULT_BACKUP_RULES,
  createBackupService,
  selectBackupRule,
  unifiedDiff,
  type BackupService,
} from '../src/services/backup-service'
import {
  RemoteFileError,
  ensureNotSensitive,
  type RemoteFileBackend,
  type RemoteStat,
} from '../src/services/remote-files'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

class MemoryBackend implements RemoteFileBackend {
  readonly supportsSftp = true
  readonly supportsTextIo = true
  readonly textLimitBytes = 5 * 1024 * 1024
  files = new Map<string, Buffer>()
  modes = new Map<string, number>()
  free = 10 * 1024 * 1024 * 1024

  async stat(path: string): Promise<RemoteStat> {
    const data = this.files.get(path)
    if (!data) throw new RemoteFileError(`文件不存在：${path}`)
    return {
      path,
      size: data.length,
      mode: this.modes.get(path) ?? 0o644,
      mtime: Math.floor(Date.now() / 1000),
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
    if (data.length > limit) throw new RemoteFileError('文件超过读取上限')
    return data
  }
  async writeBytesAtomic(path: string, data: Buffer, mode?: number | null): Promise<void> {
    this.files.set(path, Buffer.from(data))
    if (mode != null) this.modes.set(path, mode)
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
    return this.free
  }
  async close(): Promise<void> {}
}

interface Fixture {
  db: OpsDatabase
  sqlite: DatabaseHandle['sqlite']
  backend: MemoryBackend
  service: BackupService
  root: string
}

function setup(): Fixture {
  const dir = tempDir('ops-agent-backup-svc-')
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  const backend = new MemoryBackend()
  const root = join(dir, 'ops_backups')
  const service = createBackupService({
    db: handle.db,
    backendFactory: () => backend,
    localRoot: root,
    encrypt: (plaintext) => `enc:${plaintext}`,
    decrypt: (payload) => {
      if (!payload.startsWith('enc:')) throw new Error('密文非法')
      return payload.slice(4)
    },
  })
  return { db: handle.db, sqlite: handle.sqlite, backend, service, root }
}

describe('selectBackupRule', () => {
  it('prefers path scope over project and global, then priority', () => {
    const base = {
      id: 'r',
      workspaceId: null,
      serverId: null,
      pathGlob: null,
      kind: 'auto',
      destination: 'local',
      namePattern: DEFAULT_BACKUP_RULES[0].namePattern,
      maxSizeBytes: 0,
      retentionVersions: 10,
      retentionDays: 30,
      enabled: true,
      options: {},
      createdAt: '2026-01-01 00:00:00',
      updatedAt: '2026-01-01 00:00:00',
      scope: 'global',
      priority: 100,
    }
    const rules = [
      { ...base, id: 'global', scope: 'global', priority: 1 },
      { ...base, id: 'project', scope: 'project', workspaceId: 'w1', priority: 9 },
      { ...base, id: 'path', scope: 'path', pathGlob: '/etc/nginx/**', priority: 50 },
    ]
    const selected = selectBackupRule(rules, {
      workspaceId: 'w1',
      serverId: 's1',
      path: '/etc/nginx/nginx.conf',
      kind: 'text',
      sizeBytes: 100,
    })
    expect(selected?.id).toBe('path')
  })

  it('skips rules that do not match workspace, kind, glob or size', () => {
    const base = {
      id: 'r',
      scope: 'global',
      workspaceId: null,
      serverId: null,
      pathGlob: null,
      kind: 'text',
      destination: 'local',
      namePattern: '{filename}',
      maxSizeBytes: 50,
      retentionVersions: 10,
      retentionDays: 30,
      priority: 100,
      enabled: true,
      options: {},
      createdAt: '2026-01-01 00:00:00',
      updatedAt: '2026-01-01 00:00:00',
    }
    expect(
      selectBackupRule([{ ...base }], {
        workspaceId: 'w1',
        serverId: 's1',
        path: '/a.txt',
        kind: 'artifact',
        sizeBytes: 10,
      }),
    ).toBeNull()
    expect(
      selectBackupRule([{ ...base, workspaceId: 'other' }], {
        workspaceId: 'w1',
        serverId: 's1',
        path: '/a.txt',
        kind: 'text',
        sizeBytes: 10,
      }),
    ).toBeNull()
    expect(
      selectBackupRule([{ ...base, pathGlob: '/etc/*.conf' }], {
        workspaceId: 'w1',
        serverId: 's1',
        path: '/etc/a.txt',
        kind: 'text',
        sizeBytes: 10,
      }),
    ).toBeNull()
    expect(
      selectBackupRule([{ ...base }], {
        workspaceId: 'w1',
        serverId: 's1',
        path: '/a.txt',
        kind: 'text',
        sizeBytes: 51,
      }),
    ).toBeNull()
  })
})

describe('backup service', () => {
  it('backs up text locally with encryption and records a verified row', async () => {
    const { db, backend, service, root } = setup()
    backend.files.set('/etc/app.conf', Buffer.from('listen 80\n'))

    const backup = await service.backupFile({
      workspaceId: 'w1',
      serverId: 's1',
      path: '/etc/app.conf',
    })

    expect(backup).toMatchObject({
      workspaceId: 'w1',
      serverId: 's1',
      sourcePath: '/etc/app.conf',
      kind: 'text',
      destination: 'local',
      version: 1,
      sizeBytes: 10,
      status: 'verified',
      pinned: false,
    })
    expect(backup.sha256).toBe(createHash('sha256').update('listen 80\n').digest('hex'))
    expect(backup.backupPath.startsWith(root)).toBe(true)
    const stored = readFileSync(backup.backupPath, 'ascii')
    expect(stored.startsWith('enc:')).toBe(true)
    expect(listBackups(db, { serverId: 's1' })).toHaveLength(1)
    expect(listBackupRules(db).length).toBe(2)
  })

  it('backs up artifacts in place using the naming pattern and verifies the copy', async () => {
    const { backend, service } = setup()
    backend.files.set('/opt/app/app.jar', Buffer.from('jar-bytes'))

    const backup = await service.backupFile({
      workspaceId: 'w1',
      serverId: 's1',
      path: '/opt/app/app.jar',
    })

    expect(backup.kind).toBe('artifact')
    expect(backup.destination).toBe('same_dir')
    expect(backup.backupPath).toMatch(/^\/opt\/app\/app\.jar_bak\d{6}_v1$/)
    expect(backend.files.get(backup.backupPath)?.toString()).toBe('jar-bytes')
  })

  it('rejects sensitive files and files above the rule size limit', async () => {
    const { backend, service, db } = setup()
    backend.files.set('/etc/.env', Buffer.from('SECRET=1'))
    await expect(
      service.backupFile({ workspaceId: 'w1', serverId: 's1', path: '/etc/.env' }),
    ).rejects.toThrow('敏感文件')

    backend.files.set('/opt/big.jar', Buffer.alloc(10))
    const originalStat = backend.stat.bind(backend)
    backend.stat = async (path: string) => ({
      ...(await originalStat(path)),
      size: 300 * 1024 * 1024,
    })
    await expect(
      service.backupFile({ workspaceId: 'w1', serverId: 's1', path: '/opt/big.jar' }),
    ).rejects.toThrow('文件超过备份上限')

    expect(() => ensureNotSensitive('/root/id_rsa')).toThrow('敏感文件')
    expect(() => ensureNotSensitive('/etc/server.pem')).toThrow('敏感文件')
  })

  it('writes text atomically, creating a pre-write backup and a file operation row', async () => {
    const { db, backend, service } = setup()
    backend.files.set('/etc/app.conf', Buffer.from('old\n'))

    const result = await service.writeText({
      workspaceId: 'w1',
      serverId: 's1',
      path: '/etc/app.conf',
      content: 'new\n',
    })

    expect(result.before_hash).toBe(createHash('sha256').update('old\n').digest('hex'))
    expect(result.after_hash).toBe(createHash('sha256').update('new\n').digest('hex'))
    expect(result.backup_id).toBeTruthy()
    expect(backend.files.get('/etc/app.conf')?.toString()).toBe('new\n')
    expect(listFileOperations(db, { serverId: 's1' })[0]).toMatchObject({
      operation: 'write',
      status: 'succeeded',
      afterHash: result.after_hash,
    })
  })

  it('deletes a file only after creating a backup', async () => {
    const { backend, service } = setup()
    backend.files.set('/opt/old.txt', Buffer.from('old'))

    const result = await service.deleteFile({
      workspaceId: 'w1',
      serverId: 's1',
      path: '/opt/old.txt',
    })

    expect(backend.files.has('/opt/old.txt')).toBe(false)
    expect(result.backup_id).toBeTruthy()
  })

  it('restores a text backup and snapshots the current content first', async () => {
    const { backend, service } = setup()
    backend.files.set('/etc/app.conf', Buffer.from('v1\n'))
    const first = await service.backupFile({
      workspaceId: 'w1',
      serverId: 's1',
      path: '/etc/app.conf',
    })
    backend.files.set('/etc/app.conf', Buffer.from('v2\n'))

    const result = await service.restore({
      workspaceId: 'w1',
      serverId: 's1',
      backupId: first.id,
    })

    expect(backend.files.get('/etc/app.conf')?.toString()).toBe('v1\n')
    expect(result.current_backup_id).toBeTruthy()
    expect(result.after_hash).toBe(first.sha256)
  })

  it('restores an artifact backup from the same directory', async () => {
    const { backend, service } = setup()
    backend.files.set('/opt/app.jar', Buffer.from('v1'))
    const first = await service.backupFile({
      workspaceId: 'w1',
      serverId: 's1',
      path: '/opt/app.jar',
    })
    backend.files.set('/opt/app.jar', Buffer.from('v2'))

    await service.restore({ workspaceId: 'w1', serverId: 's1', backupId: first.id })

    expect(backend.files.get('/opt/app.jar')?.toString()).toBe('v1')
  })

  it('produces a unified diff for text backups and a summary for artifacts', async () => {
    const { backend, service } = setup()
    backend.files.set('/etc/app.conf', Buffer.from('a\nb\n'))
    const text = await service.backupFile({
      workspaceId: 'w1',
      serverId: 's1',
      path: '/etc/app.conf',
    })
    backend.files.set('/etc/app.conf', Buffer.from('a\nc\n'))
    const diff = await service.diff({
      workspaceId: 'w1',
      serverId: 's1',
      backupId: text.id,
    })
    expect(diff).toContain('--- backup v1')
    expect(diff).toContain('+++ current')
    expect(diff).toContain('-b')
    expect(diff).toContain('+c')

    backend.files.set('/opt/app.jar', Buffer.from('jar'))
    const artifact = await service.backupFile({
      workspaceId: 'w1',
      serverId: 's1',
      path: '/opt/app.jar',
    })
    const summary = await service.diff({
      workspaceId: 'w1',
      serverId: 's1',
      backupId: artifact.id,
    })
    expect(summary).toContain('制品备份')
    expect(summary).toContain(artifact.sha256)
  })

  it('keeps the newest version and cleans older unpinned versions', async () => {
    const { db, backend, service } = setup()
    backend.files.set('/etc/app.conf', Buffer.from('v0'))
    const first = await service.backupFile({
      workspaceId: 'w1',
      serverId: 's1',
      path: '/etc/app.conf',
    })
    backend.files.set('/etc/app.conf', Buffer.from('v1'))
    const second = await service.backupFile({
      workspaceId: 'w1',
      serverId: 's1',
      path: '/etc/app.conf',
    })
    backend.files.set('/etc/app.conf', Buffer.from('v2'))
    const third = await service.backupFile({
      workspaceId: 'w1',
      serverId: 's1',
      path: '/etc/app.conf',
    })

    const plan = await service.cleanupPlan({
      workspaceId: 'w1',
      serverId: 's1',
      sourcePath: '/etc/app.conf',
    })
    // 默认保留 10 个版本：3 个都不清理。
    expect(plan).toEqual([])

    const { updateBackupRule } = await import('@ops-agent/core-db')
    const globalText = listBackupRules(db).find((rule) => rule.kind === 'text')
    updateBackupRule(db, globalText!.id, { retentionVersions: 2 })
    const narrowed = await service.cleanupPlan({
      workspaceId: 'w1',
      serverId: 's1',
      sourcePath: '/etc/app.conf',
    })
    expect(narrowed.map((item) => item.backup_id)).toEqual([first.id])
    expect(narrowed[0]?.reason).toBe('retention')

    await service.cleanup({
      workspaceId: 'w1',
      serverId: 's1',
      sourcePath: '/etc/app.conf',
    })
    expect(
      listBackups(db, { serverId: 's1' })
        .map((row) => row.id)
        .sort(),
    ).toEqual([second.id, third.id].sort())
  })

  it('protects pinned backups from delete and cleanup', async () => {
    const { sqlite, backend, service } = setup()
    backend.files.set('/etc/app.conf', Buffer.from('v0'))
    const first = await service.backupFile({
      workspaceId: 'w1',
      serverId: 's1',
      path: '/etc/app.conf',
    })

    sqlite.prepare('UPDATE file_backups SET pinned = 1 WHERE id = ?').run(first.id)
    await expect(
      service.deleteBackup({ workspaceId: 'w1', serverId: 's1', backupId: first.id }),
    ).rejects.toThrow('备份已 pin')
  })

  it('enforces the per-server quota before writing a same-dir backup', async () => {
    const { db, backend, service } = setup()
    const { createBackupRule } = await import('@ops-agent/core-db')
    createBackupRule(db, {
      scope: 'project',
      workspaceId: 'w1',
      kind: 'artifact',
      destination: 'same_dir',
      namePattern: '{filename}.bak',
      maxSizeBytes: 1024 * 1024,
      retentionVersions: 2,
      retentionDays: 30,
      priority: 1,
      options: { server_quota_bytes: 1 },
    })
    backend.files.set('/opt/app.jar', Buffer.from('jar'))

    await expect(
      service.backupFile({ workspaceId: 'w1', serverId: 's1', path: '/opt/app.jar' }),
    ).rejects.toThrow('备份配额不足')
  })
})

describe('unifiedDiff', () => {
  it('returns empty output for identical content', () => {
    expect(unifiedDiff('a\n', 'a\n', 'old', 'new')).toBe('')
  })

  it('emits hunk headers with context', () => {
    const diff = unifiedDiff('a\nb\nc\n', 'a\nx\nc\n', 'old', 'new')
    expect(diff).toContain('@@ -1,3 +1,3 @@')
    expect(diff).toContain('-b')
    expect(diff).toContain('+x')
  })
})
