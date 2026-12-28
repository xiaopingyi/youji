import { execFileSync } from 'node:child_process'
import dns from 'node:dns'
import net from 'node:net'
import os from 'node:os'
import tls from 'node:tls'

import { Agent, ProxyAgent, fetch as undiciFetch, type Dispatcher } from 'undici'
import { SocksClient } from 'socks'

import {
  deleteSecret,
  getAppSettings,
  getSecret,
  normalizeProviderProxyMode,
  upsertAppSettings,
  upsertSecret,
  type OpsDatabase,
  type ProviderProxyMode,
} from '@ops-agent/core-db'

export { normalizeProviderProxyMode }
export type { ProviderProxyMode }

export type ProxyMode = 'system' | 'custom' | 'direct'

export interface OutboundProxyConfig {
  mode: ProxyMode
  url: string
  username: string
  password: string
  noProxy: string
}

export interface ParsedProxyUrl {
  cleanUrl: string
  protocol: 'http:' | 'https:' | 'socks5:' | 'socks5h:'
  host: string
  port: number
  username: string
  password: string
}

export interface SystemProxyInfo {
  url: string | null
  noProxy: string
  source: 'env' | 'macos' | 'windows' | 'none'
}

export interface ProxyTestResult {
  ok: boolean
  mode: ProxyMode
  effective_proxy: string | null
  target_url: string
  status?: number
  latency_ms: number
  error?: string
}

export const PROXY_SECRET_REF = 'secret://proxy/default/password'
const DEFAULT_TEST_URL = 'https://www.cloudflare.com/cdn-cgi/trace'
const SYSTEM_PROXY_TTL_MS = 10_000

const VALID_MODES = new Set<ProxyMode>(['system', 'custom', 'direct'])

export function normalizeProxyMode(value: unknown): ProxyMode {
  const s = String(value ?? '').trim().toLowerCase()
  return VALID_MODES.has(s as ProxyMode) ? (s as ProxyMode) : 'direct'
}

/**
 * 解析并规范化代理地址：
 * - 支持 http://、https://、socks5://、socks5h://（省略协议时默认按 http:// 处理）
 * - 如果 URL 内嵌了 user:pass@，自动拆出账密，返回不含明文密码的 cleanUrl
 */
export function parseProxyUrl(
  rawUrl: string,
  explicitUsername = '',
  explicitPassword = '',
): ParsedProxyUrl {
  const trimmed = rawUrl.trim()
  if (!trimmed) throw new Error('代理地址不能为空')
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `http://${trimmed}`
  let parsed: URL
  try {
    parsed = new URL(withScheme)
  } catch {
    throw new Error('代理地址格式无效，例如 http://127.0.0.1:7897 或 socks5://127.0.0.1:1080')
  }
  const protocol = parsed.protocol.toLowerCase()
  if (
    protocol !== 'http:' &&
    protocol !== 'https:' &&
    protocol !== 'socks5:' &&
    protocol !== 'socks5h:'
  ) {
    throw new Error(`不支持的代理协议 ${parsed.protocol}，请使用 http://、https:// 或 socks5://`)
  }
  if (!parsed.hostname) throw new Error('代理地址缺少主机名')
  const defaultPort =
    protocol === 'https:' ? 443 : protocol === 'http:' ? 80 : 1080
  const port = parsed.port ? Number(parsed.port) : defaultPort
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`代理端口无效：${parsed.port}`)
  }
  const urlUser = parsed.username ? decodeURIComponent(parsed.username) : ''
  const urlPass = parsed.password ? decodeURIComponent(parsed.password) : ''
  const username = explicitUsername.trim() || urlUser
  const password = explicitPassword || urlPass
  const hostPart = parsed.hostname.includes(':') ? `[${parsed.hostname}]` : parsed.hostname
  const cleanUrl = `${protocol}//${hostPart}:${port}`
  return {
    cleanUrl,
    protocol,
    host: parsed.hostname,
    port,
    username,
    password,
  }
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null
    const num = Number(part)
    if (num < 0 || num > 255) return null
    value = (value << 8) | num
  }
  return value >>> 0
}

function matchesCidr(ip: string, cidr: string): boolean {
  const [netIp, prefixStr] = cidr.split('/')
  if (!netIp || !prefixStr) return false
  const prefix = Number(prefixStr)
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false
  const target = ipv4ToInt(ip)
  const base = ipv4ToInt(netIp)
  if (target === null || base === null) return false
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  return (target & mask) === (base & mask)
}

