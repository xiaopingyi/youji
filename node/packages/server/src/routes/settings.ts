import type { OpsDatabase } from '@ops-agent/core-db'
import type { FastifyInstance } from 'fastify'
import {
  deleteModelProvider,
  deleteProviderModel,
  getAppSettings,
  getModelProvider,
  getProviderModel,
  getSecret,
  listModelProviders,
  listProviderModels,
  upsertAppSettings,
  upsertModelProvider,
  upsertProviderModel,
  upsertSecret,
  deleteSecret,
  type AppSettingsPatch,
  type AppSettingsRow,
  type ModelProviderRow,
  type ProviderModelRow,
} from '@ops-agent/core-db'
import { z } from 'zod'

import { encryptSecret } from '../secret-box'

function storeProviderSecrets(db: OpsDatabase, id: string, body: Record<string, unknown>): void {
  for (const [field, key] of [
    ['apiKey', 'api_key'],
    ['embeddingApiKey', 'embedding_api_key'],
  ] as const) {
    const value = body[key]
    if (typeof value === 'string' && value.trim()) {
      upsertSecret(db, `secret://model/${id}/${field}`, encryptSecret(value.trim()))
    }
  }
}

import { providerModelView as sharedEntryView } from '@ops-agent/core-app'

import { HttpError, iso } from '../views'

const appSettingsPatchBody = z.object({
  default_permission_mode: z.enum(['full', 'auto', 'always_ask']).optional(),
  default_max_iterations: z.number().int().min(1).max(100).optional(),
  default_system_prompt: z.string().max(20000).nullish(),
  approval_ttl_minutes: z.number().int().min(1).max(1440).optional(),
  context_max_tokens: z.number().int().min(1000).max(2_000_000).optional(),
  context_ref_retention_days: z.number().int().min(1).max(3650).optional(),
  run_max_total_tokens: z.number().int().min(0).max(10_000_000).optional(),
  run_max_active_seconds: z.number().int().min(0).max(86400).optional(),
  run_max_tool_calls: z.number().int().min(0).max(500).optional(),
  run_max_cost_usd: z.number().min(0).max(1000).optional(),
  embedding_enabled: z.boolean().optional(),
  embedding_base_url: z.string().max(500).nullish(),
  embedding_model: z.string().max(200).nullish(),
})

const protocol = z.enum(['openai', 'anthropic'])

const providerCreateBody = z.object({
  id: z.string().min(1).max(64).nullish(),
  name: z.string().min(1).max(100),
  base_url: z.string().min(1).max(500),
  protocol: protocol.default('openai'),
  model: z.string().max(200).nullish(),
  context_window: z.number().int().min(1000).max(2_000_000).nullish(),
  max_output_tokens: z.number().int().min(256).max(1_000_000).nullish(),
  context_budget_tokens: z.number().int().min(0).max(2_000_000).nullish(),
  context_source: z.string().max(16).nullish(),
  input_price_per_million: z.number().min(0).max(10000).nullish(),
  output_price_per_million: z.number().min(0).max(10000).nullish(),
  reasoning_effort: z.string().max(16).nullish(),
  embedding_base_url: z.string().max(500).nullish(),
  embedding_model: z.string().max(200).nullish(),
  supports_tool_list_change: z.boolean().nullish(),
  proxy_mode: z.enum(['inherit', 'direct', 'proxy']).nullish(),
  api_key: z.string().max(500).nullish(),
  embedding_api_key: z.string().max(500).nullish(),
  is_default: z.boolean().nullish(),
  enabled: z.boolean().nullish(),
})

const providerUpdateBody = z
  .object({ ...providerCreateBody.shape, protocol: protocol.nullish() })
  .partial()

