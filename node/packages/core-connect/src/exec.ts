/**
 * 单次 SSH 命令执行：把 buildSshCommand 的结果交给 spawn 并收集输出。
 *
 * 口径与 Python 侧保持一致：
 * - 超时先 SIGTERM，宽限 1s 后 SIGKILL；超时结果 code 为 null。
 * - stdout / stderr 各自按字节上限截断，任一被截断即 truncated=true。
 * - 进程无法启动（ENOENT 等）返回 code=-1，错误文本并入 stderr。
 * - 截断按 UTF-8 码点边界收口，避免半个汉字变成替换字符。
 */

import { spawn } from 'node:child_process'
import type { EventEmitter } from 'node:events'

import { buildSshCommand } from './ssh'
import type { SshTarget } from './types'

export const DEFAULT_TIMEOUT_MS = 25_000
export const DEFAULT_MAX_OUTPUT_BYTES = 12_000
export const DEFAULT_KILL_GRACE_MS = 1_000

/** spawn 返回值中真正用到的部分，便于测试注入。 */
export interface ExecChildProcess {
  stdout: EventEmitter | null
  stderr: EventEmitter | null
  kill(signal?: NodeJS.Signals): boolean
  once(event: string, listener: (...args: any[]) => void): unknown
}

export type SpawnImpl = (
  file: string,
  args: string[],
  options: { stdio: ['ignore', 'pipe', 'pipe'] },
) => ExecChildProcess

export interface ExecSshCommandOptions {
  target: SshTarget
  command: string
  /** 默认使用 node:child_process.spawn；测试可注入 fake。 */
  spawnImpl?: SpawnImpl
  /** 默认 25000ms。 */
  timeoutMs?: number
  /** stdout / stderr 各自的上限，默认 12000 字节。 */
  maxOutputBytes?: number
  /** 测试用：SIGTERM 到 SIGKILL 的宽限，默认 1000ms。 */
  killGraceMs?: number
}

export interface ExecSshCommandResult {
  stdout: string
  stderr: string
  /** 正常退出为退出码；超时或被信号终止为 null；无法启动为 -1。 */
  code: number | null
  timedOut: boolean
  truncated: boolean
  /** 与 buildSshCommand 一致，仅供日志/界面展示。 */
  display: string
}

const defaultSpawn: SpawnImpl = (file, args, options) =>
  spawn(file, args, options) as unknown as ExecChildProcess

function positiveInt(value: number | undefined, fallback: number): number {
  if (value == null || !Number.isFinite(value)) {
    return fallback
  }
  return Math.max(1, Math.floor(value))
}

function toBuffer(chunk: unknown): Buffer {
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
}

/**
 * 去掉末尾不完整的 UTF-8 多字节序列（最多回退 3 个续字节）。
 * 仅在截断路径调用，正常解码不会出现替换字符。
 */
function trimIncompleteUtf8(bytes: Buffer): Buffer {
  let index = bytes.length - 1
  let continuations = 0
  while (index >= 0 && continuations < 3 && (bytes[index]! & 0xc0) === 0x80) {
    index -= 1
    continuations += 1
  }
  if (index < 0) {
    return bytes
  }

  const lead = bytes[index]!
  let expected = 0
  if ((lead & 0x80) === 0x00) expected = 1
  else if ((lead & 0xe0) === 0xc0) expected = 2
  else if ((lead & 0xf0) === 0xe0) expected = 3
  else if ((lead & 0xf8) === 0xf0) expected = 4
  else return bytes

  return bytes.length - index < expected ? bytes.subarray(0, index) : bytes
}

class ByteBudget {
  readonly #limit: number
  readonly #chunks: Buffer[] = []
  #size = 0
  truncated = false

  constructor(limit: number) {
    this.#limit = limit
  }

  get size(): number {
    return this.#size
  }

  push(chunk: Buffer): void {
    if (this.truncated || chunk.length === 0) {
      return
    }
    const remaining = this.#limit - this.#size
    if (chunk.length <= remaining) {
      this.#chunks.push(chunk)
      this.#size += chunk.length
      return
    }
    if (remaining > 0) {
      this.#chunks.push(chunk.subarray(0, remaining))
      this.#size += remaining
    }
    this.truncated = true
  }

  text(): string {
    const bytes = Buffer.concat(this.#chunks)
    return (this.truncated ? trimIncompleteUtf8(bytes) : bytes).toString('utf8')
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function execSshCommand(options: ExecSshCommandOptions): Promise<ExecSshCommandResult> {
  const { target, command } = options
  const timeoutMs = positiveInt(options.timeoutMs, DEFAULT_TIMEOUT_MS)
  const maxOutputBytes = positiveInt(options.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES)
  const killGraceMs = positiveInt(options.killGraceMs, DEFAULT_KILL_GRACE_MS)
  const spawnImpl = options.spawnImpl ?? defaultSpawn
  const ssh = buildSshCommand(target, command)

  const stdout = new ByteBudget(maxOutputBytes)
  const stderr = new ByteBudget(maxOutputBytes)

  return new Promise((resolve) => {
    let settled = false
    let timedOut = false
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    let safetyTimer: ReturnType<typeof setTimeout> | undefined

    const finish = (code: number | null): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timeoutTimer)
      clearTimeout(killTimer)
      clearTimeout(safetyTimer)
      resolve({
        stdout: stdout.text(),
        stderr: stderr.text(),
        code,
        timedOut,
        truncated: stdout.truncated || stderr.truncated,
        display: ssh.display,
      })
    }

    let child: ExecChildProcess
    try {
      child = spawnImpl(ssh.file, ssh.args, { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      stderr.push(Buffer.from(errorMessage(error), 'utf8'))
      finish(-1)
      return
    }

    const onStdout = (chunk: unknown): void => {
      if (!settled) {
        stdout.push(toBuffer(chunk))
      }
    }
    const onStderr = (chunk: unknown): void => {
      if (!settled) {
        stderr.push(toBuffer(chunk))
      }
    }

    child.stdout?.on('data', onStdout)
    child.stderr?.on('data', onStderr)

    child.once('error', (error: unknown) => {
      if (settled) {
        return
      }
      const message = errorMessage(error)
      stderr.push(Buffer.from(stderr.size > 0 ? `\n${message}` : message, 'utf8'))
      finish(timedOut ? null : -1)
    })

    child.once('close', (code: number | null) => {
      finish(typeof code === 'number' ? code : null)
    })

    timeoutTimer = setTimeout(() => {
      if (settled) {
        return
      }
      timedOut = true
      try {
        child.kill('SIGTERM')
      } catch {
        // 进程已退出时 kill 可能抛错，忽略并等待 close。
      }
      if (settled) {
        return
      }
      killTimer = setTimeout(() => {
        if (settled) {
          return
        }
        try {
          child.kill('SIGKILL')
        } catch {
          // 同上。
        }
        if (settled) {
          return
        }
        // 兜底：SIGKILL 后仍未收到 close 时也要返回，避免 Promise 永久挂起。
        safetyTimer = setTimeout(() => finish(null), killGraceMs)
      }, killGraceMs)
    }, timeoutMs)
  })
}
