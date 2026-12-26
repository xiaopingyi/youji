import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isIP, Socket } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

import type { AgentTool, ToolExecution } from '@ops-agent/core-agent'
import { buildSshArgs, execSshCommand, shellQuote, type SshTarget } from '@ops-agent/core-connect'
import { listServerTargets, type ServerTargetRow } from '@ops-agent/core-db'
import { childProcessEnv } from '@ops-agent/core-tools'

import type { ToolCallContext, ToolDeps, ToolHandler } from './types'

const OUTPUT_LIMIT = 128_000
const CACHE_TTL = 30_000
const HOST_PATTERN = '^(?!-)[A-Za-z0-9_][A-Za-z0-9_.:-]{0,252}$'
const PROFILE_PATTERN = '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$'
const OCID_PATTERN = '^ocid1\\.[a-z][a-z0-9]*\\.[a-z0-9-]+\\.[a-z0-9-]*\\.[A-Za-z0-9.-]{1,240}$'
const NETWORK_MARKER = '__ops_network__'
const SSH_MARKER = '__ops_ssh_identity__'
const ACTIONS = [
  'instances',
  'instance',
  'instance_vnics',
  'vnic',
  'nsg_rules',
  'security_list',
  'security_lists',
  'metrics',
] as const

type Status =
  | 'succeeded'
  | 'partial'
  | 'invalid_arguments'
  | 'unsupported'
  | 'missing_config'
  | 'no_data'
  | 'refused'
  | 'timeout'
  | 'dns_error'
  | 'auth_error'
  | 'host_key_error'
  | 'transport_error'
  | 'output_limit'
  | 'invalid_output'
  | 'config_changed'
type PortStatus = 'open' | 'refused' | 'timeout' | 'dns_error' | 'transport_error' | 'no_data'
interface Observation {
  executed: boolean
  ok: boolean
  status: Status
  error_code: string | null
  observed_at: string
  source: string
  target: string
  elapsed_ms: number
  complete: boolean
  summary: string
  data: unknown
}

const schema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})
const hostSchema = { type: 'string', pattern: HOST_PATTERN, maxLength: 253 }
const seconds = (min: number, max: number) => ({ type: 'integer', minimum: min, maximum: max })
const ocidSchema = { type: 'string', pattern: OCID_PATTERN, maxLength: 300 }
const definition = (
  name: string,
  description: string,
  parameters: Record<string, unknown>,
): AgentTool => ({
  name,
  description,
  parameters,
  read_only: true,
  destructive: false,
  requires_approval: false,
  executor: 'server',
  source: 'builtin',
})

export const DIAGNOSTIC_TOOLS: AgentTool[] = [
  definition(
    'network_probe',
    '从本机或已配置服务器探测目标 TCP 端口；只返回传输证据，不重试。',
    schema(
      {
        target: hostSchema,
        ports: {
          type: 'array',
          items: seconds(1, 65535),
          minItems: 1,
          maxItems: 4,
          uniqueItems: true,
        },
        timeout_seconds: seconds(1, 10),
        source_host: hostSchema,
      },
      ['target', 'ports'],
    ),
  ),
  definition(
    'ssh_probe',
    '使用已保存身份和跳板执行固定 SSH 身份标记；不修改远端文件。',
    schema(
      {
        host: hostSchema,
        jump_host: hostSchema,
        timeout_seconds: seconds(3, 15),
      },
      ['host'],
    ),
  ),
  definition(
    'cloud_read',
    '使用本机指定 OCI profile 读取固定资源 API，不接受脚本、query 或额外 flags。vnic/security_list 需要对应资源 OCID：先用 instance_vnics 列出实例 VNIC，再用 vnic/security_list；security_lists 按 compartment（可选 vcn_id）列出安全列表。',
    schema(
      {
        profile: { type: 'string', pattern: PROFILE_PATTERN, maxLength: 64 },
        action: { type: 'string', enum: ACTIONS },
        compartment_id: ocidSchema,
        resource_id: ocidSchema,
        vcn_id: ocidSchema,
        metric: { type: 'string', enum: ['CPU', 'memory'] },
        timeout_seconds: seconds(1, 15),
      },
      ['profile', 'action'],
    ),
  ),
  definition(
    'read_connection_config',
    '仅读取固定 SSH/OCI 配置的非敏感元信息和服务器别名关系，不读取私钥。',
    schema({}),
  ),
]

