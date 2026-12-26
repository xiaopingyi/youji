/**
 * 远程文件后端：直连优先 SFTP；否则走服务器端命令通道（base64 分块 + 原子写入）。
 *
 * 口径对齐 backend/src/ops_agent/ops/remote_files.py：
 * - SFTP 文本上限 5 MiB；命令通道文本上限 64 KiB；
 * - 敏感文件名一律拒绝读取/写入/备份；
 * - 命令通道写入先写临时文件、校验哈希，再 mv 覆盖；
 * - 任何失败都抛出明确错误，不退化成无界 Shell 拼接。
 */

import { createHash, randomUUID } from 'node:crypto'

import {
  sftpExists,
  sftpReadFile,
  sftpWriteFileAtomic,
  type SftpFileHandle,
  type SftpStatResult,
} from '@ops-agent/core-connect'

export const TEXT_COMMAND_LIMIT = 64 * 1024
export const TEXT_COMMAND_CHUNK = 16_000
export const SFTP_TEXT_LIMIT = 5 * 1024 * 1024

const SENSITIVE_NAMES = new Set([
  '.env',
  'shadow',
  'gshadow',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  '.netrc',
  '.pgpass',
  '.my.cnf',
  '.htpasswd',
])
const SENSITIVE_SUFFIXES = ['.pem', '.key', '.p12', '.pfx']

export class RemoteFileError extends Error {}
export class RemoteUnsupportedError extends RemoteFileError {}

export interface RemoteStat extends SftpStatResult {
  path: string
}

export interface RemoteExecResult {
  stdout: string
  stderr: string
  code: number | null
  timedOut?: boolean
}

export type RemoteExec = (command: string, timeoutMs?: number) => Promise<RemoteExecResult>

export interface RemoteFileBackend {
  readonly supportsSftp: boolean
  readonly supportsTextIo: boolean
  readonly textLimitBytes: number
  stat(path: string): Promise<RemoteStat>
  exists(path: string): Promise<boolean>
  readBytes(path: string, limit: number): Promise<Buffer>
  writeBytesAtomic(path: string, data: Buffer, mode?: number | null): Promise<void>
  delete(path: string): Promise<void>
  sha256(path: string): Promise<string>
  copy(source: string, target: string): Promise<void>
  move(source: string, target: string): Promise<void>
  freeBytes(directory: string): Promise<number>
  close(): Promise<void>
}

const SENSITIVE_DIR_SEGMENTS = new Set(['.ssh', '.aws', '.ops-agent', '.gnupg', '.kube', '.oci'])
const EXTRA_SENSITIVE_NAMES = new Set([
  'api-token',
  'ops-agent.db',
  'settings.key',
  'kubeconfig',
  'credentials',
  'authorized_keys',
])

export function ensureNotSensitive(path: string): void {
  const normalized = path.replace(/\\/g, '/')
  const segments = normalized.split('/').filter(Boolean).map((segment) => segment.toLowerCase())
  if (segments.some((segment) => SENSITIVE_DIR_SEGMENTS.has(segment))) {
    throw new RemoteFileError('敏感文件默认禁止读取/写入/备份')
  }
  const name = segments.at(-1) ?? ''
  if (SENSITIVE_NAMES.has(name) || EXTRA_SENSITIVE_NAMES.has(name) || name.startsWith('.env.')) {
    throw new RemoteFileError('敏感文件默认禁止读取/写入/备份')
  }
  if (SENSITIVE_SUFFIXES.some((suffix) => name.endsWith(suffix))) {
    throw new RemoteFileError('敏感文件默认禁止读取/写入/备份')
  }
}

