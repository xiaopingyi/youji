import { formatErrorWithCause } from '@ops-agent/core-agent'
import { createProviderFetch } from './outbound-proxy'

/**
 * OpenAI 兼容端点的模型元数据读取（移植 backend/src/core/model_metadata.py）。
 *
 * 只做两件事：尝试根地址与 /v1 地址拉取 /models；把能力字段规范化成
 * context_window / max_output_tokens。错误信息保留重试详情，方便前端提示。
 */

export const MIN_CONTEXT_WINDOW = 1000
export const MAX_CONTEXT_WINDOW = 2_000_000
export const MIN_OUTPUT_TOKENS = 256
export const MAX_OUTPUT_TOKENS = 1_000_000

export interface NormalizedModel {
  id: string
  display_name: string
  owned_by: string | null
  supported_endpoint_types: unknown
  context_window: number | null
  max_output_tokens: number | null
  context_source: 'detected' | 'known' | 'default'
}

export interface FetchedModels {
  base_url: string
  models: NormalizedModel[]
}

export class ModelMetadataError extends Error {}

const CONTEXT_KEYS = [
  'max_model_len',
  'context_window',
  'context_length',
  'max_context_length',
  'max_context_tokens',
  'max_input_tokens',
]
const OUTPUT_KEYS = ['max_output_tokens', 'max_completion_tokens', 'max_new_tokens', 'max_tokens']

function knownCapabilities(modelId: string): { context: number; output: number } | null {
  if (/^deepseek-v4(?:\.1)?-(?:pro|flash)$/i.test(modelId.trim())) {
    return { context: 1_048_576, output: 393_216 }
  }
  return null
}

export function candidateBaseUrls(baseUrl: string): string[] {
  const raw = String(baseUrl ?? '')
    .trim()
    .replace(/\/+$/, '')
  if (!raw) return []
  const candidates = [raw]
  if (!raw.toLowerCase().endsWith('/v1')) candidates.push(`${raw}/v1`)
  return [...new Set(candidates)]
}

export function deriveMaxOutput(contextWindow: number): number {
  return Math.max(MIN_OUTPUT_TOKENS, Math.min(8192, Math.max(1024, Math.floor(contextWindow / 8))))
}

function positiveInt(value: unknown): number | null {
  const number = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : null
}

function pickInt(item: Record<string, unknown>, keys: string[]): number | null {
  const containers = [item, item.metadata, item.limits, item.capabilities]
  for (const container of containers) {
    if (!container || typeof container !== 'object') continue
    for (const key of keys) {
      const value = positiveInt((container as Record<string, unknown>)[key])
      if (value !== null) return value
    }
  }
  return null
}

function normalizeModel(item: Record<string, unknown>): NormalizedModel | null {
  const id = String(item.id ?? '').trim()
  if (!id) return null
  let context = pickInt(item, CONTEXT_KEYS)
  let output = pickInt(item, OUTPUT_KEYS)
  let source: NormalizedModel['context_source'] = context === null ? 'default' : 'detected'
  if (context === null) {
    const known = knownCapabilities(id)
    if (known) {
      context = known.context
      output = known.output
      source = 'known'
    }
  }
  if (context !== null) {
    context = Math.max(MIN_CONTEXT_WINDOW, Math.min(context, MAX_CONTEXT_WINDOW))
    if (output === null) output = deriveMaxOutput(context)
    output = Math.max(MIN_OUTPUT_TOKENS, Math.min(output, MAX_OUTPUT_TOKENS))
    if (output >= context) output = deriveMaxOutput(context)
  }
  return {
    id,
    display_name: String(item.display_name ?? item.name ?? id),
    owned_by: item.owned_by === undefined || item.owned_by === null ? null : String(item.owned_by),
    supported_endpoint_types: item.supported_endpoint_types ?? null,
    context_window: context,
    max_output_tokens: output,
    context_source: source,
  }
}

function protocolHeaders(protocol: string, apiKey: string | null): Record<string, string> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (apiKey) {
    if (protocol === 'anthropic') headers['x-api-key'] = apiKey
    else headers.authorization = `Bearer ${apiKey}`
  }
  if (protocol === 'anthropic') headers['anthropic-version'] = '2023-06-01'
  return headers
}

