import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import type { OpsDatabase, ServerTargetRow } from '@ops-agent/core-db'
import { getServerTarget } from '@ops-agent/core-db'
import { RpcError } from '@ops-agent/rpc'

import { findTssh } from './connect-session'

/**
 * 交互录制：在本机终端里跑一次 tssh 菜单登录，按提示切分「输入 → 发送」步骤，
 * 产出 InteractionProfile 草稿。与 Python interaction_recorder.py 对齐：
 * PTY 转发、ANSI 清洗、提示词提取、密码/OTP 打码、180 秒未更新判定 stale。
 */

const MAX_SECONDS = 600
const SCREEN_LIMIT = 60_000

const ANSI_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g
const ANSI_SIMPLE = /\x1b[()][A-Z0-9]/g
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g
const SECRET_PROMPT =
  /(?:(?:password|passwd|passcode|otp|verification code|one-time code)[^\n:：]{0,30}[:：]\s*$|(?:密码|动态口令|验证码|令牌)[^\n:：]{0,12}[:：]\s*$)/i
const PROMPT_KEYWORDS = [
  '确认使用已保存的密码连接',
  '选择要访问的设备',
  '选择要访问',
  '请选择',
  '请选择操作',
  'SSH22',
  '用户:',
  '用户：',
  'MFA',
  'OTP',
]

export interface RecordingDeps {
  dataDir?: string
}

interface RecordingStep {
  prompt: string
  send: string
  secret: boolean
  at: number
}

export interface RecordingPayload {
  recording_id: string
  target_id: string | null
  target_alias: string
  created_at: string
  updated_at: string
  status: 'recording' | 'completed' | 'failed'
  completed: boolean
  login_detected: boolean
  steps: RecordingStep[]
  draft_steps: string
  error: string | null
  warning: string | null
  stale?: boolean
}

function dataDir(deps: RecordingDeps): string {
  return deps.dataDir ?? process.env.OPS_AGENT_DATA_DIR?.trim() ?? join(homedir(), '.ops-agent')
}

export function recordingsDir(deps: RecordingDeps = {}): string {
  const directory = join(dataDir(deps), 'interaction-recordings')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  return directory
}

export function recordingPath(recordingId: string, deps: RecordingDeps = {}): string {
  const safe = recordingId.replace(/[^A-Za-z0-9._-]/g, '')
  if (!safe) throw new RpcError('invalid_argument', '录制 ID 不合法')
  return join(recordingsDir(deps), `${safe}.json`)
}

