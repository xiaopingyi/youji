import { randomUUID } from 'node:crypto'
import { asc, eq } from 'drizzle-orm'

import type { OpsDatabase } from '../client'
import { appSettings, modelProviders, providerModels } from '../schema'
import { sqliteNow } from './runs'

export type AppSettingsRow = typeof appSettings.$inferSelect
export type ModelProviderRow = typeof modelProviders.$inferSelect
export type ProviderModelRow = typeof providerModels.$inferSelect

export interface AppSettingsPatch {
  defaultMaxIterations?: number
  defaultKnowledgeScope?: string
  defaultSystemPrompt?: string | null
  approvalTtlMinutes?: number
  contextMaxTokens?: number
  contextRefRetentionDays?: number
  runMaxTotalTokens?: number
  runMaxActiveSeconds?: number
  runMaxToolCalls?: number
  runMaxCostUsd?: number
  embeddingEnabled?: boolean
  embeddingBaseUrl?: string | null
  embeddingModel?: string | null
  opsMonitoringEnabled?: boolean
  defaultPermissionMode?: string
  proxyMode?: string
  proxyUrl?: string | null
  proxyUsername?: string | null
  proxyNoProxy?: string | null
}

const VALID_PERMISSION_MODES = new Set(['always_ask', 'auto', 'full'])
const VALID_PROXY_MODES = new Set(['system', 'custom', 'direct'])
export type ProviderProxyMode = 'inherit' | 'direct' | 'proxy'
const VALID_PROVIDER_PROXY_MODES = new Set<ProviderProxyMode>(['inherit', 'direct', 'proxy'])

function normalizePermissionMode(value: string | null | undefined): string {
  return value && VALID_PERMISSION_MODES.has(value) ? value : 'auto'
}

function normalizeProxyModeValue(value: string | null | undefined): string {
  return value && VALID_PROXY_MODES.has(value) ? value : 'direct'
}

export function normalizeProviderProxyMode(value: unknown): ProviderProxyMode {
  const normalized = String(value ?? '').trim().toLowerCase()
  return VALID_PROVIDER_PROXY_MODES.has(normalized as ProviderProxyMode)
    ? (normalized as ProviderProxyMode)
    : 'inherit'
}

export const DEFAULT_APP_SETTINGS: AppSettingsRow = {
  id: 'default',
  defaultMaxIterations: 100,
  defaultKnowledgeScope: 'public',
  defaultSystemPrompt: null,
  approvalTtlMinutes: 30,
  contextMaxTokens: 12000,
  contextRefRetentionDays: 30,
  runMaxTotalTokens: 200000,
  runMaxActiveSeconds: 0,
  runMaxToolCalls: 0,
  runMaxCostUsd: 0,
  embeddingEnabled: false,
  embeddingBaseUrl: null,
  embeddingModel: null,
  opsMonitoringEnabled: false,
  defaultPermissionMode: 'auto',
  proxyMode: 'direct',
  proxyUrl: null,
  proxyUsername: null,
  proxyNoProxy: null,
  updatedAt: '1970-01-01 00:00:00',
}

export function getAppSettings(db: OpsDatabase): AppSettingsRow {
  const row = db.select().from(appSettings).where(eq(appSettings.id, 'default')).get() as
    AppSettingsRow | undefined
  if (!row) return { ...DEFAULT_APP_SETTINGS }
  return {
    ...row,
    defaultPermissionMode: normalizePermissionMode(row.defaultPermissionMode),
    proxyMode: normalizeProxyModeValue(row.proxyMode),
  }
}

