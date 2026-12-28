import {
  getAppSettings,
  getModelProvider,
  getProviderModel,
  getSecret,
  listProviderModels,
  upsertModelProvider,
  type ModelProviderRow,
  type OpsDatabase,
  type ProviderModelRow,
} from '@ops-agent/core-db'
import { formatErrorWithCause } from '@ops-agent/core-agent'
import { RpcError } from '@ops-agent/rpc'

import { ModelMetadataError, detectModelCapabilities, fetchModels } from './model-metadata'
import { createProviderFetch, resolveProxyForUrl } from './outbound-proxy'

/**
 * 模型服务连通性（RPC Goal 收尾）：拉取模型目录、探测上下文能力、聊天/嵌入连通性测试。
 * API Key 从 secrets 表解密，只在请求期间驻留内存；不写回、不打印。
 */

const EMBEDDING_DIM = 1024
const DEFAULT_TIMEOUT_MS = 12_000

export interface ModelConnectivityDeps {
  decrypt(ciphertext: string): string
}

function requireProvider(db: OpsDatabase, providerId: string): ModelProviderRow {
  if (!providerId) throw new RpcError('invalid_argument', 'provider_id 不能为空')
  const provider = getModelProvider(db, providerId)
  if (!provider) throw new RpcError('not_found', '模型服务不存在')
  return provider
}

function readKey(db: OpsDatabase, deps: ModelConnectivityDeps, ref: string): string | null {
  const row = getSecret(db, ref)
  if (!row) return null
  try {
    return deps.decrypt(row.ciphertext) || null
  } catch {
    return null
  }
}

function providerKey(
  db: OpsDatabase,
  deps: ModelConnectivityDeps,
  providerId: string,
  field: 'apiKey' | 'embeddingApiKey' = 'apiKey',
): string | null {
  return readKey(db, deps, `secret://model/${providerId}/${field}`)
}

function defaultEntry(db: OpsDatabase, provider: ModelProviderRow): ProviderModelRow | null {
  const models = listProviderModels(db, provider.id)
  return models.find((item) => item.isDefault) ?? models[0] ?? null
}

function failure(error: unknown): string {
  return error instanceof ModelMetadataError ? error.message : formatErrorWithCause(error)
}

async function chatPing(options: {
  baseUrl: string
  apiKey: string
  protocol: string
  model: string
  proxyMode?: string | null
}): Promise<{ ok: boolean; latency_ms: number; reply?: string; error?: string }> {
  const fetchImpl = createProviderFetch(options.proxyMode)
  const base = options.baseUrl.replace(/\/+$/, '')
  const protocol = options.protocol === 'anthropic' ? 'anthropic' : 'openai'
  const url = protocol === 'anthropic' ? `${base}/messages` : `${base}/chat/completions`
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (protocol === 'anthropic') {
    headers['x-api-key'] = options.apiKey
    headers['anthropic-version'] = '2023-06-01'
  } else {
    headers.authorization = `Bearer ${options.apiKey}`
  }
  const body =
    protocol === 'anthropic'
      ? {
          model: options.model,
          max_tokens: 64,
          messages: [{ role: 'user', content: '只回复 OK' }],
        }
      : {
          model: options.model,
          messages: [{ role: 'user', content: '只回复 OK' }],
          temperature: 0,
          max_tokens: 64,
        }
  const startedAt = Date.now()
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    })
    const latency = Date.now() - startedAt
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 200)
      return { ok: false, latency_ms: latency, error: `HTTP ${response.status} ${detail}`.trim() }
    }
    const data = (await response.json().catch(() => null)) as Record<string, unknown> | null
    const content =
      protocol === 'anthropic'
        ? Array.isArray(data?.content)
          ? (data?.content as Array<{ text?: string }>).map((item) => item.text ?? '').join('')
          : ''
        : String(
            (data?.choices as Array<{ message?: { content?: string } }> | undefined)?.[0]?.message
              ?.content ?? '',
          )
    return { ok: true, latency_ms: latency, reply: content.trim().slice(0, 200) }
  } catch (error) {
    return {
      ok: false,
      latency_ms: Date.now() - startedAt,
      error: formatErrorWithCause(error),
    }
  }
}