/** POSIX 单引号转义，供命令后端拼接参数。 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

const RC_MARKER = '__OPS_RC__'

class CommandTransport {
  constructor(private readonly exec: RemoteExec) {}

  async run(command: string, timeoutMs = 30_000): Promise<string> {
    const result = await this.exec(command, timeoutMs)
    if (result.stdout === '' && result.stderr.trim() !== '') {
      throw new RemoteFileError(result.stderr.trim())
    }
    return result.stdout
  }

  async runChecked(command: string, timeoutMs = 30_000): Promise<string> {
    const output = await this.run(`${command}; printf '${RC_MARKER}%s\\n' "$?"`, timeoutMs)
    const index = output.lastIndexOf(RC_MARKER)
    if (index < 0) throw new RemoteFileError('远端命令没有返回状态')
    const body = output.slice(0, index)
    const statusText =
      output
        .slice(index + RC_MARKER.length)
        .trim()
        .split(/\r?\n/)[0] ?? ''
    const status = Number.parseInt(statusText, 10)
    if (!Number.isFinite(status)) throw new RemoteFileError('无法解析远端命令状态')
    if (status !== 0) {
      throw new RemoteFileError(body.trim().slice(0, 500) || `远端命令失败（${status}）`)
    }
    return body.trim()
  }
}

function toRemoteStat(path: string, stat: SftpStatResult): RemoteStat {
  return { path, ...stat }
}

export function createCommandBackend(exec: RemoteExec): RemoteFileBackend {
  const transport = new CommandTransport(exec)

  const stat = async (path: string): Promise<RemoteStat> => {
    const quoted = shellQuote(path)
    const output = await transport.runChecked(`stat -c '%s %a %Y %F' -- ${quoted} 2>/dev/null`)
    const parts = output.trim().split(/\s+/)
    if (parts.length < 3) throw new RemoteFileError(`无法解析文件信息：${path}`)
    const size = Number.parseInt(parts[0] ?? '', 10)
    const mode = Number.parseInt(parts[1] ?? '', 8)
    const mtime = Number.parseInt(parts[2] ?? '', 10)
    if (!Number.isFinite(size) || !Number.isFinite(mode) || !Number.isFinite(mtime)) {
      throw new RemoteFileError(`无法解析文件信息：${path}`)
    }
    const isDirectory = output.includes('directory')
    return {
      path,
      size,
      mode,
      mtime,
      isFile: output.includes('regular file') || (!isDirectory && output.includes('file')),
      isDirectory,
    }
  }

  const exists = async (path: string): Promise<boolean> => {
    const output = await transport.run(
      `if test -e ${shellQuote(path)}; then echo yes; else echo no; fi`,
    )
    return output.trim().endsWith('yes')
  }

  const readBytes = async (path: string, limit: number): Promise<Buffer> => {
    const info = await stat(path)
    const maximum = Math.min(limit, TEXT_COMMAND_LIMIT)
    if (info.size > maximum) {
      throw new RemoteUnsupportedError(
        `命令通道文本读取上限为 ${TEXT_COMMAND_LIMIT} 字节，当前文件 ${info.size} 字节`,
      )
    }
    const quoted = shellQuote(path)
    const output = await transport.run(
      `(base64 -w0 -- ${quoted} 2>/dev/null || base64 -- ${quoted} | tr -d '\\n')`,
    )
    const encoded = output.trim()
    if (!encoded && info.size > 0) throw new RemoteFileError('远端 base64 读取失败或返回为空')
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
      throw new RemoteFileError('远端 base64 解码失败')
    }
    const data = Buffer.from(encoded, 'base64')
    if (data.length > maximum) {
      throw new RemoteUnsupportedError(`命令通道文本读取上限为 ${TEXT_COMMAND_LIMIT} 字节`)
    }
    return data
  }

  const writeBytesAtomic = async (
    path: string,
    data: Buffer,
    mode?: number | null,
  ): Promise<void> => {
    if (data.length > TEXT_COMMAND_LIMIT) {
      throw new RemoteUnsupportedError(
        `命令通道文本写入上限为 ${TEXT_COMMAND_LIMIT} 字节，当前内容 ${data.length} 字节`,
      )
    }
    const directory = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) || '/' : '/'
    const temporary = `${directory}/.${path.slice(path.lastIndexOf('/') + 1)}.ops-tmp-${randomUUID().replace(/-/g, '')}`
    const quotedTemporary = shellQuote(temporary)
    const encoded = data.toString('base64')
    const chunks: string[] = []
    for (let index = 0; index < encoded.length; index += TEXT_COMMAND_CHUNK) {
      chunks.push(encoded.slice(index, index + TEXT_COMMAND_CHUNK))
    }
    if (chunks.length === 0) chunks.push('')
    try {
      for (const [index, chunk] of chunks.entries()) {
        const operator = index === 0 ? '>' : '>>'
        await transport.runChecked(
          `printf '%s' ${shellQuote(chunk)} | base64 -d ${operator} ${quotedTemporary}`,
        )
      }
      const expected = createHash('sha256').update(data).digest('hex')
      if ((await sha256(temporary)) !== expected) {
        throw new RemoteFileError('文本写入校验失败：哈希不一致')
      }
      if (mode != null) {
        await transport.runChecked(`chmod ${(mode & 0o7777).toString(8)} -- ${quotedTemporary}`)
      }
      await transport.runChecked(`mv -f -- ${quotedTemporary} ${shellQuote(path)}`)
    } catch (error) {
      try {
        await transport.run(`rm -f -- ${quotedTemporary}`)
      } catch {
        // 清理失败不掩盖原始错误。
      }
      throw error
    }
  }

  const sha256 = async (path: string): Promise<string> => {
    const output = await transport.runChecked(`sha256sum -- ${shellQuote(path)}`)
    const digest = output.trim().split(/\s+/)[0] ?? ''
    if (!/^[0-9a-f]{64}$/i.test(digest)) {
      throw new RemoteFileError(`无法计算文件哈希：${path}`)
    }
    return digest.toLowerCase()
  }

  return {
    supportsSftp: false,
    supportsTextIo: true,
    textLimitBytes: TEXT_COMMAND_LIMIT,
    stat,
    exists,
    readBytes,
    writeBytesAtomic,
    sha256,
    async delete(path) {
      await transport.runChecked(`rm -f -- ${shellQuote(path)}`)
    },
    async copy(source, target) {
      await transport.runChecked(`cp -p -- ${shellQuote(source)} ${shellQuote(target)}`)
    },
    async move(source, target) {
      await transport.runChecked(`mv -f -- ${shellQuote(source)} ${shellQuote(target)}`)
    },
    async freeBytes(directory) {
      const output = await transport.runChecked(
        `df -Pk -- ${shellQuote(directory)} 2>/dev/null | tail -1 | awk '{print $4}'`,
      )
      const kilobytes = Number.parseInt(output.trim(), 10)
      if (!Number.isFinite(kilobytes)) throw new RemoteFileError('无法读取远端磁盘空间')
      return kilobytes * 1024
    },
    async close() {
      // 命令通道无持久会话。
    },
  }
}

export interface SftpBackendOptions {
  open: () => Promise<SftpFileHandle>
  /** 哈希/复制/空间查询仍走命令通道，与 Python SFTP 后端一致。 */
  exec: RemoteExec
}