const LOCAL_INTERFACES_TTL_MS = 10_000
let cachedInterfaceCidrs: { at: number; cidrs: string[] } | null = null
let testInterfaceCidrsOverride: string[] | null = null

/** 仅用于测试：注入模拟本机网卡/VPN 子网列表，传 null 恢复读取真实网卡。 */
export function setLocalInterfaceCidrsForTest(cidrs: string[] | null): void {
  testInterfaceCidrsOverride = cidrs
  cachedInterfaceCidrs = null
}

function netmaskToPrefix(netmask: string): number | null {
  const value = ipv4ToInt(netmask)
  if (value === null) return null
  let prefix = 0
  let seenZero = false
  for (let bit = 31; bit >= 0; bit--) {
    const isOne = ((value >>> bit) & 1) === 1
    if (isOne) {
      if (seenZero) return null
      prefix++
    } else {
      seenZero = true
    }
  }
  return prefix
}

function getLocalInterfaceCidrs(): string[] {
  if (testInterfaceCidrsOverride !== null) return testInterfaceCidrsOverride
  const now = Date.now()
  if (cachedInterfaceCidrs && now - cachedInterfaceCidrs.at < LOCAL_INTERFACES_TTL_MS) {
    return cachedInterfaceCidrs.cidrs
  }
  const cidrs = new Set<string>()
  try {
    const interfaces = os.networkInterfaces()
    for (const entries of Object.values(interfaces)) {
      if (!entries) continue
      for (const entry of entries) {
        if (!entry || entry.internal) continue
        if (entry.family !== 'IPv4' && (entry.family as unknown) !== 4) continue
        let cidr = entry.cidr || ''
        if (!cidr && entry.address && entry.netmask) {
          const prefix = netmaskToPrefix(entry.netmask)
          if (prefix !== null) cidr = `${entry.address}/${prefix}`
        }
        const [, prefixStr] = cidr.split('/')
        const prefix = Number(prefixStr)
        // 跳过 0.0.0.0/0 等过宽路由掩码，只保留实际直连子网（/8 ~ /32）
        if (cidr && Number.isInteger(prefix) && prefix >= 8 && prefix <= 32) {
          cidrs.add(cidr)
        }
      }
    }
  } catch {
    // 读取网卡失败时退回静态保留网段，不影响正常请求
  }
  const list = [...cidrs]
  cachedInterfaceCidrs = { at: now, cidrs: list }
  return list
}

function isPrivateIpv4(ip: string): boolean {
  if (
    matchesCidr(ip, '127.0.0.0/8') ||
    matchesCidr(ip, '10.0.0.0/8') ||
    matchesCidr(ip, '100.64.0.0/10') ||
    matchesCidr(ip, '172.16.0.0/12') ||
    matchesCidr(ip, '192.168.0.0/16') ||
    matchesCidr(ip, '169.254.0.0/16') ||
    matchesCidr(ip, '0.0.0.0/8') ||
    matchesCidr(ip, '224.0.0.0/4') ||
    matchesCidr(ip, '240.0.0.0/4')
  ) {
    return true
  }
  for (const cidr of getLocalInterfaceCidrs()) {
    if (matchesCidr(ip, cidr)) return true
  }
  return false
}

/** 判断 IP 字面量是否属于本机/内网/保留网段（含 IPv4 映射的 IPv6）。 */
export function isPrivateIpAddress(raw: string): boolean {
  const ip = raw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '')
  if (!ip) return true
  if (net.isIPv4(ip)) return isPrivateIpv4(ip)
  if (net.isIPv6(ip)) {
    if (ip === '::1' || ip === '::') return true
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)
    if (mapped?.[1]) return isPrivateIpv4(mapped[1])
    if (/^(?:fc|fd)[0-9a-f]{0,2}:/i.test(ip)) return true
    if (/^fe[89ab][0-9a-f]?:/i.test(ip)) return true
    return false
  }
  return false
}

