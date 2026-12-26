/**
 * ssh2 SFTP 会话与原子文件操作。
 *
 * 与 execSsh2 同口径：握手超时、认证失败折叠为错误、所有句柄在结束时关闭。
 * 这里只做传输，不做业务规则（敏感文件、配额、备份命名都在上层）。
 */

import { randomUUID } from 'node:crypto'

import { Client } from 'ssh2'
import type { ConnectConfig, SFTPWrapper, Stats } from 'ssh2'

import { buildSsh2Config, type Ssh2Credentials, type Ssh2KeyboardHandler } from './ssh2'
import type { SshTarget } from './types'

export interface SftpStatResult {
  size: number
  mode: number | null
  mtime: number | null
  isFile: boolean
  isDirectory: boolean
}

export interface SftpFileHandle {
  stat(path: string): Promise<SftpStatResult>
  lstat(path: string): Promise<SftpStatResult>
  readFile(path: string): Promise<Buffer>
  writeFile(path: string, data: Buffer): Promise<void>
  chmod(path: string, mode: number): Promise<void>
  rename(from: string, to: string): Promise<void>
  unlink(path: string): Promise<void>
  mkdir(path: string): Promise<void>
  end(): Promise<void>
}

export interface SftpConnectionOptions {
  target: SshTarget
  credentials: Ssh2Credentials
  readyTimeoutMs?: number
  keepaliveIntervalMs?: number
  tryKeyboard?: boolean
  /** 测试注入：返回一个已建连的 Client。 */
  clientFactory?: () => Client
  /** keyboard-interactive 应答（OTP 等）。 */
  keyboardInteractive?: Ssh2KeyboardHandler
}

const DEFAULT_SFTP_TIMEOUT_MS = 20_000

function closedError(): Error {
  return new Error('SFTP 会话已关闭')
}

