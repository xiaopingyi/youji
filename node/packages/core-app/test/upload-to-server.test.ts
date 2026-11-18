import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createEndpoint,
  createServerTarget,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import {
  UPLOAD_MAX_BYTES,
  createRemoteToolExecutor,
  type RemoteExecutorOptions,
} from '../src/services/remote-executor'
import {
  RemoteFileError,
  type RemoteFileBackend,
  type RemoteStat,
} from '../src/services/remote-files'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

type AgentUpload = NonNullable<RemoteExecutorOptions['agentUpload']>

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function digest(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

class FakeUploadBackend implements RemoteFileBackend {
  readonly supportsSftp = true
  readonly supportsTextIo = true
  readonly textLimitBytes = 5 * 1024 * 1024
  writes: Array<{ path: string; data: Buffer; mode: number | null }> = []
  files = new Map<string, Buffer>()
  /** 非空时让远端哈希与本地不一致，用于验证校验失败分支。 */
  sha256Override: string | null = null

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

  async writeBytesAtomic(path: string, data: Buffer, mode?: number | null): Promise<void> {
    this.writes.push({ path, data: Buffer.from(data), mode: mode ?? null })
    this.files.set(path, Buffer.from(data))
  }

  async delete(path: string): Promise<void> {
    this.files.delete(path)
  }

  async sha256(path: string): Promise<string> {
    if (this.sha256Override) return this.sha256Override
    const data = this.files.get(path)
    if (!data) throw new RemoteFileError(`文件不存在：${path}`)
    return digest(data)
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

interface SetupOptions {
  /** server_targets.read_roots；缺省为 ['/srv/app']。 */
  roots?: string[]
  agentUpload?: AgentUpload
}

function setup(options: SetupOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-upload-'))
  dirs.push(dir)
  const localDir = join(dir, 'local')
  mkdirSync(localDir)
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
    readRoots: options.roots ?? ['/srv/app'],
  })
  const backend = new FakeUploadBackend()
  const executor = createRemoteToolExecutor({
    db,
    encrypt: (plaintext) => `enc:${plaintext}`,
    decrypt: (payload) => (payload.startsWith('enc:') ? payload.slice(4) : 'password'),
    localRoot: join(dir, 'ops_backups'),
    uploadBackendFactory: () => backend,
    ...(options.agentUpload ? { agentUpload: options.agentUpload } : {}),
  })
  return { db, server, backend, executor, localDir, dir }
}

function writeLocal(localDir: string, name: string, payload: Buffer): string {
  const path = join(localDir, name)
  writeFileSync(path, payload)
  return path
}

function expectFailure(content: string, message: string): void {
  expect(content).toContain(message)
}

describe('upload_to_server', () => {
  it('上传二进制文件并返回 size/sha256/transport', async () => {
    const { executor, backend, localDir } = setup()
    const payload = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x0a, 0x42])
    const local = writeLocal(localDir, 'app.tar.gz', payload)

    const result = await executor.run('upload_to_server', {
      host: 'web-1',
      local_path: local,
      remote_path: '/srv/app/releases/app.tar.gz',
    })

    expect(result.ok).toBe(true)
    expect(JSON.parse(result.content)).toEqual({
      remote_path: '/srv/app/releases/app.tar.gz',
      size_bytes: payload.length,
      sha256: digest(payload),
      transport: 'sftp',
    })
    expect(backend.writes).toHaveLength(1)
    const write = backend.writes[0]
    expect(write?.path).toBe('/srv/app/releases/app.tar.gz')
    expect(write?.mode).toBe(0o644)
    expect(write?.data.equals(payload)).toBe(true)
  })

  it('本地文件不存在时报错', async () => {
    const { executor, backend, localDir } = setup()
    const result = await executor.run('upload_to_server', {
      host: 'web-1',
      local_path: join(localDir, 'missing.tgz'),
      remote_path: '/srv/app/missing.tgz',
    })

    expect(result.ok).toBe(false)
    expectFailure(result.content, '本地文件不存在')
    expect(backend.writes).toHaveLength(0)
  })

  it('本地路径必须是绝对路径', async () => {
    const { executor, backend, localDir } = setup()
    writeLocal(localDir, 'rel.tgz', Buffer.from('x'))
    const result = await executor.run('upload_to_server', {
      host: 'web-1',
      local_path: 'rel.tgz',
      remote_path: '/srv/app/rel.tgz',
    })

    expect(result.ok).toBe(false)
    expectFailure(result.content, 'local_path 必须是绝对路径')
    expect(backend.writes).toHaveLength(0)
  })

  it('超过 16 MiB 上限时报错', async () => {
    const { executor, backend, localDir } = setup()
    const local = writeLocal(localDir, 'big.bin', Buffer.alloc(UPLOAD_MAX_BYTES + 1, 0x61))
    const result = await executor.run('upload_to_server', {
      host: 'web-1',
      local_path: local,
      remote_path: '/srv/app/big.bin',
    })

    expect(result.ok).toBe(false)
    expectFailure(result.content, '超过上传上限')
    expectFailure(result.content, String(UPLOAD_MAX_BYTES))
    expect(backend.writes).toHaveLength(0)
  })

  it('拒绝符号链接', async () => {
    const { executor, backend, localDir } = setup()
    const real = writeLocal(localDir, 'real.tgz', Buffer.from('payload'))
    const link = join(localDir, 'link.tgz')
    symlinkSync(real, link)
    const result = await executor.run('upload_to_server', {
      host: 'web-1',
      local_path: link,
      remote_path: '/srv/app/link.tgz',
    })

    expect(result.ok).toBe(false)
    expectFailure(result.content, '符号链接')
    expect(backend.writes).toHaveLength(0)
  })

  it('拒绝敏感本地文件名', async () => {
    const { executor, backend, localDir } = setup()
    const local = writeLocal(localDir, '.env', Buffer.from('SECRET=1'))
    const result = await executor.run('upload_to_server', {
      host: 'web-1',
      local_path: local,
      remote_path: '/srv/app/app.env.txt',
    })

    expect(result.ok).toBe(false)
    expectFailure(result.content, '敏感文件')
    expect(backend.writes).toHaveLength(0)
  })

  it('远端路径含 .. 段时报错', async () => {
    const { executor, backend, localDir } = setup()
    const local = writeLocal(localDir, 'app.tgz', Buffer.from('payload'))
    const result = await executor.run('upload_to_server', {
      host: 'web-1',
      local_path: local,
      remote_path: '/srv/app/../../etc/app.tgz',
    })

    expect(result.ok).toBe(false)
    expectFailure(result.content, '远端路径不合法')
    expect(backend.writes).toHaveLength(0)
  })

  it('远端路径必须是绝对路径', async () => {
    const { executor, backend, localDir } = setup()
    const local = writeLocal(localDir, 'app.tgz', Buffer.from('payload'))
    const result = await executor.run('upload_to_server', {
      host: 'web-1',
      local_path: local,
      remote_path: 'srv/app/app.tgz',
    })

    expect(result.ok).toBe(false)
    expectFailure(result.content, '远端路径必须是绝对路径')
    expect(backend.writes).toHaveLength(0)
  })

  it('拒绝敏感远端文件名', async () => {
    const { executor, backend, localDir } = setup()
    const local = writeLocal(localDir, 'app.tgz', Buffer.from('payload'))
    const result = await executor.run('upload_to_server', {
      host: 'web-1',
      local_path: local,
      remote_path: '/srv/app/deploy.key',
    })

    expect(result.ok).toBe(false)
    expectFailure(result.content, '敏感文件')
    expect(backend.writes).toHaveLength(0)
  })

  it('远端路径超出已配置写入根时报错', async () => {
    const { executor, backend, localDir } = setup({ roots: ['/srv/app'] })
    const local = writeLocal(localDir, 'app.tgz', Buffer.from('payload'))
    const result = await executor.run('upload_to_server', {
      host: 'web-1',
      local_path: local,
      remote_path: '/etc/app.tgz',
    })

    expect(result.ok).toBe(false)
    expectFailure(result.content, '远端路径不在允许写入的目录内')
    expect(backend.writes).toHaveLength(0)
  })

  it('服务器未配置写入根时允许任意绝对路径', async () => {
    const { executor, backend, localDir } = setup({ roots: [] })
    const payload = Buffer.from('payload')
    const local = writeLocal(localDir, 'app.tgz', payload)
    const result = await executor.run('upload_to_server', {
      host: 'web-1',
      local_path: local,
      remote_path: '/etc/app.tgz',
    })

    expect(result.ok).toBe(true)
    expect(backend.files.get('/etc/app.tgz')?.equals(payload)).toBe(true)
  })

  it('远端 sha256 与本地不一致时报错', async () => {
    const { executor, backend, localDir } = setup()
    backend.sha256Override = 'f'.repeat(64)
    const local = writeLocal(localDir, 'app.tgz', Buffer.from('payload'))
    const result = await executor.run('upload_to_server', {
      host: 'web-1',
      local_path: local,
      remote_path: '/srv/app/app.tgz',
    })

    expect(result.ok).toBe(false)
    expectFailure(result.content, '远端 sha256 与本地不一致')
    expect(backend.writes).toHaveLength(1)
  })

  it('服务器不在授权列表时报错', async () => {
    const { executor, backend, localDir } = setup()
    const local = writeLocal(localDir, 'app.tgz', Buffer.from('payload'))
    const result = await executor.run('upload_to_server', {
      host: 'missing',
      local_path: local,
      remote_path: '/srv/app/app.tgz',
    })

    expect(result.ok).toBe(false)
    expectFailure(result.content, '服务器不在授权列表：missing')
    expect(backend.writes).toHaveLength(0)
  })

  it('agent 通道用 base64 载荷上传二进制', async () => {
    const calls: Array<{
      alias: string
      remotePath: string
      contentBase64: string | undefined
      mode: number | undefined
    }> = []
    const agentUpload: AgentUpload = async (_db, alias, input) => {
      calls.push({
        alias,
        remotePath: input.remotePath,
        contentBase64: input.contentBase64,
        mode: input.mode,
      })
      return '已上传'
    }
    const { db, executor, backend, localDir } = setup({ agentUpload })
    createEndpoint(db, {
      workspaceId: 'w1',
      name: 'agent-1',
      serverAlias: 'web-1',
      status: 'active',
      capabilities: { file_upload: true },
    })
    const payload = Buffer.from([0x00, 0xff, 0x10, 0x20])
    const local = writeLocal(localDir, 'app.bin', payload)

    const result = await executor.run('upload_to_server', {
      host: 'web-1',
      local_path: local,
      remote_path: '/srv/app/app.bin',
    })

    expect(result.ok).toBe(true)
    expect(JSON.parse(result.content)).toEqual({
      remote_path: '/srv/app/app.bin',
      size_bytes: payload.length,
      sha256: digest(payload),
      transport: 'agent',
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.alias).toBe('web-1')
    expect(calls[0]?.remotePath).toBe('/srv/app/app.bin')
    expect(calls[0]?.mode).toBe(0o644)
    expect(Buffer.from(calls[0]?.contentBase64 ?? '', 'base64').equals(payload)).toBe(true)
    // agent 通道不应再落到 SFTP 后端。
    expect(backend.writes).toHaveLength(0)
  })
})
