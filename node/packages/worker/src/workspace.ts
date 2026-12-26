import { spawn } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { realpathSync } from 'node:fs'
import { isIP } from 'node:net'
import { eq } from 'drizzle-orm'
import { readFile, readdir, stat, writeFile, mkdir } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import type { AgentTool } from '@ops-agent/core-agent'
import { getRun, getSession, getWorkspace, type OpsDatabase } from '@ops-agent/core-db'
import { childProcessEnv } from '@ops-agent/core-tools'

/** 本机工作区工具：workspace_shell/read/list/write/search。 */

const MAX_READ_BYTES = 1_000_000
const MAX_OUTPUT_BYTES = 200_000
const DEFAULT_TIMEOUT_MS = 120_000

export const WORKSPACE_TOOLS: AgentTool[] = [
  {
    name: 'workspace_shell',
    description: '在当前项目工作区执行本机 Shell 命令（需要审批）',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        timeout_seconds: { type: 'integer', minimum: 1, maximum: 600 },
      },
      required: ['command'],
    },
    read_only: false,
    destructive: true,
    requires_approval: true,
    executor: 'server',
  },
  {
    name: 'workspace_read',
    description: '读取当前项目工作区内的文本文件',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        max_bytes: { type: 'integer', minimum: 1, maximum: 1000000 },
      },
      required: ['path'],
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'workspace_list',
    description: '列出当前项目工作区目录',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: [],
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'workspace_write',
    description: '写入当前项目工作区内的文本文件（需要审批）',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['path', 'content'],
    },
    read_only: false,
    destructive: false,
    requires_approval: true,
    executor: 'server',
  },
  {
    name: 'workspace_search',
    description: '在当前项目工作区内搜索文本',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        path: { type: 'string' },
        max_results: { type: 'integer', minimum: 1, maximum: 200 },
      },
      required: ['query'],
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'web_fetch',
    description:
      '读取网页、README、API 文档等 http(s) URL 的文本内容（只读 GET，自动放行；禁止访问内网/本机地址）。访问网页必须优先使用本工具，不要用 workspace_shell 执行 curl/wget。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        max_bytes: { type: 'integer', minimum: 1, maximum: MAX_READ_BYTES },
        timeout_seconds: { type: 'integer', minimum: 1, maximum: 60 },
      },
      required: ['url'],
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'web_search',
    description:
      '搜索网页信息并返回标题、链接和摘要（只读，自动放行）。需要查资料、找文档或确认最新信息时使用；不要用 workspace_shell 执行 curl/wget 搜索。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        count: { type: 'integer', minimum: 1, maximum: 10 },
      },
      required: ['query'],
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
  {
    name: 'web_images',
    description:
      '搜索图片并返回图片直链、来源页和标题（只读，自动放行）。需要找参考图或素材时使用。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        count: { type: 'integer', minimum: 1, maximum: 10 },
      },
      required: ['query'],
    },
    read_only: true,
    destructive: false,
    requires_approval: false,
    executor: 'server',
  },
]

export const WEB_TOOL_NAMES = new Set(['web_fetch', 'fetch_url', 'web_search', 'web_images'])

export function workspaceRoot(db: OpsDatabase, runId: string | null): string {
  if (!runId) throw new Error('缺少运行上下文，无法定位工作区')
  const run = getRun(db, runId)
  if (!run) throw new Error('运行不存在')
  const session = getSession(db, run.sessionId)
  if (!session?.workspaceId) throw new Error('当前会话未绑定项目工作区')
  const workspace = getWorkspace(db, session.workspaceId)
  const folder = workspace?.folders?.[0]
  if (!folder) throw new Error('项目工作区未配置目录')
  return resolve(folder)
}

function resolveRealPath(target: string): string {
  try {
    return realpathSync(target)
  } catch {
    const parent = dirname(target)
    if (parent === target) return target
    const tail = target.slice(parent.length).replace(/^[/\\]+/, '')
    return resolve(resolveRealPath(parent), tail)
  }
}

