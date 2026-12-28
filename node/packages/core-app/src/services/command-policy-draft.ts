import {
  getSecret,
  listModelProviders,
  listProviderModels,
  listServerTargets,
  runEvents,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { createModelClient, type ModelClient } from '@ops-agent/core-agent'
import { createProviderFetch } from './outbound-proxy'
import {
  decideCommandPolicy,
  hostMatches,
  validatePolicyMatcher,
  MAX_COMMAND_REGEX_COUNT,
  MAX_COMMAND_REGEX_LENGTH,
} from '@ops-agent/core-safety'
import { desc, eq } from 'drizzle-orm'

import { redactText } from './redaction'

/**
 * 自然语言 → 命令策略草稿。
 *
 * 模型只负责拆解意图；正则复杂度、禁止规则、Shell 工具和最终保存都由确定逻辑校验。
 */

export const DRAFT_MAX_RULES = 6
export const DRAFT_MAX_SAMPLES = 10

export interface CommandPolicyDraftRule {
  name: string
  effect: 'deny'
  tools: string[]
  matcher: Record<string, unknown>
  reason: string
  host_scope: Record<string, unknown>
}

export interface CommandPolicyDraft {
  summary: string
  questions: string[]
  rules: CommandPolicyDraftRule[]
  warnings: string[]
  model: string
}

export interface CommandPolicyPreviewCommand {
  command: string
  source: 'sample' | 'recent'
  decision: 'allow' | 'ask' | 'deny' | 'invalid'
  matched_rules: string[]
  reason: string
}

export interface CommandPolicyPreview {
  commands: CommandPolicyPreviewCommand[]
  rules: Array<{ name: string; matched: number; examples: string[] }>
  sampled: number
  warnings: string[]
}

export interface CommandPolicyDraftDeps {
  decrypt(ciphertext: string): string
  model?: ModelClient
  modelName?: string
}

const SHELL_TOOLS = ['run_command', 'run_shell']

const SYSTEM_PROMPT = `你是运维命令策略编译器。把用户的中文描述编译成一到多条"禁止执行"规则，只输出 JSON，不要输出 Markdown、解释或思考过程。

输出必须是一个可直接 JSON.parse 的对象；不要在 JSON 前后写任何文字。

硬性要求：
1. 只生成 effect="deny" 的规则；不要生成 allow 或 ask。
2. 只适用于 run_command 和 run_shell。
3. 优先使用结构化 matcher；只有结构化无法表达时才使用 command_regex。
4. 同一条规则能覆盖多个命令时，用数组表示（路径、可执行文件、选项或正则），不要拆成多条重复规则。
5. 不确定的意图不要猜，放进 questions，规则可以为空。
6. 禁止编造主机别名；主机范围只能使用用户给定或留空（全部主机）。
7. 每条规则必须有 name、reason 和至少一个 matcher 条件。
8. 输出最多 ${DRAFT_MAX_RULES} 条规则；command_regex 每条规则最多 ${MAX_COMMAND_REGEX_COUNT} 条、每条最多 ${MAX_COMMAND_REGEX_LENGTH} 字符，不使用反向引用或嵌套量词。

JSON 结构：
{
  "summary": "一句话说明",
  "questions": ["需要用户补充的问题"],
  "rules": [
    {
      "name": "规则名",
      "reason": "命中时给用户看的原因",
      "tools": ["run_command", "run_shell"],
      "matcher": {
        "executables": ["rm", "mv"],
        "path_prefixes": ["/opt/app"],
        "path_match": "within_or_ancestor",
        "flags_any": ["--force"],
        "command_regex": ["(^|\\\\s)curl\\\\b.*\\\\s-k(\\\\s|$)"]
      },
      "host_scope": { "aliases": ["prod-*"] }
    }
  ]
}`

function resolveModel(
  db: OpsDatabase,
  deps: CommandPolicyDraftDeps,
  selection: { providerId?: string | null; modelId?: string | null } = {},
): { client: ModelClient; model: string; maxOutputTokens: number } {
  if (deps.model) {
    return { client: deps.model, model: deps.modelName ?? 'stub', maxOutputTokens: 4096 }
  }
  const providers = listModelProviders(db).filter((provider) => provider.enabled)
  const provider =
    (selection.providerId
      ? providers.find((item) => item.id === selection.providerId)
      : undefined) ??
    providers.find((item) => item.isDefault) ??
    providers[0]
  if (!provider) throw new Error('未配置模型服务：请先在设置中添加并启用模型 provider')
  const secret = getSecret(db, `secret://model/${provider.id}/apiKey`)
  // 与对话运行时一致：数据库密钥优先，解不开时回退环境变量。
  let apiKey: string | undefined = process.env.OPS_AGENT_API_KEY?.trim() || undefined
  let decryptFailed = false
  if (secret) {
    try {
      apiKey = deps.decrypt(secret.ciphertext) || apiKey
    } catch {
      decryptFailed = true
    }
  }
  if (!apiKey) {
    throw new Error(
      decryptFailed
        ? `模型服务「${provider.name}」的 API Key 无法解密（可能更换过设置加密密钥），请到“模型服务”里重新保存一次 Key`
        : `模型服务「${provider.name}」未配置 API Key，请到“模型服务”里配置`,
    )
  }
  const entries = listProviderModels(db, provider.id).filter((entry) => entry.enabled)
  const entry =
    (selection.modelId
      ? entries.find(
          (item) => item.id === selection.modelId || item.modelId === selection.modelId,
        )
      : undefined) ??
    entries.find((item) => item.isDefault) ??
    entries[0]
  const modelName = entry?.modelId ?? provider.model
  const maxOutputTokens = Math.min(
    8192,
    Math.max(1024, Number(entry?.maxOutputTokens ?? provider.maxOutputTokens) || 4096),
  )
  return {
    client: createModelClient({
      baseUrl: provider.baseUrl,
      model: modelName,
      protocol: provider.protocol,
      fetchImpl: createProviderFetch(provider.proxyMode),
      ...(apiKey ? { apiKey } : {}),
    }),
    model: entry?.displayName || modelName,
    maxOutputTokens,
  }
}

function textOf(value: unknown, limit: number): string {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit)
}

