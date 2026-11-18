/**
 * OpenSSH known_hosts 纯函数：指纹、条目拼装、解析与主机密钥校验。
 *
 * 与 Python 侧 ops_agent.ssh_chain 的口径保持一致：
 * - 端口不是 22 时主机名写成 `[host]:port`；
 * - 同一 host:port 下按 keyType 精确比对，不存在可接受的「不同类型」兜底；
 * - 没有记录时按 TOFU（首次信任）策略决定是否放行。
 *
 * 这里只做文本处理与哈希，不读文件、不建立连接、不写 known_hosts。
 */

import { createHash } from 'node:crypto'

const DEFAULT_SSH_PORT = 22
const MIN_PORT = 1
const MAX_PORT = 65535
const ALGORITHM = 'sha256'

/** 公钥 blob 的 base64：允许省略结尾的 '='，便于跨实现比对。 */
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/

/** OpenSSH 的证书/吊销标记行，本模块不把它们当作普通主机密钥。 */
const MARKER_PREFIX = '@'

export type HostKeyStatus = 'unknown' | 'match' | 'mismatch' | 'unknown_key_type'

export interface KnownHostEntry {
  /** 1-based 行号，便于回写与日志定位。 */
  line: number
  /** host 字段按逗号拆分后的原始 token（可能含 [host]:port）。 */
  hosts: string[]
  /** 第一个 token 解析出的主机名；hashed 条目为原始哈希字段。 */
  host: string
  /** 第一个 token 解析出的端口，缺省 22。 */
  port: number
  keyType: string
  publicKeyBase64: string
  /** `|1|salt|hash` 形式的哈希主机名，无法按明文匹配。 */
  hashed: boolean
  raw: string
}

export interface HostKeyEvaluation {
  status: HostKeyStatus
  accept: boolean
  /** 本次待校验公钥的 SHA256 指纹。 */
  fingerprint: string
  keyType: string
  /** 该 host:port 已记录的所有 keyType，按出现顺序去重。 */
  knownKeyTypes: string[]
  /** 该 host:port 命中的条目（已排除 hashed）。 */
  entries: KnownHostEntry[]
}

function normalizeBase64(publicKeyBase64: string): string {
  return publicKeyBase64.trim().replace(/\s+/g, '')
}

function assertPort(port: number): number {
  if (!Number.isInteger(port) || port < MIN_PORT || port > MAX_PORT) {
    throw new Error(`端口必须是 ${MIN_PORT}-${MAX_PORT} 之间的整数：${port}`)
  }
  return port
}

/**
 * sha256 指纹，格式与 `ssh-keygen -lf` 的 SHA256 列一致：
 * `SHA256:` + 标准 base64（去掉 `=` 填充）。
 */
export function fingerprintSha256(publicKeyBase64: string): string {
  const normalized = normalizeBase64(publicKeyBase64)
  if (!BASE64_RE.test(normalized)) {
    throw new Error(`公钥不是合法的 base64：${publicKeyBase64}`)
  }
  const digest = createHash(ALGORITHM).update(Buffer.from(normalized, 'base64')).digest('base64')
  return `SHA256:${digest.replace(/=+$/, '')}`
}

/** 主机名字段：端口 22 省略，其余写成 `[host]:port`。 */
export function formatKnownHostName(host: string, port: number = DEFAULT_SSH_PORT): string {
  const name = host.trim()
  if (name === '') {
    throw new Error('host 不能为空')
  }
  assertPort(port)
  return port === DEFAULT_SSH_PORT ? name : `[${name}]:${port}`
}

/** 生成一行 known_hosts 记录（不含换行）。 */
export function formatKnownHostEntry(
  host: string,
  port: number,
  keyType: string,
  publicKeyBase64: string,
): string {
  const type = keyType.trim()
  if (type === '' || /\s/.test(type)) {
    throw new Error(`keyType 不能为空或包含空白：${keyType}`)
  }
  const base64 = normalizeBase64(publicKeyBase64)
  if (!BASE64_RE.test(base64)) {
    throw new Error(`公钥不是合法的 base64：${publicKeyBase64}`)
  }
  return `${formatKnownHostName(host, port)} ${type} ${base64}`
}

