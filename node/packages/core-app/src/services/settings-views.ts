import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  appSettings,
  getAppSettings,
  getSecret,
  latestLibraryVersion,
  listAgents,
  listLibraryItems,
  listModelProviders,
  listServerTargets,
  type OpsDatabase,
} from '@ops-agent/core-db'

import presets from '../../../../../contracts/skill-presets.json'

export function defaultsView(db: OpsDatabase) {
  const row = getAppSettings(db)
  const providers = listModelProviders(db)
  const provider =
    providers.find((item) => Boolean(item.isDefault) && Boolean(item.enabled)) ??
    providers.find((item) => Boolean(item.enabled)) ??
    null
  return {
    default_provider_id: provider?.id ?? null,
    default_permission_mode: row.defaultPermissionMode || 'auto',
    default_max_iterations: row.defaultMaxIterations,
    default_system_prompt: row.defaultSystemPrompt ?? null,
    approval_ttl_minutes: row.approvalTtlMinutes,
    context_max_tokens: row.contextMaxTokens,
    context_ref_retention_days: row.contextRefRetentionDays,
    run_max_total_tokens: row.runMaxTotalTokens,
    run_max_active_seconds: row.runMaxActiveSeconds,
    run_max_tool_calls: row.runMaxToolCalls,
    run_max_cost_usd: row.runMaxCostUsd,
    updated_at: row.updatedAt ?? null,
  }
}

export function embeddingView(db: OpsDatabase) {
  const settings = getAppSettings(db)
  const baseUrl = settings.embeddingBaseUrl ?? null
  const model = settings.embeddingModel ?? null
  return {
    enabled: Boolean(settings.embeddingEnabled),
    base_url: baseUrl,
    model,
    has_api_key: Boolean(getSecret(db, 'secret://embedding/default/apiKey')),
    legacy: false,
    configured: Boolean(settings.embeddingEnabled && baseUrl && model),
  }
}

export function appStatusView(db: OpsDatabase) {
  const providers = listModelProviders(db)
  const provider =
    providers.find((item) => Boolean(item.isDefault) && Boolean(item.enabled)) ??
    providers.find((item) => Boolean(item.enabled)) ??
    null
  const modelConfigured = Boolean(provider?.enabled && provider?.baseUrl && provider?.model)
  const servers = listServerTargets(db).filter((target) => target.enabled && !target.jumpOnly)
  const explicitSettings = db.select().from(appSettings).get()
  const dataDir = process.env.OPS_AGENT_DATA_DIR?.trim() || join(homedir(), '.ops-agent')
  const databasePath = process.env.OPS_AGENT_DB?.trim() || join(dataDir, 'ops-agent.db')
  let databaseSize: number | null = null
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      databaseSize = (databaseSize ?? 0) + statSync(`${databasePath}${suffix}`).size
    } catch {
      // 附属文件不存在
    }
  }
  return {
    needs_setup: !modelConfigured || servers.length === 0,
    model_configured: modelConfigured,
    server_count: servers.length,
    database: 'sqlite',
    config_source: explicitSettings ? 'database' : 'env',
    default_provider_name: provider?.name ?? null,
    default_model: provider?.model ?? null,
    servers: servers.map((target) => target.alias),
    version: '0.1.0',
    data_dir: dataDir,
    database_path: databasePath,
    database_size_bytes: databaseSize,
  }
}

interface Preset {
  id: string
  content?: string
  permissions?: Record<string, unknown>
  [key: string]: unknown
}

const PRESETS = presets as Preset[]

export function skillPresetListView(db: OpsDatabase) {
  const byKey = new Map(
    listLibraryItems(db, { kind: 'skill' })
      .filter((item) => item.catalogKey)
      .map((item) => [item.catalogKey as string, item]),
  )
  const agents = listAgents(db)
  return PRESETS.map((preset) => {
    const item = byKey.get(preset.id) ?? null
    const version = item ? latestLibraryVersion(db, item.id) : null
    const usedBy = item
      ? agents.filter((agent) =>
          (
            ((agent.draftConfig as Record<string, unknown> | null)?.skillItemIds as
              string[] | undefined) ?? []
          ).includes(item.id),
        ).length
      : 0
    const { content: _content, ...summary } = preset
    return {
      ...summary,
      permissions: preset.permissions ?? {},
      installed: Boolean(item),
      item_id: item?.id ?? null,
      version: version?.version ?? null,
      used_by: usedBy,
    }
  })
}