/** 从模型输出中截取第一个平衡的 JSON 对象/数组，忽略前后说明文字。 */
function extractJsonText(text: string): string | null {
  const cleaned = text
    .replace(/^\uFEFF/, '')
    .replace(/```(?:json)?\s*/gi, '')
    .replace(/```/g, '')
    .trim()
  const starts = [cleaned.indexOf('{'), cleaned.indexOf('[')].filter((index) => index >= 0)
  if (starts.length === 0) return null
  const start = Math.min(...starts)
  const open = cleaned[start]
  const close = open === '{' ? '}' : ']'
  let depth = 0
  let quote: '"' | "'" | null = null
  let escaped = false
  for (let index = start; index < cleaned.length; index += 1) {
    const char = cleaned[index]
    if (quote) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === open) depth += 1
    else if (char === close) {
      depth -= 1
      if (depth === 0) return cleaned.slice(start, index + 1)
    }
  }
  return null
}

function stripTrailingCommas(text: string): string {
  let output = ''
  let quote: '"' | null = null
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? ''
    if (quote) {
      output += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === quote) quote = null
      continue
    }
    if (char === '"') {
      quote = char
      output += char
      continue
    }
    if (char === ',') {
      let next = index + 1
      while (next < text.length && /\s/.test(text[next] ?? '')) next += 1
      if (text[next] === '}' || text[next] === ']') continue
    }
    output += char
  }
  return output
}