class DiagnosticFailure extends Error {
  constructor(
    readonly status: Status,
    readonly detail?: string,
  ) {
    super(detail ?? status)
  }
}
function fail(status: Status, detail?: string): never {
  throw new DiagnosticFailure(status, detail)
}
function fields(args: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(args).some((key) => !allowed.includes(key))) fail('invalid_arguments')
}
function text(value: unknown, pattern: string, max: number): string {
  if (
    typeof value !== 'string' ||
    value.length > max ||
    /[\s\0]/.test(value) ||
    !new RegExp(pattern).test(value)
  )
    fail('invalid_arguments')
  return value
}
function host(value: unknown): string {
  const result = text(value, HOST_PATTERN, 253)
  if (result.includes(':') && !isIP(result)) fail('invalid_arguments')
  if (/^\d+\.\d+\.\d+\.\d+$/.test(result) && !isIP(result)) fail('invalid_arguments')
  return result
}
function integer(value: unknown, fallback: number, min: number, max: number): number {
  const result = value === undefined ? fallback : value
  if (typeof result !== 'number' || !Number.isInteger(result) || result < min || result > max)
    fail('invalid_arguments')
  return result
}
function ocid(value: unknown, kind?: string): string {
  const result = text(value, OCID_PATTERN, 300)
  if (kind && !result.startsWith(`ocid1.${kind}.`)) fail('invalid_arguments')
  return result
}
const digest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex')
function identity(row: ServerTargetRow): unknown {
  return [
    row.id,
    row.alias,
    row.address,
    row.configAlias,
    row.sshUser,
    row.sshPort,
    row.identityFile,
    row.authMethod,
    row.passwordCiphertext,
    row.otpCredentialId,
    row.otpMode,
    row.jumpTargetId,
    row.interactionProfileId,
    row.interactionVars,
    row.compatMode,
    row.compatPostSteps,
    row.compatPasswordCiphertext,
    row.enabled,
    row.updatedAt,
  ]
}
function configured(rows: ServerTargetRow[], alias: string): ServerTargetRow {
  return rows.find((row) => row.alias === alias && row.enabled) ?? fail('missing_config')
}
function address(row: ServerTargetRow): string {
  return host(row.address || row.configAlias || row.alias)
}
function transportStatus(error: unknown): Status {
  const code = (error as NodeJS.ErrnoException)?.code
  if (code === 'ECONNREFUSED') return 'refused'
  if (code === 'ETIMEDOUT') return 'timeout'
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns_error'
  return 'transport_error'
}
function outputStatus(stderr: string): Status {
  if (/timed?\s*out|timeout|超时|未结束.*终止/i.test(stderr)) return 'timeout'
  if (/connection refused/i.test(stderr)) return 'refused'
  if (
    /resolve hostname|name or service not known|temporary failure in name resolution/i.test(stderr)
  )
    return 'dns_error'
  if (/host key verification|remote host identification has changed/i.test(stderr))
    return 'host_key_error'
  if (/permission denied|authentication|notauthenticated/i.test(stderr)) return 'auth_error'
  return 'transport_error'
}
const summaries: Record<Status, string> = {
  succeeded: '诊断证据已采集',
  partial: '证据不完整，请勿据此推断完整状态',
  invalid_arguments: '参数缺失或不符合固定诊断契约',
  unsupported: '当前认证、交互链路或配置形式不支持此只读探测',
  missing_config: '缺少已启用的目标或本机配置',
  no_data: '未返回可验证的数据或身份标记',
  refused: '连接被拒绝',
  timeout: '诊断超时，未重试',
  dns_error: '目标名称无法解析',
  auth_error: '认证失败',
  host_key_error: '主机身份校验失败，未修改 known_hosts',
  transport_error: '传输或进程执行失败',
  output_limit: '输出超过上限，结果不完整',
  invalid_output: '返回内容不符合固定结果契约',
  config_changed: '配置身份已变更，需重新审批',
}
function result(
  start: number,
  source: string,
  target: string,
  executed: boolean,
  status: Status,
  data: unknown = null,
  complete = true,
): ToolExecution {
  const ok = status === 'succeeded' || status === 'partial'
  const observation: Observation = {
    executed,
    ok,
    status,
    error_code: ok ? null : status,
    observed_at: new Date().toISOString(),
    source,
    target,
    elapsed_ms: Date.now() - start,
    complete,
    summary: summaries[status],
    data,
  }
  return { content: JSON.stringify(observation), isError: !ok }
}