const providerModelBody = z.object({
  id: z.string().min(1).max(64).nullish(),
  model_id: z.string().min(1).max(200),
  display_name: z.string().max(200).nullish(),
  protocol: protocol.nullish(),
  context_window: z.number().int().min(1000).max(2_000_000).nullish(),
  max_output_tokens: z.number().int().min(256).max(1_000_000).nullish(),
  context_budget_tokens: z.number().int().min(0).max(2_000_000).nullish(),
  context_source: z.string().max(16).nullish(),
  input_price_per_million: z.number().min(0).max(10000).nullish(),
  output_price_per_million: z.number().min(0).max(10000).nullish(),
  reasoning_mode: z.string().max(16).nullish(),
  reasoning_effort: z.string().max(16).nullish(),
  reasoning_budget_tokens: z.number().int().min(0).max(200000).nullish(),
  extra_body_json: z.string().nullish(),
  supports_tools: z.boolean().nullish(),
  enabled: z.boolean().nullish(),
  is_default: z.boolean().nullish(),
})

function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> {
  const result = schema.safeParse(value ?? {})
  if (!result.success) {
    throw new HttpError(422, result.error.issues.map((issue) => issue.message).join('; '))
  }
  return result.data
}

export function appSettingsView(row: AppSettingsRow): Record<string, unknown> {
  return {
    id: row.id,
    default_permission_mode: row.defaultPermissionMode || 'auto',
    default_max_iterations: row.defaultMaxIterations,
    default_system_prompt: row.defaultSystemPrompt,
    approval_ttl_minutes: row.approvalTtlMinutes,
    context_max_tokens: row.contextMaxTokens,
    context_ref_retention_days: row.contextRefRetentionDays,
    run_max_total_tokens: row.runMaxTotalTokens,
    run_max_active_seconds: row.runMaxActiveSeconds,
    run_max_tool_calls: row.runMaxToolCalls,
    run_max_cost_usd: row.runMaxCostUsd,
    embedding_enabled: Boolean(row.embeddingEnabled),
    embedding_base_url: row.embeddingBaseUrl,
    embedding_model: row.embeddingModel,
    updated_at: iso(row.updatedAt),
  }
}

export function modelProviderView(db: OpsDatabase, row: ModelProviderRow): Record<string, unknown> {
  const entries = listProviderModels(db, row.id)
  const defaultEntry = entries.find((item) => item.isDefault) ?? entries[0] ?? null
  return {
    id: row.id,
    name: row.name,
    base_url: row.baseUrl,
    protocol: row.protocol,
    model: defaultEntry?.modelId ?? row.model,
    context_window: defaultEntry?.contextWindow ?? row.contextWindow,
    max_output_tokens: defaultEntry?.maxOutputTokens ?? row.maxOutputTokens,
    context_budget_tokens: defaultEntry?.contextBudgetTokens ?? row.contextBudgetTokens,
    context_source: defaultEntry?.contextSource ?? row.contextSource,
    input_price_per_million: defaultEntry?.inputPricePerMillion ?? row.inputPricePerMillion,
    output_price_per_million: defaultEntry?.outputPricePerMillion ?? row.outputPricePerMillion,
    reasoning_effort: defaultEntry?.reasoningEffort ?? row.reasoningEffort,
    embedding_base_url: row.embeddingBaseUrl,
    embedding_model: row.embeddingModel,
    supports_tool_list_change:
      row.supportsToolListChange === null || row.supportsToolListChange === undefined
        ? true
        : Boolean(row.supportsToolListChange),
    proxy_mode: row.proxyMode ?? 'inherit',
    has_api_key: Boolean(getSecret(db, `secret://model/${row.id}/apiKey`)),
    has_embedding_api_key: Boolean(getSecret(db, `secret://model/${row.id}/embeddingApiKey`)),
    is_default: Boolean(row.isDefault),
    enabled: Boolean(row.enabled),
    model_count: entries.length,
    default_model_id: defaultEntry?.id ?? null,
    default_model_name: defaultEntry ? defaultEntry.displayName || defaultEntry.modelId : null,
    models: entries.map((entry) => providerModelView(entry, row)),
    created_at: iso(row.createdAt),
    updated_at: iso(row.updatedAt),
  }
}

export function providerModelView(row: ProviderModelRow, provider?: any): Record<string, unknown> {
  return sharedEntryView(row, provider)
}

function readProvider(db: OpsDatabase, providerId: string): ModelProviderRow {
  const row = getModelProvider(db, providerId)
  if (!row) throw new HttpError(404, '模型服务不存在')
  return row
}

