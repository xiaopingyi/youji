import type { AgentTool } from '@ops-agent/core-agent'
import {
  createModelConnectivityService,
  createSettingsModelsService,
  fetchModels,
} from '@ops-agent/core-app'
import {
  deleteSecret,
  getModelProvider,
  getSecret,
  listModelProviders,
  listProviderModels,
  upsertModelProvider,
  upsertProviderModel,
  upsertSecret,
  type OpsDatabase,
} from '@ops-agent/core-db'

/**
 * 模型配置专家专用工具：查询已有模型服务 → 探测端点与模型目录 → 写入/更新服务与模型（密钥加密落库）→ 连通性测试。
 * 与服务器连接配置工具完全隔离，避免模型配置误触发 SSH/容器/主机命令。
 */

export interface ModelConfigToolsDeps {
  encrypt?: (plaintext: string) => string
  decrypt?: (ciphertext: string) => string
}

interface ModelEntrySpec {
  model_id: string
  display_name?: string
  protocol?: 'openai' | 'anthropic'
  context_window?: number
  max_output_tokens?: number
  is_default?: boolean
}

function json(value: unknown): string {
  return JSON.stringify(value)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function maskKey(key: string): string {
  const trimmed = key.trim()
  if (!trimmed) return ''
  if (trimmed.length <= 4) return '****'
  return `****${trimmed.slice(-4)}`
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '')
}

function normalizeProtocol(raw: unknown): 'openai' | 'anthropic' {
  return String(raw ?? '').trim().toLowerCase() === 'anthropic' ? 'anthropic' : 'openai'
}

function tool(
  name: string,
  description: string,
  parameters: Record<string, unknown>,
  readOnly: boolean,
  requiresApproval: boolean,
  alwaysAsk = false,
  destructive = false,
): AgentTool {
  return {
    name,
    description,
    parameters,
    read_only: readOnly,
    destructive,
    requires_approval: requiresApproval,
    always_ask: alwaysAsk,
  }
}

function parseModelSpecs(raw: unknown): ModelEntrySpec[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const result: ModelEntrySpec[] = []
  for (const item of raw) {
    if (typeof item === 'string') {
      const id = item.trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      result.push({ model_id: id })
      continue
    }
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    const id = text(obj.model_id ?? obj.id)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const contextWindow = Number(obj.context_window)
    const maxOutputTokens = Number(obj.max_output_tokens)
    result.push({
      model_id: id,
      ...(text(obj.display_name) ? { display_name: text(obj.display_name) } : {}),
      ...(obj.protocol ? { protocol: normalizeProtocol(obj.protocol) } : {}),
      ...(Number.isFinite(contextWindow) && contextWindow > 0
        ? { context_window: Math.trunc(contextWindow) }
        : {}),
      ...(Number.isFinite(maxOutputTokens) && maxOutputTokens > 0
        ? { max_output_tokens: Math.trunc(maxOutputTokens) }
        : {}),
      ...(obj.is_default !== undefined ? { is_default: Boolean(obj.is_default) } : {}),
    })
  }
  return result
}