export function createModelConnectivityService(db: OpsDatabase, deps: ModelConnectivityDeps) {
  return {
    'settings.model-providers': {
      async test(payload: Record<string, unknown> | undefined) {
        const provider = requireProvider(db, String(payload?.provider_id ?? ''))
        const entry = defaultEntry(db, provider)
        const chat = entry
          ? await chatPing({
              baseUrl: provider.baseUrl,
              apiKey: providerKey(db, deps, provider.id) ?? 'not-needed',
              protocol: entry.protocol ?? provider.protocol,
              model: entry.modelId,
              proxyMode: provider.proxyMode,
            })
          : { ok: false, latency_ms: 0, error: '该连接还没有模型，请先在模型目录中添加' }
        const resolution = await resolveProxyForUrl(provider.baseUrl, {
          providerMode: provider.proxyMode,
        })
        return {
          provider: provider.id,
          chat,
          embedding: {},
          proxy: {
            mode: provider.proxyMode ?? 'inherit',
            effective_proxy: resolution.effectiveProxy,
            bypassed: resolution.bypassed,
            reason: resolution.reason,
          },
        }
      },
      async detect(payload: Record<string, unknown> | undefined) {
        const provider = requireProvider(db, String(payload?.provider_id ?? ''))
        const entry = defaultEntry(db, provider)
        const model = entry?.modelId ?? provider.model
        const capabilities = await detectModelCapabilities({
          baseUrl: provider.baseUrl,
          apiKey: providerKey(db, deps, provider.id),
          model,
          proxyMode: provider.proxyMode,
        }).catch((error) => {
          throw new RpcError('invalid_argument', failure(error))
        })
        const currentBudget = Number(provider.contextBudgetTokens ?? 0)
        const budget = currentBudget ? Math.min(currentBudget, capabilities.context_window) : 0
        upsertModelProvider(db, {
          id: provider.id,
          contextWindow: capabilities.context_window,
          maxOutputTokens: capabilities.max_output_tokens,
          contextSource: 'detected',
          ...(budget ? { contextBudgetTokens: budget } : {}),
        })
        return getModelProvider(db, provider.id)
      },
    },
    'settings.model-providers.models': {
      async fetch(payload: Record<string, unknown> | undefined) {
        const provider = requireProvider(db, String(payload?.provider_id ?? ''))
        const fetched = await fetchModels({
          baseUrl: provider.baseUrl,
          apiKey: providerKey(db, deps, provider.id),
          protocol: provider.protocol,
          proxyMode: provider.proxyMode,
        }).catch((error) => {
          throw new RpcError('invalid_argument', failure(error))
        })
        if (fetched.base_url !== provider.baseUrl) {
          upsertModelProvider(db, { id: provider.id, baseUrl: fetched.base_url })
        }
        const existing = new Map(
          listProviderModels(db, provider.id).map((item) => [item.modelId, item]),
        )
        return {
          provider_id: provider.id,
          base_url: fetched.base_url,
          protocol: provider.protocol,
          models: fetched.models.map((model) => {
            const entry = existing.get(model.id)
            return { ...model, already_added: Boolean(entry), entry_id: entry?.id ?? null }
          }),
        }
      },
    },
    'settings.model-candidates': {
      async fetch(payload: Record<string, unknown> | undefined) {
        const providerId = String(payload?.provider_id ?? '')
        const provider = providerId ? requireProvider(db, providerId) : null
        const baseUrl = String(payload?.base_url ?? '').trim() || provider?.baseUrl || ''
        if (!baseUrl) throw new RpcError('invalid_argument', 'Base URL 不能为空')
        const apiKey =
          String(payload?.api_key ?? '').trim() ||
          (provider ? providerKey(db, deps, provider.id) : null)
        const protocol = String(payload?.protocol ?? '').trim() || provider?.protocol || 'openai'
        const proxyMode =
          String(payload?.proxy_mode ?? '').trim() || provider?.proxyMode || 'inherit'
        const fetched = await fetchModels({ baseUrl, apiKey, protocol, proxyMode }).catch((error) => {
          throw new RpcError('invalid_argument', failure(error))
        })
        const existing = provider
          ? new Map(listProviderModels(db, provider.id).map((item) => [item.modelId, item]))
          : new Map<string, ProviderModelRow>()
        return {
          provider_id: provider?.id ?? null,
          base_url: fetched.base_url,
          protocol,
          models: fetched.models.map((model) => {
            const entry = existing.get(model.id)
            return { ...model, already_added: Boolean(entry), entry_id: entry?.id ?? null }
          }),
        }
      },
    },
    'settings.model-entries': {
      async test(payload: Record<string, unknown> | undefined) {
        const entryId = String(payload?.entry_id ?? '')
        if (!entryId) throw new RpcError('invalid_argument', 'entry_id 不能为空')
        const entry = getProviderModel(db, entryId)
        if (!entry) throw new RpcError('not_found', '模型不存在')
        const provider = requireProvider(db, entry.providerId)
        const chat = await chatPing({
          baseUrl: provider.baseUrl,
          apiKey: providerKey(db, deps, provider.id) ?? 'not-needed',
          protocol: entry.protocol ?? provider.protocol,
          model: entry.modelId,
          proxyMode: provider.proxyMode,
        })
        const resolution = await resolveProxyForUrl(provider.baseUrl, {
          providerMode: provider.proxyMode,
        })
        return {
          entry_id: entry.id,
          ...chat,
          proxy: {
            mode: provider.proxyMode ?? 'inherit',
            effective_proxy: resolution.effectiveProxy,
            bypassed: resolution.bypassed,
            reason: resolution.reason,
          },
        }
      },
    },
    'settings.embedding': {
      async test(payload: Record<string, unknown> | undefined) {
        const settings = getAppSettings(db)
        const baseUrl =
          String(payload?.base_url ?? '').trim() || String(settings.embeddingBaseUrl ?? '').trim()
        const model =
          String(payload?.model ?? '').trim() || String(settings.embeddingModel ?? '').trim()
        if (!baseUrl || !model) {
          throw new RpcError('invalid_argument', '请先填写嵌入地址和嵌入模型')
        }
        const apiKey =
          String(payload?.api_key ?? '').trim() ||
          readKey(db, deps, 'secret://embedding/default/apiKey') ||
          'not-needed'
        try {
          const response = await createProviderFetch('inherit')(
            `${baseUrl.replace(/\/+$/, '')}/embeddings`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
              body: JSON.stringify({ model, input: ['连接测试'] }),
              signal: AbortSignal.timeout(15_000),
            },
          )
          if (!response.ok) {
            const detail = (await response.text().catch(() => '')).slice(0, 300)
            return { ok: false, error: `HTTP ${response.status} ${detail}`.trim() }
          }
          const data = (await response.json().catch(() => null)) as {
            data?: Array<{ embedding?: number[] }>
          } | null
          const vector = data?.data?.[0]?.embedding
          if (!Array.isArray(vector)) return { ok: false, error: '嵌入端点未返回向量' }
          const dimension = vector.length
          return {
            ok: true,
            dimension,
            expected_dimension: EMBEDDING_DIM,
            warning:
              dimension === EMBEDDING_DIM
                ? null
                : `维度 ${dimension} 与当前索引的 ${EMBEDDING_DIM} 不一致，已有向量需要重建`,
          }
        } catch (error) {
          return { ok: false, error: failure(error).slice(0, 300) }
        }
      },
    },
  }
}
