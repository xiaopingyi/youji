import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomBytes } from 'node:crypto'

import { buildSshCommand, type SshTarget } from '@ops-agent/core-connect'

/**
 * 远端持久 shell：命令之间共享 cwd 与环境变量。
 *
 * 两种通道：
 *   1. 普通 ssh/跳板：ssh -T host 'bash --noprofile --norc'；
 *   2. tssh 兼容模式：tssh 负责菜单/OTP/加密口令，本模块只等登录完成后的 shell 提示符。
 * 命令统一用随机起止标记包住，返回退出码与远端 PWD；超时或 shell 退出后丢弃会话，
 * 下一条命令自动重建（与 Python core/shell_session.py 对齐）。
 */

const MAX_BUFFER_CHARS = 400_000
const MIN_TIMEOUT_MS = 1000
const LOGIN_TIMEOUT_MS = 90_000
const NATIVE_PROMPT = /(?:^|\n)[^\n]*[$#]\s*$/m

export class RemoteShellGone extends Error {}

export interface ShellSpawnSpec {
  file: string
  args: string[]
  env?: NodeJS.ProcessEnv
}

export interface ShellLogin {
  /** native_tssh：tssh 读本机配置，等原生提示符；tssh：自建配置靠 Expect 登录。 */
  mode: 'native_tssh' | 'tssh'
}

interface Waiter {
  start: string
  end: string
  started: boolean
  collected: string
  resolve: (value: { output: string; code: number }) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout> | undefined
  poll: ReturnType<typeof setInterval> | undefined
  timedOut: boolean
}

class RemoteShellSession {
  readonly #child: ChildProcessWithoutNullStreams
  readonly #decoder = new TextDecoder('utf-8')
  readonly #login: ShellLogin | null
  readonly #ready: Promise<void>
  #buffer = ''
  #waiter: Waiter | null = null
  #queue: Promise<unknown> = Promise.resolve()
  #alive = true
  #loggedIn = false
  #wake: (() => void) | null = null

  constructor(
    spec: ShellSpawnSpec,
    login: ShellLogin | null,
    private readonly cleanup?: () => void,
  ) {
    this.#login = login
    this.#child = spawn(spec.file, spec.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(spec.env ? { env: spec.env } : {}),
    })
    this.#child.stdout.on('data', (chunk: Buffer) => this.#onData(chunk))
    this.#child.stderr.on('data', (chunk: Buffer) => this.#onData(chunk))
    this.#child.once('error', (error) => this.#fail(new RemoteShellGone(error.message)))
    this.#child.once('exit', () => this.#fail(new RemoteShellGone('远端 shell 会话已结束')))
    this.#ready = login ? this.#handshake(login.mode) : Promise.resolve()
    if (!login) this.#loggedIn = true
    this.#ready.catch(() => {
      this.close()
    })
  }

  get alive(): boolean {
    return this.#alive
  }

  #onData(chunk: Buffer): void {
    this.#buffer = (this.#buffer + this.#decoder.decode(chunk, { stream: true })).slice(
      -MAX_BUFFER_CHARS * 2,
    )
    if (this.#wake) {
      const wake = this.#wake
      this.#wake = null
      wake()
    }
    if (this.#loggedIn) this.#consume()
  }

  /** 等待缓冲区满足条件；返回是否命中。 */
  #waitBuffer(check: (text: string) => boolean, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const deadline = Date.now() + timeoutMs
      const tick = () => {
        if (check(this.#buffer)) return resolve(true)
        if (!this.#alive || Date.now() >= deadline) return resolve(false)
        const timer = setTimeout(tick, 120)
        this.#wake = () => {
          clearTimeout(timer)
          tick()
        }
      }
      tick()
    })
  }

  async #handshake(mode: 'native_tssh' | 'tssh'): Promise<void> {
    if (mode === 'native_tssh') {
      const prompt = await this.#waitBuffer((text) => NATIVE_PROMPT.test(text), LOGIN_TIMEOUT_MS)
      if (!prompt) throw new RemoteShellGone('未能进入远端 Shell')
    } else {
      // 自建 tssh 配置的菜单/OTP 由 Expect 处理；等输出安静后主动探测 shell。
      let ready = false
      for (let attempt = 0; attempt < 3 && !ready; attempt += 1) {
        const quiet = await this.#waitBuffer((text) => text.length > 0, 1000)
        await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 1200 : 800))
        const tag = randomBytes(6).toString('hex')
        this.#child.stdin.write(
          `${attempt ? '\n' : ''}stty -echo 2>/dev/null; printf '__OPS_READY_${tag}__\\n'\n`,
        )
        ready = await this.#waitBuffer((text) => text.includes(`__OPS_READY_${tag}__`), 8000)
        if (ready) break
        if (!quiet && !this.#alive) break
      }
      if (!ready) throw new RemoteShellGone('tssh 兼容通道未能进入远端 Shell')
    }
    this.#buffer = ''
    this.#loggedIn = true
  }

  #consume(): void {
    const waiter = this.#waiter
    if (!waiter) return
    if (!waiter.started) {
      const index = this.#buffer.indexOf(`${waiter.start}\n`)
      if (index < 0) {
        this.#buffer = this.#buffer.slice(-(waiter.start.length + 2))
        return
      }
      this.#buffer = this.#buffer.slice(index + waiter.start.length + 1)
      waiter.started = true
    }
    const marker = this.#buffer.indexOf(`\n${waiter.end}`)
    if (marker < 0) {
      const keep = waiter.end.length + 8
      if (this.#buffer.length > keep) {
        waiter.collected += this.#buffer.slice(0, -keep)
        this.#buffer = this.#buffer.slice(-keep)
      }
      return
    }
    const body = waiter.collected + this.#buffer.slice(0, marker + 1)
    const tail = this.#buffer.slice(marker + 1 + waiter.end.length)
    const lineEnd = tail.indexOf('\n')
    const meta = lineEnd >= 0 ? tail.slice(0, lineEnd) : tail
    this.#buffer = lineEnd >= 0 ? tail.slice(lineEnd + 1) : ''
    const [rawCode] = meta.split('|')
    const code = Number.parseInt(rawCode ?? '', 10)
    this.#finish(waiter, { output: body, code: Number.isFinite(code) ? code : -1 })
  }

  #finish(waiter: Waiter, value: { output: string; code: number }): void {
    if (this.#waiter !== waiter) return
    this.#waiter = null
    if (waiter.timer) clearTimeout(waiter.timer)
    if (waiter.poll) clearInterval(waiter.poll)
    waiter.resolve(value)
  }

  #fail(error: Error): void {
    if (!this.#alive && !this.#waiter) return
    this.#alive = false
    if (this.#wake) {
      const wake = this.#wake
      this.#wake = null
      wake()
    }
    const waiter = this.#waiter
    if (!waiter) return
    this.#waiter = null
    if (waiter.timer) clearTimeout(waiter.timer)
    if (waiter.poll) clearInterval(waiter.poll)
    waiter.reject(error)
  }

  run(
    command: string,
    options: { timeoutMs: number; cwd?: string | null; isCancelled?: () => boolean },
  ): Promise<{ output: string; code: number; timedOut: boolean }> {
    const task = this.#queue.then(async () => {
      await this.#ready
      return this.#runOnce(command, options)
    })
    this.#queue = task.catch(() => undefined)
    return task
  }

  #runOnce(
    command: string,
    options: { timeoutMs: number; cwd?: string | null; isCancelled?: () => boolean },
  ): Promise<{ output: string; code: number; timedOut: boolean }> {
    if (!this.#alive) return Promise.reject(new RemoteShellGone('远端 shell 会话已结束'))
    const nonce = randomBytes(8).toString('hex')
    const start = `__OPS_${nonce}_START__`
    const end = `__OPS_${nonce}_END__`
    const script = [
      `printf '\\n${start}\\n'`,
      options.cwd ? `cd '${options.cwd.replaceAll("'", "'\\''")}' 2>/dev/null || cd .` : '',
      '{',
      command,
      '} </dev/null 2>&1',
      '__ops_rc=$?',
      `printf '\\n${end}%s|%s\\n' "$__ops_rc" "$PWD"`,
    ]
      .filter(Boolean)
      .join('\n')
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        start,
        end,
        started: false,
        collected: '',
        timer: undefined,
        poll: undefined,
        timedOut: false,
        resolve: (value) => resolve({ ...value, timedOut: waiter.timedOut }),
        reject,
      }
      this.#waiter = waiter
      waiter.timer = setTimeout(
        () => {
          waiter.timedOut = true
          this.#waiter = null
          let done = false
          const finish = () => {
            if (done) return
            done = true
            resolve({ output: waiter.collected + this.#buffer, code: -1, timedOut: true })
          }
          this.close()
          // 等子进程 stdio 真正关闭后再取残余输出；'close' 保证 data 已排空。
          this.#child.once('close', () => setTimeout(finish, 30))
          setTimeout(finish, 600)
        },
        Math.max(MIN_TIMEOUT_MS, options.timeoutMs),
      )
      if (options.isCancelled) {
        waiter.poll = setInterval(() => {
          if (!options.isCancelled?.()) return
          this.close()
          this.#waiter = null
          if (waiter.timer) clearTimeout(waiter.timer)
          reject(new Error('运行已取消，命令已终止'))
        }, 250)
      }
      try {
        this.#child.stdin.write(`${script}\n`)
      } catch (error) {
        this.#waiter = null
        reject(new RemoteShellGone(error instanceof Error ? error.message : String(error)))
      }
    })
  }

  close(): void {
    if (!this.#alive) {
      this.cleanup?.()
      return
    }
    this.#alive = false
    try {
      // 尽量先发 Ctrl-C + exit 促成远端 bash 终止前台子进程，避免直接强杀本机 ssh 后留远端孤儿进程。
      this.#child.stdin.write('\x03\nexit\n')
      this.#child.stdin.end()
    } catch {
      // stdin 已关闭
    }
    try {
      this.#child.kill('SIGTERM')
    } catch {
      // 进程已退出
    }
    const timer = setTimeout(() => {
      try {
        if (this.#child.exitCode === null && this.#child.signalCode === null) {
          this.#child.kill('SIGKILL')
        }
      } catch {
        // 进程已退出
      }
    }, 150)
    timer.unref?.()
    this.cleanup?.()
  }
}