export function isPrivateNetworkHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!lower) return true
  // 无点号的单段主机名（如 localhost、局域网主机名、Tailscale MagicDNS 短名）不可能是公网域名，默认直连
  if (!lower.includes('.') && !lower.includes(':')) {
    return true
  }
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.lan') ||
    lower.endsWith('.internal') ||
    lower.endsWith('.ts.net') ||
    lower.endsWith('.home.arpa')
  ) {
    return true
  }
  if (net.isIP(lower)) return isPrivateIpAddress(lower)
  return false
}

type DnsLookupResult = Array<{ address: string; family?: number }>
type DnsLookup = (hostname: string) => Promise<DnsLookupResult>

const DNS_CACHE_TTL_MS = 60_000
const DNS_FAILURE_TTL_MS = 10_000
const DNS_CACHE_MAX = 500
const dnsCache = new Map<string, { at: number; private: boolean; ttl: number }>()
let dnsLookupOverride: DnsLookup | null = null

/** 仅用于测试：注入模拟 DNS 解析结果，传 null 恢复真实解析。 */
export function setDnsLookupForTest(lookup: DnsLookup | null): void {
  dnsLookupOverride = lookup
  dnsCache.clear()
}

async function defaultDnsLookup(hostname: string): Promise<DnsLookupResult> {
  const rows = await dns.promises.lookup(hostname, { all: true, verbatim: true })
  return rows.map((row) => ({ address: row.address, family: row.family }))
}

/**
 * 域名解析到内网/本机地址时也自动直连（例如公司内网域名 aibase.caict.ac.cn → 10.19.16.38）。
 * 解析失败时返回 false，交给代理端解析，避免误伤只能通过代理访问的域名。
 */
export async function resolvesToPrivateNetwork(hostname: string): Promise<boolean> {
  const key = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '')
  if (!key) return true
  if (isPrivateNetworkHost(key)) return true
  if (net.isIP(key)) return false
  const now = Date.now()
  const cached = dnsCache.get(key)
  if (cached && now - cached.at < cached.ttl) return cached.private
  let isPrivate = false
  let ttl = DNS_CACHE_TTL_MS
  try {
    const rows = await (dnsLookupOverride ?? defaultDnsLookup)(key)
    isPrivate = rows.some((row) => isPrivateIpAddress(row.address))
  } catch {
    isPrivate = false
    ttl = DNS_FAILURE_TTL_MS
  }
  if (dnsCache.size >= DNS_CACHE_MAX) {
    const oldest = dnsCache.keys().next().value
    if (oldest) dnsCache.delete(oldest)
  }
  dnsCache.set(key, { at: now, private: isPrivate, ttl })
  return isPrivate
}

export function shouldBypassProxy(targetUrl: string, noProxyRaw = ''): boolean {
  let parsed: URL
  try {
    parsed = new URL(targetUrl)
  } catch {
    return true
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!hostname || isPrivateNetworkHost(hostname)) return true
  const targetPort =
    parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
  const entries = noProxyRaw
    .split(/[\s,;]+/)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)

  for (const rawEntry of entries) {
    if (rawEntry === '*') return true
    if (rawEntry.includes('/') && matchesCidr(hostname, rawEntry)) return true
    // 通配符网段，例如 192.168.* 或 *.local
    if (rawEntry.includes('*')) {
      const escaped = rawEntry.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
      if (new RegExp(`^${escaped}$`, 'i').test(hostname)) return true
      continue
    }
    const [rawHost, rawPort] = rawEntry.startsWith('[')
      ? [rawEntry.replace(/^\[|\]$/g, ''), '']
      : rawEntry.split(':')
    if (rawPort && rawPort !== targetPort) continue
    const hostPattern = (rawHost ?? '').replace(/^\./, '')
    if (!hostPattern) continue
    if (hostname === hostPattern || hostname.endsWith(`.${hostPattern}`)) return true
  }
  return false
}

/** 同步规则（本机/内网字面量、NO_PROXY）之外，再检查域名解析结果是否落在内网。 */
export async function shouldBypassProxyAsync(targetUrl: string, noProxyRaw = ''): Promise<boolean> {
  if (shouldBypassProxy(targetUrl, noProxyRaw)) return true
  let parsed: URL
  try {
    parsed = new URL(targetUrl)
  } catch {
    return true
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!hostname || net.isIP(hostname)) return false
  return resolvesToPrivateNetwork(hostname)
}

let cachedSystemProxy: { at: number; info: SystemProxyInfo } | null = null

