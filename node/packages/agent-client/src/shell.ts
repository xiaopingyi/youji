/** 被控端本地执行：命令策略、持久 shell 与一次性命令。 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'

export const TRUNCATION_MARKER = '\n...[输出已截断]'

export interface Result {
  status: 'succeeded' | 'failed' | 'timeout' | 'cancelled'
  exit_code: number | null
  stdout: string
  stderr: string
  error: string | null
  truncated: boolean
}

export interface ExecOptions {
  timeoutSeconds: number
  maxOutputChars: number
  onOutput?: (text: string) => void
  signal?: AbortSignal
}

export function sessionFailure(message: string): Result {
  return {
    status: 'failed',
    exit_code: null,
    stdout: '',
    stderr: '',
    error: message,
    truncated: false,
  }
}

export function truncate(value: string, limit: number): { text: string; cut: boolean } {
  if (value.length <= limit) return { text: value, cut: false }
  if (limit <= TRUNCATION_MARKER.length) return { text: value.slice(0, limit), cut: true }
  return { text: value.slice(0, limit - TRUNCATION_MARKER.length) + TRUNCATION_MARKER, cut: true }
}

export function compile(patterns: string[]): RegExp[] {
  return patterns.map((pattern) => {
    try {
      return new RegExp(pattern)
    } catch {
      throw new Error(`本地命令策略正则无效：${pattern}`)
    }
  })
}

export function commandDenied(command: string, allow: RegExp[], deny: RegExp[]): string | null {
  for (const pattern of deny) {
    // 每次用新实例，避免 g/y 标志的 lastIndex 影响判断。
    if (new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, '')).test(command)) {
      return `命令命中本地拒绝规则：${pattern.source}`
    }
  }
  if (
    allow.length > 0 &&
    !allow.some((pattern) =>
      new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, '')).test(command),
    )
  ) {
    return '命令不在本地允许规则内'
  }
  return null
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class OutputStreamer {
  #buffer = ''
  #last = 0
  constructor(
    private readonly send: (chunk: string) => void,
    private readonly intervalMs = 400,
    private readonly size = 4096,
  ) {}

  push(text: string): void {
    if (!text) return
    this.#buffer += text
    const now = Date.now()
    if (this.#buffer.length >= this.size || now - this.#last >= this.intervalMs) {
      this.flush()
      this.#last = now
    }
  }

  flush(): void {
    if (!this.#buffer) return
    const chunk = this.#buffer
    this.#buffer = ''
    try {
      this.send(chunk)
    } catch {
      // 流式上报失败不影响命令
    }
  }
}

function killGroup(child: { pid?: number; kill(signal?: NodeJS.Signals): boolean }): void {
  try {
    process.kill(-(child.pid ?? 0), 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      // 已退出
    }
  }
}

export class PersistentShell {
  readonly #child: ChildProcessWithoutNullStreams
  lastUsed = Date.now()
  #buffer = ''

  constructor() {
    this.#child = spawn('/bin/bash', ['--noprofile', '--norc'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    })
  }

  get alive(): boolean {
    return this.#child.exitCode === null && !this.#child.killed
  }

  close(): void {
    killGroup(this.#child)
  }

  async exec(command: string, options: ExecOptions): Promise<Result> {
    if (!this.alive) return sessionFailure('会话已退出')
    const marker = `__OPS_AGENT_DONE_${createHash('sha256').update(`${Date.now()}-${Math.random()}`).digest('hex').slice(0, 16)}__`
    this.#buffer = ''
    const onData = (chunk: Buffer) => {
      this.#buffer += chunk.toString('latin1')
    }
    this.#child.stdout.on('data', onData)
    this.#child.stderr.on('data', onData)
    try {
      this.#child.stdin.write(`${command}\nprintf '\\n${marker}%s:%s\\n' "$?" "$PWD"\n`)
      const timeout = Math.max(1, options.timeoutSeconds || 15)
      const limit = Math.max(1, options.maxOutputChars || 20_000)
      const deadline = Date.now() + timeout * 1000
      let emitted = 0
      for (;;) {
        if (options.signal?.aborted) {
          this.close()
          return { ...sessionFailure('命令已取消，会话已重置'), status: 'cancelled' }
        }
        if (Date.now() >= deadline) {
          this.close()
          return {
            ...sessionFailure(`命令执行超时（超过 ${timeout} 秒），会话已重置`),
            status: 'timeout',
          }
        }
        if (!this.alive) break
        const bytes = Buffer.from(this.#buffer, 'latin1')
        const index = bytes.indexOf(marker)
        if (index >= 0) {
          if (index > emitted) {
            options.onOutput?.(bytes.subarray(emitted, index).toString('utf8'))
            emitted = index
          }
          const tail = bytes.subarray(index + marker.length)
          const end = tail.indexOf(0x0a)
          if (end >= 0) {
            const meta = tail.subarray(0, end).toString('utf8')
            const [exitText] = meta.split(':')
            let text = bytes.subarray(0, index).toString('utf8')
            if (text.endsWith('\n')) text = text.slice(0, -1)
            const exitCode = Number.parseInt(exitText ?? '', 10)
            const safe = truncate(text, limit)
            if (safe.cut) options.onOutput?.(safe.text.slice(emitted))
            this.lastUsed = Date.now()
            return {
              status: exitCode === 0 ? 'succeeded' : 'failed',
              exit_code: Number.isFinite(exitCode) ? exitCode : null,
              stdout: safe.text,
              stderr: '',
              error: exitCode === 0 ? null : `退出码 ${exitCode}`,
              truncated: safe.cut,
            }
          }
        }
        await sleep(40)
      }
      return sessionFailure('会话已退出')
    } finally {
      this.#child.stdout.off('data', onData)
      this.#child.stderr.off('data', onData)
    }
  }
}

export function runCommand(command: string, options: ExecOptions): Promise<Result> {
  const timeout = Math.max(1, options.timeoutSeconds || 15)
  const limit = Math.max(1, options.maxOutputChars || 20_000)
  return new Promise((resolve) => {
    const child = spawn('/bin/bash', ['-lc', command], {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (result: Result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      killGroup(child)
      const safeOut = truncate(stdout, limit)
      const safeErr = truncate(stderr, limit)
      finish({
        status: 'timeout',
        exit_code: null,
        stdout: safeOut.text,
        stderr: safeErr.text,
        error: `命令执行超时（超过 ${timeout} 秒），已终止进程组`,
        truncated: safeOut.cut || safeErr.cut,
      })
    }, timeout * 1000)
    const onAbort = () => {
      killGroup(child)
      finish({ ...sessionFailure('命令已取消，已终止进程组'), status: 'cancelled' })
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.once('error', (error) => settleFailure(error.message))
    child.once('exit', (code) => {
      const safeOut = truncate(stdout, limit)
      const safeErr = truncate(stderr, limit)
      finish({
        status: code === 0 ? 'succeeded' : 'failed',
        exit_code: code,
        stdout: safeOut.text,
        stderr: safeErr.text,
        error: code === 0 ? null : `退出码 ${code}`,
        truncated: safeOut.cut || safeErr.cut,
      })
    })
    function settleFailure(message: string): void {
      finish(sessionFailure(`启动命令失败：${message}`))
    }
  })
}
