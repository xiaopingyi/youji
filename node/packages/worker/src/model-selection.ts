import { createModelClient, type ModelClient } from '@ops-agent/core-agent'
import {
  agentVersions,
  getModelProvider,
  getProviderModel,
  getRun,
  getSecret,
  getSession,
  listModelProviders,
  listProviderModels,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { eq } from 'drizzle-orm'

export function resolveProvider(db: OpsDatabase): {
  id: string
  baseUrl: string
  model: string
  contextBudgetTokens: number
  maxOutputTokens: number
  protocol: string
  reasoningEffort: string | null
} {
  const providers = listModelProviders(db).filter((row) => row.enabled)
  const provider = providers.find((row) => row.isDefault) ?? providers[0]
  if (!provider) {
    throw new Error('未配置模型服务：请先在设置中添加并启用模型 provider')
  }
  return {
    id: provider.id,
    baseUrl: provider.baseUrl,
    model: provider.model,
    contextBudgetTokens: provider.contextBudgetTokens,
    maxOutputTokens: provider.maxOutputTokens,
    protocol: provider.protocol || 'openai',
    reasoningEffort: provider.reasoningEffort ?? null,
  }
}

/** 模型 provider 的 API Key：优先数据库密钥，解密失败回退显式值/环境变量。 */
export function resolveProviderApiKey(
  db: OpsDatabase,
  providerId: string | null | undefined,
  options: { apiKey?: string; decrypt?: (value: string) => string } = {},
): string | undefined {
  if (providerId) {
    const stored = getSecret(db, `secret://model/${providerId}/apiKey`)
    if (stored && options.decrypt) {
      try {
        const value = options.decrypt(stored.ciphertext)
        if (value) return value
      } catch {
        // 解密失败时回退环境变量，不阻断运行。
      }
    }
  }
  return options.apiKey ?? process.env.OPS_AGENT_API_KEY
}

export interface ModelSelectionDeps {
  db: OpsDatabase
  apiKey?: string
  decrypt?: (value: string) => string
  /** 外部注入的模型客户端；存在时不覆盖默认模型。 */
  injectedModel?: ModelClient
  /** 初始默认模型（运行级模型选择失败时的回退）。 */
  fallbackModel: () => ModelClient
}

export function createModelSelection(deps: ModelSelectionDeps) {
  const providerApiKey = (providerId: string | null | undefined): string | undefined =>
    resolveProviderApiKey(deps.db, providerId, {
      ...(deps.apiKey ? { apiKey: deps.apiKey } : {}),
      ...(deps.decrypt ? { decrypt: deps.decrypt } : {}),
    })

  // 按模型条目组装请求参数：思考方式、扩展请求体与输出上限，与设置页保存的口径一致。
  const clientFor = (
    provider: {
      id: string
      baseUrl: string
      protocol?: string | null
      reasoningEffort?: string | null
      maxOutputTokens?: number | null
    },
    modelId: string,
    explicitEntry?: ReturnType<typeof getProviderModel>,
  ) => {
    const entry =
      explicitEntry ??
      listProviderModels(deps.db).find(
        (row) => row.providerId === provider.id && row.modelId === modelId,
      ) ??
      null
    const mode = entry?.reasoningMode ?? (provider.reasoningEffort ? 'effort' : 'none')
    const effort = mode === 'effort' ? (entry?.reasoningEffort ?? provider.reasoningEffort) : null
    const budget = mode === 'budget' ? Number(entry?.reasoningBudgetTokens ?? 0) : 0
    let extraBody: Record<string, unknown> | null = null
    try {
      const parsed = entry?.extraBodyJson ? JSON.parse(String(entry.extraBodyJson)) : null
      extraBody = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
    } catch {
      extraBody = null
    }
    const maxOutput = Number(entry?.maxOutputTokens ?? provider.maxOutputTokens ?? 0)
    const apiKey = providerApiKey(provider.id)
    return createModelClient({
      baseUrl: provider.baseUrl,
      model: modelId,
      protocol: entry?.protocol || provider.protocol || undefined,
      ...(apiKey ? { apiKey } : {}),
      ...(effort ? { reasoningEffort: effort } : {}),
      ...(budget > 0 ? { reasoningBudgetTokens: budget } : {}),
      ...(extraBody ? { extraBody } : {}),
      // 只影响 Anthropic：该协议必须显式给出 max_tokens。
      ...(maxOutput > 0 ? { maxOutputTokens: Math.min(maxOutput, 32_000) } : {}),
    })
  }

  const agentModelForRun = (runId: string): string | null => {
    const run = getRun(deps.db, runId)
    if (!run?.agentVersionId) return null
    const version = deps.db
      .select()
      .from(agentVersions)
      .where(eq(agentVersions.id, run.agentVersionId))
      .get()
    const config = (version?.config ?? {}) as { model?: unknown }
    return typeof config.model === 'string' && config.model.trim() ? config.model.trim() : null
  }

  const modelNameForRun = (runId: string) => {
    const run = getRun(deps.db, runId)
    const session = run ? getSession(deps.db, run.sessionId) : null
    if (session?.modelEntryId) {
      const entry = getProviderModel(deps.db, session.modelEntryId)
      if (entry) return entry.modelId
    }
    const agentModel = agentModelForRun(runId)
    if (agentModel) return agentModel
    try {
      return resolveProvider(deps.db).model
    } catch {
      // 测试或外部注入模型时数据库里可能没有 provider；usage 记录用占位名。
      return 'unknown'
    }
  }

  const pricingForRun = (runId: string) => {
    const run = getRun(deps.db, runId)
    const session = run ? getSession(deps.db, run.sessionId) : null
    let entry = session?.modelEntryId ? getProviderModel(deps.db, session.modelEntryId) : null
    if (!entry) {
      const agentModel = agentModelForRun(runId)
      if (agentModel) {
        entry = listProviderModels(deps.db).find((row) => row.modelId === agentModel) ?? null
      }
    }
    if (entry) {
      return {
        inputPricePerMillion: Number(entry.inputPricePerMillion ?? 0),
        outputPricePerMillion: Number(entry.outputPricePerMillion ?? 0),
      }
    }
    return { inputPricePerMillion: 0, outputPricePerMillion: 0 }
  }

  const modelForRun = (runId: string) => {
    const run = getRun(deps.db, runId)
    const session = run ? getSession(deps.db, run.sessionId) : null
    if (!session?.modelEntryId) {
      if (deps.injectedModel) return deps.fallbackModel()
      const agentModel = agentModelForRun(runId)
      // 每次运行重新读默认服务商：切换默认模型后无需重启，否则会一直用启动时缓存的客户端。
      try {
        const provider = resolveProvider(deps.db)
        return clientFor(provider, agentModel ?? provider.model)
      } catch {
        return deps.fallbackModel()
      }
    }
    const entry = getProviderModel(deps.db, session.modelEntryId)
    if (!entry) return deps.fallbackModel()
    const provider =
      getModelProvider(deps.db, entry.providerId) ??
      getModelProvider(deps.db, session.modelProviderId ?? '')
    if (!provider) return deps.fallbackModel()
    return clientFor(provider, entry.modelId, entry)
  }

  /** 与 Python 对齐：未配置上下文预算时按 12000 token 处理。 */
  const contextLimitsForRun = (
    runId: string | null,
  ): { contextBudgetTokens: number; maxOutputTokens: number } => {
    const fallback = { contextBudgetTokens: 12000, maxOutputTokens: 4096 }
    try {
      const run = runId ? getRun(deps.db, runId) : null
      const session = run ? getSession(deps.db, run.sessionId) : null
      const entry = session?.modelEntryId
        ? getProviderModel(deps.db, session.modelEntryId)
        : null
      const provider = entry
        ? (getModelProvider(deps.db, entry.providerId) ??
          getModelProvider(deps.db, session?.modelProviderId ?? ''))
        : resolveProvider(deps.db)
      if (!provider) return fallback
      return {
        contextBudgetTokens:
          Number(provider.contextBudgetTokens) > 0
            ? Number(provider.contextBudgetTokens)
            : fallback.contextBudgetTokens,
        maxOutputTokens:
          Number(provider.maxOutputTokens) > 0
            ? Number(provider.maxOutputTokens)
            : fallback.maxOutputTokens,
      }
    } catch {
      return fallback
    }
  }

  return {
    clientFor,
    agentModelForRun,
    modelForRun,
    modelNameForRun,
    pricingForRun,
    contextLimitsForRun,
  }
}
