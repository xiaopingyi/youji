/** 被控端主循环：注册/心跳/领取/执行/上报。 */

import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  write,
} from 'node:fs'
import { homedir, hostname as osHostname } from 'node:os'
import { dirname, join } from 'node:path'

import {
  commandDenied,
  compile,
  OutputStreamer,
  PersistentShell,
  runCommand,
  sessionFailure,
  sleep,
  type Result,
} from './shell'

const DEFAULT_STATE_DIR = join(homedir(), '.ops-agent', 'agent')
export const DEFAULT_HEARTBEAT_SECONDS = 60
export const DEFAULT_CLAIM_WAIT_SECONDS = 25
export const DEFAULT_DENY_PATTERNS = [
  '\\brm\\s+[^\\n]*\\s/(?:\\s|$|\\*)',
  '\\bmkfs(\\.\\w+)?\\b',
  '\\b(shutdown|reboot|halt|poweroff)\\b',
  ':\\s*\\(\\s*\\)\\s*\\{.*\\};?\\s*:',
]
const SESSION_IDLE_MS = 30 * 60 * 1000

export class AgentClientError extends Error {}
export class AgentAuthExpired extends AgentClientError {}
class UploadCancelled extends AgentClientError {}

export interface Job {
  id: string
  kind: string
  command?: string | null
  session_key?: string | null
  timeout_seconds?: number
  max_output_chars?: number
  status?: string
  payload?: Record<string, unknown> | null
}

export interface AgentClientOptions {
  server: string
  token: string
  endpointId?: string | null
  stateDir?: string
  allow?: string[]
  deny?: string[]
  enrollmentToken?: string | null
  hostname?: string
  agentVersion?: string
}

export function statePath(stateDir: string): string {
  return join(stateDir.replace(/^~/, homedir()), 'session.json')
}

export class AgentClient {
  readonly #server: string
  #token: string
  endpointId: string | null
  readonly #statePath: string
  readonly #allow: RegExp[]
  readonly #deny: RegExp[]
  #enrollmentToken: string | null
  readonly #hostname: string
  readonly #agentVersion: string
  readonly #sessions = new Map<string, PersistentShell>()

  constructor(options: AgentClientOptions) {
    this.#server = options.server.replace(/\/+$/, '')
    this.#token = options.token
    this.endpointId = options.endpointId ?? null
    this.#statePath = statePath(options.stateDir ?? DEFAULT_STATE_DIR)
    this.#allow = compile(options.allow ?? [])
    this.#deny = compile(options.deny ?? DEFAULT_DENY_PATTERNS)
    this.#enrollmentToken = options.enrollmentToken ?? null
    this.#hostname = options.hostname ?? osHostname()
    this.#agentVersion = options.agentVersion ?? '0.1.0'
  }

  static fromState(stateDir: string, overrides: Partial<AgentClientOptions> = {}): AgentClient {
    const state = JSON.parse(readFileSync(statePath(stateDir), 'utf8')) as Record<string, unknown>
    return new AgentClient({
      server: String(state.server ?? overrides.server ?? ''),
      token: String(state.session_token ?? ''),
      endpointId: (state.endpoint_id as string | null) ?? null,
      stateDir,
      ...overrides,
    })
  }