function inside(root: string, path: string): string {
  const realRoot = resolveRealPath(resolve(root))
  const target = isAbsolute(path) ? resolve(path) : resolve(realRoot, path)
  const realTarget = resolveRealPath(target)
  const rel = relative(realRoot, realTarget)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`路径不在当前工作区内：${path}`)
  }
  return realTarget
}

function clampOutput(value: string): string {
  return value.length > MAX_OUTPUT_BYTES
    ? `${value.slice(0, MAX_OUTPUT_BYTES)}\n…（已截断）`
    : value
}

export interface WorkspaceShellDiagnostic {
  executed: boolean
  ok: false
  status: 'failed' | 'timeout' | 'cancelled' | 'transport_error'
  error_code: string
  observed_at: string
  source: 'local'
  target: string
  elapsed_ms: number
  complete: boolean
  summary: string
  data: { stdout: string; stderr: string; exit_code: number | null }
}

export class WorkspaceDiagnosticError extends Error {
  readonly isError = true
  readonly content: string

  constructor(readonly diagnostic: WorkspaceShellDiagnostic) {
    const content = JSON.stringify(diagnostic)
    super(content)
    this.name = 'WorkspaceDiagnosticError'
    this.content = content
  }
}

async function runShell(
  root: string,
  command: string,
  timeoutMs: number,
  isCancelled?: () => boolean,
): Promise<string> {
  const start = Date.now()
  return new Promise((resolvePromise, reject) => {
    const isWindows = process.platform === 'win32'
    const shell = isWindows ? process.env.ComSpec || 'cmd.exe' : '/bin/sh'
    const child = spawn(shell, isWindows ? ['/d', '/s', '/c', command] : ['-lc', command], {
      cwd: root,
      env: childProcessEnv({}, { allowSshAgent: true }),
      stdio: ['ignore', 'pipe', 'pipe'],
      // 独立进程组，超时/取消时连同 sh 派生的子进程一起结束。
      detached: !isWindows,
    })
    const killTree = (): void => {
      try {
        if (!isWindows && child.pid) process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }
    let stdout = ''
    let stderr = ''
    let done = false
    let truncated = false
    const diagnosticError = (
      status: WorkspaceShellDiagnostic['status'],
      code: number | null,
      summary: string,
      executed = true,
    ): WorkspaceDiagnosticError => {
      const redact = (value: string) =>
        clampOutput(value)
          .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]+-----|$)/g, '[REDACTED]')
          .replace(/((?:password|token|secret|api[_-]?key)\s*[=:]\s*)[^\s,;]+/gi, '$1[REDACTED]')
      return new WorkspaceDiagnosticError({
        executed,
        ok: false,
        status,
        error_code: status === 'failed' ? 'nonzero_exit' : status,
        observed_at: new Date().toISOString(),
        source: 'local',
        target: root,
        elapsed_ms: Date.now() - start,
        complete: status === 'failed' && !truncated,
        summary,
        data: { stdout: redact(stdout), stderr: redact(stderr), exit_code: code },
      })
    }
    const timer = setTimeout(() => {
      if (done) return
      done = true
      clearInterval(cancelTimer)
      killTree()
      reject(diagnosticError('timeout', null, `命令超时（${timeoutMs}ms）`))
    }, timeoutMs)
    const cancelTimer = setInterval(() => {
      if (done || !isCancelled?.()) return
      done = true
      clearTimeout(timer)
      clearInterval(cancelTimer)
      killTree()
      reject(diagnosticError('cancelled', null, '运行已取消'))
    }, 200)
    child.stdout?.on('data', (chunk) => {
      const value = String(chunk)
      if (stdout.length + value.length > MAX_OUTPUT_BYTES) truncated = true
      if (stdout.length < MAX_OUTPUT_BYTES) stdout += value
    })
    child.stderr?.on('data', (chunk) => {
      const value = String(chunk)
      if (stderr.length + value.length > MAX_OUTPUT_BYTES) truncated = true
      if (stderr.length < MAX_OUTPUT_BYTES) stderr += value
    })
    child.once('error', () => {
      clearTimeout(timer)
      clearInterval(cancelTimer)
      if (done) return
      done = true
      reject(diagnosticError('transport_error', null, '命令进程无法启动', false))
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      clearInterval(cancelTimer)
      if (done) return
      done = true
      const output = clampOutput(`${stdout}${stderr}`)
      if (code === 0) resolvePromise(output)
      else
        reject(diagnosticError(code === null ? 'transport_error' : 'failed', code, `命令失败（${code}）`))
    })
  })
}

