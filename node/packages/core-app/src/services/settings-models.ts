import {
  clearSessionModelEntry,
  clearSessionModelProvider,
  deleteModelProvider,
  deleteProviderModel,
  getModelProvider,
  getProviderModel,
  listModelProviders,
  listProviderModels,
  upsertAppSettings,
  upsertModelProvider,
  upsertProviderModel,
  type AppSettingsPatch,
  type AppSettingsRow,
  type ModelProviderInput,
  type ModelProviderRow,
  type OpsDatabase,
  type ProviderModelInput,
  type ProviderModelRow,
} from '@ops-agent/core-db'

export type ModelProviderPatch = Partial<Omit<ModelProviderInput, 'id'>>
export type ProviderModelPatch = Partial<Omit<ProviderModelInput, 'id' | 'providerId'>>

/** 嵌入配置补丁：只暴露 enabled / base_url / model 三项，写入 app_settings。 */
export interface EmbeddingSettingsPatch {
  enabled?: boolean
  baseUrl?: string | null
  model?: string | null
}

export interface SettingsModelsService {
  providers: {
    list(): ModelProviderRow[]
    create(input: ModelProviderInput): ModelProviderRow
    update(id: string, patch: ModelProviderPatch): ModelProviderRow | null
    remove(id: string): boolean
    setDefault(providerId: string): ModelProviderRow | null
  }
  models: {
    list(providerId?: string): ProviderModelRow[]
    create(input: ProviderModelInput): ProviderModelRow
    update(id: string, patch: ProviderModelPatch): ProviderModelRow | null
    remove(id: string): boolean
    setDefault(modelId: string): ProviderModelRow | null
  }
  defaults: {
    update(patch: AppSettingsPatch): AppSettingsRow
  }
  embedding: {
    update(patch: EmbeddingSettingsPatch): AppSettingsRow
  }
}

/**
 * 模型服务 / 模型 / 默认值 / 嵌入配置的写服务。
 * 只做仓储层薄封装与默认项切换，不含联网探测、拉取模型列表等能力。
 */
export function createSettingsModelsService(db: OpsDatabase): SettingsModelsService {
  return {
    providers: {
      list: () => listModelProviders(db),
      create: (input) => upsertModelProvider(db, input),
      update(id, patch) {
        const existing = getModelProvider(db, id)
        if (!existing) return null
        return upsertModelProvider(db, { ...patch, id })
      },
      remove(id) {
        const existing = getModelProvider(db, id)
        if (!existing) return false
        for (const model of listProviderModels(db, id)) {
          deleteProviderModel(db, model.id)
          clearSessionModelEntry(db, model.id)
        }
        const removed = deleteModelProvider(db, id)
        clearSessionModelProvider(db, id)
        return removed
      },
      setDefault(providerId) {
        const target = getModelProvider(db, providerId)
        if (!target) return null
        for (const provider of listModelProviders(db)) {
          if (provider.isDefault === (provider.id === providerId)) continue
          upsertModelProvider(db, { id: provider.id, isDefault: provider.id === providerId })
        }
        return getModelProvider(db, providerId)
      },
    },
    models: {
      list: (providerId) => listProviderModels(db, providerId),
      create(input) {
        if (!getModelProvider(db, input.providerId)) {
          throw new Error('模型服务不存在')
        }
        return upsertProviderModel(db, input)
      },
      update(id, patch) {
        const existing = getProviderModel(db, id)
        if (!existing) return null
        return upsertProviderModel(db, {
          ...patch,
          id,
          providerId: existing.providerId,
          modelId: existing.modelId,
        })
      },
      remove(id) {
        const existing = getProviderModel(db, id)
        if (!existing) return false
        const removed = deleteProviderModel(db, id)
        clearSessionModelEntry(db, id)
        return removed
      },
      setDefault(modelId) {
        const target = getProviderModel(db, modelId)
        if (!target) return null
        for (const model of listProviderModels(db)) {
          if (model.isDefault === (model.id === modelId)) continue
          upsertProviderModel(db, {
            id: model.id,
            providerId: model.providerId,
            modelId: model.modelId,
            isDefault: model.id === modelId,
          })
        }
        return getProviderModel(db, modelId)
      },
    },
    defaults: {
      update: (patch) => upsertAppSettings(db, patch),
    },
    embedding: {
      update(patch) {
        const next: AppSettingsPatch = {}
        if (patch.enabled !== undefined) next.embeddingEnabled = patch.enabled
        if (patch.baseUrl !== undefined) next.embeddingBaseUrl = patch.baseUrl
        if (patch.model !== undefined) next.embeddingModel = patch.model
        return upsertAppSettings(db, next)
      },
    },
  }
}