/** 解析 `[host]:port` / `host` 形式的单个主机名 token。 */
function splitHostNameToken(token: string): { host: string; port: number } {
  if (token.startsWith('[')) {
    const close = token.indexOf(']')
    if (close < 0) {
      return { host: token, port: DEFAULT_SSH_PORT }
    }
    const host = token.slice(1, close)
    const rest = token.slice(close + 1)
    if (host !== '' && rest.startsWith(':')) {
      const raw = rest.slice(1)
      const port = Number(raw)
      if (/^\d+$/.test(raw) && port >= MIN_PORT && port <= MAX_PORT) {
        return { host, port }
      }
    }
    return { host: host === '' ? token : host, port: DEFAULT_SSH_PORT }
  }

  const colon = token.indexOf(':')
  // 无冒号，或出现多个冒号（裸 IPv6），整体视为主机名。
  if (colon < 0 || token.indexOf(':', colon + 1) >= 0) {
    return { host: token, port: DEFAULT_SSH_PORT }
  }
  const raw = token.slice(colon + 1)
  const port = Number(raw)
  if (!/^\d+$/.test(raw) || port < MIN_PORT || port > MAX_PORT) {
    return { host: token, port: DEFAULT_SSH_PORT }
  }
  return { host: token.slice(0, colon), port }
}

/**
 * 解析 known_hosts 文本。
 * 注释（#）、空行、字段不足的行以及 @cert-authority/@revoked 标记行被忽略；
 * `|1|` 哈希主机名保留在结果里并标记 hashed，供上层提示「无法校验」。
 */
export function parseKnownHosts(text: string): KnownHostEntry[] {
  const entries: KnownHostEntry[] = []

  text.split(/\r?\n/).forEach((rawLine, index) => {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) {
      return
    }

    const tokens = line.split(/\s+/)
    const head = tokens[0]
    if (head === undefined || head.startsWith(MARKER_PREFIX)) {
      return
    }
    const keyType = tokens[1]
    const publicKeyBase64 = tokens[2]
    if (keyType === undefined || publicKeyBase64 === undefined || tokens.length < 3) {
      return
    }

    const hashed = head.startsWith('|1|')
    const hosts = hashed ? [head] : head.split(',').filter((item) => item !== '')
    if (hosts.length === 0) {
      return
    }
    const first = hosts[0]
    if (first === undefined) {
      return
    }
    const { host, port } = splitHostNameToken(first)

    entries.push({
      line: index + 1,
      hosts,
      host,
      port,
      keyType,
      publicKeyBase64,
      hashed,
      raw: line,
    })
  })

  return entries
}

function matchesHostName(token: string, host: string, port: number): boolean {
  const parsed = splitHostNameToken(token)
  return parsed.port === port && parsed.host.toLowerCase() === host
}

/**
 * 取出与 host:port 匹配的明文条目。
 * 哈希条目（`|1|`）无法离线比对，因此不参与匹配。
 */
export function findHostKeys(
  text: string,
  host: string,
  port: number = DEFAULT_SSH_PORT,
): KnownHostEntry[] {
  const target = host.trim().toLowerCase()
  if (target === '') {
    return []
  }
  assertPort(port)
  return parseKnownHosts(text).filter(
    (entry) => !entry.hashed && entry.hosts.some((token) => matchesHostName(token, target, port)),
  )
}

export interface EvaluateHostKeyOptions {
  knownHosts: string
  host: string
  port?: number
  keyType: string
  publicKeyBase64: string
  /** 首次连接（无记录）时是否接受并准备记录，默认 true。 */
  trustOnFirstUse?: boolean
}

/**
 * 判定一次主机密钥校验的结果。
 *
 * - 无记录 + TOFU：unknown / 接受；
 * - 无记录 + 关闭 TOFU：unknown / 拒绝；
 * - 同 keyType 且指纹一致：match / 接受；
 * - 同 keyType 但指纹不同：mismatch / 拒绝（可能是中间人或重装）；
 * - 只有其他 keyType：unknown_key_type / 拒绝（不做跨类型兜底）。
 */
export function evaluateHostKey(options: EvaluateHostKeyOptions): HostKeyEvaluation {
  const port = options.port ?? DEFAULT_SSH_PORT
  const keyType = options.keyType.trim()
  const trustOnFirstUse = options.trustOnFirstUse ?? true
  const fingerprint = fingerprintSha256(options.publicKeyBase64)
  const entries = findHostKeys(options.knownHosts, options.host, port)
  const knownKeyTypes = [...new Set(entries.map((entry) => entry.keyType))]

  const base = {
    fingerprint,
    keyType,
    knownKeyTypes,
    entries,
  }

  if (entries.length === 0) {
    return { ...base, status: 'unknown', accept: trustOnFirstUse }
  }

  const sameType = entries.filter((entry) => entry.keyType === keyType)
  if (sameType.length === 0) {
    return { ...base, status: 'unknown_key_type', accept: false }
  }

  const matched = sameType.some((entry) => fingerprintSha256(entry.publicKeyBase64) === fingerprint)
  return {
    ...base,
    status: matched ? 'match' : 'mismatch',
    accept: matched,
  }
}