export function upsertAppSettings(db: OpsDatabase, patch: AppSettingsPatch): AppSettingsRow {
  return db.transaction((tx) => {
    const existing = tx.select().from(appSettings).where(eq(appSettings.id, 'default')).get() as
      AppSettingsRow | undefined
    const normalizedPatch: AppSettingsPatch = {
      ...patch,
      ...(patch.defaultPermissionMode !== undefined
        ? { defaultPermissionMode: normalizePermissionMode(patch.defaultPermissionMode) }
        : {}),
      ...(patch.proxyMode !== undefined
        ? { proxyMode: normalizeProxyModeValue(patch.proxyMode) }
        : {}),
    }
    const merged = {
      ...(existing ?? DEFAULT_APP_SETTINGS),
      ...normalizedPatch,
      defaultPermissionMode: normalizePermissionMode(
        normalizedPatch.defaultPermissionMode ?? existing?.defaultPermissionMode,
      ),
      proxyMode: normalizeProxyModeValue(normalizedPatch.proxyMode ?? existing?.proxyMode),
      id: 'default',
      updatedAt: sqliteNow(),
    } as AppSettingsRow
    if (existing) {
      tx.update(appSettings).set(merged).where(eq(appSettings.id, 'default')).run()
    } else {
      tx.insert(appSettings).values(merged).run()
    }
    return tx
      .select()
      .from(appSettings)
      .where(eq(appSettings.id, 'default'))
      .get() as AppSettingsRow
  }) as AppSettingsRow
}

export interface ModelProviderInput {
  id?: string | null
  name?: string | null
  baseUrl?: string | null
  protocol?: string | null
  model?: string | null
  contextWindow?: number | null
  maxOutputTokens?: number | null
  contextBudgetTokens?: number | null
  contextSource?: string | null
  inputPricePerMillion?: number | null
  outputPricePerMillion?: number | null
  reasoningEffort?: string | null
  embeddingBaseUrl?: string | null
  embeddingModel?: string | null
  supportsToolListChange?: boolean | null
  isDefault?: boolean | null
  enabled?: boolean | null
  proxyMode?: string | null
}

export function listModelProviders(db: OpsDatabase): ModelProviderRow[] {
  return db
    .select()
    .from(modelProviders)
    .orderBy(asc(modelProviders.createdAt), asc(modelProviders.id))
    .all() as ModelProviderRow[]
}

export function getModelProvider(db: OpsDatabase, id: string): ModelProviderRow | null {
  return (
    (db.select().from(modelProviders).where(eq(modelProviders.id, id)).get() as
      ModelProviderRow | undefined) ?? null
  )
}

export function upsertModelProvider(db: OpsDatabase, input: ModelProviderInput): ModelProviderRow {
  const id = input.id || randomUUID()
  const existing = getModelProvider(db, id)
  const row: typeof modelProviders.$inferInsert = {
    id,
    name: input.name ?? existing?.name ?? '未命名模型',
    baseUrl: input.baseUrl ?? existing?.baseUrl ?? 'https://api.openai.com/v1',
    protocol: input.protocol ?? existing?.protocol ?? 'openai',
    model: input.model ?? existing?.model ?? 'gpt-4o-mini',
    contextWindow: input.contextWindow ?? existing?.contextWindow ?? 32768,
    maxOutputTokens: input.maxOutputTokens ?? existing?.maxOutputTokens ?? 4096,
    contextBudgetTokens: input.contextBudgetTokens ?? existing?.contextBudgetTokens ?? 0,
    contextSource: input.contextSource ?? existing?.contextSource ?? 'default',
    inputPricePerMillion: input.inputPricePerMillion ?? existing?.inputPricePerMillion ?? 0,
    outputPricePerMillion: input.outputPricePerMillion ?? existing?.outputPricePerMillion ?? 0,
    reasoningEffort: input.reasoningEffort ?? existing?.reasoningEffort ?? null,
    embeddingBaseUrl: input.embeddingBaseUrl ?? existing?.embeddingBaseUrl ?? null,
    embeddingModel: input.embeddingModel ?? existing?.embeddingModel ?? null,
    supportsToolListChange:
      input.supportsToolListChange ?? existing?.supportsToolListChange ?? true,
    isDefault: input.isDefault ?? existing?.isDefault ?? false,
    enabled: input.enabled ?? existing?.enabled ?? true,
    proxyMode: normalizeProviderProxyMode(input.proxyMode ?? existing?.proxyMode),
    updatedAt: sqliteNow(),
  }
  if (existing) {
    db.update(modelProviders).set(row).where(eq(modelProviders.id, id)).run()
  } else {
    db.insert(modelProviders).values(row).run()
  }
  return getModelProvider(db, id) as ModelProviderRow
}