export function detectSystemProxy(options: { forceRefresh?: boolean } = {}): SystemProxyInfo {
  const now = Date.now()
  if (
    !options.forceRefresh &&
    cachedSystemProxy &&
    now - cachedSystemProxy.at < SYSTEM_PROXY_TTL_MS
  ) {
    return cachedSystemProxy.info
  }

  const envNoProxy = process.env.NO_PROXY || process.env.no_proxy || ''
  const envUrl =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy ||
    ''
  if (envUrl.trim()) {
    const info: SystemProxyInfo = {
      url: envUrl.trim(),
      noProxy: envNoProxy.trim(),
      source: 'env',
    }
    cachedSystemProxy = { at: now, info }
    return info
  }

  if (process.platform === 'darwin') {
    try {
      const raw = execFileSync('scutil', ['--proxy'], {
        encoding: 'utf8',
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      const kv = new Map<string, string>()
      const exceptions: string[] = []
      let inExceptions = false
      for (const line of raw.split('\n')) {
        if (line.includes('ExceptionsList')) {
          inExceptions = true
          continue
        }
        if (inExceptions) {
          if (line.includes('}')) {
            inExceptions = false
            continue
          }
          const match = /^\s*\d+\s*:\s*(.+)$/.exec(line)
          if (match?.[1]) exceptions.push(match[1].trim())
          continue
        }
        const pair = /^\s*([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(line)
        if (pair?.[1] && pair[2]) kv.set(pair[1], pair[2].trim())
      }
      let url: string | null = null
      if (kv.get('HTTPSEnable') === '1' && kv.get('HTTPSProxy') && kv.get('HTTPSPort')) {
        url = `http://${kv.get('HTTPSProxy')}:${kv.get('HTTPSPort')}`
      } else if (kv.get('HTTPEnable') === '1' && kv.get('HTTPProxy') && kv.get('HTTPPort')) {
        url = `http://${kv.get('HTTPProxy')}:${kv.get('HTTPPort')}`
      } else if (kv.get('SOCKSEnable') === '1' && kv.get('SOCKSProxy') && kv.get('SOCKSPort')) {
        url = `socks5://${kv.get('SOCKSProxy')}:${kv.get('SOCKSPort')}`
      }
      const info: SystemProxyInfo = {
        url,
        noProxy: [envNoProxy, ...exceptions].filter(Boolean).join(','),
        source: url ? 'macos' : 'none',
      }
      cachedSystemProxy = { at: now, info }
      return info
    } catch {
      // 无法读取系统代理时回退直连
    }
  }

  if (process.platform === 'win32') {
    try {
      const raw = execFileSync(
        'reg',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] },
      )
      const enabled = /ProxyEnable\s+REG_DWORD\s+0x1/i.test(raw)
      const serverMatch = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(raw)
      const overrideMatch = /ProxyOverride\s+REG_SZ\s+(.+)/i.exec(raw)
      let url: string | null = null
      if (enabled && serverMatch?.[1]) {
        const rawServer = serverMatch[1].trim()
        if (rawServer.includes('=')) {
          const map = new Map<string, string>()
          for (const part of rawServer.split(';')) {
            const [k, v] = part.split('=')
            if (k && v) map.set(k.trim().toLowerCase(), v.trim())
          }
          const picked = map.get('https') || map.get('http') || map.get('socks')
          if (picked) {
            url = map.has('https') || map.has('http') ? `http://${picked}` : `socks5://${picked}`
          }
        } else {
          url = /^[a-zA-Z]+:\/\//.test(rawServer) ? rawServer : `http://${rawServer}`
        }
      }
      const winNoProxy = (overrideMatch?.[1] ?? '')
        .replace(/<local>/gi, 'localhost,127.0.0.1,::1')
        .replace(/;/g, ',')
      const info: SystemProxyInfo = {
        url,
        noProxy: [envNoProxy, winNoProxy].filter(Boolean).join(','),
        source: url ? 'windows' : 'none',
      }
      cachedSystemProxy = { at: now, info }
      return info
    } catch {
      // 忽略注册表读取异常
    }
  }

  const info: SystemProxyInfo = { url: null, noProxy: envNoProxy.trim(), source: 'none' }
  cachedSystemProxy = { at: now, info }
  return info
}

function createSocksDispatcher(parsed: ParsedProxyUrl): Dispatcher {
  return new Agent({
    connectTimeout: 30_000,
    headersTimeout: 0,
    bodyTimeout: 0,
    connect(options, callback) {
      const targetHost = String(options.hostname || '').replace(/^\[|\]$/g, '')
      const targetPort = Number(options.port) || (options.protocol === 'https:' ? 443 : 80)
      SocksClient.createConnection({
        proxy: {
          host: parsed.host,
          port: parsed.port,
          type: 5,
          ...(parsed.username ? { userId: parsed.username } : {}),
          ...(parsed.password ? { password: parsed.password } : {}),
        },
        command: 'connect',
        destination: { host: targetHost, port: targetPort },
        timeout: 30_000,
      })
        .then(({ socket }) => {
          if (options.protocol === 'https:') {
            const tlsSocket = tls.connect({
              socket,
              servername: net.isIP(targetHost) ? undefined : targetHost,
              rejectUnauthorized: true,
            })
            tlsSocket.once('secureConnect', () => callback(null, tlsSocket))
            tlsSocket.once('error', (err) => callback(err, null))
          } else {
            callback(null, socket)
          }
        })
        .catch((err) => {
          callback(err instanceof Error ? err : new Error(String(err)), null)
        })
    },
  })
}

export function createDispatcherForProxy(parsed: ParsedProxyUrl): Dispatcher {
  if (parsed.protocol === 'socks5:' || parsed.protocol === 'socks5h:') {
    return createSocksDispatcher(parsed)
  }
  const hasAuth = Boolean(parsed.username || parsed.password)
  const token = hasAuth
    ? `Basic ${Buffer.from(`${parsed.username}:${parsed.password}`).toString('base64')}`
    : undefined
  return new ProxyAgent({
    uri: parsed.cleanUrl,
    ...(token ? { token } : {}),
    connectTimeout: 30_000,
    headersTimeout: 0,
    bodyTimeout: 0,
    requestTls: { timeout: 30_000 },
    proxyTls: { timeout: 30_000 },
  })
}

export function loadProxyConfigFromDb(
  db: OpsDatabase,
  decrypt?: (ciphertext: string) => string,
): OutboundProxyConfig {
  const row = getAppSettings(db)
  let password = ''
  const secret = getSecret(db, PROXY_SECRET_REF)
  if (secret && decrypt) {
    try {
      password = decrypt(secret.ciphertext) || ''
    } catch {
      password = ''
    }
  }
  return {
    mode: normalizeProxyMode(row.proxyMode),
    url: (row.proxyUrl ?? '').trim(),
    username: (row.proxyUsername ?? '').trim(),
    password,
    noProxy: (row.proxyNoProxy ?? '').trim(),
  }
}

export function proxySettingsView(
  db: OpsDatabase,
  options: { forceRefreshSystem?: boolean } = {},
) {
  const row = getAppSettings(db)
  const mode = normalizeProxyMode(row.proxyMode)
  const system = detectSystemProxy({ forceRefresh: options.forceRefreshSystem })
  let effectiveProxy: string | null = null
  if (mode === 'custom' && row.proxyUrl?.trim()) {
    effectiveProxy = row.proxyUrl.trim()
  } else if (mode === 'system' && system.url) {
    try {
      effectiveProxy = parseProxyUrl(system.url).cleanUrl
    } catch {
      effectiveProxy = system.url
    }
  }
  return {
    mode,
    url: row.proxyUrl ?? '',
    username: row.proxyUsername ?? '',
    has_password: Boolean(getSecret(db, PROXY_SECRET_REF)),
    no_proxy: row.proxyNoProxy ?? '',
    system_proxy_detected: system.url
      ? (() => {
          try {
            return parseProxyUrl(system.url).cleanUrl
          } catch {
            return system.url
          }
        })()
      : null,
    system_proxy_source: system.source,
    effective_proxy: effectiveProxy,
  }
}

let activeConfig: OutboundProxyConfig = {
  mode: 'direct',
  url: '',
  username: '',
  password: '',
  noProxy: '',
}
const directDispatcher = new Agent({
  connectTimeout: 30_000,
  headersTimeout: 0,
  bodyTimeout: 0,
})
let cachedProxyDispatcher: { signature: string; dispatcher: Dispatcher } | null = null
let originalGlobalFetch: typeof globalThis.fetch | null = null

export interface ProxyResolution {
  dispatcher: Dispatcher
  effectiveProxy: string | null
  bypassed: boolean
  reason: string
  providerMode: ProviderProxyMode
  proxySource: 'custom' | 'system' | null
}

interface ProxyEndpoint {
  rawUrl: string
  username: string
  password: string
  noProxy: string
  source: 'custom' | 'system'
}

function proxyEndpointFor(
  config: OutboundProxyConfig,
  options: { forProviderProxy?: boolean } = {},
): ProxyEndpoint | null {
  const customUrl = config.url.trim()
  const custom: ProxyEndpoint | null = customUrl
    ? {
        rawUrl: customUrl,
        username: config.username,
        password: config.password,
        noProxy: config.noProxy,
        source: 'custom',
      }
    : null
  if (config.mode === 'custom') return custom
  if (config.mode === 'system') {
    const sys = detectSystemProxy()
    if (sys.url) {
      return {
        rawUrl: sys.url,
        username: '',
        password: '',
        noProxy: [sys.noProxy, config.noProxy].filter(Boolean).join(','),
        source: 'system',
      }
    }
    return options.forProviderProxy ? custom : null
  }
  return options.forProviderProxy ? custom : null
}

function dispatcherForEndpoint(
  endpoint: ProxyEndpoint,
): { dispatcher: Dispatcher; effectiveProxy: string } | null {
  let parsed: ParsedProxyUrl
  try {
    parsed = parseProxyUrl(endpoint.rawUrl, endpoint.username, endpoint.password)
  } catch {
    return null
  }
  const signature = `${parsed.cleanUrl}|${parsed.username}|${parsed.password}`
  if (!cachedProxyDispatcher || cachedProxyDispatcher.signature !== signature) {
    const previous = cachedProxyDispatcher?.dispatcher
    cachedProxyDispatcher = {
      signature,
      dispatcher: createDispatcherForProxy(parsed),
    }
    if (previous) void previous.close().catch(() => undefined)
  }
  return {
    dispatcher: cachedProxyDispatcher.dispatcher,
    effectiveProxy: parsed.cleanUrl,
  }
}

/**
 * 解析一次请求应使用的出口：
 * - providerMode=direct：始终直连；
 * - providerMode=proxy：强制使用全局代理地址（忽略绕过列表与内网自动直连）；
 * - providerMode=inherit：跟随全局代理模式，并自动直连本机/内网字面量、NO_PROXY 规则与解析到内网 IP 的域名。
 */
export async function resolveProxyForUrl(
  targetUrl: string,
  options: {
    providerMode?: ProviderProxyMode | string | null
    config?: OutboundProxyConfig
  } = {},
): Promise<ProxyResolution> {
  const providerMode = normalizeProviderProxyMode(options.providerMode)
  const config = options.config ?? activeConfig
  const direct = (reason: string): ProxyResolution => ({
    dispatcher: directDispatcher,
    effectiveProxy: null,
    bypassed: true,
    reason,
    providerMode,
    proxySource: null,
  })
  if (providerMode === 'direct') return direct('provider_direct')
  const endpoint = proxyEndpointFor(config, { forProviderProxy: providerMode === 'proxy' })
  if (!endpoint) return direct('no_proxy_configured')
  if (providerMode !== 'proxy') {
    if (shouldBypassProxy(targetUrl, endpoint.noProxy)) return direct('bypass_rule')
    if (await shouldBypassProxyAsync(targetUrl, endpoint.noProxy)) {
      return direct('bypass_private_network')
    }
  }
  const resolved = dispatcherForEndpoint(endpoint)
  if (!resolved) return direct('invalid_proxy_url')
  return {
    dispatcher: resolved.dispatcher,
    effectiveProxy: resolved.effectiveProxy,
    bypassed: false,
    reason: providerMode === 'proxy' ? 'provider_proxy' : 'global_proxy',
    providerMode,
    proxySource: endpoint.source,
  }
}

export function setActiveProxyConfig(config: OutboundProxyConfig): void {
  activeConfig = { ...config }
}

export function refreshGlobalProxyFromDb(
  db: OpsDatabase,
  decrypt?: (ciphertext: string) => string,
): OutboundProxyConfig {
  const next = loadProxyConfigFromDb(db, decrypt)
  setActiveProxyConfig(next)
  return next
}

/** 使用解析后的 dispatcher 发起请求；undici fetch 兼容 Request/URL/string 与 AbortSignal，SSE 流式响应可直接读取。 */
export async function proxyFetch(
  input: string | URL | Request,
  init?: RequestInit,
  options: {
    providerMode?: ProviderProxyMode | string | null
    config?: OutboundProxyConfig
  } = {},
): Promise<Response> {
  const urlStr =
    typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
  if (!/^https?:\/\//i.test(urlStr)) {
    const fallback = originalGlobalFetch ?? globalThis.fetch
    return fallback(input as never, init)
  }
  const resolution = await resolveProxyForUrl(urlStr, options)
  if (resolution.bypassed || !resolution.effectiveProxy) {
    const fallback = originalGlobalFetch ?? globalThis.fetch
    return fallback(input as never, init)
  }
  return undiciFetch(input as never, {
    ...(init as Record<string, unknown>),
    dispatcher: resolution.dispatcher,
  } as never) as unknown as Response
}

/** 绑定某个模型服务商的代理模式，作为 createModelClient 的 fetchImpl 使用。 */
export function createProviderFetch(
  providerMode?: ProviderProxyMode | string | null,
): typeof fetch {
  const normalized = normalizeProviderProxyMode(providerMode)
  return ((input: string | URL | Request, init?: RequestInit) =>
    proxyFetch(input, init, { providerMode: normalized })) as typeof fetch
}

/**
 * 在后端进程启动时安装全局出站代理 fetch：
 * 统一接管模型探测、Embedding、联网工具等未显式指定服务商的 HTTP/HTTPS 出站请求。
 * 模型对话请求会通过 createProviderFetch 显式绑定服务商的代理模式。
 */
export function installGlobalProxyFetch(
  db: OpsDatabase,
  decrypt?: (ciphertext: string) => string,
): void {
  refreshGlobalProxyFromDb(db, decrypt)
  if (originalGlobalFetch) return
  originalGlobalFetch = globalThis.fetch.bind(globalThis)

  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) =>
    proxyFetch(input, init, { providerMode: 'inherit' })) as typeof globalThis.fetch
}