interface ConfigText {
  text: string
  present: boolean
}
async function configFile(path: string): Promise<ConfigText> {
  try {
    const value = await readFile(path, 'utf8')
    if (Buffer.byteLength(value) > OUTPUT_LIMIT) fail('output_limit')
    return { text: value, present: true }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { text: '', present: false }
    throw error
  }
}
interface SshMetadata {
  host: string
  address?: string
  user?: string
  port?: number
  key?: string
  proxyjump?: string
}
function sshMetadata(raw: string): { hosts: SshMetadata[]; complete: boolean } {
  const hosts: SshMetadata[] = []
  let current: SshMetadata[] = []
  let complete = true
  for (const line of raw.split(/\r?\n/)) {
    const match = /^\s*([\w]+)(?:\s+|\s*=\s*)(.*?)\s*(?:#.*)?$/.exec(line)
    if (!match) continue
    const directive = match[1]!.toLowerCase()
    const value = match[2]!.replace(/^(["'])(.*)\1$/, '$2')
    if (directive === 'include' || directive === 'match') {
      complete = false
      current = []
      continue
    }
    if (directive === 'host') {
      current = value
        .split(/\s+/)
        .filter((alias) => new RegExp(HOST_PATTERN).test(alias))
        .map((alias) => ({ host: alias }))
      hosts.push(...current)
      if (/[*!?]/.test(value)) complete = false
      continue
    }
    for (const item of current) {
      if (directive === 'hostname' && new RegExp(HOST_PATTERN).test(value)) item.address ??= value
      if (directive === 'user' && /^[A-Za-z0-9_.-]{1,64}$/.test(value)) item.user ??= value
      if (
        directive === 'port' &&
        /^\d+$/.test(value) &&
        Number(value) >= 1 &&
        Number(value) <= 65535
      )
        item.port ??= Number(value)
      if (directive === 'identityfile' && value.length <= 1024 && !/[\r\n\0]/.test(value))
        item.key ??= value
      if (directive === 'proxyjump' && /^[A-Za-z0-9_.@,:[\]-]{1,512}$/.test(value))
        item.proxyjump ??= value
    }
  }
  return { hosts, complete }
}
function ociProfiles(raw: string): Record<string, Record<string, string>> {
  const profiles: Record<string, Record<string, string>> = Object.create(null)
  let current: Record<string, string> | undefined
  for (const line of raw.split(/\r?\n/)) {
    const section = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line)
    if (section) {
      const name = section[1]!
      current = new RegExp(PROFILE_PATTERN).test(name)
        ? (profiles[name] ??= Object.create(null))
        : undefined
      continue
    }
    const pair = /^\s*([a-z_]+)\s*=\s*(.*?)\s*$/.exec(line)
    if (pair && current) current[pair[1]!] = pair[2]!
  }
  return profiles
}
async function configuration(deps: ToolDeps) {
  const home = homedir()
  const [ssh, oci] = await Promise.all([
    configFile(join(home, '.ssh', 'config')),
    configFile(join(home, '.oci', 'config')),
  ])
  const rows = listServerTargets(deps.db)
  return { ssh, oci, rows, config_digest: digest([ssh, oci, rows.map(identity)]) }
}

/** 注册方可将此摘要赋给诊断定义的 config_digest，以锁定审批期间的配置身份。 */
export async function diagnosticConfigDigest(deps: ToolDeps): Promise<string> {
  return (await configuration(deps)).config_digest
}

function tcpProbe(
  target: string,
  port: number,
  timeoutMs: number,
): Promise<{ port: number; status: PortStatus }> {
  return new Promise((resolve) => {
    const socket = new Socket()
    let done = false
    const finish = (status: PortStatus) => {
      if (done) return
      done = true
      clearTimeout(timer)
      socket.destroy()
      resolve({ port, status })
    }
    const timer = setTimeout(() => finish('timeout'), timeoutMs)
    socket.once('connect', () => finish('open'))
    socket.once('error', (error) => finish(transportStatus(error) as PortStatus))
    socket.once('close', () => {
      if (!done) finish('transport_error')
    })
    try {
      socket.connect({ host: target, port })
    } catch (error) {
      finish(transportStatus(error) as PortStatus)
    }
  })
}
function withDeadline<T>(pending: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new DiagnosticFailure('timeout')), timeoutMs)
    void pending.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function networkCommand(target: string, ports: number[], timeoutSeconds: number): string {
  const perPort = timeoutSeconds / ports.length
  return ports
    .map((port) => {
      const connect = `exec 3<>/dev/tcp/${target}/${port}`
      const script =
        `err=$(timeout ${perPort}s bash --noprofile --norc -c ${shellQuote(connect)} 2>&1); rc=$?; ` +
        `case "$rc" in 0) state=open;; 124|137) state=timeout;; *) case "$err" in ` +
        `*"Connection refused"*) state=refused;; *"Name or service not known"*|*"Temporary failure in name resolution"*) state=dns_error;; *) state=transport_error;; esac;; esac; ` +
        `printf '${NETWORK_MARKER}{"port":${port},"status":"%s","exit_code":%s}\\n' "$state" "$rc"`
      return `LC_ALL=C bash --noprofile --norc -c ${shellQuote(script)}`
    })
    .join('; ')
}
function remotePorts(
  content: string,
  ports: number[],
): Array<{ port: number; status: PortStatus }> {
  if (Buffer.byteLength(content) > OUTPUT_LIMIT) fail('output_limit')
  let output = content
  if (/^\s*[\[{]/.test(content)) {
    let value: unknown
    try {
      value = JSON.parse(content)
    } catch {
      fail('invalid_output')
    }
    if (!value || typeof value !== 'object') fail('invalid_output')
    const envelope = value as Record<string, unknown>
    if (envelope.timedOut || envelope.timed_out || envelope.status === 'timeout') fail('timeout')
    const code = envelope.exit_code ?? envelope.code
    if (code !== undefined && code !== 0) fail(outputStatus(String(envelope.stderr ?? '')))
    if (envelope.ok === false || envelope.executed === false) fail('transport_error')
    const items = Array.isArray(envelope) ? envelope : envelope.ports
    if (Array.isArray(items))
      output = items.map((item) => NETWORK_MARKER + JSON.stringify(item)).join('\n')
    else if (typeof envelope.stdout === 'string') output = envelope.stdout
    else if (typeof envelope.output === 'string') output = envelope.output
    else if (typeof envelope.content === 'string') output = envelope.content
    else if (typeof envelope.port === 'number') output = NETWORK_MARKER + JSON.stringify(envelope)
    else fail('invalid_output')
  }
  if (/timed?\s*out|命令.*未结束.*终止/i.test(output)) fail('timeout')
  const parsed = new Map<number, PortStatus>()
  for (const line of output.split(/\r?\n/)) {
    if (!line.startsWith(NETWORK_MARKER)) continue
    let item: { port: number; status: PortStatus; exit_code: number }
    try {
      item = JSON.parse(line.slice(NETWORK_MARKER.length))
    } catch {
      fail('invalid_output')
    }
    if (
      !item ||
      !ports.includes(item.port) ||
      parsed.has(item.port) ||
      !['open', 'refused', 'timeout', 'dns_error', 'transport_error'].includes(item.status) ||
      !Number.isInteger(item.exit_code) ||
      (item.status === 'open') !== (item.exit_code === 0)
    )
      fail('invalid_output')
    parsed.set(item.port, item.status)
  }
  return ports.map((port) => ({ port, status: parsed.get(port) ?? 'no_data' }))
}

function sshIdentity(row: ServerTargetRow, timeoutSeconds: number): SshTarget {
  if (
    !['agent', 'key'].includes(row.authMethod) ||
    row.passwordCiphertext ||
    (row.otpCredentialId && row.otpMode !== 'none') ||
    row.interactionProfileId ||
    !['native', 'none'].includes(row.compatMode) ||
    row.compatPostSteps
  )
    fail('unsupported')
  if (row.sshUser && !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/.test(row.sshUser))
    fail('invalid_arguments')
  if (row.identityFile && (row.identityFile.length > 1024 || /[\r\n\0]/.test(row.identityFile)))
    fail('invalid_arguments')
  if (row.authMethod === 'key' && !row.identityFile && !row.configAlias) fail('missing_config')
  return {
    host: row.configAlias ? host(row.configAlias) : address(row),
    user: row.sshUser,
    port: integer(row.sshPort, 22, 1, 65535),
    identityFile: row.identityFile?.replace(/^~\//, `${homedir()}/`),
    batchMode: true,
    strictHostKeyChecking: 'yes',
    connectTimeoutSeconds: timeoutSeconds,
  }
}
const SSH_READONLY_OPTIONS = [
  '-o',
  'UpdateHostKeys=no',
  '-o',
  'ControlMaster=no',
  '-o',
  'ControlPath=none',
  '-o',
  'ControlPersist=no',
  '-o',
  'PermitLocalCommand=no',
  '-o',
  'ClearAllForwardings=yes',
  '-o',
  'RemoteCommand=none',
]
function proxyCommand(hops: SshTarget[]): string | undefined {
  let proxy: string | undefined
  for (const hop of hops) {
    const args = [
      ...SSH_READONLY_OPTIONS,
      ...(hop.port === 22 ? ['-p', '22'] : []),
      ...(hop.identityFile ? ['-o', 'IdentitiesOnly=yes'] : []),
      '-o',
      `ProxyCommand=${proxy ?? 'none'}`,
      '-W',
      '%h:%p',
      ...buildSshArgs(hop),
    ]
    proxy = ['ssh', ...args].map(shellQuote).join(' ')
  }
  return proxy
}
function chain(
  rows: ServerTargetRow[],
  row: ServerTargetRow,
  explicitJump?: string,
): ServerTargetRow[] {
  const hops: ServerTargetRow[] = []
  const seen = new Set([row.id])
  let id = explicitJump ? configured(rows, explicitJump).id : row.jumpTargetId
  while (id) {
    if (seen.has(id) || hops.length >= 4) fail('unsupported')
    seen.add(id)
    const jump = rows.find((item) => item.id === id && item.enabled) ?? fail('missing_config')
    hops.unshift(jump)
    id = jump.jumpTargetId
  }
  return hops
}

interface CliResult {
  executed: boolean
  stdout: string
  code: number | null
  status?: Status
}
function cliRead(args: string[], timeoutMs: number): Promise<CliResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn('oci', args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childProcessEnv({ OCI_CLI_SUPPRESS_FILE_PERMISSIONS_WARNING: 'True' }),
      })
    } catch {
      resolve({ executed: false, stdout: '', code: null, status: 'transport_error' })
      return
    }
    let stdout = ''
    let stderr = ''
    let bytes = 0
    let done = false
    const finish = (code: number | null, status?: Status, executed = true) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ executed, stdout, code, status })
    }
    const stop = (status: Status) => {
      finish(null, status)
      try {
        child.kill('SIGKILL')
      } catch {
        /* 已退出的进程无需再终止。 */
      }
    }
    const timer = setTimeout(() => stop('timeout'), timeoutMs)
    child.stdout?.on('data', (chunk) => {
      if (done) return
      bytes += Buffer.byteLength(chunk)
      if (bytes > OUTPUT_LIMIT) {
        stop('output_limit')
        return
      }
      stdout += String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      if (done) return
      bytes += Buffer.byteLength(chunk)
      if (bytes > OUTPUT_LIMIT) {
        stop('output_limit')
        return
      }
      stderr += String(chunk)
    })
    child.once('error', () => finish(null, 'transport_error', false))
    child.once('close', (code) => finish(code, code === 0 ? undefined : outputStatus(stderr)))
  })
}
function safeData(value: unknown, depth = 0): unknown {
  if (depth > 20) fail('output_limit')
  if (Array.isArray(value)) return value.map((item) => safeData(item, depth + 1))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([key]) =>
            !/password|passwd|secret|token|fingerprint|private.?key|api.?key|key.?content|key.?file|authorized.?keys|user.?data|metadata|freeform.?tags|defined.?tags/i.test(
              key,
            ),
        )
        .map(([key, item]) => [key, safeData(item, depth + 1)]),
    )
  }
  if (typeof value === 'string')
    return value
      .replace(
        /-----BEGIN [^-]*(?:PRIVATE KEY|CERTIFICATE)-----[\s\S]*?-----END [^-]+-----/g,
        '[REDACTED]',
      )
      .replace(/((?:password|token|secret|api[_-]?key)\s*[=:]\s*)[^\s,;]+/gi, '$1[REDACTED]')
  return value
}