  #saveState(): void {
    const path = this.#statePath
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(
      path,
      `${JSON.stringify({ server: this.#server, session_token: this.#token, endpoint_id: this.endpointId, saved_at: Math.floor(Date.now() / 1000) }, null, 2)}\n`,
      { mode: 0o600 },
    )
    try {
      chmodSync(path, 0o600)
    } catch {
      // 权限收紧失败不影响启动
    }
  }

  #capabilities(): Record<string, unknown> {
    return {
      platform: process.platform,
      node: process.version,
      shell_session: true,
      shell: '/bin/bash',
      file_upload: true,
    }
  }

  async request(
    method: string,
    path: string,
    body?: unknown,
    options: { token?: string | null; timeoutMs?: number } = {},
  ): Promise<Record<string, unknown>> {
    const token = options.token === undefined ? this.#token : options.token
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000)
    try {
      const response = await fetch(`${this.#server}${path}`, {
        method,
        headers: {
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      })
      const text = await response.text()
      if (response.status === 401 || response.status === 403) {
        throw new AgentAuthExpired(`HTTP ${response.status}：${text.slice(0, 300)}`)
      }
      if (!response.ok) throw new AgentClientError(`HTTP ${response.status}：${text.slice(0, 300)}`)
      return text ? (JSON.parse(text) as Record<string, unknown>) : {}
    } finally {
      clearTimeout(timer)
    }
  }

  async enroll(enrollmentToken: string): Promise<void> {
    const payload = await this.request(
      'POST',
      '/api/agent/enroll',
      {
        token: enrollmentToken,
        hostname: this.#hostname,
        agent_version: this.#agentVersion,
        capabilities: this.#capabilities(),
      },
      { token: null },
    )
    const sessionToken = String(payload.session_token ?? '')
    if (!sessionToken) throw new AgentClientError('注册响应缺少 session_token')
    this.#token = sessionToken
    this.endpointId =
      ((payload.endpoint as Record<string, unknown> | undefined)?.id as string | undefined) ?? null
    this.#enrollmentToken = null
    this.#saveState()
  }

  async refresh(): Promise<void> {
    const payload = await this.request('POST', '/api/agent/refresh', {})
    const token = String(payload.session_token ?? '')
    if (!token) throw new AgentClientError('刷新响应缺少 session_token')
    this.#token = token
    this.#saveState()
  }

  #tokenExpiring(payload: Record<string, unknown>): boolean {
    const endpoint = payload.endpoint as Record<string, unknown> | undefined
    const raw = endpoint?.token_expires_at
    if (!raw) return false
    const expires = Date.parse(
      String(raw).replace(' ', 'T') + (String(raw).includes('T') ? '' : 'Z'),
    )
    if (!Number.isFinite(expires)) return false
    return expires - Date.now() < 3_600_000
  }

  async heartbeat(): Promise<void> {
    const payload = await this.request('POST', '/api/agent/heartbeat', {
      hostname: this.#hostname,
      agent_version: this.#agentVersion,
      capabilities: this.#capabilities(),
    })
    if (this.#tokenExpiring(payload)) await this.refresh()
  }

  async claim(waitSeconds: number): Promise<Job | null> {
    const payload = await this.request(
      'POST',
      '/api/agent/jobs/claim',
      { wait_seconds: Math.max(0, Math.min(waitSeconds, 25)) },
      { timeoutMs: Math.max(30_000, waitSeconds * 1000 + 10_000) },
    )
    return (payload.job as Job | null | undefined) ?? null
  }

  async jobStatus(jobId: string): Promise<Record<string, unknown>> {
    const payload = await this.request('GET', `/api/agent/jobs/${jobId}`, undefined, {
      timeoutMs: 5000,
    })
    return (payload.job as Record<string, unknown> | undefined) ?? {}
  }

  async report(jobId: string, result: Result): Promise<void> {
    await this.request('POST', `/api/agent/jobs/${jobId}/result`, result)
  }

  async #reportOutput(jobId: string, chunk: string): Promise<void> {
    if (!chunk) return
    try {
      await this.request('POST', `/api/agent/jobs/${jobId}/output`, { chunk }, { timeoutMs: 5000 })
    } catch {
      // 流式输出失败不影响任务结果
    }
  }

  #watchJob(jobId: string): { signal: AbortSignal; stop: () => void } {
    const controller = new AbortController()
    let stopped = false
    const loop = (async () => {
      while (!stopped) {
        try {
          if (String((await this.jobStatus(jobId)).status ?? '') === 'cancelled') {
            controller.abort()
            return
          }
        } catch (error) {
          if (error instanceof AgentAuthExpired) return
        }
        await sleep(500)
      }
    })()
    return {
      signal: controller.signal,
      stop: () => {
        stopped = true
        void loop.catch(() => undefined)
      },
    }
  }

  async #executeUpload(job: Job): Promise<Result> {
    const jobId = job.id
    try {
      const manifest = await this.request('GET', `/api/agent/jobs/${jobId}/upload`, undefined, {
        timeoutMs: 10_000,
      })
      const remotePath = String(manifest.remote_path ?? '')
      const tempPath = String(manifest.temp_path ?? '')
      const total = Number(manifest.total_bytes ?? 0)
      const expected = String(manifest.sha256 ?? '').toLowerCase()
      const resume = Boolean(manifest.resume)
      const mode = Number(manifest.mode ?? 0o644)
      if (
        !remotePath.startsWith('/') ||
        !tempPath.startsWith(`${remotePath}.upload-`) ||
        tempPath === remotePath
      ) {
        return sessionFailure('上传目标路径不合法')
      }
      let offset = 0
      if (resume && existsSync(tempPath)) {
        const size = statSync(tempPath).size
        offset = size >= 0 && size <= total ? size : 0
      }
      const digest = createHash('sha256')
      if (offset > 0) {
        digest.update(readFileSync(tempPath))
        await this.request(
          'POST',
          `/api/agent/jobs/${jobId}/progress`,
          { uploaded: offset },
          { timeoutMs: 5000 },
        ).catch(() => undefined)
      }
      const handle = openSync(tempPath, offset > 0 ? 'a' : 'w', mode)
      const watcher = this.#watchJob(jobId)
      let written = offset
      let lastProgress = offset
      try {
        const response = await fetch(
          `${this.#server}/api/agent/jobs/${jobId}/data?offset=${offset}`,
          {
            headers: { authorization: `Bearer ${this.#token}` },
          },
        )
        if (!response.ok || !response.body)
          throw new AgentClientError(`HTTP ${response.status}：下载上传数据失败`)
        const reader = response.body.getReader()
        for (;;) {
          if (watcher.signal.aborted) throw new UploadCancelled('上传已取消')
          const { done, value } = await reader.read()
          if (done) break
          const chunk = Buffer.from(value)
          await new Promise<void>((resolve, reject) => {
            write(handle, chunk, 0, chunk.length, null, (error) =>
              error ? reject(error) : resolve(),
            )
          })
          written += chunk.length
          digest.update(chunk)
          if (written - lastProgress >= 4 * 1024 * 1024) {
            lastProgress = written
            await this.request(
              'POST',
              `/api/agent/jobs/${jobId}/progress`,
              { uploaded: written },
              { timeoutMs: 5000 },
            ).catch(() => undefined)
          }
        }
      } finally {
        watcher.stop()
        closeSync(handle)
      }
      if (watcher.signal.aborted) throw new UploadCancelled('上传已取消')
      const actual = statSync(tempPath).size
      if (actual !== total) {
        rmSync(tempPath, { force: true })
        throw new AgentClientError(`上传后大小不一致：期望 ${total}，实际 ${actual}`)
      }
      if (expected && digest.digest('hex') !== expected) {
        rmSync(tempPath, { force: true })
        throw new AgentClientError('上传后 sha256 校验失败')
      }
      chmodSync(tempPath, mode & 0o777)
      renameSync(tempPath, remotePath)
      await this.request(
        'POST',
        `/api/agent/jobs/${jobId}/progress`,
        { uploaded: total },
        { timeoutMs: 5000 },
      ).catch(() => undefined)
      return {
        status: 'succeeded',
        exit_code: 0,
        stdout: `uploaded ${total} bytes`,
        stderr: '',
        error: null,
        truncated: false,
      }
    } catch (error) {
      if (error instanceof UploadCancelled)
        return { ...sessionFailure(error.message), status: 'cancelled' }
      return sessionFailure(`文件上传失败：${error instanceof Error ? error.message : error}`)
    }
  }

  async execute(job: Job): Promise<Result> {
    const kind = job.kind || 'command'
    const sessionKey = job.session_key ?? ''
    if (kind === 'session_open') {
      if (!sessionKey) return sessionFailure('缺少 session_key')
      this.#sessions.get(sessionKey)?.close()
      const shell = new PersistentShell()
      if (!shell.alive) return sessionFailure('无法启动持久 shell')
      this.#sessions.set(sessionKey, shell)
      return {
        status: 'succeeded',
        exit_code: 0,
        stdout: 'session opened',
        stderr: '',
        error: null,
        truncated: false,
      }
    }
    if (kind === 'session_exec') {
      const shell = this.#sessions.get(sessionKey)
      if (!shell || !shell.alive) {
        this.#sessions.delete(sessionKey)
        return sessionFailure('会话不存在或已关闭')
      }
      const command = job.command ?? ''
      const denied = commandDenied(command, this.#allow, this.#deny)
      if (denied) return sessionFailure(denied)
      const streamer = new OutputStreamer((chunk) => void this.#reportOutput(job.id, chunk))
      const watcher = this.#watchJob(job.id)
      try {
        const result = await shell.exec(command, {
          timeoutSeconds: Number(job.timeout_seconds ?? 15),
          maxOutputChars: Number(job.max_output_chars ?? 20_000),
          onOutput: (chunk) => streamer.push(chunk),
          signal: watcher.signal,
        })
        if (watcher.signal.aborted) this.#sessions.delete(sessionKey)
        return result
      } finally {
        watcher.stop()
        streamer.flush()
      }
    }
    if (kind === 'session_close') {
      this.#sessions.get(sessionKey)?.close()
      this.#sessions.delete(sessionKey)
      return {
        status: 'succeeded',
        exit_code: 0,
        stdout: 'session closed',
        stderr: '',
        error: null,
        truncated: false,
      }
    }
    if (kind === 'file_upload') return this.#executeUpload(job)
    const command = job.command ?? ''
    const denied = commandDenied(command, this.#allow, this.#deny)
    if (denied) return sessionFailure(denied)
    const watcher = this.#watchJob(job.id)
    try {
      return await runCommand(command, {
        timeoutSeconds: Number(job.timeout_seconds ?? 15),
        maxOutputChars: Number(job.max_output_chars ?? 20_000),
        signal: watcher.signal,
      })
    } finally {
      watcher.stop()
    }
  }

  #reap(): void {
    const now = Date.now()
    for (const [key, shell] of this.#sessions) {
      if (now - shell.lastUsed > SESSION_IDLE_MS || !shell.alive) {
        shell.close()
        this.#sessions.delete(key)
      }
    }
  }

  closeSessions(): void {
    for (const shell of this.#sessions.values()) shell.close()
    this.#sessions.clear()
  }

  async runOnce(waitSeconds: number): Promise<boolean> {
    let job: Job | null = null
    try {
      job = await this.claim(waitSeconds)
    } catch (error) {
      if (!(error instanceof AgentAuthExpired)) throw error
      try {
        await this.refresh()
      } catch (refreshError) {
        if (!(refreshError instanceof AgentAuthExpired) || !this.#enrollmentToken)
          throw refreshError
        await this.enroll(this.#enrollmentToken)
      }
      job = await this.claim(0)
    }
    if (!job) return false
    const result = await this.execute(job)
    await this.report(job.id, result)
    return true
  }

  async runForever(options: { heartbeatSeconds: number; claimWaitSeconds: number }): Promise<void> {
    let lastHeartbeat = 0
    try {
      for (;;) {
        this.#reap()
        const now = Date.now()
        if (now - lastHeartbeat >= Math.max(10, options.heartbeatSeconds) * 1000) {
          try {
            await this.heartbeat()
            lastHeartbeat = now
          } catch (error) {
            if (error instanceof AgentAuthExpired) {
              try {
                await this.refresh()
              } catch (refreshError) {
                if (refreshError instanceof AgentAuthExpired && this.#enrollmentToken) {
                  await this.enroll(this.#enrollmentToken)
                } else {
                  console.error(
                    `心跳刷新凭据失败：${refreshError instanceof Error ? refreshError.message : refreshError}`,
                  )
                }
              }
            } else {
              console.error(`心跳失败：${error instanceof Error ? error.message : error}`)
            }
          }
        }
        try {
          const startedAt = Date.now()
          const worked = await this.runOnce(options.claimWaitSeconds)
          if (!worked && Date.now() - startedAt < 500) {
            await sleep(1000)
          }
        } catch (error) {
          if (error instanceof AgentAuthExpired) throw error
          console.error(`领取/上报任务失败：${error instanceof Error ? error.message : error}`)
          await sleep(5000)
        }
      }
    } finally {
      this.closeSessions()
    }
  }
}