interface SessionEntry {
  session: RemoteShellSession
  cleanup?: () => void
}

const sessions = new Map<string, SessionEntry>()

function sessionKey(runId: string, host: string): string {
  return `${runId}\n${host}`
}

function takeSession(runId: string, host: string, create: () => SessionEntry): RemoteShellSession {
  const key = sessionKey(runId, host)
  let entry = sessions.get(key)
  if (!entry || !entry.session.alive) {
    entry = create()
    sessions.set(key, entry)
  }
  return entry.session
}

export async function runInRemoteShell(options: {
  runId: string | null
  host: string
  target?: SshTarget
  spawn?: ShellSpawnSpec
  login?: ShellLogin
  cleanup?: () => void
  command: string
  timeoutMs: number
  cwd?: string | null
  isCancelled?: () => boolean
}): Promise<{ output: string; code: number; timedOut: boolean; persistent: boolean }> {
  if (!options.runId) {
    throw new RemoteShellGone('没有运行上下文')
  }
  const spawnSpec: ShellSpawnSpec =
    options.spawn ??
    (() => {
      if (!options.target) throw new RemoteShellGone('缺少 SSH 目标')
      const ssh = buildSshCommand(options.target, '/bin/bash --noprofile --norc')
      return { file: ssh.file, args: ssh.args }
    })()
  const key = sessionKey(options.runId, options.host)
  const session = takeSession(options.runId, options.host, () => ({
    session: new RemoteShellSession(spawnSpec, options.login ?? null, options.cleanup),
    cleanup: options.cleanup,
  }))
  try {
    const result = await session.run(options.command, {
      timeoutMs: options.timeoutMs,
      cwd: options.cwd ?? null,
      isCancelled: options.isCancelled,
    })
    if (result.timedOut || !session.alive) {
      sessions.delete(key)
      session.close()
    }
    return { ...result, persistent: true }
  } catch (error) {
    sessions.delete(key)
    session.close()
    throw error
  }
}

export function closeRemoteSessions(runId: string): void {
  for (const [key, entry] of sessions) {
    if (!key.startsWith(`${runId}\n`)) continue
    entry.session.close()
    sessions.delete(key)
  }
}

/** 进程退出时关闭全部常驻 SSH/tssh 子进程，避免遗留孤儿进程。 */
export function closeAllRemoteSessions(): void {
  for (const [key, entry] of sessions) {
    try {
      entry.session.close()
    } catch {
      // 子进程已退出时忽略。
    }
    sessions.delete(key)
  }
}

export function truncateOutput(text: string, maxChars: number): string {
  const limit = Math.max(64, Math.trunc(maxChars) || 0)
  if (text.length <= limit) return text
  const marker = '\n...[输出已截断]'
  return `${text.slice(0, Math.max(0, limit - marker.length))}${marker}`
}