export async function testProxyConnectivity(
  config: OutboundProxyConfig,
  targetUrl = DEFAULT_TEST_URL,
): Promise<ProxyTestResult> {
  const target = targetUrl.trim() || DEFAULT_TEST_URL
  const startedAt = Date.now()
  let tempDispatcher: Dispatcher | null = null
  let effectiveProxy: string | null = null

  try {
    if (config.mode === 'custom') {
      const parsed = parseProxyUrl(config.url, config.username, config.password)
      effectiveProxy = parsed.cleanUrl
      tempDispatcher = createDispatcherForProxy(parsed)
    } else if (config.mode === 'system') {
      const sys = detectSystemProxy({ forceRefresh: true })
      if (sys.url) {
        const parsed = parseProxyUrl(sys.url)
        effectiveProxy = parsed.cleanUrl
        tempDispatcher = createDispatcherForProxy(parsed)
      }
    }

    const response = (await undiciFetch(target as never, {
      method: 'GET',
      dispatcher: tempDispatcher ?? directDispatcher,
      signal: AbortSignal.timeout(10_000),
    } as never)) as unknown as Response
    const latency = Date.now() - startedAt
    // 代理隧道已通：即便目标返回 401/403/404 也说明出口可达；407 表示代理鉴权失败
    if (response.status === 407) {
      return {
        ok: false,
        mode: config.mode,
        effective_proxy: effectiveProxy,
        target_url: target,
        status: response.status,
        latency_ms: latency,
        error: '代理认证失败（HTTP 407），请核对代理用户名和密码',
      }
    }
    return {
      ok: true,
      mode: config.mode,
      effective_proxy: effectiveProxy,
      target_url: target,
      status: response.status,
      latency_ms: latency,
    }
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error)
    const causeMsg =
      error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : ''
    return {
      ok: false,
      mode: config.mode,
      effective_proxy: effectiveProxy,
      target_url: target,
      latency_ms: Date.now() - startedAt,
      error: `${rawMsg}${causeMsg}`.slice(0, 260),
    }
  } finally {
    if (tempDispatcher) void tempDispatcher.close().catch(() => undefined)
  }
}

