import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'

import {
  appState,
  createServerTarget,
  listServerTargets,
  sqliteNow,
  type OpsDatabase,
} from '@ops-agent/core-db'

const LOCAL_TOOLS_KEY = 'local_tools'
const SSH_CONFIG_ENV = 'OPS_AGENT_SSH_CONFIG'
const DEFAULT_SSH_PORT = 22
const WILDCARD_RE = /[*?!]/
const KEY_VALUE_RE = /^(\w+)(?:\s*=\s*|\s+)(.*)$/

export type LocalToolsMode = 'ask' | 'auto' | 'readonly' | 'deny'

export interface LocalToolsRoot {
  path: string
  read: boolean
  write: boolean
  upload: boolean
}

export interface LocalToolsSettings {
  enabled: boolean
  mode: LocalToolsMode
  roots: LocalToolsRoot[]
  sensitivePaths: string[]
}

const DEFAULT_LOCAL_TOOLS: LocalToolsSettings = {
  enabled: true,
  mode: 'ask',
  roots: [],
  sensitivePaths: [
    '~/.ssh',
    '~/.aws',
    '~/.azure',
    '~/.oci',
    '~/.docker',
    '~/.npmrc',
    '~/.git-credentials',
    '~/.netrc',
    '~/.config/gcloud',
    '~/.kube',
    '~/.gnupg',
    '~/.ops-agent',
    '~/Library/Keychains',
    '~/Library/Cookies',
    '~/Library/Application Support/Google/Chrome',
  ],
}

const LOCAL_TOOLS_MODES: LocalToolsMode[] = ['ask', 'auto', 'readonly', 'deny']

export interface SshConfigHost {
  proxyJump?: string | null
  alias: string
  hostname: string | null
  user: string | null
  port: number
  identityFile: string | null
}

export interface SshConfigImportResult {
  imported: number
  skipped: number
}

export interface McpPresetSummary {
  id: string
  name: string
}

export interface CustomToolTestResult {
  ok: boolean
  reason?: string
}

export interface SettingsMiscService {
  local: {
    get(): LocalToolsSettings
    update(patch: Partial<LocalToolsSettings>): LocalToolsSettings
    getView(): Record<string, unknown>
    updateView(patch: Record<string, unknown>): Record<string, unknown>
  }
  sshConfig: {
    listHosts(): SshConfigHost[]
    listHostsView(): Record<string, unknown>
    import(aliases: string[]): SshConfigImportResult
  }
  mcpPresets: {
    list(): McpPresetSummary[]
  }
  customTools: {
    test(id: string): CustomToolTestResult
  }
}

function expandHome(value: string): string {
  const trimmed = value.trim()
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/')) return join(homedir(), trimmed.slice(2))
  return trimmed
}

export function resolveSshHost(alias: string): {
  hostname: string | null
  user: string | null
  port: number
  identity_file: string | null
  proxy_jump: string | null
} | null {
  const host = readSshConfigHosts().find((item) => item.alias === alias)
  if (!host) return null
  return {
    hostname: host.hostname,
    user: host.user,
    port: host.port,
    identity_file:
      host.identityFile ??
      (existsSync(join(homedir(), '.ssh', 'id_rsa')) ? join(homedir(), '.ssh', 'id_rsa') : null),
    proxy_jump: host.proxyJump ?? null,
  }
}

export function sshConfigPath(): string {
  const override = process.env[SSH_CONFIG_ENV]?.trim()
  if (override) return expandHome(override)
  return join(homedir(), '.ssh', 'config')
}

function stripInlineComment(value: string): string {
  const index = value.indexOf('#')
  return (index >= 0 ? value.slice(0, index) : value).trim()
}

interface MutableHost {
  alias: string
  proxyJump: string | null
  hostname: string | null
  user: string | null
  port: number
  identityFile: string | null
}

/**
 * 解析 SSH 配置文本：按 Host 块收集 HostName / User / Port / IdentityFile。
 * 含通配符的别名（* ? !）一律忽略，Match 块内的指令不归属任何别名。
 */
