/**
 * 服务端环境变量的集中契约。
 *
 * 目的：把散落在 main / auth / app / bootstrap 里的 `process.env.OPS_AGENT_*`
 * 收敛到一处，让"有哪些变量、默认值是什么、哪些组合是禁止的"只有一个答案。
 *
 * 设计约束：
 * - 只做归一化与校验，不缓存 process.env 快照（测试与 CLI 会在运行期改环境）。
 * - 校验分两级：`fatal` 直接拒绝启动，`warn` 只打印。危险组合必须 fatal。
 * - 错误信息要能直接指导用户改哪个变量，不只是说"配置错误"。
 */

import { existsSync, readFileSync } from 'node:fs'

export type RuntimeMode = 'desktop' | 'server'

const TRUTHY = new Set(['1', 'true', 'yes', 'on'])
const FALSY = new Set(['0', 'false', 'no', 'off'])

/** 判断是否在容器内运行：环境变量优先，其次探测 /.dockerenv 与 cgroup。 */
export function isContainerRuntime(): boolean {
  const explicit = (process.env.OPS_AGENT_CONTAINER ?? '').trim().toLowerCase()
  if (explicit) return TRUTHY.has(explicit) || !FALSY.has(explicit)
  return detectContainerFiles()
}

function detectContainerFiles(): boolean {
  try {
    if (existsSync('/.dockerenv')) return true
    if (existsSync('/run/.containerenv')) return true
    if (existsSync('/proc/1/cgroup')) {
      const content = readFileSync('/proc/1/cgroup', 'utf8')
      return /docker|kubepods|containerd|libpod/.test(content)
    }
  } catch {
    // 非 Linux 或权限不足时按"非容器"处理。
  }
  return false
}

/** 运行时形态：桌面宿主显式置 OPS_AGENT_DESKTOP=1，其余一律视为 server。 */
export function runtimeMode(): RuntimeMode {
  return TRUTHY.has((process.env.OPS_AGENT_DESKTOP ?? '').trim().toLowerCase())
    ? 'desktop'
    : 'server'
}

export function envBool(name: string, fallback = false): boolean {
  const raw = (process.env[name] ?? '').trim().toLowerCase()
  if (!raw) return fallback
  return TRUTHY.has(raw)
}

export function envFlagNotZero(name: string, fallback = true): boolean {
  const raw = (process.env[name] ?? '').trim()
  if (!raw) return fallback
  return raw !== '0'
}

export function envInt(name: string, fallback: number): number {
  const raw = (process.env[name] ?? '').trim()
  if (!raw) return fallback
  const value = Number(raw)
  return Number.isFinite(value) ? value : fallback
}

/** 已登记的服务端变量。未登记但形如 OPS_AGENT_* 的变量会在启动时告警。 */
export const KNOWN_SERVER_ENV = new Set([
  'OPS_AGENT_ACTOR_ID',
  'OPS_AGENT_AGENT_CLIENT',
  'OPS_AGENT_ALLOWED_HOSTS',
  'OPS_AGENT_ALLOW_CHECKPOINT_RESTORE',
  'OPS_AGENT_ALLOW_PRIVATE_CUSTOM_TOOLS',
  'OPS_AGENT_API',
  'OPS_AGENT_API_KEY',
  'OPS_AGENT_API_TOKEN',
  'OPS_AGENT_APPROVAL_CONTEXT_TOKENS',
  'OPS_AGENT_BACKUP_AUTO_CLEANUP',
  'OPS_AGENT_BACKUP_AUTO_CLEANUP_INTERVAL_HOURS',
  'OPS_AGENT_BROWSE_ROOTS',
  'OPS_AGENT_CONTAINER',
  'OPS_AGENT_CONTEXT_REF_DIR',
  'OPS_AGENT_DATA_DIR',
  'OPS_AGENT_DB',
  'OPS_AGENT_DESKTOP',
  'OPS_AGENT_DEVICE_ID',
  'OPS_AGENT_DISABLE_API_AUTH',
  'OPS_AGENT_ENV_FILE',
  'OPS_AGENT_HOST',
  'OPS_AGENT_KNOWLEDGE_DIR',
  'OPS_AGENT_MEMORY_ADMIN',
  'OPS_AGENT_MEMORY_DB',
  'OPS_AGENT_MEMORY_INTERVAL_MS',
  'OPS_AGENT_MEMORY_MIRROR_DIR',
  'OPS_AGENT_MEMORY_WATCH',
  'OPS_AGENT_MONITORING_NOTIFICATION_COOLDOWN_MINUTES',
  'OPS_AGENT_PORT',
  'OPS_AGENT_PUBLIC_URL',
  'OPS_AGENT_RECORD_ENTRY',
  'OPS_AGENT_RUN_STALL_SECONDS',
  'OPS_AGENT_SCHEMA',
  'OPS_AGENT_SETTINGS_KEY',
  'OPS_AGENT_SSH_CONFIG',
  'OPS_AGENT_STORAGE',
  'OPS_AGENT_SYSTEM_PROMPT',
  'OPS_AGENT_TRUST_PROXY',
  'OPS_AGENT_TSSH',
  'OPS_AGENT_WASM_DIR',
  'OPS_AGENT_WEBUI_DIR',
  'OPS_AGENT_WORKER',
  'OPS_AGENT_WORKER_CONCURRENCY',
])