/** 连接并打开 SFTP 子系统；握手/认证失败时 reject，不会留下监听器。 */
export function openSftpConnection(options: SftpConnectionOptions): Promise<SftpFileHandle> {
  const config: ConnectConfig = buildSsh2Config(options.target, options.credentials, {
    ...(options.readyTimeoutMs !== undefined ? { readyTimeoutMs: options.readyTimeoutMs } : {}),
    ...(options.keepaliveIntervalMs !== undefined
      ? { keepaliveIntervalMs: options.keepaliveIntervalMs }
      : {}),
    ...(options.tryKeyboard !== undefined ? { tryKeyboard: options.tryKeyboard } : {}),
  })

  return new Promise((resolve, reject) => {
    const client = options.clientFactory ? options.clientFactory() : new Client()
    let settled = false
    let ready = false
    let sftp: SFTPWrapper | null = null
    const timeoutMs = options.readyTimeoutMs ?? DEFAULT_SFTP_TIMEOUT_MS

    const timer = setTimeout(() => {
      fail(new Error('SFTP 连接超时'))
    }, timeoutMs)

    const cleanup = (): void => {
      clearTimeout(timer)
      client.removeAllListeners('ready')
      client.removeAllListeners('error')
      client.removeAllListeners('close')
      client.removeAllListeners('timeout')
      client.on('error', () => {})
    }

    const close = (): void => {
      ready = false
      try {
        sftp?.end()
      } catch {
        // 已关闭时忽略。
      }
      sftp = null
      cleanup()
      try {
        client.end()
      } catch {
        // 同上。
      }
    }

    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      close()
      reject(error)
    }

    const onKeyboard = (
      _name: string,
      _instructions: string,
      _language: string,
      prompts: Array<{ prompt: string; echo?: boolean }>,
      finish: (responses: string[]) => void,
    ): void => {
      Promise.resolve(options.keyboardInteractive?.(prompts.map((item) => item.prompt)) ?? [])
        .then((responses) => finish(responses))
        .catch(() => finish([]))
    }
    if (options.keyboardInteractive) {
      client.on('keyboard-interactive', onKeyboard)
    }
    client.once('error', (error: Error) => fail(error))
    client.once('timeout', () => fail(new Error('SFTP 连接超时')))
    client.once('ready', () => {
      ready = true
      client.sftp((error: Error | undefined, opened: SFTPWrapper) => {
        if (error) {
          fail(error)
          return
        }
        if (settled) {
          try {
            opened.end()
          } catch {
            // 已结束。
          }
          return
        }
        sftp = opened
        settled = true
        clearTimeout(timer)
        const markClosed = () => {
          ready = false
        }
        client.once('close', markClosed)
        client.once('end', markClosed)
        opened.once('close', markClosed)
        opened.once('end', markClosed)
        resolve(wrapSftp(opened, () => ready, close))
      })
    })

    try {
      client.connect(options.keyboardInteractive ? { ...config, tryKeyboard: true } : config)
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

function wrapSftp(wrapper: SFTPWrapper, isReady: () => boolean, close: () => void): SftpFileHandle {
  const guard = (): void => {
    if (!isReady()) throw closedError()
  }
  const call = <T>(fn: (done: (error: Error | null | undefined, value?: T) => void) => void) =>
    new Promise<T>((resolve, reject) => {
      guard()
      fn((error, value) => {
        if (error) reject(error)
        else resolve(value as T)
      })
    })

  const statOf = (path: string, lstat: boolean): Promise<SftpStatResult> => {
    guard()
    return new Promise((resolve, reject) => {
      const done = (error: Error | null | undefined, attrs: Stats) => {
        if (error) {
          reject(error)
          return
        }
        const mode = typeof attrs.mode === 'number' ? attrs.mode : null
        const isDirectory =
          mode !== null ? (mode & 0o170000) === 0o040000 : Boolean(attrs.isDirectory?.())
        const isFile = mode !== null ? (mode & 0o170000) === 0o100000 : Boolean(attrs.isFile?.())
        resolve({
          size: Number(attrs.size ?? 0),
          mode,
          mtime: typeof attrs.mtime === 'number' ? attrs.mtime : null,
          isFile,
          isDirectory,
        })
      }
      if (lstat) wrapper.lstat(path, done)
      else wrapper.stat(path, done)
    })
  }

  return {
    stat: (path) => statOf(path, false),
    lstat: (path) => statOf(path, true),
    readFile: (path) => call<Buffer>((done) => wrapper.readFile(path, done)),
    writeFile: (path, data) =>
      call<void>((done) => wrapper.writeFile(path, data, (error) => done(error))),
    chmod: (path, mode) => call<void>((done) => wrapper.chmod(path, mode, (error) => done(error))),
    rename: (from, to) => call<void>((done) => wrapper.rename(from, to, (error) => done(error))),
    unlink: (path) => call<void>((done) => wrapper.unlink(path, (error) => done(error))),
    mkdir: (path) => call<void>((done) => wrapper.mkdir(path, (error) => done(error))),
    end: async () => {
      close()
    },
  }
}

const TEXT_LIMIT = 5 * 1024 * 1024

/** 读取文件并强制上限（先 stat，再读，避免读入超大文件）。 */
export async function sftpReadFile(
  sftp: SftpFileHandle,
  path: string,
  limit: number = TEXT_LIMIT,
): Promise<Buffer> {
  const stat = await sftp.stat(path)
  if (stat.size > limit) {
    throw new Error(`文件超过读取上限（${limit} bytes）`)
  }
  const data = await sftp.readFile(path)
  if (data.length > limit) {
    throw new Error(`文件超过读取上限（${limit} bytes）`)
  }
  return data
}

/** 同目录临时文件 + rename，保证目标文件要么是旧内容要么是新内容。 */
export async function sftpWriteFileAtomic(
  sftp: SftpFileHandle,
  path: string,
  data: Buffer,
  mode?: number | null,
): Promise<void> {
  const directory = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) || '/' : '.'
  const temporary = `${directory}/.ops-agent-tmp-${randomUUID().replace(/-/g, '')}`
  try {
    await sftp.writeFile(temporary, data)
    if (mode != null) await sftp.chmod(temporary, mode & 0o7777)
    try {
      await sftp.rename(temporary, path)
    } catch {
      try {
        await sftp.unlink(path)
      } catch {
        // 目标不存在时忽略。
      }
      await sftp.rename(temporary, path)
    }
  } catch (error) {
    try {
      await sftp.unlink(temporary)
    } catch {
      // 清理失败不掩盖原始错误。
    }
    throw error
  }
}

export async function sftpExists(sftp: SftpFileHandle, path: string): Promise<boolean> {
  try {
    await sftp.lstat(path)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw error
  }
}