function parseDraft(raw: string): Record<string, unknown> | null {
  const extracted = extractJsonText(raw)
  if (!extracted) return null
  const text = stripTrailingCommas(extracted)
  try {
    const parsed = JSON.parse(text)
    if (Array.isArray(parsed)) return { rules: parsed }
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function stringList(value: unknown, limit = 20): string[] {
  return Array.isArray(value)
    ? value.map((item) => String(item).trim()).filter(Boolean).slice(0, limit)
    : []
}

function normalizeRule(value: unknown, index: number): {
  rule: CommandPolicyDraftRule | null
  warnings: string[]
} {
  const warnings: string[] = []
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { rule: null, warnings: ['模型返回了无效规则，已忽略'] }
  }
  const raw = value as Record<string, unknown>
  const name = textOf(raw.name, 100)
  const reason = textOf(raw.reason, 300)
  if (!name || !reason) {
    return { rule: null, warnings: [`第 ${index + 1} 条规则缺少名称或原因，已忽略`] }
  }
  const effect = String(raw.effect ?? 'deny').toLowerCase()
  if (effect !== 'deny') {
    warnings.push(`第 ${index + 1} 条规则不是禁止规则，已忽略`)
    return { rule: null, warnings }
  }
  const tools = stringList(raw.tools).filter((tool) => SHELL_TOOLS.includes(tool))
  const matcher =
    raw.matcher && typeof raw.matcher === 'object' && !Array.isArray(raw.matcher)
      ? (raw.matcher as Record<string, unknown>)
      : {}
  const matcherErrors = validatePolicyMatcher(matcher)
  if (matcherErrors.length > 0) {
    warnings.push(`第 ${index + 1} 条规则条件无效：${matcherErrors[0]}`)
    return { rule: null, warnings }
  }
  const aliases = Array.isArray((raw.host_scope as Record<string, unknown> | undefined)?.aliases)
    ? stringList((raw.host_scope as Record<string, unknown>).aliases)
    : []
  return {
    rule: {
      name,
      effect: 'deny',
      tools: tools.length > 0 ? tools : SHELL_TOOLS,
      matcher,
      reason,
      host_scope: aliases.length > 0 ? { aliases } : {},
    },
    warnings,
  }
}

export function validateDraftRules(
  rules: unknown,
): { rules: CommandPolicyDraftRule[]; warnings: string[] } {
  const warnings: string[] = []
  const list = Array.isArray(rules) ? rules : []
  if (list.length === 0) return { rules: [], warnings: ['没有可保存的规则'] }
  const normalized: CommandPolicyDraftRule[] = []
  const seen = new Set<string>()
  for (const [index, value] of list.slice(0, DRAFT_MAX_RULES).entries()) {
    const { rule, warnings: ruleWarnings } = normalizeRule(value, index)
    warnings.push(...ruleWarnings)
    if (!rule) continue
    const key = JSON.stringify([rule.tools, rule.matcher, rule.host_scope])
    if (seen.has(key)) {
      warnings.push(`第 ${index + 1} 条规则与前面的规则重复，已合并`)
      continue
    }
    seen.add(key)
    normalized.push(rule)
  }
  return { rules: normalized, warnings }
}

export async function draftCommandPolicyRules(
  db: OpsDatabase,
  deps: CommandPolicyDraftDeps,
  input: {
    text: string
    sampleCommands?: string[]
    aliases?: string[]
    hostScope?: Record<string, unknown>
    providerId?: string | null
    modelId?: string | null
  },
): Promise<CommandPolicyDraft> {
  const text = input.text.trim()
  if (!text) throw new Error('请描述要禁止的操作')
  const aliases = input.aliases?.length
    ? input.aliases
    : listServerTargets(db).map((item) => item.alias)
  const samples = (input.sampleCommands ?? [])
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, DRAFT_MAX_SAMPLES)
  const hostScopeAliases = stringList(input.hostScope?.aliases)
  const user = [
    `需要禁止的操作：${redactText(text).slice(0, 3000)}`,
    aliases.length ? `已知主机别名：${aliases.slice(0, 40).join('、')}` : '已知主机别名：无',
    hostScopeAliases.length
      ? `本次规则默认主机范围：${hostScopeAliases.join('、')}`
      : '本次规则默认主机范围：全部主机',
    samples.length
      ? `用户提供的示例命令：\n${samples.map((item) => `- ${redactText(item).slice(0, 300)}`).join('\n')}`
      : '用户没有提供示例命令',
    '已有内置保护（不要重复生成）：' +
      '格式化磁盘、递归删除关键目录、重启/关机、清空防火墙、读取 .env/密钥、删除 Docker/K8s 资源等。',
  ].join('\n\n')

  const { client, model, maxOutputTokens } = resolveModel(db, deps, {
    providerId: input.providerId,
    modelId: input.modelId,
  })
  const response = await client.chat({
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: user },
    ],
    temperature: 0,
    maxOutputTokens,
  })
  const rawContent = String(response.content ?? '').trim()
  const rawThinking = String(response.thinking ?? '').trim()
  const parsed = parseDraft(rawContent) ?? parseDraft(rawThinking)
  if (!parsed) {
    const finish = response.finishReason ? `，finish=${response.finishReason}` : ''
    const snippet = redactText(rawContent || rawThinking).slice(0, 240)
    throw new Error(
      `模型没有返回可解析的规则草稿${finish}${snippet ? `。模型原文片段：${snippet}` : '（模型返回为空）'}`,
    )
  }
  const { rules, warnings } = validateDraftRules(parsed.rules)
  const scoped = rules.map((rule) => {
    const requested = stringList(rule.host_scope.aliases)
    const allowed = requested.filter((pattern) =>
      aliases.some((alias) => hostMatches({ aliases: [pattern] }, alias)),
    )
    if (requested.length > 0 && allowed.length === 0) {
      warnings.push(`规则「${rule.name}」的主机范围不在已知别名内，已改为默认范围`)
    }
    const finalAliases = allowed.length > 0 ? allowed : hostScopeAliases
    return {
      ...rule,
      host_scope: finalAliases.length > 0 ? { aliases: finalAliases } : {},
    }
  })
  const questions = stringList(parsed.questions, 5)
  return {
    summary: textOf(parsed.summary, 200),
    questions,
    rules: scoped,
    warnings,
    model,
  }
}

