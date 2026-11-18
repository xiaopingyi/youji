import {
  getAppSettings,
  getAudit,
  listAgentVersions,
  listAgents,
  listAudit,
  listCustomTools,
  listDeliveries,
  listLibraryItems,
  listLibraryVersions,
  listMcpServers,
  listMemoryEntries,
  listNotificationChannels,
  listNotificationRoutes,
  listOtpCredentials,
  listServerTargets,
  listModelProviders,
  listProviderModels,
  listScheduledTasks,
  listSessions,
  listUsageRows,
  listWorkspaces,
  getCommandPolicySnapshot,
  getWorkspace,
  getPolicyState,
  toCsv,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import commandSystemRules from '../../../../../contracts/command-system-rules.json'

import { commandPolicyObservability } from './command-observability'
import { coreMemoryView, memoryEntryView, shortTermMemoryView } from './memory-views'
import { getMemoryRuntime } from './memory-core'
import { workspaceMemoryStatus } from './workspace-memory-status'
import { workspaceView } from './workspace-views'
import { providerModelView } from './model-views'
import { libraryItemView } from './library-views'
import { scheduledTaskView } from './scheduled-view'
import { appStatusView, defaultsView, embeddingView, skillPresetListView } from './settings-views'
import { usageAlerts, usageSummary } from './usage-summary'

function augmentMemoryCompat(view: Record<string, unknown>): Record<string, unknown> {
  const runtime = getMemoryRuntime()
  if (!runtime) return view
  try {
    const core = runtime.core.getMemoryByLegacyId(runtime.ctx, String(view.id))
    if (!core) return view
    return {
      ...view,
      memory_core_id: core.id,
      category: core.category,
      quality_score: core.qualityScore,
      timeliness_time: core.timelinessTime,
      retention_score: core.retentionScore,
      source_level: core.sourceLevel,
      needs_verification: core.needsVerification,
    }
  } catch {
    return view
  }
}

export function agentView(row: any) {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    draft_config: row.draftConfig ?? {},
    published_version_id: row.publishedVersionId ?? null,
    created_at: row.createdAt ?? null,
    updated_at: row.updatedAt ?? null,
  }
}

export function agentVersionView(row: any) {
  return {
    id: row.id,
    agent_id: row.agentId,
    version: row.version,
    config: row.config ?? {},
    created_at: row.createdAt ?? null,
  }
}

export function auditView(row: any) {
  return {
    id: row.id,
    occurred_at: row.occurredAt ?? null,
    recorded_at: row.recordedAt ?? null,
    actor_type: row.actorType,
    actor_id: row.actorId,
    device_id: row.deviceId,
    category: row.category,
    action: row.action,
    outcome: row.outcome,
    severity: row.severity,
    session_id: row.sessionId ?? null,
    run_id: row.runId ?? null,
    resource_type: row.resourceType ?? null,
    resource_id: row.resourceId ?? null,
    request_id: row.requestId ?? null,
    source: row.source,
    summary: row.summary,
    changes: row.changesJson ?? {},
    metadata: row.metadataJson ?? {},
    error_code: row.errorCode ?? null,
  }
}

const EXTENSIONS = [
  {
    id: 'ops',
    version: '1.0',
    display_name: '运维领域包',
    settings_namespace: 'ops',
    settings_sections: ['servers', 'connections', 'interactions', 'command_policy', 'otp'],
    owned_routes: [
      '/api/settings/servers',
      '/api/settings/ssh-config',
      '/api/settings/access-nodes',
      '/api/settings/connection-groups',
      '/api/settings/connections',
      '/api/settings/interaction-profiles',
      '/api/settings/interaction-recordings',
      '/api/settings/command-policy',
      '/api/settings/otp-credentials',
      '/api/ops',
    ],
  },
  {
    id: 'workspace',
    version: '1.0',
    display_name: '本地工作区包',
    settings_namespace: 'workspace',
    settings_sections: ['workspace'],
    owned_routes: [],
  },
]

function fields(row: any) {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    created_at: row.createdAt ?? null,
    updated_at: row.updatedAt ?? null,
  }
}