export function parseSshConfig(text: string): SshConfigHost[] {
  const hosts: MutableHost[] = []
  const seen = new Set<string>()
  let current: MutableHost[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const match = KEY_VALUE_RE.exec(line)
    if (!match) continue
    const keyword = (match[1] ?? '').toLowerCase()
    const value = stripInlineComment(match[2] ?? '')
    if (keyword === 'match') {
      current = []
      continue
    }
    if (keyword === 'host') {
      current = []
      for (const token of value.split(/\s+/)) {
        if (!token || WILDCARD_RE.test(token) || seen.has(token)) continue
        seen.add(token)
        const entry: MutableHost = {
          alias: token,
          proxyJump: null,
          hostname: null,
          user: null,
          port: DEFAULT_SSH_PORT,
          identityFile: null,
        }
        hosts.push(entry)
        current.push(entry)
      }
      continue
    }
    if (current.length === 0) continue
    if (keyword === 'hostname') {
      for (const entry of current) entry.hostname = value || null
    } else if (keyword === 'user') {
      for (const entry of current) entry.user = value || null
    } else if (keyword === 'port') {
      const port = Number.parseInt(value, 10)
      const resolved = Number.isFinite(port) && port > 0 ? port : DEFAULT_SSH_PORT
      for (const entry of current) entry.port = resolved
    } else if (keyword === 'proxyjump') {
      for (const entry of current) entry.proxyJump = value || null
    } else if (keyword === 'identityfile') {
      const cleaned = value.replace(/^["']|["']$/g, '')
      const identityFile = cleaned ? expandHome(cleaned) : null
      for (const entry of current) entry.identityFile = identityFile
    }
  }
  return hosts
}

function expandSshConfig(path: string, depth = 0): string {
  if (depth > 5) return ''
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return ''
  }
  const includes: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const match = /^include\s+(.+)$/i.exec(raw.trim())
    if (!match) continue
    for (const token of (match[1] ?? '').split(/\s+/)) {
      if (token) includes.push(expandSshConfig(expandHome(token), depth + 1))
    }
  }
  return [text, ...includes].join('\n')
}

function readSshConfigHosts(): SshConfigHost[] {
  return parseSshConfig(expandSshConfig(sshConfigPath()))
}

function normalizeLocalTools(value: unknown): LocalToolsSettings {
  const source = (value ?? {}) as Partial<LocalToolsSettings>
  const mode = LOCAL_TOOLS_MODES.includes(source.mode as LocalToolsMode)
    ? (source.mode as LocalToolsMode)
    : DEFAULT_LOCAL_TOOLS.mode
  return {
    enabled: source.enabled === undefined ? DEFAULT_LOCAL_TOOLS.enabled : Boolean(source.enabled),
    mode,
    roots: Array.isArray(source.roots)
      ? (source.roots as unknown[])
          .map((item): LocalToolsRoot | null => {
            if (typeof item === 'string' && item.trim()) {
              return { path: item.trim(), read: true, write: false, upload: false }
            }
            if (item && typeof item === 'object') {
              const record = item as Record<string, unknown>
              const path = String(record.path ?? '').trim()
              if (!path) return null
              return {
                path,
                read: record.read !== false,
                write: record.write === true,
                upload: record.upload === true,
              }
            }
            return null
          })
          .filter((item): item is LocalToolsRoot => item !== null)
      : [...DEFAULT_LOCAL_TOOLS.roots],
    sensitivePaths: Array.isArray(source.sensitivePaths)
      ? source.sensitivePaths.filter((item): item is string => typeof item === 'string')
      : [...DEFAULT_LOCAL_TOOLS.sensitivePaths],
  }
}

/**
 * 设置中心杂项服务：本地工具配置、SSH 配置导入、MCP 预设占位、自定义工具测试占位。
 */
function localView(settings: LocalToolsSettings) {
  return {
    enabled: settings.enabled,
    mode: settings.mode,
    roots: settings.roots.map((root) => ({ ...root })),
    rules: [],
    sensitive_paths: settings.sensitivePaths,
    limits: {
      read_max_bytes: 1024 * 1024,
      write_max_bytes: 256 * 1024,
      upload_max_bytes: 2 * 1024 * 1024 * 1024,
    },
  }
}

function normalizeLocalPatch(patch: Record<string, unknown>): Partial<LocalToolsSettings> {
  const result: Partial<LocalToolsSettings> = {}
  if (patch.enabled !== undefined) result.enabled = Boolean(patch.enabled)
  if (patch.mode !== undefined) result.mode = patch.mode as LocalToolsMode
  if (Array.isArray(patch.roots)) result.roots = patch.roots as LocalToolsRoot[]
  if (Array.isArray(patch.sensitive_paths))
    result.sensitivePaths = patch.sensitive_paths as string[]
  if (Array.isArray(patch.sensitivePaths)) result.sensitivePaths = patch.sensitivePaths as string[]
  return result
}