export function buildModelConfigTools(
  db: OpsDatabase,
  deps: ModelConfigToolsDeps = {},
): {
  definitions: AgentTool[]
  execute: Record<string, (arguments_: Record<string, unknown>) => Promise<string>>
} {
  const settingsModels = createSettingsModelsService(db)
  const connectivity = createModelConnectivityService(db, {
    decrypt: deps.decrypt ?? ((value) => value),
  })

  const listTool = tool(
    'model_provider_list',
    '列出 YOUJI 当前已配置的模型服务（Provider）及其下属模型目录；只返回脱敏状态，不返回 API Key 原文。',
    {
      type: 'object',
      properties: {
        query: { type: 'string', description: '按名称、Base URL 或模型 ID 过滤（可选）' },
      },
    },
    true,
    false,
  )

  const probeTool = tool(
    'model_provider_probe',
    '探测一个模型服务 Base URL 的真实接口地址（自动尝试根路径与 /v1）、协议并拉取可用模型列表。不会写入配置，也不会在输出中回显 API Key。',
    {
      type: 'object',
      properties: {
        base_url: { type: 'string', description: '模型服务地址，例如 https://api.openai.com/v1' },
        api_key: { type: 'string', description: 'API Key（可选；如果传入 provider_id 可自动复用已保存密钥）' },
        protocol: {
          type: 'string',
          enum: ['openai', 'anthropic', 'auto'],
          description: '协议类型，默认 auto（优先尝试 openai，失败再试 anthropic）',
        },
        provider_id: { type: 'string', description: '已有模型服务 ID（可选，用于复用已保存密钥和地址）' },
        proxy_mode: {
          type: 'string',
          enum: ['inherit', 'direct', 'proxy'],
          description: '代理模式：inherit 跟随全局 / direct 直连 / proxy 走代理；传 provider_id 时默认复用其设置',
        },
        limit: { type: 'integer', description: '最多返回多少个模型，默认 40，上限 100' },
      },
    },
    true,
    false,
  )

  const upsertTool = tool(
    'model_provider_upsert',
    '新增或更新 YOUJI 的模型服务（Model Provider）并写入下属模型列表，API Key 会自动加密存入本地凭据库。需人工确认审批（或在完全访问模式下直接执行）。',
    {
      type: 'object',
      properties: {
        provider_id: { type: 'string', description: '更新已有服务时传入其 ID；留空表示新建' },
        name: { type: 'string', description: '模型服务名称，例如「国产模型」「DeepSeek API」' },
        base_url: { type: 'string', description: '模型服务 Base URL，例如 https://sub.example.com/v1' },
        protocol: {
          type: 'string',
          enum: ['openai', 'anthropic'],
          description: '协议类型，默认 openai',
        },
        api_key: { type: 'string', description: 'API Key，将自动加密存储，绝不在输出中回显' },
        models: {
          type: 'array',
          description: '要添加的模型列表（字符串 ID 或包含 model_id/display_name/context_window/is_default 的对象）',
          items: {
            anyOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  model_id: { type: 'string' },
                  display_name: { type: 'string' },
                  protocol: { type: 'string', enum: ['openai', 'anthropic'] },
                  context_window: { type: 'integer' },
                  max_output_tokens: { type: 'integer' },
                  is_default: { type: 'boolean' },
                },
                required: ['model_id'],
              },
            ],
          },
        },
        set_as_default: { type: 'boolean', description: '是否将该模型服务设为全局默认，默认 false' },
        enabled: { type: 'boolean', description: '是否启用该服务，默认 true' },
        proxy_mode: {
          type: 'string',
          enum: ['inherit', 'direct', 'proxy'],
          description: '代理模式：inherit 跟随全局 / direct 直连 / proxy 走代理，默认 inherit',
        },
      },
      required: ['name', 'base_url'],
    },
    false,
    true,
  )

  const testTool = tool(
    'model_provider_test',
    '测试指定模型服务的实际对话连通性，返回是否成功、延迟（ms）和模型回复摘要。',
    {
      type: 'object',
      properties: {
        provider_id: { type: 'string', description: '要测试的模型服务 ID' },
        model_id: { type: 'string', description: '可选，测试该服务下的指定模型条目 ID 或模型名' },
      },
      required: ['provider_id'],
    },
    true,
    false,
  )

  const deleteTool = tool(
    'model_provider_delete',
    '删除 YOUJI 中的某个模型服务（及其加密 API Key 与全部下属模型），或只删除该服务下指定的模型条目。删除前请先调用 model_provider_list 确认准确 ID。',
    {
      type: 'object',
      properties: {
        provider_id: { type: 'string', description: '要删除的模型服务 ID（或待删模型所属的服务 ID）' },
        provider_name: {
          type: 'string',
          description: '可选，按模型服务名称精确匹配（优先传 provider_id）',
        },
        model_ids: {
          type: 'array',
          description:
            '可选：仅删除该服务下的指定模型条目 ID 或模型名；留空或省略表示删除整个模型服务。',
          items: { type: 'string' },
        },
      },
    },
    false,
    true,
    false,
    true,
  )

  return {
    definitions: [listTool, probeTool, upsertTool, testTool, deleteTool],
    execute: {
      model_provider_list: async (arguments_) => {
        try {
          const needle = text(arguments_.query).toLowerCase()
          const providers = listModelProviders(db)
          const items = providers
            .map((provider) => {
              const entries = listProviderModels(db, provider.id)
              return {
                id: provider.id,
                name: provider.name,
                base_url: provider.baseUrl,
                protocol: provider.protocol,
                default_model:
                  entries.find((item) => item.isDefault)?.modelId ??
                  entries[0]?.modelId ??
                  provider.model,
                is_default: Boolean(provider.isDefault),
                enabled: Boolean(provider.enabled),
                proxy_mode: provider.proxyMode ?? 'inherit',
                has_api_key: Boolean(getSecret(db, `secret://model/${provider.id}/apiKey`)),
                model_count: entries.length,
                models: entries.map((entry) => ({
                  id: entry.id,
                  model_id: entry.modelId,
                  display_name: entry.displayName || entry.modelId,
                  protocol: entry.protocol,
                  context_window: entry.contextWindow,
                  is_default: Boolean(entry.isDefault),
                  enabled: Boolean(entry.enabled),
                })),
              }
            })
            .filter(
              (item) =>
                !needle ||
                item.name.toLowerCase().includes(needle) ||
                item.base_url.toLowerCase().includes(needle) ||
                item.models.some(
                  (m) =>
                    m.model_id.toLowerCase().includes(needle) ||
                    m.display_name.toLowerCase().includes(needle),
                ),
            )
          return json({ ok: true, count: items.length, providers: items })
        } catch (error) {
          return json({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      },

      model_provider_probe: async (arguments_) => {
        try {
          const providerId = text(arguments_.provider_id)
          const existing = providerId ? getModelProvider(db, providerId) : null
          const baseUrl = normalizeBaseUrl(text(arguments_.base_url) || existing?.baseUrl || '')
          if (!baseUrl) return json({ ok: false, error: 'base_url 不能为空' })

          let apiKey: string | null = text(arguments_.api_key) || null
          if (!apiKey && existing) {
            const secret = getSecret(db, `secret://model/${existing.id}/apiKey`)
            if (secret && deps.decrypt) {
              try {
                apiKey = deps.decrypt(secret.ciphertext) || null
              } catch {
                apiKey = null
              }
            }
          }

          const requestedProtocol = text(arguments_.protocol).toLowerCase() || 'auto'
          const protocols: Array<'openai' | 'anthropic'> =
            requestedProtocol === 'openai'
              ? ['openai']
              : requestedProtocol === 'anthropic'
                ? ['anthropic']
                : ['openai', 'anthropic']

          let lastError = ''
          let detectedProtocol: 'openai' | 'anthropic' = protocols[0] ?? 'openai'
          const proxyMode = existing?.proxyMode ?? (text(arguments_.proxy_mode) || 'inherit')
          let fetched: Awaited<ReturnType<typeof fetchModels>> | null = null
          for (const proto of protocols) {
            try {
              fetched = await fetchModels({ baseUrl, apiKey, protocol: proto, proxyMode })
              detectedProtocol = proto
              break
            } catch (error) {
              lastError = error instanceof Error ? error.message : String(error)
            }
          }
          if (!fetched) {
            return json({
              ok: false,
              base_url: baseUrl,
              error: lastError || '拉取模型列表失败，请确认 Base URL、协议与 API Key 是否正确',
            })
          }

          const limit = Math.max(1, Math.min(Number(arguments_.limit ?? 40) || 40, 100))
          return json({
            ok: true,
            base_url: fetched.base_url,
            protocol: detectedProtocol,
            total_count: fetched.models.length,
            truncated: fetched.models.length > limit,
            models: fetched.models.slice(0, limit).map((item) => ({
              model_id: item.id,
              display_name: item.display_name,
              owned_by: item.owned_by,
              context_window: item.context_window,
              max_output_tokens: item.max_output_tokens,
              context_source: item.context_source,
            })),
          })
        } catch (error) {
          return json({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      },

      model_provider_upsert: async (arguments_) => {
        try {
          const providerId = text(arguments_.provider_id)
          const name = text(arguments_.name)
          const baseUrl = normalizeBaseUrl(text(arguments_.base_url))
          if (!name) return json({ ok: false, error: 'name 不能为空' })
          if (!baseUrl) return json({ ok: false, error: 'base_url 不能为空' })

          const existingById = providerId ? getModelProvider(db, providerId) : null
          if (providerId && !existingById) {
            return json({ ok: false, error: `未找到 provider_id=${providerId}` })
          }
          const protocol = normalizeProtocol(arguments_.protocol ?? existingById?.protocol ?? 'openai')
          const specs = parseModelSpecs(arguments_.models)
          const firstDefaultSpec =
            specs.find((item) => item.is_default) ?? specs[0] ?? null
          const primaryModelId =
            firstDefaultSpec?.model_id ?? existingById?.model ?? 'gpt-4o-mini'

          const provider = upsertModelProvider(db, {
            ...(existingById ? { id: existingById.id } : {}),
            name,
            baseUrl,
            protocol,
            model: primaryModelId,
            ...(firstDefaultSpec?.context_window
              ? { contextWindow: firstDefaultSpec.context_window }
              : {}),
            ...(firstDefaultSpec?.max_output_tokens
              ? { maxOutputTokens: firstDefaultSpec.max_output_tokens }
              : {}),
            enabled: arguments_.enabled === undefined ? true : Boolean(arguments_.enabled),
            ...(arguments_.proxy_mode !== undefined
              ? { proxyMode: String(arguments_.proxy_mode) }
              : {}),
          })

          const rawKey = text(arguments_.api_key)
          let apiKeySaved = false
          let apiKeyTail = ''
          if (rawKey) {
            if (!deps.encrypt) {
              return json({
                ok: false,
                error: '后端未配置加密器，无法安全保存 API Key，请在设置页手动填写',
              })
            }
            upsertSecret(db, `secret://model/${provider.id}/apiKey`, deps.encrypt(rawKey))
            apiKeySaved = true
            apiKeyTail = maskKey(rawKey)
          }

          const existingModels = listProviderModels(db, provider.id)
          const byModelId = new Map(existingModels.map((item) => [item.modelId, item]))
          const savedModels: Array<{ id: string; model_id: string; is_default: boolean }> = []
          const hasAnyExistingDefault = existingModels.some((item) => item.isDefault)

          for (let index = 0; index < specs.length; index += 1) {
            const spec = specs[index]!
            const existingEntry = byModelId.get(spec.model_id)
            const shouldBeDefault =
              spec.is_default !== undefined
                ? spec.is_default
                : !hasAnyExistingDefault && index === 0
            const entry = upsertProviderModel(db, {
              ...(existingEntry ? { id: existingEntry.id } : {}),
              providerId: provider.id,
              modelId: spec.model_id,
              displayName: spec.display_name ?? existingEntry?.displayName ?? spec.model_id,
              protocol: spec.protocol ?? protocol,
              ...(spec.context_window ? { contextWindow: spec.context_window } : {}),
              ...(spec.max_output_tokens ? { maxOutputTokens: spec.max_output_tokens } : {}),
              enabled: true,
              isDefault: shouldBeDefault,
            })
            savedModels.push({
              id: entry.id,
              model_id: entry.modelId,
              is_default: Boolean(entry.isDefault),
            })
          }

          const explicitDefault = savedModels.find((item) => item.is_default)
          if (explicitDefault) {
            settingsModels.models.setDefault(explicitDefault.id)
          }
          if (arguments_.set_as_default === true) {
            settingsModels.providers.setDefault(provider.id)
          }

          const latestProvider = getModelProvider(db, provider.id) ?? provider
          const latestModels = listProviderModels(db, provider.id)
          return json({
            ok: true,
            action: existingById ? 'updated' : 'created',
            provider: {
              id: latestProvider.id,
              name: latestProvider.name,
              base_url: latestProvider.baseUrl,
              protocol: latestProvider.protocol,
              is_default: Boolean(latestProvider.isDefault),
              enabled: Boolean(latestProvider.enabled),
              proxy_mode: latestProvider.proxyMode ?? 'inherit',
              has_api_key: Boolean(getSecret(db, `secret://model/${latestProvider.id}/apiKey`)),
              ...(apiKeySaved ? { api_key_saved: true, api_key_masked: apiKeyTail } : {}),
            },
            models: latestModels.map((entry) => ({
              id: entry.id,
              model_id: entry.modelId,
              display_name: entry.displayName || entry.modelId,
              is_default: Boolean(entry.isDefault),
            })),
          })
        } catch (error) {
          return json({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      },

      model_provider_test: async (arguments_) => {
        try {
          const providerId = text(arguments_.provider_id)
          if (!providerId) return json({ ok: false, error: 'provider_id 不能为空' })
          const modelId = text(arguments_.model_id)
          if (modelId) {
            const entries = listProviderModels(db, providerId)
            const matched =
              entries.find((item) => item.id === modelId || item.modelId === modelId) ?? null
            if (matched) {
              const result = await connectivity['settings.model-entries'].test({
                entry_id: matched.id,
              })
              return json({ provider_id: providerId, model: matched.modelId, ...result })
            }
          }
          const result = await connectivity['settings.model-providers'].test({
            provider_id: providerId,
          })
          return json({ ok: Boolean(result.chat?.ok), ...result })
        } catch (error) {
          return json({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      },

      model_provider_delete: async (arguments_) => {
        try {
          const providerId = text(arguments_.provider_id)
          const providerName = text(arguments_.provider_name)
          let target = providerId ? getModelProvider(db, providerId) : null
          if (!target && providerName) {
            const matched = listModelProviders(db).filter(
              (item) => item.name.trim().toLowerCase() === providerName.toLowerCase(),
            )
            if (matched.length === 1) target = matched[0]!
            else if (matched.length > 1) {
              return json({
                ok: false,
                error: `存在多个同名模型服务「${providerName}」，请改用 provider_id 精确指定`,
              })
            }
          }
          if (!target) {
            return json({
              ok: false,
              error: providerId
                ? `未找到模型服务 provider_id=${providerId}`
                : '请先通过 model_provider_list 获取并传入正确的 provider_id',
            })
          }

          const rawModelIds = Array.isArray(arguments_.model_ids)
            ? arguments_.model_ids.map((item) => text(item)).filter(Boolean)
            : []

          if (rawModelIds.length > 0) {
            const entries = listProviderModels(db, target.id)
            const deletedModels: Array<{ id: string; model_id: string }> = []
            const notFound: string[] = []
            for (const key of rawModelIds) {
              const entry = entries.find((item) => item.id === key || item.modelId === key)
              if (!entry) {
                notFound.push(key)
                continue
              }
              if (settingsModels.models.remove(entry.id)) {
                deletedModels.push({ id: entry.id, model_id: entry.modelId })
              }
            }
            const remaining = listProviderModels(db, target.id)
            if (remaining.length > 0 && !remaining.some((item) => item.isDefault)) {
              settingsModels.models.setDefault(remaining[0]!.id)
              upsertModelProvider(db, { id: target.id, model: remaining[0]!.modelId })
            }
            return json({
              ok: deletedModels.length > 0,
              action: 'deleted_models',
              provider_id: target.id,
              provider_name: target.name,
              deleted_models: deletedModels,
              remaining_count: remaining.length,
              ...(notFound.length > 0 ? { not_found: notFound } : {}),
            })
          }

          const childCount = listProviderModels(db, target.id).length
          const removed = settingsModels.providers.remove(target.id)
          if (!removed) {
            return json({ ok: false, error: `删除模型服务「${target.name}」失败` })
          }
          deleteSecret(db, `secret://model/${target.id}/apiKey`)
          deleteSecret(db, `secret://model/${target.id}/embeddingApiKey`)
          return json({
            ok: true,
            action: 'deleted_provider',
            provider_id: target.id,
            provider_name: target.name,
            deleted_model_count: childCount,
          })
        } catch (error) {
          return json({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
  }
}