export function createReadCatalog(db: OpsDatabase) {
  return {
    agents: {
      list: () => listAgents(db).map(agentView),
      versions: {
        list: (payload: any) =>
          listAgentVersions(db, String(payload?.agent_id ?? '')).map(agentVersionView),
      },
    },
    'audit-logs': {
      list: (payload: any) => {
        const rows = listAudit(db, {
          ...(payload?.category ? { category: String(payload.category) } : {}),
          ...(payload?.session_id ? { sessionId: String(payload.session_id) } : {}),
          limit: Number(payload?.limit ?? 50),
        })
        return {
          items: rows.map(auditView),
          total: rows.length,
          page: Math.max(1, Number(payload?.page ?? 1)),
          limit: Math.max(1, Number(payload?.limit ?? 50)),
        }
      },
      get: (payload: any) => {
        const row = getAudit(db, String(payload?.audit_id ?? ''))
        if (!row) throw new Error('审计记录不存在')
        return row
      },
      export: (payload: any) =>
        toCsv(
          listAudit(db, {
            ...(payload?.category ? { category: String(payload.category) } : {}),
            limit: Number(payload?.limit ?? 1000),
          }),
        ),
    },
    library: {
      list: (payload: any) =>
        listLibraryItems(db, payload?.kind ? { kind: String(payload.kind) } : {}).map((row) =>
          libraryItemView(db, row),
        ),
      versions: {
        list: (payload: any) => listLibraryVersions(db, String(payload?.item_id ?? '')),
      },
    },
    models: {
      list: () => {
        const providers = new Map(listModelProviders(db).map((row) => [row.id, row]))
        return listProviderModels(db).map((row) =>
          providerModelView(row, providers.get(row.providerId)),
        )
      },
    },
    notifications: {
      channels: { list: () => listNotificationChannels(db) },
      routes: { list: () => listNotificationRoutes(db) },
      deliveries: {
        list: (payload: any) =>
          listDeliveries(db, {
            ...(payload?.channel_id ? { channelId: String(payload.channel_id) } : {}),
            ...(payload?.status ? { status: String(payload.status) } : {}),
          }),
      },
    },
    'scheduled-tasks': {
      list: (payload: any) =>
        listScheduledTasks(
          db,
          payload?.workspace_id ? { workspaceId: String(payload.workspace_id) } : {},
        ).map((task) => scheduledTaskView(db, task)),
    },
    workspaces: {
      list: (payload: any) => {
        const counts = new Map<string, number>()
        for (const session of listSessions(db)) {
          const key = session.workspaceId ?? ''
          counts.set(key, (counts.get(key) ?? 0) + 1)
        }
        return listWorkspaces(db, {
          includeArchived: Boolean(payload?.include_archived),
        }).map((row) => workspaceView(row, counts.get(row.id) ?? 0))
      },
      browse: async (payload: any) => {
        const target = resolve(String(payload?.path ?? homedir()))
        const info = await stat(target)
        if (!info.isDirectory()) throw new Error('路径不是目录')
        const entries = await readdir(target, { withFileTypes: true })
        return {
          path: target,
          parent: target === dirname(target) ? null : dirname(target),
          entries: entries
            .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
            .map((entry) => ({ name: entry.name, path: join(target, entry.name) }))
            .sort((left, right) => left.name.localeCompare(right.name)),
        }
      },
      memories: {
        list: (payload: any) => {
          const workspaceId = String(payload?.workspace_id ?? '')
          if (workspaceId !== 'global' && !getWorkspace(db, workspaceId)) {
            throw new Error('工作区不存在')
          }
          const runtime = getMemoryRuntime()
          const store = String(payload?.store ?? '').trim()
          if (runtime && (store === 'short_term' || store === 'long_term')) {
            const scopeId =
              workspaceId === 'global'
                ? runtime.core.resolveScope(
                    runtime.ctx,
                    'AGENT',
                    `agent:${runtime.ctx.agentId}`,
                  )?.scope.id
                : runtime.ensureWorkspace(workspaceId)
            if (!scopeId) throw new Error('记忆 scope 未初始化')
            if (store === 'short_term') {
              const rows = runtime.core.listShortTerm(runtime.ctx, {
                scopeId,
                query: payload?.query ? String(payload.query) : null,
                limit: Math.max(1, Math.min(Number(payload?.limit ?? 20), 200)),
              })
              return {
                workspace_id: workspaceId,
                store,
                items: rows.map(shortTermMemoryView),
              }
            }
            const views = runtime.core.listMemories(runtime.ctx, {
              scopeIds: workspaceId === 'global' ? [scopeId] : runtime.scopeIds(workspaceId),
              status: String(payload?.status ?? 'active') as
                | 'active'
                | 'conflict'
                | 'forgotten'
                | 'all',
              category: payload?.category ? String(payload.category) : null,
              kind: payload?.kind ? String(payload.kind) : null,
              query: payload?.query ? String(payload.query) : null,
              limit: Math.max(1, Math.min(Number(payload?.limit ?? 100), 500)),
              offset: Math.max(0, Number(payload?.offset ?? 0)),
            })
            return { workspace_id: workspaceId, store, items: views.map(coreMemoryView) }
          }
          const status = String(payload?.status ?? '').trim()
          const rows = listMemoryEntries(db, {
            workspaceId,
            includeArchived: Boolean(payload?.include_archived),
            ...(payload?.kind ? { kind: String(payload.kind) } : {}),
            ...(payload?.environment ? { environmentAlias: String(payload.environment) } : {}),
            ...(payload?.query ? { query: String(payload.query) } : {}),
            ...(payload?.include_global ? { includeGlobal: true } : {}),
          })
          const statusCounts: Record<string, number> = {
            active: 0,
            conflict: 0,
            forgotten: 0,
          }
          for (const row of rows) {
            statusCounts[row.status] = (statusCounts[row.status] ?? 0) + 1
          }
          const items = status ? rows.filter((row) => row.status === status) : rows
          return {
            workspace_id: workspaceId,
            status_counts: statusCounts,
            items: items.map((item) => augmentMemoryCompat(memoryEntryView(db, item))),
          }
        },
      },
      'memory-status': {
        list: (payload: any) => {
          const workspaceId = String(payload?.workspace_id ?? '')
          const status = workspaceMemoryStatus(db, workspaceId)
          if (!status) throw new Error('工作区不存在')
          return status
        },
      },
    },
    usage: {
      summary: {
        list: (payload: any) =>
          usageSummary(db, {
            ...(payload?.days !== undefined ? { days: Number(payload.days) } : {}),
            ...(payload?.session_id ? { sessionId: String(payload.session_id) } : {}),
          }),
      },
      alerts: { list: () => usageAlerts(db) },
    },
    settings: {
      'custom-tools': { list: () => listCustomTools(db) },
      /* 与 REST mcpView 保持同一 snake_case 契约，前端按 allowed_tools 读取 */
      'mcp-servers': {
        list: () =>
          listMcpServers(db).map((row) => ({
            id: row.id,
            name: row.name,
            description: row.description,
            command: row.command,
            args: row.args,
            enabled: row.enabled,
            approval_mode: row.approvalMode,
            allowed_tools: row.allowedTools,
            trust_readonly_annotations: row.trustReadonlyAnnotations,
            timeout_seconds: row.timeoutSeconds,
            preset_id: row.presetId,
            workspace_id: row.workspaceId,
            created_at: row.createdAt,
            updated_at: row.updatedAt,
          })),
      },
      'otp-credentials': {
        list: () => {
          const servers = listServerTargets(db)
          return listOtpCredentials(db).map((row) => ({
            id: row.id,
            name: row.name,
            issuer: row.issuer ?? null,
            account: row.account ?? null,
            group_name: row.groupName ?? null,
            algorithm: row.algorithm,
            digits: row.digits,
            period: row.period,
            enabled: row.enabled,
            linked_servers: servers
              .filter((server) => server.otpCredentialId === row.id)
              .map((server) => server.alias),
            created_at: row.createdAt,
            updated_at: row.updatedAt,
          }))
        },
      },
      'command-policy': {
        list: () => ({
          ...getCommandPolicySnapshot(db),
          parser_version: 'phase1-simple',
          system_rules: commandSystemRules,
        }),
      },
      'command-policy.observability': {
        list: (payload: any) => commandPolicyObservability(db, Number(payload?.days ?? 7)),
      },
      defaults: {
        list: () => defaultsView(db),
      },
      _dead_defaults: {
        list: () => {
          const row = getAppSettings(db)
          return {
            default_max_iterations: row.defaultMaxIterations,
            default_system_prompt: row.defaultSystemPrompt ?? null,
            approval_ttl_minutes: row.approvalTtlMinutes,
            context_max_tokens: row.contextMaxTokens,
            context_ref_retention_days: row.contextRefRetentionDays,
            run_max_total_tokens: row.runMaxTotalTokens,
            run_max_active_seconds: row.runMaxActiveSeconds,
            run_max_tool_calls: row.runMaxToolCalls,
            run_max_cost_usd: row.runMaxCostUsd,
          }
        },
      },
      embedding: {
        list: () => embeddingView(db),
      },
      status: {
        list: () => appStatusView(db),
      },
      'model-providers': {
        list: () => listProviderModels(db),
      },
    },
  }
}

type Handler = (...args: any[]) => any

function flatten(
  prefix: string,
  value: unknown,
  out: Record<string, Record<string, Handler>>,
): void {
  if (!value || typeof value !== 'object') return
  const handlers: Record<string, Handler> = {}
  const nested: Array<[string, unknown]> = []
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (typeof child === 'function') handlers[key] = child as Handler
    else nested.push([key, child])
  }
  if (Object.keys(handlers).length > 0) {
    out[prefix] = handlers
  }
  for (const [key, child] of nested) {
    flatten(prefix ? `${prefix}.${key}` : key, child, out)
  }
}

/** 把读目录拍平成 RPC service registry（service -> operation -> handler）。 */
export function createReadServiceRegistry(
  db: OpsDatabase,
): Record<string, Record<string, Handler>> {
  const registry: Record<string, Record<string, Handler>> = {}
  flatten('', createReadCatalog(db), registry)
  return registry
}
