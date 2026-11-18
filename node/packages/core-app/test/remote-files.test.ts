import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import { sftpReadFile, sftpWriteFileAtomic, type SftpFileHandle } from '@ops-agent/core-connect'

import {
  RemoteFileError,
  RemoteUnsupportedError,
  createCommandBackend,
  ensureNotSensitive,
  shellQuote,
  type RemoteExec,
} from '../src/services/remote-files'

function digest(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

/** 极简命令通道仿真：只识别后端实际发出的固定命令形状。 */
function fakeExec(files: Map<string, Buffer>): RemoteExec {
  return async (command) => {
    const pathOf = (pattern: RegExp): string | null => {
      const match = pattern.exec(command)
      return match?.[1] ?? null
    }
    if (command.startsWith('stat -c')) {
      const path = pathOf(/-- '([^']+)' 2>\/dev\/null/)
      const data = path ? files.get(path) : undefined
      if (!data) return { stdout: '', stderr: 'No such file', code: 1 }
      return {
        stdout: `${data.length} 644 1700000000 regular file\n__OPS_RC__0\n`,
        stderr: '',
        code: 0,
      }
    }
    if (command.startsWith('if test -e')) {
      const path = pathOf(/if test -e '([^']+)'/)
      return { stdout: path && files.has(path) ? 'yes\n' : 'no\n', stderr: '', code: 0 }
    }
    if (command.startsWith('(base64 -w0')) {
      const path = pathOf(/-- '([^']+)' 2>/)
      const data = path ? files.get(path) : undefined
      if (!data) return { stdout: '', stderr: 'missing', code: 1 }
      return { stdout: data.toString('base64'), stderr: '', code: 0 }
    }
    if (command.startsWith('printf')) {
      const match = /printf '%s' '([^']*)' \| base64 -d (>>?) '([^']+)'/.exec(command)
      if (!match) return { stdout: '', stderr: 'bad write', code: 1 }
      const [, encoded, operator, target] = match
      const chunk = Buffer.from(encoded!, 'base64')
      files.set(
        target!,
        operator === '>>' ? Buffer.concat([files.get(target!) ?? Buffer.alloc(0), chunk]) : chunk,
      )
      return { stdout: '__OPS_RC__0\n', stderr: '', code: 0 }
    }
    if (command.startsWith('sha256sum')) {
      const path = pathOf(/sha256sum -- '([^']+)'/)
      const data = path ? files.get(path) : undefined
      if (!data) return { stdout: 'missing\n__OPS_RC__1\n', stderr: '', code: 1 }
      return { stdout: `${digest(data)}  ${path}\n__OPS_RC__0\n`, stderr: '', code: 0 }
    }
    if (command.startsWith('chmod')) {
      return { stdout: '__OPS_RC__0\n', stderr: '', code: 0 }
    }
    if (command.startsWith('mv -f')) {
      const match = /mv -f -- '([^']+)' '([^']+)'/.exec(command)
      if (!match) return { stdout: '__OPS_RC__1\n', stderr: '', code: 1 }
      const [, from, to] = match
      const data = files.get(from!)
      if (!data) return { stdout: '__OPS_RC__1\n', stderr: '', code: 1 }
      files.set(to!, data)
      files.delete(from!)
      return { stdout: '__OPS_RC__0\n', stderr: '', code: 0 }
    }
    if (command.startsWith('cp -p')) {
      const match = /cp -p -- '([^']+)' '([^']+)'/.exec(command)
      if (!match) return { stdout: '__OPS_RC__1\n', stderr: '', code: 1 }
      const [, from, to] = match
      const data = files.get(from!)
      if (!data) return { stdout: '__OPS_RC__1\n', stderr: '', code: 1 }
      files.set(to!, Buffer.from(data))
      return { stdout: '__OPS_RC__0\n', stderr: '', code: 0 }
    }
    if (command.startsWith('rm -f')) {
      const path = pathOf(/rm -f -- '([^']+)'/)
      if (path) files.delete(path)
      return { stdout: '__OPS_RC__0\n', stderr: '', code: 0 }
    }
    if (command.startsWith('df -Pk')) {
      return { stdout: '1000000\n__OPS_RC__0\n', stderr: '', code: 0 }
    }
    return { stdout: '', stderr: `unhandled: ${command}`, code: 1 }
  }
}