export function deleteModelProvider(db: OpsDatabase, id: string): boolean {
  const result = db.delete(modelProviders).where(eq(modelProviders.id, id)).run()
  return result.changes > 0
}

export interface ProviderModelInput {
  id?: string | null
  providerId: string
  modelId: string
  displayName?: string | null
  protocol?: string | null
  contextWindow?: number | null
  maxOutputTokens?: number | null
  contextBudgetTokens?: number | null
  contextSource?: string | null
  inputPricePerMillion?: number | null
  outputPricePerMillion?: number | null
  reasoningMode?: string | null
  reasoningEffort?: string | null
  reasoningBudgetTokens?: number | null
  extraBodyJson?: string | null
  supportsTools?: boolean | null
  enabled?: boolean | null
  isDefault?: boolean | null
}

export function listProviderModels(db: OpsDatabase, providerId?: string): ProviderModelRow[] {
  const base = db.select().from(providerModels)
  const query = providerId ? base.where(eq(providerModels.providerId, providerId)) : base
  return query
    .orderBy(asc(providerModels.createdAt), asc(providerModels.id))
    .all() as ProviderModelRow[]
}

export function getProviderModel(db: OpsDatabase, id: string): ProviderModelRow | null {
  return (
    (db.select().from(providerModels).where(eq(providerModels.id, id)).get() as
      ProviderModelRow | undefined) ?? null
  )
}

export function upsertProviderModel(db: OpsDatabase, input: ProviderModelInput): ProviderModelRow {
  const id = input.id || randomUUID()
  const existing = getProviderModel(db, id)
  const row: typeof providerModels.$inferInsert = {
    id,
    providerId: input.providerId,
    modelId: input.modelId,
    displayName: input.displayName ?? existing?.displayName ?? null,
    protocol: input.protocol ?? existing?.protocol ?? 'openai',
    contextWindow: input.contextWindow ?? existing?.contextWindow ?? 32768,
    maxOutputTokens: input.maxOutputTokens ?? existing?.maxOutputTokens ?? 4096,
    contextBudgetTokens: input.contextBudgetTokens ?? existing?.contextBudgetTokens ?? 0,
    contextSource: input.contextSource ?? existing?.contextSource ?? 'default',
    inputPricePerMillion: input.inputPricePerMillion ?? existing?.inputPricePerMillion ?? 0,
    outputPricePerMillion: input.outputPricePerMillion ?? existing?.outputPricePerMillion ?? 0,
    reasoningMode: input.reasoningMode ?? existing?.reasoningMode ?? 'none',
    reasoningEffort: input.reasoningEffort ?? existing?.reasoningEffort ?? null,
    reasoningBudgetTokens: input.reasoningBudgetTokens ?? existing?.reasoningBudgetTokens ?? 0,
    extraBodyJson: input.extraBodyJson ?? existing?.extraBodyJson ?? null,
    supportsTools: input.supportsTools ?? existing?.supportsTools ?? null,
    enabled: input.enabled ?? existing?.enabled ?? true,
    isDefault: input.isDefault ?? existing?.isDefault ?? false,
    updatedAt: sqliteNow(),
  }
  if (existing) {
    db.update(providerModels).set(row).where(eq(providerModels.id, id)).run()
  } else {
    db.insert(providerModels).values(row).run()
  }
  return getProviderModel(db, id) as ProviderModelRow
}

export function deleteProviderModel(db: OpsDatabase, id: string): boolean {
  const result = db.delete(providerModels).where(eq(providerModels.id, id)).run()
  return result.changes > 0
}