export function diagnosticHandlers(deps: ToolDeps): Record<string, ToolHandler> {
  const cache = new Map<string, { expires: number; promise: Promise<ToolExecution> }>()
  const cached = (ctx: ToolCallContext, key: unknown, execute: () => Promise<ToolExecution>) => {
    if (!ctx.runId) return execute()
    const cacheKey = digest([ctx.runId, key])
    const now = Date.now()
    for (const [id, entry] of cache) if (entry.expires <= now) cache.delete(id)
    const existing = cache.get(cacheKey)
    if (existing) return existing.promise
    if (cache.size >= 128) cache.delete(cache.keys().next().value!)
    const entry = { expires: Infinity, promise: Promise.resolve().then(execute) }
    cache.set(cacheKey, entry)
    void entry.promise.then(
      () => {
        entry.expires = Date.now() + CACHE_TTL
      },
      () => {
        cache.delete(cacheKey)
      },
    )
    return entry.promise
  }
  const wrap =
    (
      execute: (
        args: Record<string, unknown>,
        ctx: ToolCallContext,
        start: number,
        config: Awaited<ReturnType<typeof configuration>>,
      ) => Promise<ToolExecution>,
    ): ToolHandler =>
    async (tool, args, ctx) => {
      const start = Date.now()
      try {
        const config = await configuration(deps)
        if (tool.config_digest && tool.config_digest !== config.config_digest)
          fail('config_changed')
        return await execute(args, ctx, start, config)
      } catch (error) {
        const status = error instanceof DiagnosticFailure ? error.status : 'transport_error'
        const label = (value: unknown, fallback: string) =>
          typeof value === 'string' &&
          value.length <= 253 &&
          !/[\s\0]/.test(value) &&
          new RegExp(HOST_PATTERN).test(value)
            ? value
            : fallback
        const source = tool.name === 'network_probe' ? label(args.source_host, 'local') : 'local'
        const target = label(args.target ?? args.host ?? args.profile, tool.name)
        const detail = error instanceof DiagnosticFailure ? error.detail : undefined
        return result(
          start,
          source,
          target,
          false,
          status,
          detail ? { detail } : null,
          false,
        )
      }
    }
  return {
    network_probe: wrap(async (args, ctx, start, config) => {
      fields(args, ['target', 'ports', 'timeout_seconds', 'source_host'])
      const targetAlias = host(args.target)
      const targetRow = config.rows.find((row) => row.alias === targetAlias && row.enabled)
      const target = targetRow
        ? host(
            targetRow.address ||
              sshMetadata(config.ssh.text).hosts.find((item) => item.host === targetRow.configAlias)
                ?.address ||
              (targetRow.configAlias ? fail('missing_config') : targetRow.alias),
          )
        : targetAlias
      const source = args.source_host === undefined ? 'local' : host(args.source_host)
      const sourceRow = source === 'local' ? null : configured(config.rows, source)
      const timeout = integer(args.timeout_seconds, 5, 1, 10)
      if (!Array.isArray(args.ports) || args.ports.length < 1 || args.ports.length > 4)
        fail('invalid_arguments', 'ports 必须为 1~4 个端口的数组，请分批或精简后重试')
      const ports = args.ports.map((port) => integer(port, 0, 1, 65535)).sort((a, b) => a - b)
      if (new Set(ports).size !== ports.length)
        fail('invalid_arguments', 'ports 包含重复端口，请去重后重试')
      if (sourceRow && !deps.remoteTools) fail('unsupported')
      return cached(
        ctx,
        ['tcp', source, target, ports, timeout, config.config_digest],
        async () => {
          let probes: Array<{ port: number; status: PortStatus }>
          try {
            if (sourceRow) {
              const response = await withDeadline(
                deps.remoteTools!.call(
                  'run_command',
                  {
                    host: source,
                    command: networkCommand(target, ports, timeout),
                    timeout_seconds: timeout + 1,
                    max_output_chars: OUTPUT_LIMIT,
                  },
                  { runId: ctx.runId, approvalId: ctx.approvalId },
                ),
                (timeout + 1) * 1000,
              )
              if (response.isError)
                return result(
                  start,
                  source,
                  targetAlias,
                  true,
                  outputStatus(response.content),
                  null,
                  false,
                )
              probes = remotePorts(response.content, ports)
            } else
              probes = await Promise.all(
                ports.map((port) => tcpProbe(target, port, timeout * 1000)),
              )
            const status = probes.find((probe) => probe.status !== 'open')?.status ?? 'succeeded'
            const complete = probes.every(
              (probe) => probe.status !== 'timeout' && probe.status !== 'no_data',
            )
            return result(
              start,
              source,
              targetAlias,
              true,
              status as Status,
              { address: target, ports: probes, config_digest: config.config_digest },
              complete,
            )
          } catch (error) {
            return result(
              start,
              source,
              targetAlias,
              true,
              error instanceof DiagnosticFailure ? error.status : 'transport_error',
              null,
              false,
            )
          }
        },
      )
    }),
    ssh_probe: wrap(async (args, ctx, start, config) => {
      fields(args, ['host', 'jump_host', 'timeout_seconds'])
      const alias = host(args.host)
      const row = configured(config.rows, alias)
      const timeout = integer(args.timeout_seconds, 8, 3, 15)
      let hops = chain(
        config.rows,
        row,
        args.jump_host === undefined ? undefined : host(args.jump_host),
      )
      const ssh = sshMetadata(config.ssh.text)
      if (row.configAlias) {
        if (!ssh.complete) fail('unsupported')
        const saved =
          ssh.hosts.find((item) => item.host === row.configAlias) ?? fail('missing_config')
        if (row.authMethod === 'key' && !row.identityFile && !saved.key) fail('missing_config')
        if (
          !hops.length &&
          args.jump_host === undefined &&
          saved.proxyjump &&
          saved.proxyjump !== 'none'
        ) {
          hops = saved.proxyjump.split(',').map((alias) => {
            const jump =
              config.rows.find(
                (item) => item.enabled && (item.alias === alias || item.configAlias === alias),
              ) ?? fail('missing_config')
            if (jump.id === row.id || jump.jumpTargetId) fail('unsupported')
            return jump
          })
          if (hops.length > 4 || new Set(hops.map((hop) => hop.id)).size !== hops.length)
            fail('unsupported')
        }
      }
      for (const hop of hops) {
        if (hop.configAlias) {
          if (!ssh.complete) fail('unsupported')
          const saved =
            ssh.hosts.find((item) => item.host === hop.configAlias) ?? fail('missing_config')
          if (hop.authMethod === 'key' && !hop.identityFile && !saved.key) fail('missing_config')
        }
      }
      const target = sshIdentity(row, timeout)
      const proxy = proxyCommand(hops.map((hop) => sshIdentity(hop, timeout)))
      return cached(ctx, ['ssh', alias, target, proxy, timeout, config.config_digest], async () => {
        const response = await execSshCommand({
          target,
          command: `printf '${SSH_MARKER}\\n'`,
          timeoutMs: timeout * 1000,
          maxOutputBytes: OUTPUT_LIMIT,
          spawnImpl: (file, argv, options) =>
            spawn(
              file,
              [
                ...SSH_READONLY_OPTIONS,
                ...(target.port === 22 ? ['-p', '22'] : []),
                ...(target.identityFile ? ['-o', 'IdentitiesOnly=yes'] : []),
                '-o',
                `ProxyCommand=${proxy ?? 'none'}`,
                ...argv,
              ],
              { ...options, env: childProcessEnv({}, { allowSshAgent: true }) },
            ),
        })
        const status = response.timedOut
          ? 'timeout'
          : response.truncated
            ? 'output_limit'
            : response.code !== 0
              ? outputStatus(response.stderr)
              : response.stdout.split(/\r?\n/).includes(SSH_MARKER)
                ? 'succeeded'
                : 'no_data'
        return result(
          start,
          'local',
          alias,
          response.code !== -1,
          status,
          {
            identity_marker: status === 'succeeded',
            exit_code: response.code,
            jump_hosts: hops.map((hop) => hop.alias),
            config_digest: config.config_digest,
          },
          !response.timedOut && !response.truncated && status !== 'no_data',
        )
      })
    }),
    cloud_read: wrap(async (args, ctx, start, config) => {
      fields(args, [
        'profile',
        'action',
        'compartment_id',
        'resource_id',
        'vcn_id',
        'metric',
        'timeout_seconds',
      ])
      const profile = text(args.profile, PROFILE_PATTERN, 64)
      if (
        typeof args.action !== 'string' ||
        !ACTIONS.includes(args.action as (typeof ACTIONS)[number])
      )
        fail('invalid_arguments')
      const action = args.action as (typeof ACTIONS)[number]
      const timeout = integer(args.timeout_seconds, 10, 1, 15)
      const profiles = ociProfiles(config.oci.text)
      const selected = profiles[profile]
      const effective = { ...profiles.DEFAULT, ...selected }
      let compartment: string | undefined
      let resource: string | undefined
      let vcn: string | undefined
      if (args.compartment_id !== undefined) compartment = ocid(args.compartment_id)
      if (args.resource_id !== undefined) resource = ocid(args.resource_id)
      if (args.vcn_id !== undefined) vcn = ocid(args.vcn_id, 'vcn')
      if (
        args.metric !== undefined &&
        (typeof args.metric !== 'string' || !['CPU', 'memory'].includes(args.metric))
      )
        fail('invalid_arguments')
      let api: string[]
      if (action === 'instances') {
        compartment ??= effective.tenancy
          ? ocid(effective.tenancy, 'tenancy')
          : fail('invalid_arguments')
        api = ['compute', 'instance', 'list', '--compartment-id', compartment, '--limit', '100']
      } else if (action === 'metrics') {
        if (!compartment || !resource || !['CPU', 'memory'].includes(String(args.metric)))
          fail('invalid_arguments')
        ocid(resource, 'instance')
        const memory = args.metric === 'memory'
        const metric = memory ? 'MemoryUtilization' : 'CpuUtilization'
        const end = new Date(start).toISOString()
        api = [
          'monitoring',
          'metric-data',
          'summarize-metrics-data',
          '--compartment-id',
          compartment,
          '--namespace',
          'oci_computeagent',
          '--query-text',
          `${metric}[1m]{resourceId = "${resource}"}.mean()`,
          '--start-time',
          new Date(start - 15 * 60_000).toISOString(),
          '--end-time',
          end,
        ]
      } else if (action === 'instance_vnics') {
        if (!resource) fail('invalid_arguments')
        ocid(resource, 'instance')
        api = ['compute', 'instance', 'list-vnics', '--instance-id', resource]
      } else if (action === 'security_lists') {
        compartment ??= effective.tenancy
          ? ocid(effective.tenancy, 'tenancy')
          : fail('invalid_arguments')
        api = ['network', 'security-list', 'list', '--compartment-id', compartment, '--limit', '100']
        if (vcn) api.push('--vcn-id', vcn)
      } else {
        if (!resource) fail('invalid_arguments')
        if (
          (action === 'security_list' || action === 'vnic' || action === 'nsg_rules') &&
          /^ocid1\.subnet\./i.test(resource)
        ) {
          return result(
            start,
            'local',
            profile,
            false,
            'invalid_arguments',
            {
              hint: 'resource_id 是子网 OCID；security_list 需要安全列表 OCID，可先用 security_lists 按 compartment 查询；vnic/nsg_rules 需要 VNIC/NSG OCID。',
            },
            false,
          )
        }
        const paths = {
          instance: ['compute', 'instance', 'get', '--instance-id'],
          vnic: ['network', 'vnic', 'get', '--vnic-id'],
          nsg_rules: ['network', 'nsg', 'rules', 'list', '--nsg-id'],
          security_list: ['network', 'security-list', 'get', '--security-list-id'],
        }
        const kinds = {
          instance: 'instance',
          vnic: 'vnic',
          nsg_rules: 'networksecuritygroup',
          security_list: 'securitylist',
        }
        ocid(resource, kinds[action])
        api = [...paths[action], resource]
        if (action === 'nsg_rules') api.push('--limit', '100')
      }
      if (!config.oci.present || !selected) fail('missing_config')
      const profileDigest = digest([profile, effective])
      return cached(
        ctx,
        ['oci', profileDigest, action, compartment, resource, vcn, args.metric, timeout],
        async () => {
          const response = await cliRead(
            [
              ...api,
              '--profile',
              profile,
              '--config-file',
              join(homedir(), '.oci', 'config'),
              '--cli-rc-file',
              '/dev/null',
              '--output',
              'json',
              '--max-retries',
              '0',
              '--connection-timeout',
              String(timeout),
              '--read-timeout',
              String(timeout),
            ],
            timeout * 1000,
          )
          if (response.status)
            return result(start, 'local', profile, response.executed, response.status, null, false)
          let parsed: Record<string, unknown>
          try {
            parsed = JSON.parse(response.stdout)
          } catch {
            return result(
              start,
              'local',
              profile,
              true,
              response.stdout.trim() ? 'invalid_output' : 'no_data',
              null,
              false,
            )
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !('data' in parsed))
            return result(start, 'local', profile, true, 'invalid_output', null, false)
          if (parsed.data != null && typeof parsed.data !== 'object')
            return result(start, 'local', profile, true, 'invalid_output', null, false)
          let data: unknown
          try {
            data = safeData(parsed.data)
          } catch {
            return result(start, 'local', profile, true, 'output_limit', null, false)
          }
          const noMetrics =
            action === 'metrics' &&
            Array.isArray(data) &&
            !data.some(
              (item) =>
                item &&
                typeof item === 'object' &&
                Array.isArray(item['aggregated-datapoints']) &&
                item['aggregated-datapoints'].length > 0,
            )
          const empty =
            noMetrics ||
            data == null ||
            (Array.isArray(data) && data.length === 0) ||
            (typeof data === 'object' &&
              !Array.isArray(data) &&
              Object.keys(data as object).length === 0)
          const complete = !parsed['opc-next-page'] && !(Array.isArray(data) && data.length >= 100)
          return result(
            start,
            'local',
            profile,
            true,
            empty ? 'no_data' : complete ? 'succeeded' : 'partial',
            { profile, action, config_digest: profileDigest, result: data },
            complete && !empty,
          )
        },
      )
    }),
    read_connection_config: wrap(async (args, _ctx, start, config) => {
      fields(args, [])
      const ssh = sshMetadata(config.ssh.text)
      const profiles = ociProfiles(config.oci.text)
      const oci = Object.entries(profiles).map(([profile, values]) => {
        const effective = { ...profiles.DEFAULT, ...values }
        return {
          profile,
          region: /^[a-z0-9-]{1,64}$/.test(effective.region ?? '') ? effective.region : null,
          tenancy: new RegExp(OCID_PATTERN).test(effective.tenancy ?? '')
            ? effective.tenancy
            : null,
          config_digest: digest([profile, effective]),
        }
      })
      const targets = config.rows.map((row) => ({
        alias: row.alias,
        address: row.address,
        ssh_port: row.sshPort ?? 22,
        auth_method: row.authMethod || 'agent',
        has_password: Boolean(row.passwordCiphertext),
        has_identity_file: Boolean(row.identityFile),
        config_alias: row.configAlias,
        enabled: row.enabled,
        jump_alias: config.rows.find((item) => item.id === row.jumpTargetId)?.alias ?? null,
        ssh_config_host: ssh.hosts.find((item) => item.host === row.configAlias)?.host ?? null,
      }))
      const complete = config.ssh.present && config.oci.present && ssh.complete
      const noData = !ssh.hosts.length && !oci.length && !targets.length
      const status =
        !config.ssh.present || !config.oci.present
          ? 'missing_config'
          : noData
            ? 'no_data'
            : complete
              ? 'succeeded'
              : 'partial'
      return result(
        start,
        'local',
        'connection_config',
        true,
        status,
        {
          // 把平台自身已配置的服务器资产放在最前面，避免本机 ~/.ssh/config 条目较多时截断导致模型看不到目标主机。
          configured_targets: targets,
          ssh: {
            status: config.ssh.present ? 'read' : 'missing',
            hosts: ssh.hosts,
            complete: ssh.complete,
          },
          oci: { status: config.oci.present ? 'read' : 'missing', profiles: oci },
          config_digest: config.config_digest,
        },
        complete && !noData,
      )
    }),
  }
}