export function registerSettingsRoutes(app: FastifyInstance, db: OpsDatabase): void {
  app.get('/api/settings/app', async () => appSettingsView(getAppSettings(db)))

  app.put('/api/settings/app', async (request: any) => {
    const body = parse(appSettingsPatchBody, request.body)
    const patch: AppSettingsPatch = {}
    if (body.default_permission_mode !== undefined)
      patch.defaultPermissionMode = body.default_permission_mode
    if (body.default_max_iterations !== undefined)
      patch.defaultMaxIterations = body.default_max_iterations
    if (body.default_system_prompt !== undefined)
      patch.defaultSystemPrompt = body.default_system_prompt
    if (body.approval_ttl_minutes !== undefined)
      patch.approvalTtlMinutes = body.approval_ttl_minutes
    if (body.context_max_tokens !== undefined) patch.contextMaxTokens = body.context_max_tokens
    if (body.context_ref_retention_days !== undefined)
      patch.contextRefRetentionDays = body.context_ref_retention_days
    if (body.run_max_total_tokens !== undefined) patch.runMaxTotalTokens = body.run_max_total_tokens
    if (body.run_max_active_seconds !== undefined)
      patch.runMaxActiveSeconds = body.run_max_active_seconds
    if (body.run_max_tool_calls !== undefined) patch.runMaxToolCalls = body.run_max_tool_calls
    if (body.run_max_cost_usd !== undefined) patch.runMaxCostUsd = body.run_max_cost_usd
    if (body.embedding_enabled !== undefined) patch.embeddingEnabled = body.embedding_enabled
    if (body.embedding_base_url !== undefined) patch.embeddingBaseUrl = body.embedding_base_url
    if (body.embedding_model !== undefined) patch.embeddingModel = body.embedding_model
    return appSettingsView(upsertAppSettings(db, patch))
  })

  app.get('/api/settings/model-providers', async () =>
    listModelProviders(db).map((row) => modelProviderView(db, row)),
  )

  app.post('/api/settings/model-providers', async (request: any, reply: any) => {
    const body = parse(providerCreateBody, request.body)
    const row = upsertModelProvider(db, {
      id: body.id ?? null,
      name: body.name,
      baseUrl: body.base_url,
      protocol: body.protocol,
      model: body.model ?? null,
      contextWindow: body.context_window ?? null,
      maxOutputTokens: body.max_output_tokens ?? null,
      contextBudgetTokens: body.context_budget_tokens ?? null,
      contextSource: body.context_source ?? null,
      inputPricePerMillion: body.input_price_per_million ?? null,
      outputPricePerMillion: body.output_price_per_million ?? null,
      reasoningEffort: body.reasoning_effort ?? null,
      embeddingBaseUrl: body.embedding_base_url ?? null,
      embeddingModel: body.embedding_model ?? null,
      supportsToolListChange: body.supports_tool_list_change ?? null,
      proxyMode: body.proxy_mode ?? null,
      isDefault: body.is_default ?? null,
      enabled: body.enabled ?? null,
    })
    storeProviderSecrets(db, row.id, body)
    reply.code(201)
    return modelProviderView(db, row)
  })

  const updateProviderHandler = async (request: any) => {
    const providerId = String(request.params.providerId)
    readProvider(db, providerId)
    const body = parse(providerUpdateBody, request.body)
    const row = upsertModelProvider(db, {
      id: providerId,
      name: body.name ?? null,
      baseUrl: body.base_url ?? null,
      protocol: body.protocol ?? null,
      model: body.model ?? null,
      contextWindow: body.context_window ?? null,
      maxOutputTokens: body.max_output_tokens ?? null,
      contextBudgetTokens: body.context_budget_tokens ?? null,
      contextSource: body.context_source ?? null,
      inputPricePerMillion: body.input_price_per_million ?? null,
      outputPricePerMillion: body.output_price_per_million ?? null,
      reasoningEffort: body.reasoning_effort ?? null,
      embeddingBaseUrl: body.embedding_base_url ?? null,
      embeddingModel: body.embedding_model ?? null,
      supportsToolListChange: body.supports_tool_list_change ?? null,
      proxyMode: body.proxy_mode ?? null,
      isDefault: body.is_default ?? null,
      enabled: body.enabled ?? null,
    })
    storeProviderSecrets(db, providerId, body)
    return modelProviderView(db, row)
  }
  app.patch('/api/settings/model-providers/:providerId', updateProviderHandler)

  app.delete('/api/settings/model-providers/:providerId', async (request: any) => {
    const providerId = String(request.params.providerId)
    readProvider(db, providerId)
    for (const model of listProviderModels(db, providerId)) {
      deleteProviderModel(db, model.id)
    }
    deleteModelProvider(db, providerId)
    deleteSecret(db, `secret://model/${providerId}/apiKey`)
    deleteSecret(db, `secret://model/${providerId}/embeddingApiKey`)
    return { id: providerId, deleted: true }
  })

  app.get('/api/settings/model-providers/:providerId/models', async (request: any) => {
    const providerId = String(request.params.providerId)
    const provider = readProvider(db, providerId)
    return listProviderModels(db, providerId).map((row) => providerModelView(row, provider))
  })

  app.post('/api/settings/model-providers/:providerId/models', async (request: any, reply: any) => {
    const providerId = String(request.params.providerId)
    readProvider(db, providerId)
    const rawBody = (request.body ?? {}) as Record<string, unknown>
    if (Array.isArray(rawBody.models)) {
      const added: any[] = []
      const skipped: Array<{ model_id: string; reason: string }> = []
      for (const item of rawBody.models) {
        const body = parse(providerModelBody, item)
        const duplicate = listProviderModels(db, providerId).some(
          (model) => model.modelId === body.model_id,
        )
        if (duplicate && !body.id) {
          skipped.push({ model_id: body.model_id, reason: '该模型已存在' })
          continue
        }
        const row = upsertProviderModel(db, {
          id: body.id ?? null,
          providerId,
          modelId: body.model_id,
          displayName: body.display_name ?? null,
          protocol: body.protocol ?? null,
        })
        added.push(providerModelView(row))
      }
      reply.code(201)
      return { added, skipped }
    }
    const body = parse(providerModelBody, request.body)
    const existing = body.id ? getProviderModel(db, body.id) : null
    if (!existing) {
      const duplicate = listProviderModels(db, providerId).some(
        (model) => model.modelId === body.model_id,
      )
      if (duplicate) throw new HttpError(409, '该模型已存在于当前模型服务')
    }
    const row = upsertProviderModel(db, {
      id: body.id ?? null,
      providerId,
      modelId: body.model_id,
      displayName: body.display_name ?? null,
      protocol: body.protocol ?? null,
      contextWindow: body.context_window ?? null,
      maxOutputTokens: body.max_output_tokens ?? null,
      contextBudgetTokens: body.context_budget_tokens ?? null,
      contextSource: body.context_source ?? null,
      inputPricePerMillion: body.input_price_per_million ?? null,
      outputPricePerMillion: body.output_price_per_million ?? null,
      reasoningMode: body.reasoning_mode ?? null,
      reasoningEffort: body.reasoning_effort ?? null,
      reasoningBudgetTokens: body.reasoning_budget_tokens ?? null,
      extraBodyJson: body.extra_body_json ?? null,
      supportsTools: body.supports_tools ?? null,
      enabled: body.enabled ?? null,
      isDefault: body.is_default ?? null,
    })
    reply.code(201)
    return providerModelView(row)
  })

  app.delete('/api/settings/model-providers/:providerId/models/:modelId', async (request: any) => {
    const providerId = String(request.params.providerId)
    const modelId = String(request.params.modelId)
    readProvider(db, providerId)
    const direct = getProviderModel(db, modelId)
    const target =
      direct && direct.providerId === providerId
        ? direct
        : (listProviderModels(db, providerId).find((model) => model.modelId === modelId) ?? null)
    if (!target) throw new HttpError(404, '模型不存在')
    deleteProviderModel(db, target.id)
    return { id: target.id, deleted: true }
  })
}