export interface SaveProxyPayload {
  mode?: string
  url?: string | null
  username?: string | null
  password?: string | null
  clear_password?: boolean
  no_proxy?: string | null
}

/**
 * 校验并保存代理配置，同步刷新内存中的全局出站代理（无需重启）。
 * - URL 中如带有 user:pass@ 自动拆出，URL 只保存脱敏后的 scheme://host:port
 * - 密码仅加密写入 secrets 表；空串且未传 clear_password 时保留原已存密码
 */
export function saveProxySettings(
  db: OpsDatabase,
  payload: SaveProxyPayload,
  deps: {
    encrypt(plaintext: string): string
    decrypt?(ciphertext: string): string
  },
) {
  const existing = getAppSettings(db)
  const rawMode =
    payload.mode !== undefined ? String(payload.mode).trim().toLowerCase() : existing.proxyMode
  if (!VALID_MODES.has(rawMode as ProxyMode)) {
    throw new Error('代理模式仅支持 system / custom / direct')
  }
  const mode = rawMode as ProxyMode

  let cleanUrl =
    payload.url !== undefined ? String(payload.url ?? '').trim() : (existing.proxyUrl ?? '').trim()
  let username =
    payload.username !== undefined
      ? String(payload.username ?? '').trim()
      : (existing.proxyUsername ?? '').trim()
  let extractedPassword = ''

  if (cleanUrl) {
    const parsed = parseProxyUrl(cleanUrl, username, '')
    cleanUrl = parsed.cleanUrl
    username = parsed.username
    extractedPassword = parsed.password
  } else if (mode === 'custom') {
    throw new Error('手动代理模式下必须填写代理地址（URL）')
  }

  const noProxy =
    payload.no_proxy !== undefined
      ? String(payload.no_proxy ?? '').trim()
      : (existing.proxyNoProxy ?? '').trim()

  upsertAppSettings(db, {
    proxyMode: mode,
    proxyUrl: cleanUrl || null,
    proxyUsername: username || null,
    proxyNoProxy: noProxy || null,
  })

  const explicitPassword = typeof payload.password === 'string' ? payload.password : ''
  const nextPassword = explicitPassword || extractedPassword
  if (payload.clear_password) {
    deleteSecret(db, PROXY_SECRET_REF)
  } else if (nextPassword) {
    upsertSecret(db, PROXY_SECRET_REF, deps.encrypt(nextPassword))
  }

  refreshGlobalProxyFromDb(db, deps.decrypt)
  return proxySettingsView(db, { forceRefreshSystem: true })
}

