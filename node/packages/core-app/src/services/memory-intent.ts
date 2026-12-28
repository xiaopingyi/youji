import {
  getSecret,
  listModelProviders,
  type ModelProviderRow,
  type OpsDatabase,
} from '@ops-agent/core-db'
import {
  createModelClient,
  type ModelClient,
} from '@ops-agent/core-agent'
import { createProviderFetch } from './outbound-proxy'
import { redactText } from './redaction'

/** 自然语言记忆操作：让模型判断写入/删除的范围、服务器与主题，不直接编辑事实行。 */

export interface MemoryIntentCandidate {
  id: string
  environment: string | null
  entity: string
  predicate: string
  content: string
  status: string
}

export interface MemoryIntentInput {
  scopeId: string
  scopeLabel: string
  text: string
  aliases: string[]
  candidates: MemoryIntentCandidate[]
}

export interface MemoryIntentPlan {
  action: 'add' | 'delete' | 'clarify'
  scope: 'project' | 'global'
  environment: string | null
  entity: string | null
  predicate: string | null
  content: string | null
  target_ids: string[]
  reason: string
  question: string | null
}

export interface MemoryIntentDeps {
  decrypt: (payload: string) => string
  model?: ModelClient
}

const SYSTEM_PROMPT = `你是项目记忆整理器。用户会用自然语言要求“记住”或“忘掉”某些信息。
结合当前范围和候选记忆，只输出一个 JSON 对象，不要 Markdown，不要解释。格式：
{
  "action": "add | delete | clarify",
  "scope": "project | global",
  "environment": "服务器别名或空字符串",
  "entity": "对象（简短稳定，例如 xinjiapo、postgres、nas 备份）",
  "predicate": "属性（例如 版本、数据目录、部署方式）",
  "content": "一句可独立理解的事实，不要包含“记住/忘掉”这类指令词",
  "target_ids": ["要删除的候选 id"],
  "reason": "一句话说明你的判断",
  "question": "仅 action=clarify 时向用户追问"
}

规则：
- 用户说到“所有项目/全局/通用/跨工作区”时 scope=global，否则沿用当前范围。
- 用户明确服务器或主机时，environment 填给定别名；不确定就留空，不要编造。
- add：如果候选里已有同一 environment+entity+predicate，视为更新，content 写新值；否则新增。
- delete：target_ids 只能从候选 id 中选；指向不明确或可能误删多项时 action=clarify 并提问。
- 不要写密码、Token、API Key、私钥；敏感值写成 [REDACTED]。`

function stripFence(raw: string): string {
  let text = String(raw ?? '').trim()
  if (text.startsWith('```')) {
    text = text.replace(/^```[a-zA-Z]*\s*/, '').replace(/\s*```$/, '')
  }
  return text
}

function parsePlan(raw: string): Record<string, unknown> | null {
  const text = stripFence(raw)
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const data = JSON.parse(text.slice(start, end + 1))
    return data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function resolveModel(
  db: OpsDatabase,
  deps: MemoryIntentDeps,
): { client: ModelClient; model: string } {
  if (deps.model) return { client: deps.model, model: 'stub' }
  const providers = listModelProviders(db).filter((provider) => provider.enabled)
  const provider: ModelProviderRow | undefined =
    providers.find((item) => item.isDefault) ?? providers[0]
  if (!provider) throw new Error('未配置模型服务：请先在设置中添加并启用模型 provider')
  const secret = getSecret(db, `secret://model/${provider.id}/apiKey`)
  let apiKey: string | undefined
  if (secret) {
    try {
      apiKey = deps.decrypt(secret.ciphertext) || undefined
    } catch {
      apiKey = undefined
    }
  }
  return {
    client: createModelClient({
      baseUrl: provider.baseUrl,
      model: provider.model,
      protocol: provider.protocol,
      fetchImpl: createProviderFetch(provider.proxyMode),
      ...(apiKey ? { apiKey } : {}),
    }),
    model: provider.model,
  }
}

function textOf(value: unknown, limit = 200): string {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit)
}

export async function planMemoryIntent(
  db: OpsDatabase,
  deps: MemoryIntentDeps,
  input: MemoryIntentInput,
): Promise<MemoryIntentPlan> {
  const text = input.text.trim()
  if (!text) throw new Error('记忆指令不能为空')
  const candidates = input.candidates.slice(0, 80)
  const candidateLines = candidates.map(
    (item) =>
      `- id=${item.id} | env=${item.environment || '未指定'} | ${item.entity} · ${item.predicate} | ${item.content.slice(0, 140)}`,
  )
  const user = [
    `当前范围：${input.scopeLabel}（scope_id=${input.scopeId}）`,
    input.aliases.length ? `已知服务器别名：${input.aliases.join('、')}` : '',
    candidates.length ? `候选记忆：\n${candidateLines.join('\n')}` : '候选记忆：无',
    `用户指令：${redactText(text)}`,
  ]
    .filter(Boolean)
    .join('\n\n')

  const { client } = resolveModel(db, deps)
  const response = await client.chat({
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: user },
    ],
    temperature: 0,
    maxOutputTokens: 700,
  })
  const raw = String(response.content ?? '')
  const data = parsePlan(raw)
  if (!data) throw new Error('模型没有返回可解析的记忆计划')

  const allowed = new Set(candidates.map((item) => item.id))
  const targetIds = Array.isArray(data.target_ids)
    ? data.target_ids
        .map((item) => String(item))
        .filter((item) => allowed.has(item))
    : []
  const actionRaw = String(data.action ?? 'clarify').toLowerCase()
  const action: MemoryIntentPlan['action'] =
    actionRaw === 'add' || actionRaw === 'delete' ? actionRaw : 'clarify'

  return {
    action,
    scope: String(data.scope ?? '').toLowerCase() === 'global' ? 'global' : 'project',
    environment: textOf(data.environment, 64) || null,
    entity: textOf(data.entity, 100) || null,
    predicate: textOf(data.predicate, 100) || null,
    content: textOf(data.content, 500) || null,
    target_ids: targetIds,
    reason: textOf(data.reason, 200),
    question: textOf(data.question, 200) || null,
  }
}