export function recentPolicyCommands(db: OpsDatabase, limit = 200): string[] {
  const rows = db
    .select()
    .from(runEvents)
    .where(eq(runEvents.kind, 'policy_decision'))
    .orderBy(desc(runEvents.createdAt))
    .limit(Math.max(1, Math.min(limit, 1000)))
    .all()
  const commands: string[] = []
  for (const row of rows) {
    const payload = (row.payload ?? {}) as Record<string, unknown>
    const command = String(payload.command ?? '').trim()
    if (!command || commands.includes(command)) continue
    commands.push(command)
    if (commands.length >= limit) break
  }
  return commands
}

export function previewCommandPolicyRules(
  db: OpsDatabase,
  input: { rules: unknown; sampleCommands?: string[]; includeRecent?: boolean; host?: string | null },
): CommandPolicyPreview {
  const { rules, warnings } = validateDraftRules(input.rules)
  if (rules.length === 0) {
    return { commands: [], rules: [], sampled: 0, warnings }
  }
  const samples = (input.sampleCommands ?? [])
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 50)
  const recent = input.includeRecent === false ? [] : recentPolicyCommands(db, 200)
  const commands = [
    ...samples.map((command) => ({ command, source: 'sample' as const })),
    ...recent.map((command) => ({ command, source: 'recent' as const })),
  ]
  const snapshot = {
    revision: 1,
    enforcement: 'enforce' as const,
    strict: false,
    enabled: true,
    rules: rules.map((rule, index) => ({
      id: `draft-${index}`,
      name: rule.name,
      effect: rule.effect,
      tools: rule.tools,
      host_scope: rule.host_scope,
      matcher: rule.matcher,
      reason: rule.reason,
    })),
  }
  const perRule = new Map(rules.map((rule) => [rule.name, { matched: 0, examples: [] as string[] }]))
  const results: CommandPolicyPreviewCommand[] = []
  for (const item of commands.slice(0, 250)) {
    const decision = decideCommandPolicy({
      command: item.command,
      tool: 'run_shell',
      host: input.host ?? null,
      snapshot,
      permissionMode: 'auto',
    })
    const matchedRules = decision.matchedRules
      .filter((match) => match.rule.id.startsWith('draft-'))
      .map((match) => match.rule.name)
    for (const name of matchedRules) {
      const entry = perRule.get(name)
      if (!entry) continue
      entry.matched += 1
      if (entry.examples.length < 3) entry.examples.push(redactText(item.command).slice(0, 180))
    }
    results.push({
      command: redactText(item.command).slice(0, 300),
      source: item.source,
      decision: decision.effect,
      matched_rules: matchedRules,
      reason: decision.reason,
    })
  }
  return {
    commands: results.filter((item) => item.matched_rules.length > 0).slice(0, 20),
    rules: rules.map((rule) => ({
      name: rule.name,
      matched: perRule.get(rule.name)?.matched ?? 0,
      examples: perRule.get(rule.name)?.examples ?? [],
    })),
    sampled: Math.min(commands.length, 250),
    warnings,
  }
}