export function createSettingsMiscService(db: OpsDatabase): SettingsMiscService {
  const readLocal = (): LocalToolsSettings => {
    const row = db.select().from(appState).where(eq(appState.key, LOCAL_TOOLS_KEY)).get()
    return normalizeLocalTools(row?.valueJson)
  }

  const writeLocal = (next: LocalToolsSettings): LocalToolsSettings => {
    const existing = db.select().from(appState).where(eq(appState.key, LOCAL_TOOLS_KEY)).get()
    if (existing) {
      db.update(appState)
        .set({ valueJson: next, updatedAt: sqliteNow() })
        .where(eq(appState.key, LOCAL_TOOLS_KEY))
        .run()
    } else {
      db.insert(appState)
        .values({ key: LOCAL_TOOLS_KEY, valueJson: next, updatedAt: sqliteNow() })
        .run()
    }
    return next
  }

  return {
    local: {
      get: () => readLocal(),
      update: (patch) => {
        const current = readLocal()
        const merged = normalizeLocalTools({ ...current, ...patch })
        if (patch.mode !== undefined && !LOCAL_TOOLS_MODES.includes(patch.mode)) {
          throw new Error('本地工具模式不合法')
        }
        return writeLocal(merged)
      },
      getView: () => localView(readLocal()),
      updateView: (patch) => {
        const normalized = normalizeLocalPatch(patch)
        const current = readLocal()
        const merged = normalizeLocalTools({ ...current, ...normalized })
        if (normalized.mode !== undefined && !LOCAL_TOOLS_MODES.includes(normalized.mode)) {
          throw new Error('本地工具模式不合法')
        }
        return localView(writeLocal(merged))
      },
    },
    sshConfig: {
      listHosts: () => readSshConfigHosts(),
      listHostsView: () => {
        const imported = new Set(listServerTargets(db).map((row) => row.alias))
        const parsed = readSshConfigHosts()
        const byAlias = new Map(parsed.map((host) => [host.alias, host]))
        const existingIndex = new Map<string, string>()
        for (const target of listServerTargets(db)) {
          const resolved = byAlias.get(target.configAlias || target.alias)
          if (resolved?.hostname) {
            existingIndex.set(
              `${resolved.hostname}|${resolved.user ?? ''}|${resolved.port}`,
              target.alias,
            )
          } else if (target.address) {
            existingIndex.set(
              `${target.address}|${target.sshUser ?? ''}|${target.sshPort ?? 22}`,
              target.alias,
            )
          }
        }
        const seen = new Map<string, string>()
        const hosts = parsed.map((host) => {
          const key = `${host.hostname ?? ''}|${host.user ?? ''}|${host.port}`
          const duplicate = host.hostname ? (existingIndex.get(key) ?? seen.get(key) ?? null) : null
          if (host.hostname && !seen.has(key)) seen.set(key, host.alias)
          return {
            alias: host.alias,
            hostname: host.hostname,
            user: host.user,
            port: host.port,
            identity_file:
              host.identityFile ??
              (existsSync(join(homedir(), '.ssh', 'id_rsa'))
                ? join(homedir(), '.ssh', 'id_rsa')
                : null),
            proxy_jump: host.proxyJump ?? null,
            proxy_command: null,
            error: null,
            already_imported: imported.has(host.alias),
            duplicate_of: imported.has(host.alias) ? null : duplicate,
          }
        })
        return {
          config_path: sshConfigPath(),
          error: null,
          hosts,
        }
      },
      import: (aliases) => {
        const selected = [...new Set(aliases.map((item) => item.trim()).filter(Boolean))]
        const hosts = new Map(readSshConfigHosts().map((host) => [host.alias, host]))
        const existing = new Set(listServerTargets(db).map((row) => row.alias))
        let imported = 0
        let skipped = 0
        for (const alias of selected) {
          const host = hosts.get(alias)
          if (!host || existing.has(alias)) {
            skipped += 1
            continue
          }
          createServerTarget(db, {
            alias,
            name: alias,
            configAlias: alias,
            description: `SSH 配置导入 · ${host.hostname ?? alias}:${host.port}`,
            address: host.hostname,
            sshUser: host.user,
            sshPort: host.port,
            identityFile: host.identityFile,
            authMethod: host.identityFile ? 'key' : 'agent',
          })
          existing.add(alias)
          imported += 1
        }
        return { imported, skipped }
      },
    },
    mcpPresets: {
      list: () => [],
    },
    customTools: {
      test: (_id) => ({
        ok: false,
        reason: 'HTTP 测试需要真实网络，当前未接入',
      }),
    },
  }
}