export interface EnvIssue {
  level: 'fatal' | 'warn'
  code: string
  message: string
  hint?: string
}

export interface ServerEnv {
  mode: RuntimeMode
  container: boolean
  host: string
  port: number
  dataDir: string | null
  publicUrl: string | null
  trustProxy: boolean
  disableApiAuth: boolean
  allowedHosts: string[]
}

/**
 * 判定 `OPS_AGENT_DISABLE_API_AUTH` 在什么条件下必须拒绝启动。
 *
 * 阈值：用户可能把这个变量留在 shell profile 或 .env 里，桌面单机使用也就算了；
 * 但只要脱离"本机回环 + 非容器"这个最窄场景，它就是裸奔开关，必须 fatal。
 */
export const DISABLE_API_AUTH_FATAL_CODES = {
  container: 'disable-api-auth-in-container',
  nonLoopback: 'disable-api-auth-on-non-loopback',
} as const

export function readServerEnv(): ServerEnv {
  const publicUrlRaw = (process.env.OPS_AGENT_PUBLIC_URL ?? '').trim()
  const allowedHosts = (process.env.OPS_AGENT_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)

  return {
    mode: runtimeMode(),
    container: isContainerRuntime(),
    host: (process.env.OPS_AGENT_HOST ?? '127.0.0.1').trim() || '127.0.0.1',
    port: envInt('OPS_AGENT_PORT', 8787),
    dataDir: (process.env.OPS_AGENT_DATA_DIR ?? '').trim() || null,
    publicUrl: publicUrlRaw || null,
    trustProxy: envBool('OPS_AGENT_TRUST_PROXY', false),
    disableApiAuth: envBool('OPS_AGENT_DISABLE_API_AUTH', false),
    allowedHosts,
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost'])

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase())
}

/**
 * 校验环境变量组合。返回的 `fatal` 项应由调用方在启动早期终止进程。
 */
export function validateServerEnv(env: ServerEnv = readServerEnv()): EnvIssue[] {
  const issues: EnvIssue[] = []

  if (env.disableApiAuth) {
    if (env.container) {
      issues.push({
        level: 'fatal',
        code: DISABLE_API_AUTH_FATAL_CODES.container,
        message: 'OPS_AGENT_DISABLE_API_AUTH 不能在容器内启用',
        hint:
          '容器里的端口映射会把服务暴露给宿主机以外的来源，此时关闭认证等于允许任意人执行操作。' +
          '请删除该变量；本地调试请直接在本机运行进程，而不是通过容器。',
      })
    } else if (!isLoopbackHost(env.host)) {
      issues.push({
        level: 'fatal',
        code: DISABLE_API_AUTH_FATAL_CODES.nonLoopback,
        message: `OPS_AGENT_DISABLE_API_AUTH 只能配合回环监听使用（当前 OPS_AGENT_HOST=${env.host}）`,
        hint:
          '关闭认证又监听非回环地址，等于把控制台开放给整个局域网/公网。' +
          '请改用 OPS_AGENT_API_TOKEN 或设置管理员密码。',
      })
    } else if (env.mode === 'server') {
      issues.push({
        level: 'warn',
        code: 'disable-api-auth-server-mode',
        message: 'OPS_AGENT_DISABLE_API_AUTH 生效中：当前没有任何认证保护（仅回环可访问）',
        hint: '如需长期运行，请设置 OPS_AGENT_API_TOKEN 后移除该变量。',
      })
    }
  }

  if (env.publicUrl) {
    let parsed: URL | null = null
    try {
      parsed = new URL(env.publicUrl)
    } catch {
      issues.push({
        level: 'fatal',
        code: 'public-url-invalid',
        message: `OPS_AGENT_PUBLIC_URL 不是合法 URL：${env.publicUrl}`,
        hint: '应形如 https://youji.example.com',
      })
    }
    if (parsed && parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      issues.push({
        level: 'fatal',
        code: 'public-url-protocol',
        message: `OPS_AGENT_PUBLIC_URL 协议不受支持：${parsed.protocol}`,
        hint: '只允许 http:// 或 https://；对外提供服务请使用 https://',
      })
    }
    if (parsed?.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
      issues.push({
        level: 'warn',
        code: 'public-url-insecure',
        message: `OPS_AGENT_PUBLIC_URL 使用明文 HTTP：${env.publicUrl}`,
        hint: '公网地址应配置 HTTPS（反向代理终结 TLS），否则凭据会明文传输。',
      })
    }
  }

  if (!Number.isInteger(env.port) || env.port < 1 || env.port > 65535) {
    issues.push({
      level: 'fatal',
      code: 'port-invalid',
      message: `OPS_AGENT_PORT 不在合法范围：${process.env.OPS_AGENT_PORT}`,
      hint: '取值范围 1-65535。',
    })
  }

  // 监听非回环但没有配置任何允许的 Host：多半是忘了配，提示但不阻断（兼容直接 IP 访问）。
  if (!isLoopbackHost(env.host) && env.allowedHosts.length === 0) {
    issues.push({
      level: 'warn',
      code: 'allowed-hosts-empty',
      message: `服务监听在 ${env.host}，但未配置 OPS_AGENT_ALLOWED_HOSTS`,
      hint:
        '若通过域名访问，请把域名加入 OPS_AGENT_ALLOWED_HOSTS（防止 DNS Rebinding）；' +
        '直接用 IP 访问可忽略本条。',
    })
  }

  return issues
}