async function search(
  root: string,
  start: string,
  query: string,
  maxResults: number,
): Promise<string> {
  const results: string[] = []
  const queue = [start]
  let visited = 0
  while (queue.length > 0 && results.length < maxResults && visited < 2000) {
    const directory = queue.shift() as string
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (results.length >= maxResults || visited >= 2000) break
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'dist') continue
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        queue.push(path)
        continue
      }
      visited += 1
      try {
        const info = await stat(path)
        if (info.size > MAX_READ_BYTES) continue
        const text = await readFile(path, 'utf8')
        text.split(/\r?\n/).forEach((line, index) => {
          if (results.length < maxResults && line.includes(query)) {
            results.push(`${relative(root, path)}:${index + 1}: ${line.trim().slice(0, 200)}`)
          }
        })
      } catch {
        // 二进制或不可读文件跳过。
      }
    }
  }
  return results.length > 0 ? results.join('\n') : '未找到匹配内容'
}

const MAX_REDIRECTS = 5
const FETCH_USER_AGENT = 'YOUJI-fetch-url/1.0'
const TEXTUAL_CONTENT_TYPES = [
  'text/',
  'application/json',
  'application/xml',
  'application/xhtml+xml',
  'application/javascript',
  'application/x-javascript',
  'application/x-yaml',
  'application/yaml',
  'application/toml',
]

function isPrivateAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) {
    const parts = address.split('.').map(Number)
    const a = parts[0] ?? -1
    const b = parts[1] ?? -1
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && (b === 168 || b === 0)) return true
    if (a === 169 && b === 254) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    if (a === 198 && (b === 18 || b === 19 || b === 51)) return true
    if (a === 203 && b === 0) return true
    if (a >= 224) return true
    return false
  }
  if (family === 6) {
    const lower = address.toLowerCase()
    if (lower === '::' || lower === '::1') return true
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true
    if (/^fe[89ab]/.test(lower) || /^fe[cdef]/.test(lower)) return true
    if (lower.startsWith('ff')) return true
    if (lower.startsWith('64:ff9b:') || lower.startsWith('2002:')) return true
    if (lower.startsWith('::ffff:')) return isPrivateAddress(lower.slice('::ffff:'.length))
    // IPv4-compatible IPv6 (e.g. ::127.0.0.1 or ::7f00:1)
    if (lower.startsWith('::') && lower.length > 2) {
      const rest = lower.slice(2)
      if (isIP(rest) === 4) return isPrivateAddress(rest)
      if (/^[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(rest)) return true
    }
    return false
  }
  return true
}

function parsePublicHttpUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`URL 非法：${raw}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('web_fetch 只支持 http/https')
  }
  if (url.username || url.password) {
    throw new Error('web_fetch 不允许携带账号或密码')
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!host || host === 'localhost' || host.endsWith('.localhost')) {
    throw new Error('web_fetch 禁止访问内网/本机地址')
  }
  return url
}

async function assertPublicHost(url: URL): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost')) {
    throw new Error('web_fetch 禁止访问内网/本机地址')
  }
  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true })
  if (addresses.length === 0 || addresses.some((item) => isPrivateAddress(item.address))) {
    throw new Error('web_fetch 禁止访问内网/本机地址')
  }
}

function isTextualContentType(value: string | null): boolean {
  if (!value) return true
  const lowered = value.toLowerCase()
  return TEXTUAL_CONTENT_TYPES.some((prefix) => lowered.startsWith(prefix))
}

async function fetchReadonlyText(
  rawUrl: string,
  maxBytes: number,
  timeoutMs: number,
  isCancelled?: () => boolean,
): Promise<string> {
  const controller = new AbortController()
  let abortedReason: string | null = null
  const abort = (reason: string) => {
    if (controller.signal.aborted) return
    abortedReason = reason
    controller.abort(new Error(reason))
  }
  const timer = setTimeout(() => abort(`抓取超时（${timeoutMs}ms）`), timeoutMs)
  const cancelTimer = setInterval(() => {
    if (isCancelled?.()) abort('运行已取消')
  }, 200)
  try {
    let url = parsePublicHttpUrl(rawUrl)
    let response: Response | null = null
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      await assertPublicHost(url)
      response = await fetch(url, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          accept: 'text/plain, text/html, application/json, */*;q=0.5',
          'user-agent': FETCH_USER_AGENT,
        },
      })
      const location = response.headers.get('location')
      if (response.status >= 300 && response.status < 400 && location) {
        url = parsePublicHttpUrl(new URL(location, url).toString())
        continue
      }
      break
    }
    if (!response) throw new Error('抓取失败')
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`)
    }
    const contentType = response.headers.get('content-type')
    if (!isTextualContentType(contentType)) {
      throw new Error(`不是文本内容（${contentType}）`)
    }
    const reader = response.body?.getReader()
    if (!reader) return ''
    const decoder = new TextDecoder()
    let text = ''
    let truncated = false
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
      if (text.length >= maxBytes) {
        text = text.slice(0, maxBytes)
        truncated = true
        await reader.cancel().catch(() => undefined)
        break
      }
    }
    text += decoder.decode()
    return truncated ? `${text}\n…（已截断）` : text
  } catch (error) {
    if (abortedReason) throw new Error(abortedReason)
    throw error
  } finally {
    clearTimeout(timer)
    clearInterval(cancelTimer)
  }
}

function decodeHtmlEntities(value: string): string {
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
  }
  return value.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, code: string) => {
    const lowered = code.toLowerCase()
    if (lowered.startsWith('#x')) {
      const point = Number.parseInt(lowered.slice(2), 16)
      return Number.isFinite(point) ? String.fromCodePoint(point) : match
    }
    if (lowered.startsWith('#')) {
      const point = Number.parseInt(lowered.slice(1), 10)
      return Number.isFinite(point) ? String.fromCodePoint(point) : match
    }
    return named[lowered] ?? match
  })
}