export function createSftpBackend(options: SftpBackendOptions): RemoteFileBackend {
  const commands = createCommandBackend(options.exec)
  let session: SftpFileHandle | null = null
  let opening: Promise<SftpFileHandle> | null = null

  const resetSession = () => {
    session = null
    opening = null
  }

  const handle = (): Promise<SftpFileHandle> => {
    if (session) return Promise.resolve(session)
    if (!opening) {
      opening = options
        .open()
        .then((opened) => {
          session = opened
          return opened
        })
        .catch((error) => {
          opening = null
          throw error
        })
    }
    return opening
  }

  const stat = async (path: string): Promise<RemoteStat> => {
    const sftp = await handle()
    try {
      return toRemoteStat(path, await sftp.stat(path))
    } catch (error) {
      if (error instanceof Error && /关闭|closed|disconnected/i.test(error.message)) {
        resetSession()
      }
      throw error
    }
  }

  return {
    supportsSftp: true,
    supportsTextIo: true,
    textLimitBytes: SFTP_TEXT_LIMIT,
    stat,
    async exists(path) {
      return sftpExists(await handle(), path)
    },
    async readBytes(path, limit) {
      return sftpReadFile(await handle(), path, limit)
    },
    async writeBytesAtomic(path, data, mode) {
      return sftpWriteFileAtomic(await handle(), path, data, mode)
    },
    async delete(path) {
      const sftp = await handle()
      await sftp.unlink(path)
    },
    sha256: (path) => commands.sha256(path),
    copy: (source, target) => commands.copy(source, target),
    move: (source, target) => commands.move(source, target),
    freeBytes: (directory) => commands.freeBytes(directory),
    async close() {
      const current = session
      session = null
      opening = null
      if (current) await current.end()
    },
  }
}