export function cleanText(text: string): string {
  return text
    .replace(ANSI_OSC, '')
    .replace(ANSI_CSI, '')
    .replace(ANSI_SIMPLE, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(CONTROL, '')
}

export function meaningfulLines(text: string): string[] {
  const lines: string[] = []
  for (const line of cleanText(text).split('\n')) {
    const stripped = line.trim()
    if (!stripped) continue
    if (/^[+\-| \t]+$/.test(stripped)) continue
    lines.push(stripped)
  }
  return lines
}

export function menuRow(text: string, value: string): string {
  if (!/^\d{1,3}$/.test(value)) return ''
  const pattern = new RegExp(`(?<![\\d.])${value}[.)]\\s*([^\\r\\n|+<]{1,80})`, 'g')
  const matches = [...text.matchAll(pattern)].map((match) => match[1] ?? '')
  if (matches.length === 0) return ''
  const label = (matches.at(-1) ?? '').split(/\s+/).join(' ').trim()
  return label ? `${value}. ${label}`.slice(0, 120) : ''
}

function lastKeyword(text: string): string {
  let best = -1
  let keyword = ''
  for (const item of PROMPT_KEYWORDS) {
    const index = text.lastIndexOf(item)
    if (index > best) {
      best = index
      keyword = item
    }
  }
  return keyword
}

export function extractPrompt(text: string, send: string): string {
  const value = send.trim()
  if (value && value !== '{enter}') {
    const row = menuRow(text, value)
    if (row) return row
    const inline = new RegExp(`\\d+[.)]\\s*${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i')
    const matched = text.match(inline)
    if (matched?.[0]) return matched[0].split(/\s+/).join(' ').slice(0, 120)
    const keyword = lastKeyword(text)
    if (keyword) return keyword
    const prompt = text.match(
      /(?:用户|用户名|账号|账户|设备|地址|IP)[^\r\n|+<]{0,24}[:：][^\r\n|+<]{0,12}/,
    )
    if (prompt?.[0]) return prompt[0].split(/\s+/).join(' ').slice(0, 120)
    const lines = meaningfulLines(text).slice(-20)
    return lines.length ? (lines.at(-1) ?? '').slice(0, 120) : 'shell'
  }
  const keyword = lastKeyword(text)
  if (keyword) return keyword
  const lines = meaningfulLines(text).slice(-20)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? ''
    if (line.length <= 160 && /[:：]$/.test(line)) return line.slice(0, 120)
  }
  return lines.length ? (lines.at(-1) ?? '').slice(0, 120) : 'shell'
}

export function isSecretPrompt(text: string): 'password' | 'otp' | null {
  const lines = meaningfulLines(text).slice(-6)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? ''
    if (line.includes('确认使用已保存的密码')) continue
    if (SECRET_PROMPT.test(line)) {
      return /otp|验证码|令牌|动态口令/i.test(line) ? 'otp' : 'password'
    }
  }
  return null
}

export function normalizeInput(data: Buffer): string | null {
  if (
    data.equals(Buffer.from('\r')) ||
    data.equals(Buffer.from('\n')) ||
    data.equals(Buffer.from('\r\n'))
  ) {
    return '{enter}'
  }
  if (data[0] === 0x1b) return null
  const text = data.toString('utf8').replace(/\r/g, '').replace(/\n/g, '')
  if (!text || text.length > 200) return null
  if ([...text].some((char) => char.charCodeAt(0) < 32)) return null
  return text
}

export function shellSeen(text: string): boolean {
  for (const line of meaningfulLines(text).slice(-6)) {
    if (!/[$#]$/.test(line)) continue
    if (line.includes('@') || line.includes('~') || line === '$' || line === '#') return true
    if (/\b[\w.-]+@[\w.-]+\b/.test(line)) return true
  }
  return false
}

export function draftSteps(steps: RecordingStep[]): string {
  const lines: string[] = []
  for (const step of steps) {
    const prompt = step.prompt.trim()
    const send = step.send.trim()
    if (prompt && send) lines.push(`${prompt} => ${send}`)
  }
  return lines.join('\n')
}

function basePayload(
  recordingId: string,
  targetId: string | null,
  targetAlias: string,
): RecordingPayload {
  const now = new Date().toISOString()
  return {
    recording_id: recordingId,
    target_id: targetId,
    target_alias: targetAlias,
    created_at: now,
    updated_at: now,
    status: 'recording',
    completed: false,
    login_detected: false,
    steps: [],
    draft_steps: '',
    error: null,
    warning: null,
  }
}

function writePayload(path: string, payload: RecordingPayload): void {
  payload.updated_at = new Date().toISOString()
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 })
  renameSync(temp, path)
  try {
    chmodSync(path, 0o600)
  } catch {
    // 权限收紧失败不影响内容
  }
  try {
    unlinkSync(temp)
  } catch {
    // rename 后临时文件已不存在
  }
}

export function createRecording(
  targetId: string | null,
  targetAlias: string,
  deps: RecordingDeps = {},
): RecordingPayload {
  const recordingId = randomBytes(8).toString('hex')
  const payload = basePayload(recordingId, targetId, targetAlias)
  writePayload(recordingPath(recordingId, deps), payload)
  return payload
}

export function failRecording(recordingId: string, error: string, deps: RecordingDeps = {}): void {
  let payload: RecordingPayload
  try {
    payload = readRecording(recordingId, deps)
  } catch {
    payload = basePayload(recordingId, null, '')
  }
  payload.status = 'failed'
  payload.completed = true
  payload.error = error.slice(0, 800)
  writePayload(recordingPath(recordingId, deps), payload)
}

export function readRecording(recordingId: string, deps: RecordingDeps = {}): RecordingPayload {
  const path = recordingPath(recordingId, deps)
  if (!existsSync(path)) throw new RpcError('not_found', '录制不存在或尚未开始')
  let payload: RecordingPayload
  try {
    payload = JSON.parse(readFileSync(path, 'utf8')) as RecordingPayload
  } catch {
    throw new RpcError('invalid_argument', '录制文件无法读取')
  }
  if (payload.status === 'recording') {
    const age = Date.now() - Date.parse(String(payload.updated_at ?? ''))
    payload.stale = !Number.isFinite(age) || age > 180_000
  }
  return payload
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function recordCommand(
  targetId: string,
  recordingId: string,
): { file: string; args: string[]; env: Record<string, string> } {
  const env: Record<string, string> = {}
  // 打包后 recorder 由 Electron 可执行文件以 Node 模式运行，不需要额外安装 Node。
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  const configured = process.env.OPS_AGENT_RECORD_ENTRY?.trim()
  const here = dirname(new URL(import.meta.url).pathname)
  const dev = import.meta.url.includes('/packages/')
  const source = join(here, '../../..', 'server', 'src', 'record.ts')
  const bundled = join(here, 'record.mjs')
  const tsx = join(here, '..', '..', '..', '..', 'node_modules', '.bin', 'tsx')
  const tail = ['--target-id', targetId, '--recording-id', recordingId]
  if (dev || (import.meta.url.includes('/dist/') && !existsSync(bundled))) {
    return { file: tsx, args: [source, ...tail], env }
  }
  return { file: process.execPath, args: [configured || bundled, ...tail], env }
}

export interface RecordingSpec {
  recording_id: string
  target_alias: string
  command: string
  script: string
  script_path: string
  launched: boolean
}

export function buildRecordingSpec(
  target: Pick<ServerTargetRow, 'id' | 'alias'>,
  recordingId: string,
  deps: RecordingDeps = {},
): RecordingSpec {
  const command = recordCommand(target.id, recordingId)
  const lines = ['#!/bin/zsh', 'set -e']
  for (const key of [
    'OPS_AGENT_ENV_FILE',
    'OPS_AGENT_DATA_DIR',
    'OPS_AGENT_STORAGE',
    'OPS_AGENT_DB',
    'OPS_AGENT_SCHEMA',
    'OPS_AGENT_TSSH',
  ]) {
    const value = process.env[key]?.trim()
    if (value) lines.push(`export ${key}=${shellQuote(value)}`)
  }
  const envPrefix = Object.entries(command.env)
    .map(([key, value]) => `${key}=${shellQuote(value)}`)
    .join(' ')
  lines.push(
    `exec ${envPrefix ? `${envPrefix} ` : ''}${[command.file, ...command.args]
      .map((part) => shellQuote(part))
      .join(' ')}`,
  )
  const script = `${lines.join('\n')}\n`
  const scriptPath = join(recordingsDir(deps), `record-${recordingId}.command`)
  writeFileSync(scriptPath, script, { mode: 0o700 })
  chmodSync(scriptPath, 0o700)
  return {
    recording_id: recordingId,
    target_alias: target.alias,
    command: `bash ${shellQuote(scriptPath)}`,
    script,
    script_path: scriptPath,
    launched: false,
  }
}

export function launchRecordingTerminal(scriptPath: string): boolean {
  if (process.platform !== 'darwin') {
    throw new RpcError('unavailable', '自动打开终端目前仅支持 macOS；可手动执行返回的录制脚本')
  }
  spawn('open', ['-a', 'Terminal', scriptPath], { detached: true, stdio: 'ignore' }).unref()
  return true
}

export function startInteractionRecording(
  db: OpsDatabase,
  input: { targetId: string; launch?: boolean },
  deps: RecordingDeps = {},
): Omit<RecordingSpec, 'script_path'> {
  const target = getServerTarget(db, input.targetId)
  if (!target) throw new RpcError('not_found', '服务器不存在')
  if ((target.compatMode || 'native') !== 'native_tssh') {
    throw new RpcError(
      'invalid_argument',
      '当前只支持录制使用本机 tssh 配置的服务器（原生 tssh 模式）',
    )
  }
  const recording = createRecording(target.id, target.alias, deps)
  try {
    const spec = buildRecordingSpec(target, recording.recording_id, deps)
    const launched = input.launch !== false ? launchRecordingTerminal(spec.script_path) : false
    const { script_path: _scriptPath, ...view } = spec
    return { ...view, launched }
  } catch (error) {
    failRecording(
      recording.recording_id,
      error instanceof Error ? error.message : String(error),
      deps,
    )
    throw error
  }
}

function ptyCommand(tssh: string, alias: string): { file: string; args: string[] } {
  const inner = [tssh, '--tcp', '-o', 'ConnectTimeout=15', alias]
  if (process.platform === 'darwin') {
    return { file: 'script', args: ['-q', '/dev/null', ...inner] }
  }
  return { file: 'script', args: ['-q', '-c', inner.map(shellQuote).join(' '), '/dev/null'] }
}

export async function recordInteraction(
  db: OpsDatabase,
  input: { targetId: string; recordingId: string; maxSeconds?: number },
  deps: RecordingDeps = {},
): Promise<RecordingPayload> {
  const target = getServerTarget(db, input.targetId)
  if (!target) throw new RpcError('not_found', '服务器不存在')
  if ((target.compatMode || 'native') !== 'native_tssh') {
    throw new RpcError('invalid_argument', '当前只支持录制使用本机 tssh 配置的服务器')
  }
  if (!process.stdin.isTTY) throw new RpcError('invalid_argument', '录制需要在交互式终端中运行')
  const tssh = findTssh({})
  if (!tssh) throw new RpcError('unavailable', '未找到 tssh')

  const alias = target.configAlias || target.alias
  const path = recordingPath(input.recordingId, deps)
  const payload = basePayload(input.recordingId, target.id, target.alias)
  writePayload(path, payload)

  const { file, args } = ptyCommand(tssh, alias)
  const child = spawn(file, args, {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, TERM: process.env.TERM || 'xterm-256color' },
  })
  const startedAt = Date.now()
  const maxSeconds = Math.max(30, input.maxSeconds ?? MAX_SECONDS)
  let screen = ''
  let mark = 0
  let loginDone = false
  let warning: string | null = null
  let error: string | null = null
  const steps: RecordingStep[] = []

  const snapshot = (status: RecordingPayload['status'] = 'recording') => {
    payload.status = status
    payload.completed = status !== 'recording'
    payload.login_detected = loginDone
    payload.steps = steps
    payload.draft_steps = draftSteps(steps)
    payload.error = error
    payload.warning = warning
    try {
      writePayload(path, payload)
    } catch {
      // 磁盘写入失败时保留内存状态，退出时再报
    }
  }

  const stdin = process.stdin
  const previousRaw = stdin.isRaw
  if (stdin.isTTY) stdin.setRawMode(true)
  stdin.resume()

  const onData = (chunk: Buffer) => {
    if (!loginDone) {
      const send = normalizeInput(chunk)
      if (send) {
        const window = cleanText(screen.slice(Math.max(0, mark - 400)))
        const recent = meaningfulLines(window).length < 2 ? screen.slice(-16_000) : window
        const secret = isSecretPrompt(recent)
        steps.push({
          prompt: extractPrompt(recent, send),
          send: secret === 'password' ? '{password}' : secret === 'otp' ? '{otp}' : send,
          secret: Boolean(secret),
          at: Number(((Date.now() - startedAt) / 1000).toFixed(3)),
        })
        mark = screen.length
        snapshot()
      }
    }
    child.stdin?.write(chunk)
  }
  stdin.on('data', onData)

  const onChildData = (chunk: Buffer) => {
    process.stdout.write(chunk)
    screen = (screen + chunk.toString('utf8')).slice(-SCREEN_LIMIT)
    if (!loginDone && shellSeen(screen)) {
      loginDone = true
      snapshot()
    }
  }
  child.stdout?.on('data', onChildData)

  const stop = () => {
    if (child.exitCode === null && !child.killed) child.kill('SIGTERM')
  }

  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      warning = `录制达到 ${Math.floor(maxSeconds / 60)} 分钟上限，已自动停止`
      stop()
    }, maxSeconds * 1000)
    const finish = () => {
      clearTimeout(timer)
      resolve()
    }
    child.once('exit', finish)
    child.once('error', (reason: Error) => {
      error = reason.message
      finish()
    })
    process.once('SIGINT', () => {
      warning = '录制终端已关闭，已保存当前草稿'
      stop()
    })
  })

  stdin.off('data', onData)
  if (stdin.isTTY && previousRaw !== undefined) stdin.setRawMode(Boolean(previousRaw))
  stdin.pause()
  child.stdout?.removeAllListeners('data')
  if (child.exitCode === null) stop()
  if (!loginDone && !warning && !error) warning = '未检测到远端 Shell，草稿可能只包含登录菜单'
  snapshot(error ? 'failed' : 'completed')
  return payload
}
