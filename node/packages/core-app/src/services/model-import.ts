import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  getSecret,
  listModelProviders,
  listProviderModels,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { RpcError } from '@ops-agent/rpc'

import { createSettingsModelsService } from './settings-models'

/**
 * 从本机主流客户端导入自定义模型配置。
 *
 * 只读取各客户端公开的配置文件，密钥仅在服务端从文件重新读取并加密落库；
 * 扫描结果只返回是否已配置和尾号提示，绝不把明文密钥送回渲染进程。
 */

export type ModelImportProtocol = 'openai' | 'anthropic'
export type ModelImportSource = 'qoder' | 'workbuddy' | 'opencode' | 'claude' | 'codex'
export type ModelImportReasoningMode = 'none' | 'effort' | 'budget' | 'switch'

export interface ModelImportModelOption {
  id: string
  source: ModelImportSource
  source_label: string
  provider_name: string
  base_url: string
  protocol: ModelImportProtocol
  has_api_key: boolean
  api_key_hint: string | null
  model_id: string
  display_name: string
  context_window: number | null
  max_output_tokens: number | null
  supports_tools: boolean | null
  reasoning_mode: ModelImportReasoningMode
  reasoning_effort: string | null
  already_added: boolean
  warnings: string[]
}

export interface ModelImportSourceGroup {
  source: ModelImportSource
  label: string
  models: ModelImportModelOption[]
}

export interface ModelImportScanError {
  source: ModelImportSource
  path: string
  error: string
}

export interface ModelImportScanResult {
  available: boolean
  reason: string | null
  sources: ModelImportSourceGroup[]
  errors: ModelImportScanError[]
}

export interface ModelImportApplyCandidate {
  id: string
  name: string
  provider_id: string
  created_provider: boolean
  added_models: number
  skipped_models: number
  warnings: string[]
}

export interface ModelImportApplyResult {
  imported_providers: number
  imported_models: number
  skipped_models: number
  skipped_providers: number
  candidates: ModelImportApplyCandidate[]
  errors: ModelImportScanError[]
}

export interface ModelImportDeps {
  homeDir?: string
  readTextFile?: (path: string) => string | null
  storeApiKey?: (providerId: string, apiKey: string) => void
  isDesktop?: boolean
  env?: NodeJS.ProcessEnv
}

interface RawModel {
  id: string
  displayName?: string | null
  contextWindow?: number | null
  maxOutputTokens?: number | null
  supportsTools?: boolean | null
  reasoningMode?: ModelImportReasoningMode | null
  reasoningEffort?: string | null
}

interface RawProvider {
  source: ModelImportSource
  sourceLabel: string
  name: string
  baseUrl: string
  protocol: ModelImportProtocol
  apiKey: string | null
  models: RawModel[]
  warnings: string[]
}

interface ImportOptionInternal extends ModelImportModelOption {
  provider_key: string
  api_key: string | null
}

interface AdapterContext {
  homeDir: string
  read: (relative: string) => string | null
  env: NodeJS.ProcessEnv
  errors: ModelImportScanError[]
}

const MAX_CONFIG_BYTES = 2 * 1024 * 1024
const MIN_CONTEXT = 1000
const MAX_CONTEXT = 2_000_000
const MIN_OUTPUT = 256
const MAX_OUTPUT = 1_000_000

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function positiveInt(value: unknown): number | null {
  const number = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : null
}