/** 未登记的 OPS_AGENT_* 变量：多半是拼写错误或已废弃，提示用。 */
export function unknownEnvWarnings(): string[] {
  const unknown: string[] = []
  for (const key of Object.keys(process.env)) {
    if (!key.startsWith('OPS_AGENT_')) continue
    // 测试与内部变量统一放宽：以 TEST_ 开头的不在契约内。
    if (key.startsWith('OPS_AGENT_TEST_')) continue
    if (!KNOWN_SERVER_ENV.has(key)) unknown.push(key)
  }
  return unknown.sort()
}

function maskSecret(value: string): string {
  if (value.length <= 8) return '***'
  return `${value.slice(0, 4)}…${value.slice(-2)}（共 ${value.length} 字符）`
}

/** 启动摘要：脱敏，仅输出"生效了什么"，便于用户贴日志排障。 */
export function describeServerEnv(env: ServerEnv = readServerEnv()): string[] {
  // 明确区分"监听范围"和"Host 白名单"，避免读成"服务只对回环开放"。
  const reach = isLoopbackHost(env.host)
    ? '仅本机可连'
    : '本机外也可连（需确保已启用认证）'
  const hostAllowlist = env.allowedHosts.length
    ? env.allowedHosts.join(', ')
    : '未设置（只接受回环 Host 头）'

  const lines = [
    `模式          ${env.mode}${env.container ? '（容器）' : ''}`,
    `监听          ${env.host}:${env.port}  — ${reach}`,
    `数据目录      ${env.dataDir ?? '(默认 ~/.ops-agent)'}`,
    `公网地址      ${env.publicUrl ?? '(未配置)'}`,
    `反向代理      ${env.trustProxy ? '信任 X-Forwarded-*' : '不信任转发头'}`,
    `Host 白名单   ${hostAllowlist}`,
  ]
  if (env.disableApiAuth) {
    lines.push('API 认证      已关闭（OPS_AGENT_DISABLE_API_AUTH）')
  } else if ((process.env.OPS_AGENT_API_TOKEN ?? '').trim()) {
    lines.push(`API 认证      Bearer token（env）${maskSecret((process.env.OPS_AGENT_API_TOKEN ?? '').trim())}`)
  } else {
    lines.push('API 认证      Bearer token（数据目录内的 api-token 文件）')
  }
  return lines
}

export interface ReportOptions {
  /** 是否打印"未登记变量"提示。CLI 子命令可关掉以免噪音。 */
  includeUnknown?: boolean
  log?: (message: string) => void
}

/**
 * 启动期统一入口：校验 + 打印摘要 + 遇 fatal 抛错。
 * 调用方负责把抛出的错误转成非零退出码。
 */
export function applyServerEnvGuard(options: ReportOptions = {}): ServerEnv {
  const log = options.log ?? ((message: string) => console.log(message))
  const env = readServerEnv()
  const issues = validateServerEnv(env)

  const fatal = issues.filter((issue) => issue.level === 'fatal')
  if (fatal.length > 0) {
    const detail = fatal
      .map((issue) => `  ✖ ${issue.message}${issue.hint ? `\n    → ${issue.hint}` : ''}`)
      .join('\n')
    throw new Error(`启动被拒绝，请修正以下配置：\n${detail}`)
  }

  const warnings = issues.filter((issue) => issue.level === 'warn')
  for (const issue of warnings) {
    log(`[env] ⚠ ${issue.message}${issue.hint ? `\n       → ${issue.hint}` : ''}`)
  }

  if (options.includeUnknown !== false) {
    const unknown = unknownEnvWarnings()
    if (unknown.length > 0) {
      log(`[env] ⚠ 未识别的环境变量（可能是拼写错误）：${unknown.join(', ')}`)
    }
  }

  return env
}