export async function fetchModels(options: {
  baseUrl: string
  apiKey?: string | null
  protocol?: string | null
  timeoutMs?: number
  proxyMode?: string | null
}): Promise<FetchedModels> {
  const fetchImpl = createProviderFetch(options.proxyMode)
  const protocol = String(options.protocol ?? 'openai').toLowerCase()
  if (protocol !== 'openai' && protocol !== 'anthropic') {
    throw new ModelMetadataError(`不支持的协议：${options.protocol}`)
  }
  const candidates = candidateBaseUrls(options.baseUrl)
  if (candidates.length === 0) throw new ModelMetadataError('Base URL 为空')
  const headers = protocolHeaders(protocol, options.apiKey ?? null)
  const errors: string[] = []
  for (const candidate of candidates) {
    const url = `${candidate}/models`
    let response: Response
    try {
      response = await fetchImpl(url, {
        headers,
        signal: AbortSignal.timeout(options.timeoutMs ?? 12_000),
        redirect: 'follow',
      })
    } catch (error) {
      errors.push(`${url}: ${formatErrorWithCause(error)}`)
      continue
    }
    if (response.status === 401 || response.status === 403) {
      throw new ModelMetadataError(`认证失败（HTTP ${response.status}），请检查 API Key`)
    }
    if (response.status >= 400) {
      errors.push(`${url}: HTTP ${response.status}`)
      continue
    }
    const data = (await response.json().catch(() => null)) as unknown
    if (data === null) {
      errors.push(`${url}: 返回了非 JSON 响应`)
      continue
    }
    const items = Array.isArray(data)
      ? data
      : data && typeof data === 'object'
        ? (data as { data?: unknown }).data
        : null
    if (!Array.isArray(items)) {
      errors.push(`${url}: 不支持的模型列表格式`)
      continue
    }
    const models: NormalizedModel[] = []
    const seen = new Set<string>()
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      const normalized = normalizeModel(item as Record<string, unknown>)
      if (!normalized || seen.has(normalized.id)) continue
      seen.add(normalized.id)
      models.push(normalized)
    }
    if (models.length === 0) {
      errors.push(`${url}: 没有可用模型`)
      continue
    }
    return { base_url: candidate, models }
  }
  throw new ModelMetadataError(
    `获取模型列表失败：${errors.slice(-3).join('；') || '没有可用的模型列表端点'}`,
  )
}

export async function detectModelCapabilities(options: {
  baseUrl: string
  apiKey?: string | null
  model: string
  timeoutMs?: number
  proxyMode?: string | null
}): Promise<{
  model_id: string
  context_window: number
  max_output_tokens: number
  context_source: 'detected'
}> {
  const url = `${String(options.baseUrl).replace(/\/+$/, '')}/models`
  const fetchImpl = createProviderFetch(options.proxyMode)
  const headers: Record<string, string> = {}
  if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`
  let response: Response
  try {
    response = await fetchImpl(url, {
      headers,
      signal: AbortSignal.timeout(options.timeoutMs ?? 8000),
      redirect: 'follow',
    })
  } catch (error) {
    throw new ModelMetadataError(`读取模型元数据失败：${formatErrorWithCause(error)}`)
  }
  if (response.status >= 400) {
    throw new ModelMetadataError(`模型服务 /models 返回 HTTP ${response.status}`)
  }
  const data = (await response.json().catch(() => null)) as unknown
  if (data === null) throw new ModelMetadataError('模型服务 /models 返回了非 JSON 响应')
  const items = Array.isArray(data)
    ? data
    : data && typeof data === 'object'
      ? (data as { data?: unknown }).data
      : null
  if (!Array.isArray(items)) throw new ModelMetadataError('模型服务 /models 响应格式不支持')
  const target = options.model.trim().toLowerCase()
  const matched =
    (items as Array<Record<string, unknown>>).find(
      (item) =>
        String(item.id ?? '')
          .trim()
          .toLowerCase() === target,
    ) ??
    (items as Array<Record<string, unknown>>).find((item) => {
      const id = String(item.id ?? '')
        .trim()
        .toLowerCase()
      return Boolean(id) && (id.endsWith(`/${target}`) || id.endsWith(target))
    }) ??
    (items.length === 1 ? (items[0] as Record<string, unknown>) : undefined)
  if (!matched) throw new ModelMetadataError(`模型列表中没有找到 ${options.model}`)
  let context = pickInt(matched, CONTEXT_KEYS)
  if (context === null) {
    throw new ModelMetadataError(
      `模型 ${options.model} 的元数据没有提供上下文窗口（max_model_len 等字段）`,
    )
  }
  context = Math.max(MIN_CONTEXT_WINDOW, Math.min(context, MAX_CONTEXT_WINDOW))
  let output = pickInt(matched, OUTPUT_KEYS) ?? deriveMaxOutput(context)
  output = Math.max(MIN_OUTPUT_TOKENS, Math.min(output, MAX_OUTPUT_TOKENS))
  if (output >= context) output = deriveMaxOutput(context)
  return {
    model_id: String(matched.id ?? options.model),
    context_window: context,
    max_output_tokens: output,
    context_source: 'detected',
  }
}