function plainText(value: string): string {
  return decodeHtmlEntities(value.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

function plainUrl(value: string): string {
  return decodeHtmlEntities(value)
    .replace(/&amp;/g, '&')
    .replace(/\\u002f/gi, '/')
    .replace(/\\\//g, '/')
}

function parseBingResults(html: string, limit: number): Array<Record<string, string>> {
  const items: Array<Record<string, string>> = []
  const blocks = html.split(/<li[^>]+class="[^"]*b_algo[^"]*"/i).slice(1)
  for (const block of blocks) {
    const link = /<h2[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block)
    if (!link) continue
    const url = plainUrl(link[1]!)
    if (!/^https?:\/\//i.test(url)) continue
    const snippet = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block)
    items.push({
      title: plainText(link[2]!) || url,
      url,
      snippet: snippet ? plainText(snippet[1]!) : '',
    })
    if (items.length >= limit) break
  }
  return items
}

async function searchWeb(
  query: string,
  count: number,
  isCancelled?: () => boolean,
): Promise<string> {
  const url =
    'https://www.bing.com/search?q=' +
    encodeURIComponent(query.slice(0, 400)) +
    `&count=${count}&setlang=zh-hans&cc=cn`
  const html = await fetchReadonlyText(url, 900_000, 20_000, isCancelled)
  const results = parseBingResults(html, count)
  if (results.length === 0) {
    throw new Error('搜索没有返回可解析结果；可改用 web_fetch 直接打开来源页面')
  }
  return JSON.stringify({ query, engine: 'bing', results }, null, 2)
}

function parseBingImages(html: string, limit: number): Array<Record<string, string>> {
  const items: Array<Record<string, string>> = []
  const seen = new Set<string>()
  const pattern = /murl(?:&quot;|\\?")\s*:\s*(?:&quot;|\\?")([^"&]+)/gi
  let match: RegExpExecArray | null
  while ((match = pattern.exec(html)) && items.length < limit) {
    const imageUrl = plainUrl(match[1]!).replace(/\\u0026/g, '&')
    if (!/^https?:\/\//i.test(imageUrl) || seen.has(imageUrl)) continue
    seen.add(imageUrl)
    items.push({ image_url: imageUrl, source: 'bing' })
  }
  return items
}

async function searchImages(
  query: string,
  count: number,
  isCancelled?: () => boolean,
): Promise<string> {
  const url =
    'https://www.bing.com/images/search?q=' +
    encodeURIComponent(query.slice(0, 400)) +
    `&count=${count}&form=HDRSC2&adlt=strict`
  const html = await fetchReadonlyText(url, 1_000_000, 20_000, isCancelled)
  const results = parseBingImages(html, count)
  if (results.length === 0) throw new Error('图片搜索没有返回可解析结果')
  return JSON.stringify({ query, engine: 'bing', results }, null, 2)
}

export async function executeWorkspaceTool(
  name: string,
  args: Record<string, unknown>,
  root: string,
  options: { isCancelled?: () => boolean; db?: OpsDatabase; workspaceId?: string } = {},
): Promise<string> {
  const db = options.db
  const workspaceId = options.workspaceId ?? ''
  if (name === 'web_fetch' || name === 'fetch_url') {
    const url = String(args.url ?? '').trim()
    if (!url) throw new Error('url 不能为空')
    const limit = Math.max(
      1,
      Math.min(Number(args.max_bytes ?? MAX_OUTPUT_BYTES), MAX_READ_BYTES),
    )
    const timeout = Math.max(1, Math.min(Number(args.timeout_seconds ?? 20), 60)) * 1000
    return fetchReadonlyText(url, limit, timeout, options.isCancelled)
  }
  if (name === 'web_search') {
    const query = String(args.query ?? '').trim()
    if (!query) throw new Error('query 不能为空')
    const count = Math.max(1, Math.min(Math.trunc(Number(args.count ?? 5)) || 5, 10))
    return searchWeb(query, count, options.isCancelled)
  }
  if (name === 'web_images') {
    const query = String(args.query ?? '').trim()
    if (!query) throw new Error('query 不能为空')
    const count = Math.max(1, Math.min(Math.trunc(Number(args.count ?? 5)) || 5, 10))
    return searchImages(query, count, options.isCancelled)
  }
  if (name === 'workspace_shell') {
    const command = String(args.command ?? '').trim()
    if (!command) throw new Error('command 不能为空')
    const seconds = args.timeout_seconds ?? DEFAULT_TIMEOUT_MS / 1000
    if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 1 || seconds > 600) {
      throw new Error('timeout_seconds 必须为 1–600 的整数')
    }
    return runShell(root, command, seconds * 1000, options.isCancelled)
  }
  if (name === 'workspace_read') {
    const path = inside(root, String(args.path ?? ''))
    const limit = Math.max(1, Math.min(Number(args.max_bytes ?? MAX_READ_BYTES), MAX_READ_BYTES))
    const data = await readFile(path)
    if (data.length > limit) throw new Error(`文件超过读取上限（${limit} bytes）`)
    return data.toString('utf8')
  }
  if (name === 'workspace_list') {
    const path = inside(root, String(args.path ?? '.') || '.')
    const entries = await readdir(path, { withFileTypes: true })
    return entries
      .map((entry) => `${entry.isDirectory() ? 'd' : 'f'} ${entry.name}`)
      .sort()
      .join('\n')
  }
  if (name === 'workspace_write') {
    const path = inside(root, String(args.path ?? ''))
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, String(args.content ?? ''), 'utf8')
    return `已写入 ${relative(root, path)}`
  }
  if (name === 'workspace_search') {
    const start = inside(root, String(args.path ?? '.') || '.')
    const query = String(args.query ?? '')
    if (!query) throw new Error('query 不能为空')
    const max = Math.max(1, Math.min(Number(args.max_results ?? 50), 200))
    return search(root, start, query, max)
  }
  throw new Error(`未知工作区工具：${name}`)
}