function boolOrNull(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

function clampContext(value: unknown): number | null {
  const number = positiveInt(value)
  if (number === null) return null
  return Math.max(MIN_CONTEXT, Math.min(MAX_CONTEXT, number))
}

function clampOutput(value: unknown, context: number | null): number | null {
  const number = positiveInt(value)
  if (number === null) return null
  const output = Math.max(MIN_OUTPUT, Math.min(MAX_OUTPUT, number))
  if (context !== null && output >= context) {
    return Math.max(MIN_OUTPUT, Math.min(8192, Math.floor(context / 8)))
  }
  return output
}

function maskKey(key: string | null): string | null {
  const trimmed = String(key ?? '').trim()
  if (!trimmed) return null
  if (trimmed.length <= 4) return '••••'
  return `••••${trimmed.slice(-4)}`
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return url.replace(/^https?:\/\//i, '').split('/')[0] || '本机服务'
  }
}

function stripTrailingPath(textValue: string, suffixes: string[]): string {
  let result = textValue
  for (const suffix of suffixes) {
    const escaped = suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    result = result.replace(new RegExp(`/${escaped}$`, 'i'), '')
  }
  return result.replace(/\/+$/, '')
}

/** 把各客户端里的 Base URL 归一成服务端实际调用的根地址。 */
export function normalizeBaseUrl(raw: string, protocol: ModelImportProtocol): string {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return ''
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return ''
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
  parsed.search = ''
  parsed.hash = ''
  parsed.username = ''
  parsed.password = ''
  let base = parsed.toString().replace(/\/+$/, '')
  base = stripTrailingPath(base, ['chat/completions', 'completions', 'responses', 'messages'])
  if (protocol === 'anthropic') {
    return /\/v1$/i.test(base) ? base : `${base}/v1`
  }
  try {
    const check = new URL(base)
    if (!check.pathname || check.pathname === '/') base = `${base}/v1`
  } catch {
    return ''
  }
  return base
}

/** 只用于比对「是不是同一个服务」，不影响实际调用地址。 */
export function compareBaseUrl(raw: string): string {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    const pathname = parsed.pathname
      .replace(/\/+$/, '')
      .replace(/\/chat\/completions$/i, '')
      .replace(/\/completions$/i, '')
      .replace(/\/responses$/i, '')
      .replace(/\/messages$/i, '')
      .replace(/\/v1$/i, '')
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname.toLowerCase()}`
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/, '')
  }
}

function stripJsonComments(textValue: string): string {
  let output = ''
  let inString = false
  let quote = '"'
  let escaped = false
  for (let index = 0; index < textValue.length; index += 1) {
    const char = textValue[index] ?? ''
    if (inString) {
      output += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === quote) inString = false
      continue
    }
    if (char === '"' || char === "'") {
      inString = true
      quote = char
      output += char
      continue
    }
    if (char === '/' && textValue[index + 1] === '/') {
      while (index < textValue.length && textValue[index] !== '\n') index += 1
      output += '\n'
      continue
    }
    if (char === '/' && textValue[index + 1] === '*') {
      index += 2
      while (
        index < textValue.length &&
        !(textValue[index] === '*' && textValue[index + 1] === '/')
      ) {
        index += 1
      }
      index += 1
      output += ' '
      continue
    }
    if (char === ',') {
      let lookahead = index + 1
      while (lookahead < textValue.length && /\s/.test(textValue[lookahead] ?? '')) {
        lookahead += 1
      }
      const next = textValue[lookahead]
      if (next === '}' || next === ']') continue
    }
    output += char
  }
  return output
}

function stripTrailingCommas(textValue: string): string {
  let output = ''
  let inString = false
  let quote = '"'
  let escaped = false
  for (let index = 0; index < textValue.length; index += 1) {
    const char = textValue[index] ?? ''
    if (inString) {
      output += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === quote) inString = false
      continue
    }
    if (char === '"' || char === "'") {
      inString = true
      quote = char
      output += char
      continue
    }
    if (char === ',') {
      let lookahead = index + 1
      while (lookahead < textValue.length && /\s/.test(textValue[lookahead] ?? '')) {
        lookahead += 1
      }
      const next = textValue[lookahead]
      if (next === '}' || next === ']') continue
    }
    output += char
  }
  return output
}

export function parseJsonc(textValue: string): unknown {
  return JSON.parse(stripTrailingCommas(stripJsonComments(textValue)))
}

function stripTomlComment(line: string): string {
  let inString = false
  let quote = '"'
  let escaped = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index] ?? ''
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\' && quote === '"') escaped = true
      else if (char === quote) inString = false
      continue
    }
    if (char === '"' || char === "'") {
      inString = true
      quote = char
      continue
    }
    if (char === '#') return line.slice(0, index)
  }
  return line
}

function splitTopLevel(textValue: string, separator: string): string[] {
  const parts: string[] = []
  let current = ''
  let depth = 0
  let inString = false
  let quote = '"'
  let escaped = false
  for (let index = 0; index < textValue.length; index += 1) {
    const char = textValue[index] ?? ''
    if (inString) {
      current += char
      if (escaped) escaped = false
      else if (char === '\\' && quote === '"') escaped = true
      else if (char === quote) inString = false
      continue
    }
    if (char === '"' || char === "'") {
      inString = true
      quote = char
      current += char
      continue
    }
    if (char === '[' || char === '{') depth += 1
    if (char === ']' || char === '}') depth -= 1
    if (char === separator && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += char
  }
  if (current.trim() !== '' || parts.length > 0) parts.push(current)
  return parts
}

function findTopLevel(textValue: string, target: string): number {
  let depth = 0
  let inString = false
  let quote = '"'
  let escaped = false
  for (let index = 0; index < textValue.length; index += 1) {
    const char = textValue[index] ?? ''
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\' && quote === '"') escaped = true
      else if (char === quote) inString = false
      continue
    }
    if (char === '"' || char === "'") {
      inString = true
      quote = char
      continue
    }
    if (char === '[' || char === '{') depth += 1
    if (char === ']' || char === '}') depth -= 1
    if (char === target && depth === 0) return index
  }
  return -1
}

function parseTomlKeyPath(raw: string): string[] {
  return splitTopLevel(raw, '.')
    .map((part) => {
      const trimmed = part.trim()
      if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
        try {
          return String(JSON.parse(trimmed))
        } catch {
          return trimmed.slice(1, -1)
        }
      }
      if (trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1)
      return trimmed
    })
    .filter((part) => part !== '')
}

function setTomlValue(root: Record<string, unknown>, keyPath: string[], value: unknown): void {
  if (keyPath.length === 0) return
  let current = root
  for (const key of keyPath.slice(0, -1)) {
    const next = record(current[key])
    if (next) {
      current = next
      continue
    }
    const created: Record<string, unknown> = {}
    current[key] = created
    current = created
  }
  const last = keyPath[keyPath.length - 1]
  if (last) current[last] = value
}

function parseTomlValue(raw: string): unknown {
  const value = raw.trim()
  if (!value) return ''
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value)
    } catch {
      return value.slice(1, -1)
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1)
  if (value === 'true') return true
  if (value === 'false') return false
  if (/^[+-]?\d+$/.test(value)) return Number.parseInt(value, 10)
  if (/^[+-]?\d+\.\d+$/.test(value)) return Number.parseFloat(value)
  if (value.startsWith('[') && value.endsWith(']')) {
    return splitTopLevel(value.slice(1, -1), ',')
      .map((item) => parseTomlValue(item))
      .filter((item) => item !== '')
  }
  if (value.startsWith('{') && value.endsWith('}')) {
    const table: Record<string, unknown> = {}
    for (const pair of splitTopLevel(value.slice(1, -1), ',')) {
      const equals = findTopLevel(pair, '=')
      if (equals < 0) continue
      setTomlValue(
        table,
        parseTomlKeyPath(pair.slice(0, equals).trim()),
        parseTomlValue(pair.slice(equals + 1).trim()),
      )
    }
    return table
  }
  return value
}

/** Codex 的 config.toml 只需要读取表、字符串、数组和内联表。 */
export function parseToml(textValue: string): Record<string, unknown> {
  const root: Record<string, unknown> = {}
  let current = root
  for (const rawLine of textValue.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim()
    if (!line || line.startsWith('[[')) continue
    if (line.startsWith('[') && line.endsWith(']')) {
      let table = root
      for (const key of parseTomlKeyPath(line.slice(1, -1).trim())) {
        const next = record(table[key])
        if (next) {
          table = next
          continue
        }
        const created: Record<string, unknown> = {}
        table[key] = created
        table = created
      }
      current = table
      continue
    }
    const equals = findTopLevel(line, '=')
    if (equals < 0) continue
    setTomlValue(
      current,
      parseTomlKeyPath(line.slice(0, equals).trim()),
      parseTomlValue(line.slice(equals + 1).trim()),
    )
  }
  return root
}

function cleanModels(models: RawModel[]): RawModel[] {
  const seen = new Set<string>()
  const cleaned: RawModel[] = []
  for (const model of models) {
    const id = text(model.id)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const context = clampContext(model.contextWindow)
    cleaned.push({
      id,
      displayName: text(model.displayName) || id,
      contextWindow: context,
      maxOutputTokens: clampOutput(model.maxOutputTokens, context),
      supportsTools: boolOrNull(model.supportsTools),
      reasoningMode: model.reasoningMode ?? 'none',
      reasoningEffort: text(model.reasoningEffort).slice(0, 32) || null,
    })
  }
  return cleaned
}

function staticHeaderKey(headers: Record<string, unknown> | null): string | null {
  if (!headers) return null
  for (const [name, value] of Object.entries(headers)) {
    const headerValue = text(value)
    if (!headerValue) continue
    const lower = name.toLowerCase()
    if (lower === 'authorization') {
      const match = /^Bearer\s+(.+)$/i.exec(headerValue)
      if (match?.[1]) return match[1].trim()
    }
    if (lower === 'x-api-key' || lower === 'api-key') return headerValue
  }
  return null
}

function readJson(ctx: AdapterContext, source: ModelImportSource, relative: string): unknown {
  const content = ctx.read(relative)
  if (content === null) return null
  try {
    return JSON.parse(content)
  } catch (error) {
    ctx.errors.push({
      source,
      path: join(ctx.homeDir, relative),
      error: `JSON 解析失败：${messageOf(error)}`,
    })
    return null
  }
}

function qoderProviders(ctx: AdapterContext): RawProvider[] {
  const output: RawProvider[] = []
  for (const relative of ['.qoder/settings.json', '.qoder-cn/settings.json']) {
    const root = record(readJson(ctx, 'qoder', relative))
    const providers = record(root?.providers)
    if (!providers) continue
    const label = relative.includes('.qoder-cn') ? 'Qoder CN' : 'Qoder'
    for (const raw of Object.values(providers)) {
      const entry = record(raw)
      if (!entry) continue
      const protocol: ModelImportProtocol =
        text(entry.protocol) === 'anthropic' ? 'anthropic' : 'openai'
      const baseUrl = normalizeBaseUrl(text(entry.baseUrl) || text(entry.base_url), protocol)
      if (!baseUrl) continue
      const rawModels: RawModel[] = Array.isArray(entry.models)
        ? entry.models.flatMap((item) => {
            const model = record(item)
            if (!model) return []
            const id = text(model.model) || text(model.id)
            if (!id) return []
            const capabilities = record(model.capabilities)
            const thinking = record(capabilities?.thinking)
            return [
              {
                id,
                displayName: text(model.displayName) || text(model.name) || id,
                contextWindow: positiveInt(model.contextWindow),
                maxOutputTokens: positiveInt(model.maxOutputTokens),
                supportsTools:
                  boolOrNull(capabilities?.tools) ??
                  boolOrNull(capabilities?.toolCalls) ??
                  boolOrNull(model.supportsTools),
                reasoningMode: thinking?.supportsEffort === true ? 'effort' : 'none',
                reasoningEffort: text(thinking?.defaultEffort) || null,
              } satisfies RawModel,
            ]
          })
        : []
      const fallbackModel = text(entry.model)
      if (fallbackModel && !rawModels.some((model) => model.id === fallbackModel)) {
        rawModels.unshift({ id: fallbackModel, displayName: fallbackModel })
      }
      const models = cleanModels(rawModels)
      if (models.length === 0) continue
      const displayName = text(entry.displayName)
      const readable = displayName !== '' && !/^Qoder Custom/i.test(displayName)
      output.push({
        source: 'qoder',
        sourceLabel: label,
        name: readable ? displayName : `${label} · ${hostOf(baseUrl)}`,
        baseUrl,
        protocol,
        apiKey: text(entry.apiKey) || text(entry.api_key) || null,
        models,
        warnings: [],
      })
    }
  }
  return output
}

function workBuddyProviders(ctx: AdapterContext): RawProvider[] {
  const output: RawProvider[] = []
  for (const relative of ['.workbuddy/models.json', '.workbuddy-ai/models.json']) {
    const parsed = readJson(ctx, 'workbuddy', relative)
    if (parsed === null) continue
    if (!Array.isArray(parsed)) {
      ctx.errors.push({
        source: 'workbuddy',
        path: join(ctx.homeDir, relative),
        error: 'models.json 不是数组',
      })
      continue
    }
    const label = relative.includes('.workbuddy-ai') ? 'WorkBuddy AI' : 'WorkBuddy'
    const groups = new Map<string, RawProvider>()
    for (const item of parsed) {
      const entry = record(item)
      if (!entry) continue
      const baseUrl = normalizeBaseUrl(text(entry.url), 'openai')
      if (!baseUrl) continue
      const apiKey = text(entry.apiKey) || null
      const key = `${compareBaseUrl(baseUrl)}|${apiKey ?? ''}`
      const reasoning = record(entry.reasoning)
      const model: RawModel = {
        id: text(entry.id),
        displayName: text(entry.name),
        contextWindow: positiveInt(entry.maxInputTokens) ?? positiveInt(entry.contextWindow),
        maxOutputTokens: positiveInt(entry.maxOutputTokens),
        supportsTools: boolOrNull(entry.supportsToolCall),
        reasoningMode: entry.supportsReasoning === true ? 'effort' : 'none',
        reasoningEffort: text(reasoning?.defaultEffort) || null,
      }
      if (!model.id) continue
      const existing = groups.get(key)
      if (existing) {
        existing.models.push(model)
        continue
      }
      const vendor = text(entry.vendor)
      groups.set(key, {
        source: 'workbuddy',
        sourceLabel: label,
        name:
          vendor && vendor.toLowerCase() !== 'custom'
            ? `${label} · ${vendor}`
            : `${label} · ${hostOf(baseUrl)}`,
        baseUrl,
        protocol: 'openai',
        apiKey,
        models: [model],
        warnings: [],
      })
    }
    for (const group of groups.values()) {
      group.models = cleanModels(group.models)
      if (group.models.length > 0) output.push(group)
    }
  }
  return output
}

function openCodeProviders(ctx: AdapterContext): RawProvider[] {
  const relative = ['.config/opencode/opencode.jsonc', '.config/opencode/opencode.json'].find(
    (item) => ctx.read(item) !== null,
  )
  if (!relative) return []
  const content = ctx.read(relative)
  if (content === null) return []
  let root: Record<string, unknown> | null = null
  try {
    root = record(parseJsonc(content))
  } catch (error) {
    ctx.errors.push({
      source: 'opencode',
      path: join(ctx.homeDir, relative),
      error: `JSONC 解析失败：${messageOf(error)}`,
    })
    return []
  }
  const providers = record(root?.provider ?? root?.providers)
  if (!providers) return []
  const authRoot = record(readJson(ctx, 'opencode', '.local/share/opencode/auth.json')) ?? {}
  const output: RawProvider[] = []
  for (const [id, raw] of Object.entries(providers)) {
    const entry = record(raw)
    if (!entry) continue
    const options = record(entry.options) ?? {}
    const protocol: ModelImportProtocol = /anthropic/i.test(text(entry.npm))
      ? 'anthropic'
      : 'openai'
    const baseUrl = normalizeBaseUrl(text(options.baseURL) || text(options.baseUrl), protocol)
    if (!baseUrl) continue
    const authEntry = record(authRoot[id])
    const inlineKey = text(options.apiKey)
    const authKey = authEntry && text(authEntry.type) === 'api' ? text(authEntry.key) : ''
    const models = cleanModels(
      Object.entries(record(entry.models) ?? {}).flatMap(([modelId, rawModel]) => {
        const model = record(rawModel)
        const limits = record(model?.limit)
        if (!modelId) return []
        return [
          {
            id: modelId,
            displayName: text(model?.name) || modelId,
            contextWindow: positiveInt(limits?.context),
            maxOutputTokens: positiveInt(limits?.output),
            reasoningMode: model?.reasoning === true ? 'effort' : 'none',
          } satisfies RawModel,
        ]
      }),
    )
    const warnings: string[] = []
    if (!models.length) warnings.push('该服务商在 OpenCode 中没有配置模型')
    if (authEntry && text(authEntry.type) !== 'api') {
      warnings.push('OpenCode 使用 OAuth 登录，应用内无法复用该登录态')
    }
    output.push({
      source: 'opencode',
      sourceLabel: 'OpenCode',
      name: text(entry.name) || id,
      baseUrl,
      protocol,
      apiKey: inlineKey || authKey || null,
      models,
      warnings,
    })
  }
  return output
}

function claudeProviders(ctx: AdapterContext): RawProvider[] {
  const output: RawProvider[] = []
  for (const relative of ['.claude/settings.json', '.claude/settings.local.json']) {
    const root = record(readJson(ctx, 'claude', relative))
    if (!root) continue
    const env = record(root.env) ?? {}
    const baseUrl = normalizeBaseUrl(text(env.ANTHROPIC_BASE_URL), 'anthropic')
    if (!baseUrl) continue
    const apiKey = text(env.ANTHROPIC_AUTH_TOKEN) || text(env.ANTHROPIC_API_KEY) || null
    const modelIds = [
      text(env.ANTHROPIC_MODEL),
      text(env.ANTHROPIC_DEFAULT_OPUS_MODEL),
      text(env.ANTHROPIC_DEFAULT_SONNET_MODEL),
      text(env.ANTHROPIC_DEFAULT_HAIKU_MODEL),
      text(env.ANTHROPIC_SMALL_FAST_MODEL),
      text(root.model),
    ].filter((item) => item !== '')
    const warnings: string[] = []
    if (!apiKey) warnings.push('未找到 API Key（可能使用登录态），导入后请补充')
    if (modelIds.length === 0) warnings.push('未配置具体模型，导入后请获取模型列表')
    output.push({
      source: 'claude',
      sourceLabel: 'Claude Code',
      name: `Claude Code · ${hostOf(baseUrl)}`,
      baseUrl,
      protocol: 'anthropic',
      apiKey,
      models: cleanModels(
        modelIds.map((id) => ({
          id,
          displayName: id,
          reasoningMode: /thinking|opus/i.test(id) ? 'effort' : 'none',
        })),
      ),
      warnings,
    })
  }
  return output
}

function codexProviders(ctx: AdapterContext): RawProvider[] {
  const relative = '.codex/config.toml'
  const content = ctx.read(relative)
  if (content === null) return []
  let root: Record<string, unknown>
  try {
    root = parseToml(content)
  } catch (error) {
    ctx.errors.push({
      source: 'codex',
      path: join(ctx.homeDir, relative),
      error: `TOML 解析失败：${messageOf(error)}`,
    })
    return []
  }
  const providers = record(root.model_providers)
  if (!providers) return []
  const auth = record(readJson(ctx, 'codex', '.codex/auth.json')) ?? {}
  const defaultProvider = text(root.model_provider)
  const globalModel = text(root.model)
  const profiles = record(root.profiles) ?? {}
  const output: RawProvider[] = []
  for (const [id, raw] of Object.entries(providers)) {
    const entry = record(raw)
    if (!entry) continue
    const baseUrl = normalizeBaseUrl(text(entry.base_url), 'openai')
    if (!baseUrl) continue
    const warnings: string[] = []
    if (text(entry.wire_api) === 'responses') {
      warnings.push('Codex 使用 Responses 协议；本应用按 Chat Completions 调用，请先测试连接')
    }
    let apiKey = staticHeaderKey(record(entry.http_headers))
    const envKey = text(entry.env_key)
    if (!apiKey && envKey) {
      const fromEnv = text(ctx.env[envKey])
      const fromAuth = envKey === 'OPENAI_API_KEY' ? text(auth.OPENAI_API_KEY) : ''
      apiKey = fromEnv || fromAuth || null
      if (!apiKey) {
        warnings.push(`API Key 来自环境变量 ${envKey}，应用内无法读取，导入后请补充`)
      }
    }
    const models: RawModel[] = []
    if (globalModel && (!defaultProvider || defaultProvider === id)) {
      models.push({ id: globalModel, displayName: globalModel })
    }
    for (const profile of Object.values(profiles)) {
      const entryProfile = record(profile)
      if (!entryProfile) continue
      const provider = text(entryProfile.model_provider) || defaultProvider
      const model = text(entryProfile.model)
      if (model && provider === id) models.push({ id: model, displayName: model })
    }
    const cleaned = cleanModels(models)
    if (cleaned.length === 0) {
      warnings.push('Codex 配置未指定该服务商的模型，导入后请手动获取模型')
    }
    output.push({
      source: 'codex',
      sourceLabel: 'Codex',
      name: text(entry.name) || `Codex · ${hostOf(baseUrl)}`,
      baseUrl,
      protocol: 'openai',
      apiKey,
      models: cleaned,
      warnings,
    })
  }
  return output
}

function readDefault(absolutePath: string): string | null {
  try {
    const stat = statSync(absolutePath)
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return null
    return readFileSync(absolutePath, 'utf8')
  } catch {
    return null
  }
}

function candidateId(key: string): string {
  return createHash('sha1').update(key).digest('hex').slice(0, 12)
}

function providerMatches(
  row: { baseUrl: string; protocol: string },
  candidate: { baseUrl: string; protocol: ModelImportProtocol },
): boolean {
  return (
    compareBaseUrl(row.baseUrl) === compareBaseUrl(candidate.baseUrl) &&
    row.protocol === candidate.protocol
  )
}

export interface ModelImportService {
  scan(): ModelImportScanResult
  apply(payload: Record<string, unknown> | undefined): ModelImportApplyResult
}

interface RawScanResult {
  available: boolean
  reason: string | null
  errors: ModelImportScanError[]
  providers: RawProvider[]
}

const SOURCE_ORDER: ModelImportSource[] = ['qoder', 'workbuddy', 'opencode', 'claude', 'codex']

export function createModelImportService(
  db: OpsDatabase,
  deps: ModelImportDeps = {},
): ModelImportService {
  const settingsModels = createSettingsModelsService(db)
  const home = deps.homeDir?.trim() || homedir()
  const env = deps.env ?? process.env
  const readTextFile = deps.readTextFile ?? readDefault

  function scanRaw(): RawScanResult {
    const available = deps.isDesktop ?? env.OPS_AGENT_DESKTOP === '1'
    if (!available) {
      return {
        available: false,
        reason: '仅桌面客户端支持读取本机客户端配置',
        errors: [],
        providers: [],
      }
    }
    const errors: ModelImportScanError[] = []
    const ctx: AdapterContext = {
      homeDir: home,
      env,
      errors,
      read(relative) {
        try {
          return readTextFile(join(home, relative))
        } catch {
          return null
        }
      },
    }
    const adapters: Array<{
      source: ModelImportSource
      run: (context: AdapterContext) => RawProvider[]
    }> = [
      { source: 'qoder', run: qoderProviders },
      { source: 'workbuddy', run: workBuddyProviders },
      { source: 'opencode', run: openCodeProviders },
      { source: 'claude', run: claudeProviders },
      { source: 'codex', run: codexProviders },
    ]
    const raw: RawProvider[] = []
    for (const adapter of adapters) {
      try {
        raw.push(...adapter.run(ctx))
      } catch (error) {
        errors.push({
          source: adapter.source,
          path: '',
          error: `读取 ${adapter.source} 配置失败：${messageOf(error)}`,
        })
      }
    }
    return { available: true, reason: null, errors, providers: raw }
  }

  function buildImportOptions(raws: RawProvider[]): ImportOptionInternal[] {
    const providers = listModelProviders(db)
    const existingModels = new Map(
      providers.map((provider) => [
        provider.id,
        new Set(listProviderModels(db, provider.id).map((model) => model.modelId)),
      ]),
    )
    const keysByProvider = new Map<string, Set<string>>()
    for (const raw of raws) {
      if (!raw.baseUrl || !raw.apiKey) continue
      const providerKey = `${compareBaseUrl(raw.baseUrl)}|${raw.protocol}`
      const keys = keysByProvider.get(providerKey) ?? new Set<string>()
      keys.add(raw.apiKey)
      keysByProvider.set(providerKey, keys)
    }
    const options: ImportOptionInternal[] = []
    const seen = new Set<string>()
    for (const raw of raws) {
      if (!raw.baseUrl) continue
      const providerKey = `${compareBaseUrl(raw.baseUrl)}|${raw.protocol}`
      const matched = providers.find((row) => providerMatches(row, raw)) ?? null
      const addedModels = matched
        ? (existingModels.get(matched.id) ?? new Set<string>())
        : new Set<string>()
      const warnings = [...raw.warnings]
      if ((keysByProvider.get(providerKey)?.size ?? 0) > 1) {
        warnings.push('同一地址在多个客户端中使用了不同 API Key，已保留第一个')
      }
      for (const model of cleanModels(raw.models)) {
        const id = candidateId(`${raw.sourceLabel}|${providerKey}|${model.id}`)
        if (seen.has(id)) continue
        seen.add(id)
        options.push({
          id,
          source: raw.source,
          source_label: raw.sourceLabel,
          provider_name: raw.name,
          base_url: raw.baseUrl,
          protocol: raw.protocol,
          has_api_key: Boolean(raw.apiKey),
          api_key_hint: maskKey(raw.apiKey),
          model_id: model.id,
          display_name: model.displayName || model.id,
          context_window: model.contextWindow ?? null,
          max_output_tokens: model.maxOutputTokens ?? null,
          supports_tools: model.supportsTools ?? null,
          reasoning_mode: model.reasoningMode ?? 'none',
          reasoning_effort: model.reasoningEffort ?? null,
          already_added: addedModels.has(model.id),
          warnings: [...new Set(warnings)],
          provider_key: providerKey,
          api_key: raw.apiKey,
        })
      }
    }
    return options
  }

  function publicOptions(options: ImportOptionInternal[]): ModelImportModelOption[] {
    return options.map((option) => ({
      id: option.id,
      source: option.source,
      source_label: option.source_label,
      provider_name: option.provider_name,
      base_url: option.base_url,
      protocol: option.protocol,
      has_api_key: option.has_api_key,
      api_key_hint: option.api_key_hint,
      model_id: option.model_id,
      display_name: option.display_name,
      context_window: option.context_window,
      max_output_tokens: option.max_output_tokens,
      supports_tools: option.supports_tools,
      reasoning_mode: option.reasoning_mode,
      reasoning_effort: option.reasoning_effort,
      already_added: option.already_added,
      warnings: option.warnings,
    }))
  }

  function groupOptions(options: ImportOptionInternal[]): ModelImportSourceGroup[] {
    const groups = new Map<
      string,
      { source: ModelImportSource; label: string; models: ImportOptionInternal[] }
    >()
    for (const option of options) {
      const key = `${option.source}\u0000${option.source_label}`
      const group = groups.get(key) ?? {
        source: option.source,
        label: option.source_label,
        models: [],
      }
      group.models.push(option)
      groups.set(key, group)
    }
    return [...groups.values()]
      .sort((left, right) => {
        const order =
          SOURCE_ORDER.indexOf(left.source) - SOURCE_ORDER.indexOf(right.source)
        return order !== 0 ? order : left.label.localeCompare(right.label, 'zh-CN')
      })
      .map((group) => ({
        ...group,
        models: publicOptions(group.models),
      }))
  }

  function scan(): ModelImportScanResult {
    const raw = scanRaw()
    const options = raw.available ? buildImportOptions(raw.providers) : []
    return {
      available: raw.available,
      reason: raw.reason,
      sources: groupOptions(options),
      errors: raw.errors,
    }
  }

  function apply(payload: Record<string, unknown> | undefined): ModelImportApplyResult {
    const raw = scanRaw()
    if (!raw.available) {
      throw new RpcError('unavailable', raw.reason ?? '仅桌面客户端支持读取本机客户端配置')
    }
    const ids = Array.isArray(payload?.ids)
      ? [...new Set(payload.ids.map((item) => text(item)).filter((item) => item !== ''))]
      : []
    if (ids.length === 0) throw new RpcError('invalid_argument', '请选择要导入的模型')
    const selected = new Set(ids)
    const options = buildImportOptions(raw.providers).filter((item) => selected.has(item.id))
    if (options.length === 0) {
      throw new RpcError('invalid_argument', '选中的模型已失效，请重新扫描')
    }
    const providerGroups = new Map<string, ImportOptionInternal[]>()
    for (const option of options) {
      const group = providerGroups.get(option.provider_key) ?? []
      group.push(option)
      providerGroups.set(option.provider_key, group)
    }
    const result: ModelImportApplyResult = {
      imported_providers: 0,
      imported_models: 0,
      skipped_models: 0,
      skipped_providers: 0,
      candidates: [],
      errors: [...raw.errors],
    }
    let providers = settingsModels.providers.list()
    const usedNames = new Set(providers.map((provider) => provider.name))
    const uniqueName = (name: string): string => {
      const base = name.trim() || '导入的模型服务'
      if (!usedNames.has(base)) {
        usedNames.add(base)
        return base
      }
      for (let index = 2; index < 100; index += 1) {
        const candidate = `${base} (${index})`
        if (!usedNames.has(candidate)) {
          usedNames.add(candidate)
          return candidate
        }
      }
      const fallback = `${base} (${Date.now()})`
      usedNames.add(fallback)
      return fallback
    }
    for (const group of providerGroups.values()) {
      const first = group[0]!
      try {
        const models = [...new Map(group.map((item) => [item.model_id, item])).values()]
        const warnings = [...new Set(group.flatMap((item) => item.warnings))]
        const keys = [...new Set(group.map((item) => item.api_key).filter((key): key is string => Boolean(key)))]
        if (keys.length > 1) {
          warnings.push('同一服务存在多个 API Key，已保留第一个')
        }
        let provider =
          providers.find((row) =>
            providerMatches(row, {
              baseUrl: first.base_url,
              protocol: first.protocol,
            }),
          ) ?? null
        let created = false
        if (!provider) {
          provider = settingsModels.providers.create({
            name: uniqueName(first.provider_name),
            baseUrl: first.base_url,
            protocol: first.protocol,
            model: first.model_id,
            contextWindow: first.context_window,
            maxOutputTokens: first.max_output_tokens,
            contextSource: first.context_window ? 'imported' : 'default',
            supportsToolListChange: true,
            isDefault: providers.length === 0,
            enabled: true,
          })
          providers = settingsModels.providers.list()
          created = true
          result.imported_providers += 1
        } else {
          result.skipped_providers += 1
        }
        const apiKey = keys[0] ?? null
        if (apiKey) {
          const secretRef = `secret://model/${provider.id}/apiKey`
          if (getSecret(db, secretRef)) {
            warnings.push('已保留现有 API Key，未用导入配置覆盖')
          } else if (deps.storeApiKey) {
            deps.storeApiKey(provider.id, apiKey)
          } else {
            warnings.push('未配置密钥存储，API Key 未写入')
          }
        }
        const existingModels = new Set(
          listProviderModels(db, provider.id).map((model) => model.modelId),
        )
        const previous = existingModels.size
        let added = 0
        let skipped = 0
        for (const model of models) {
          if (existingModels.has(model.model_id)) {
            skipped += 1
            continue
          }
          settingsModels.models.create({
            providerId: provider.id,
            modelId: model.model_id,
            displayName: model.display_name,
            protocol: first.protocol,
            contextWindow: model.context_window,
            maxOutputTokens: model.max_output_tokens,
            contextSource: model.context_window ? 'imported' : 'default',
            reasoningMode: model.reasoning_mode,
            reasoningEffort: model.reasoning_effort,
            supportsTools: model.supports_tools,
            isDefault: existingModels.size === 0 && added === 0,
            enabled: true,
          })
          existingModels.add(model.model_id)
          added += 1
        }
        if (!created && added > 0 && previous === 0) {
          settingsModels.providers.update(provider.id, {
            model: first.model_id,
            contextWindow: first.context_window,
            maxOutputTokens: first.max_output_tokens,
            contextSource: first.context_window ? 'imported' : 'default',
          })
        }
        result.imported_models += added
        result.skipped_models += skipped
        result.candidates.push({
          id: candidateId(first.provider_key),
          name: provider.name,
          provider_id: provider.id,
          created_provider: created,
          added_models: added,
          skipped_models: skipped,
          warnings,
        })
      } catch (error) {
        result.errors.push({
          source: first.source,
          path: '',
          error: `导入「${first.provider_name}」失败：${messageOf(error)}`,
        })
      }
    }
    return result
  }

  return { scan, apply }
}