describe('command backend', () => {
  it('quotes paths for POSIX shells', () => {
    expect(shellQuote("/tmp/a'b")).toBe("'/tmp/a'\\''b'")
  })

  it('rejects sensitive names before touching the transport', async () => {
    expect(() => ensureNotSensitive('/root/id_ed25519')).toThrow('敏感文件')
    expect(() => ensureNotSensitive('/etc/app.env.example')).not.toThrow()
  })

  it('stats, reads and hashes files over the command channel', async () => {
    const files = new Map<string, Buffer>([['/etc/app.conf', Buffer.from('listen 80\n')]])
    const backend = createCommandBackend(fakeExec(files))

    await expect(backend.stat('/etc/app.conf')).resolves.toMatchObject({
      size: 10,
      isFile: true,
      isDirectory: false,
    })
    expect((await backend.readBytes('/etc/app.conf', 1024)).toString()).toBe('listen 80\n')
    expect(await backend.sha256('/etc/app.conf')).toBe(digest(Buffer.from('listen 80\n')))
    expect(await backend.exists('/etc/app.conf')).toBe(true)
    expect(await backend.exists('/etc/missing.conf')).toBe(false)
    expect(await backend.freeBytes('/tmp')).toBe(1_000_000 * 1024)
  })

  it('writes in base64 chunks and verifies the resulting hash', async () => {
    const files = new Map<string, Buffer>()
    const backend = createCommandBackend(fakeExec(files))
    const payload = 'x'.repeat(20_000)

    await backend.writeBytesAtomic('/etc/big.conf', Buffer.from(payload), 0o640)

    expect(files.get('/etc/big.conf')?.toString()).toBe(payload)
    expect([...files.keys()].some((key) => key.includes('.ops-tmp-'))).toBe(false)
  })

  it('refuses writes and reads above the command-channel limit', async () => {
    const files = new Map<string, Buffer>()
    const backend = createCommandBackend(fakeExec(files))

    await expect(
      backend.writeBytesAtomic('/etc/big.conf', Buffer.alloc(64 * 1024 + 1)),
    ).rejects.toBeInstanceOf(RemoteUnsupportedError)

    files.set('/etc/big.conf', Buffer.alloc(64 * 1024 + 1))
    await expect(backend.readBytes('/etc/big.conf', 1024 * 1024)).rejects.toBeInstanceOf(
      RemoteUnsupportedError,
    )
  })

  it('copies, moves and deletes through the transport', async () => {
    const files = new Map<string, Buffer>([['/a', Buffer.from('1')]])
    const backend = createCommandBackend(fakeExec(files))

    await backend.copy('/a', '/b')
    expect(files.get('/b')?.toString()).toBe('1')
    await backend.move('/b', '/c')
    expect(files.has('/b')).toBe(false)
    expect(files.get('/c')?.toString()).toBe('1')
    await backend.delete('/c')
    expect(files.has('/c')).toBe(false)
  })

  it('surfaces a remote failure instead of returning empty output', async () => {
    const backend = createCommandBackend(async () => ({
      stdout: 'oops\n__OPS_RC__2\n',
      stderr: '',
      code: 0,
    }))
    await expect(backend.sha256('/etc/app.conf')).rejects.toThrow(RemoteFileError)
  })
})

function fakeSftp(initial: Map<string, Buffer>): SftpFileHandle & { seen: string[] } {
  const files = initial
  const seen: string[] = []
  const stats = (path: string) => {
    const data = files.get(path)
    if (!data) {
      const error = new Error('No such file') as NodeJS.ErrnoException
      error.code = 'ENOENT'
      throw error
    }
    return { size: data.length, mode: 0o644, mtime: 1, isFile: true, isDirectory: false }
  }
  return {
    seen,
    async stat(path) {
      return stats(path)
    },
    async lstat(path) {
      return stats(path)
    },
    async readFile(path) {
      const data = files.get(path)
      if (!data) throw new Error('No such file')
      return Buffer.from(data)
    },
    async writeFile(path, data) {
      seen.push(path)
      files.set(path, Buffer.from(data))
    },
    async chmod() {},
    async rename(from, to) {
      const data = files.get(from)
      if (!data) throw new Error('No such file')
      files.set(to, data)
      files.delete(from)
    },
    async unlink(path) {
      files.delete(path)
    },
    async mkdir() {},
    async end() {},
  }
}

describe('sftp helpers', () => {
  it('enforces the read limit before reading', async () => {
    const files = new Map<string, Buffer>([['/a', Buffer.alloc(100)]])
    const sftp = fakeSftp(files)
    await expect(sftpReadFile(sftp, '/a', 10)).rejects.toThrow('文件超过读取上限')
    expect((await sftpReadFile(sftp, '/a', 100)).length).toBe(100)
  })

  it('writes to a temporary file and renames it into place', async () => {
    const files = new Map<string, Buffer>()
    const sftp = fakeSftp(files)
    await sftpWriteFileAtomic(sftp, '/etc/app.conf', Buffer.from('new'), 0o600)

    expect(files.get('/etc/app.conf')?.toString()).toBe('new')
    expect(sftp.seen[0]).toMatch(/^\/etc\/\.ops-agent-tmp-/)
    expect([...files.keys()].filter((key) => key.includes('.ops-agent-tmp-'))).toEqual([])
  })

  it('falls back to unlink + rename when rename refuses to overwrite', async () => {
    const files = new Map<string, Buffer>([['/etc/app.conf', Buffer.from('old')]])
    const sftp = fakeSftp(files)
    let first = true
    const originalRename = sftp.rename.bind(sftp)
    sftp.rename = async (from, to) => {
      if (first) {
        first = false
        throw new Error('destination exists')
      }
      await originalRename(from, to)
    }

    await sftpWriteFileAtomic(sftp, '/etc/app.conf', Buffer.from('new'))
    expect(files.get('/etc/app.conf')?.toString()).toBe('new')
  })

  it('cleans up the temporary file when writing fails', async () => {
    const files = new Map<string, Buffer>()
    const sftp = fakeSftp(files)
    sftp.rename = async () => {
      throw new Error('rename failed')
    }
    await expect(sftpWriteFileAtomic(sftp, '/etc/app.conf', Buffer.from('new'))).rejects.toThrow(
      'rename failed',
    )
    expect([...files.keys()].filter((key) => key.includes('.ops-agent-tmp-'))).toEqual([])
  })
})