export async function testProxySettingsPayload(
  db: OpsDatabase,
  payload: SaveProxyPayload & { target_url?: string },
  deps: { decrypt?(ciphertext: string): string },
): Promise<ProxyTestResult> {
  const saved = loadProxyConfigFromDb(db, deps.decrypt)
  const mode =
    payload.mode !== undefined ? normalizeProxyMode(payload.mode) : saved.mode
  const rawUrl =
    payload.url !== undefined ? String(payload.url ?? '').trim() : saved.url
  const rawUsername =
    payload.username !== undefined ? String(payload.username ?? '').trim() : saved.username
  const explicitPassword = typeof payload.password === 'string' ? payload.password : ''
  let url = rawUrl
  let username = rawUsername
  let password = payload.clear_password ? '' : explicitPassword || saved.password

  if (mode === 'custom') {
    if (!rawUrl) {
      return {
        ok: false,
        mode,
        effective_proxy: null,
        target_url: payload.target_url?.trim() || DEFAULT_TEST_URL,
        latency_ms: 0,
        error: '请先填写代理地址（URL）',
      }
    }
    try {
      const parsed = parseProxyUrl(rawUrl, rawUsername, explicitPassword)
      url = parsed.cleanUrl
      username = parsed.username
      password = payload.clear_password ? '' : parsed.password || saved.password
    } catch (error) {
      return {
        ok: false,
        mode,
        effective_proxy: null,
        target_url: payload.target_url?.trim() || DEFAULT_TEST_URL,
        latency_ms: 0,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  return testProxyConnectivity(
    {
      mode,
      url,
      username,
      password,
      noProxy:
        payload.no_proxy !== undefined ? String(payload.no_proxy ?? '').trim() : saved.noProxy,
    },
    payload.target_url,
  )
}
