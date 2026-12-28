import { loadExtensionPayload } from '@ops-agent/core-db'
import {
  createApprovalService,
  inactiveApprovalRunReason,
  createKnowledgeService,
  createReadServiceRegistry,
  createOpsChangesService,
  createOpsDataSourcesService,
  dataSourceView,
  createOpsHealthService,
  createOpsWikiService,
  createRunService,
  createSessionService,
  createSettingsService,
  createWriteContentService,
  createWriteOpsService,
  createWriteSessionService,
  createWriteSettingsService,
  createSessionExtrasService,
  createSettingsConnectionsWriteService,
  createSettingsModelsService,
  createModelImportService,
  createSettingsMiscService,
  createSettingsOtpService,
  createOpsBackupService,
  createOpsRemediationService,
  createOpsWikiWriteService,
  createOpsFindingsService,
  createNotificationsWriteService,
  createNotificationService,
  deliveryView,
  createScheduledWriteService,
  scheduledTaskView,
  createMiscReadService,
  createAgentProtocolService,
  createOpsEndpointsService,
  createOpsProjectsService,
  checkCoverageView,
  findingView,
  getOpsJob,
  listOpsJobs,
  metricSampleView,
  projectResourceView,
  createCrudPilotServices,
  createAttachmentService,
  createRpcBatchAServices,
  createRpcBatchBServices,
  createRpcBatchCServices,
  createRpcBatchDServices,
  createRpcBatchEServices,
  createRpcBatchFServices,
  createRpcBatchGServices,
  createRpcBatchHServices,
  createRpcBatchIServices,
  createAlertEscalationService,
  createRemoteToolExecutor,
  createModelConnectivityService,
  createMcpConnectivityService,
  createMonitoringConnectivityService,
  createMonitoringSyncService,
  createNotificationSendService,
  createCustomToolTestService,
  refreshWikiForWorkspace,
  alertRuleView,
  checkRuleView,
  defaultsView,
  proxySettingsView,
  saveProxySettings,
  testProxySettingsPayload,
} from '@ops-agent/core-app'
import type { ModelProviderInput, OpsDatabase, ScheduledTaskInput } from '@ops-agent/core-db'
import {
  ACTIVE_STATUSES,
  createDocument,
  createRule,
  deleteSecret,
  getAppSettings,
  getApproval,
  getDocument,
  listDeliveries,
  listScheduledTasks,
  replaceChunks,
  upsertSecret,
} from '@ops-agent/core-db'
import { chunkText } from '@ops-agent/core-knowledge'
import {
  createRpcGateway,
  httpStatusForRpc,
  RpcError,
  type RpcServiceRegistry,
} from '@ops-agent/rpc'
import type { FastifyInstance } from 'fastify'

import { HttpError, messageViews } from './views'
import { checkWrite } from './access-control'
import type { DeviceContext } from './device-auth'
import { taskStateView } from './routes/session-extras'
import { decryptSecret, encryptSecret } from './secret-box'
import { approvalView } from './routes/approvals'
import { documentView } from './routes/knowledge'
import { changeView } from './routes/ops-changes'
import { pageView, versionView } from './routes/ops-wiki'
import { customView, mcpView } from './routes/settings-tooling'
import {
  accessNodeViews,
  nodeView,
  serverDetailView,
  serverView,
} from './routes/settings-connections'
import { linkView, profileView } from './routes/settings-links'
import { runView } from './routes/runs'
import { buildSessionPatch, sessionView } from './routes/sessions'
import { modelProviderView } from './routes/settings'
import { endpointView, jobView } from './routes/agent'

function requireDeviceWrite(
  db: OpsDatabase,
  device: DeviceContext | undefined,
  sessionId: string | null = null,
): void {
  const result = checkWrite(db, device, sessionId)
  if (result.allowed) return
  throw new RpcError(
    result.reason === 'lease' ? 'conflict' : 'permission_denied',
    result.detail ?? '当前设备无权执行操作',
  )
}

/** RPC 载荷（snake_case）→ 模型服务仓储入参（camelCase），与 REST 路由保持同一组字段映射。 */
function modelProviderInput(payload: Record<string, unknown> | undefined): ModelProviderInput {
  const p = payload ?? {}
  const pick = (snake: string, camel: string): unknown =>
    p[snake] !== undefined ? p[snake] : p[camel]
  return {
    id: (p.id as string | null | undefined) ?? null,
    name: (p.name as string | null | undefined) ?? null,
    baseUrl: (pick('base_url', 'baseUrl') as string | null | undefined) ?? null,
    protocol: (p.protocol as string | null | undefined) ?? null,
    model: (p.model as string | null | undefined) ?? null,
    contextWindow: (pick('context_window', 'contextWindow') as number | null | undefined) ?? null,
    maxOutputTokens:
      (pick('max_output_tokens', 'maxOutputTokens') as number | null | undefined) ?? null,
    contextBudgetTokens:
      (pick('context_budget_tokens', 'contextBudgetTokens') as number | null | undefined) ?? null,
    contextSource:
      (pick('context_source', 'contextSource') as string | null | undefined) ?? null,
    inputPricePerMillion:
      (pick('input_price_per_million', 'inputPricePerMillion') as number | null | undefined) ??
      null,
    outputPricePerMillion:
      (pick('output_price_per_million', 'outputPricePerMillion') as number | null | undefined) ??
      null,
    reasoningEffort:
      (pick('reasoning_effort', 'reasoningEffort') as string | null | undefined) ?? null,
    embeddingBaseUrl:
      (pick('embedding_base_url', 'embeddingBaseUrl') as string | null | undefined) ?? null,
    embeddingModel:
      (pick('embedding_model', 'embeddingModel') as string | null | undefined) ?? null,
    supportsToolListChange:
      (pick('supports_tool_list_change', 'supportsToolListChange') as
        | boolean
        | null
        | undefined) ?? null,
    proxyMode: (pick('proxy_mode', 'proxyMode') as string | null | undefined) ?? null,
    isDefault: (pick('is_default', 'isDefault') as boolean | null | undefined) ?? null,
    enabled: (pick('enabled', 'enabled') as boolean | null | undefined) ?? null,
  }
}

function storeProviderSecrets(
  db: OpsDatabase,
  providerId: string,
  payload: Record<string, unknown> | undefined,
): void {
  if (!payload || !providerId) return
  for (const [field, key] of [
    ['apiKey', 'api_key'],
    ['embeddingApiKey', 'embedding_api_key'],
  ] as const) {
    const value = payload[key]
    if (typeof value !== 'string' || !value.trim()) continue
    upsertSecret(db, `secret://model/${providerId}/${field}`, encryptSecret(value.trim()))
  }
}

function storeCustomToolHeaders(
  db: OpsDatabase,
  toolId: string,
  payload: Record<string, unknown> | undefined,
): void {
  if (!payload || !toolId) return
  const ref = `secret://custom_tool/${toolId}/headers`
  if (payload.clear_headers) {
    deleteSecret(db, ref)
    return
  }
  const headers = payload.headers
  if (!headers || typeof headers !== 'object') return
  const cleaned: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    const name = String(key).trim()
    if (!/^[A-Za-z0-9-]+$/.test(name))
      throw new RpcError('invalid_argument', `Header 名称不合法：${name}`)
    cleaned[name] = String(value)
  }
  upsertSecret(db, ref, encryptSecret(JSON.stringify(cleaned)))
}

/** RPC 载荷的 snake_case → Application Service 的 camelCase。 */
function scheduledInput(payload: Record<string, unknown>): Partial<ScheduledTaskInput> {
  const out: Partial<ScheduledTaskInput> = {}
  if (payload.name !== undefined) out.name = String(payload.name)
  if (payload.prompt !== undefined) out.prompt = String(payload.prompt)
  if (payload.cron_expression !== undefined) out.cronExpression = String(payload.cron_expression)
  if (payload.agent_id !== undefined) {
    out.agentId = payload.agent_id ? String(payload.agent_id) : null
  }
  if (payload.workspace_id !== undefined) {
    out.workspaceId = payload.workspace_id ? String(payload.workspace_id) : null
  }
  if (payload.project_alias !== undefined) {
    out.projectAlias = payload.project_alias ? String(payload.project_alias) : null
  }
  if (payload.notification_channel_ids !== undefined) {
    out.notificationChannelIds = Array.isArray(payload.notification_channel_ids)
      ? payload.notification_channel_ids.map(String)
      : []
  }
  if (payload.enabled !== undefined) out.enabled = Boolean(payload.enabled)
  return out
}

export function createRpcServices(
  db: OpsDatabase,
  sharedExecutor?: ReturnType<typeof createRemoteToolExecutor>,
  requestDevice?: DeviceContext,
): RpcServiceRegistry {
  const sessions = createSessionService(db)
  const runs = createRunService(db)
  const approvals = createApprovalService(db)
  const knowledge = createKnowledgeService(db)
  const settings = createSettingsService(db)
  const writeSessions = createWriteSessionService(db)
  const writeSettings = createWriteSettingsService(db)
  const writeContent = createWriteContentService(db)
  const writeOps = createWriteOpsService(db)
  const sessionExtras = createSessionExtrasService(db)
  const attachmentService = createAttachmentService(db)
  const cipher = { encrypt: encryptSecret, decrypt: decryptSecret }
  const settingsConnections = createSettingsConnectionsWriteService(db, cipher)
  const settingsModels = createSettingsModelsService(db)
  const modelImport = createModelImportService(db, {
    isDesktop: process.env.OPS_AGENT_DESKTOP === '1',
    storeApiKey: (providerId, apiKey) => {
      upsertSecret(db, `secret://model/${providerId}/apiKey`, encryptSecret(apiKey))
    },
  })
  const settingsMisc = createSettingsMiscService(db)
  const settingsOtp = createSettingsOtpService(db, cipher)
  const opsBackup = createOpsBackupService(db)
  const opsRemediation = createOpsRemediationService(db)
  const opsWikiWrite = createOpsWikiWriteService(db)
  const opsFindings = createOpsFindingsService(db)
  const scheduledWrite = createScheduledWriteService(db)
  const notifications = createNotificationService(db, { decrypt: decryptSecret })
  const notificationsAdmin = createNotificationsWriteService(db, {
    encrypt: encryptSecret,
    decrypt: decryptSecret,
  })
  const miscRead = createMiscReadService(db)
  const agentProtocol = createAgentProtocolService(db)
  const opsEndpoints = createOpsEndpointsService(db)
  const opsProjects = createOpsProjectsService(db)
  const crudPilot = createCrudPilotServices(db)
  const opsWiki = createOpsWikiService(db)
  const opsHealth = createOpsHealthService(db)
  const opsChanges = createOpsChangesService(db)
  const opsDataSources = createOpsDataSourcesService(db)
  const services: RpcServiceRegistry = {
    sessions: {
      list: (payload: any) =>
        sessions
          .list({
            workspaceId: payload?.workspace_id ?? null,
            ...(payload?.limit !== undefined ? { limit: Number(payload.limit) } : {}),
            ...(payload?.offset !== undefined ? { offset: Number(payload.offset) } : {}),
          })
          .map(sessionView),
    },
    'sessions.messages': {
      list: (payload: any) => {
        const sessionId = String(payload?.session_id ?? '')
        if (!sessionId) throw new RpcError('invalid_argument', 'session_id 不能为空')
        // 与 REST 同形：前端按 attachments 数组渲染，缺字段会直接崩掉会话视图。
        return messageViews(db, sessions.messages(sessionId), sessionId)
      },
    },
    runs: {
      get: (payload: any) => {
        const run = runs.get(String(payload?.run_id ?? ''))
        if (!run) throw new RpcError('not_found', '运行不存在')
        return runView(run)
      },
      cancel: (payload: any) => {
        const run = runs.cancel(String(payload?.run_id ?? ''))
        if (!run) throw new RpcError('not_found', '运行不存在')
        return runView(run)
      },
    },
    'runs.active': {
      list: () => runs.active().map(runView),
    },
    'runs.events': {
      history: (payload: any) => {
        const runId = String(payload?.run_id ?? '')
        if (!runId) throw new RpcError('invalid_argument', 'run_id 不能为空')
        if (!runs.get(runId)) throw new RpcError('not_found', '运行不存在')
        return runs.history(runId, Number(payload?.limit ?? 2000))
      },
    },
    'runs.approvals': {
      list: (payload: any) =>
        approvals
          .listForRun(String(payload?.run_id ?? ''))
          .map((row) =>
            approvalView(row, loadExtensionPayload(db, 'approvals', row.id, 'ops.approval_policy')),
          ),
    },
    'knowledge.documents': {
      list: (payload: any) =>
        knowledge
          .list({
            workspaceId: payload?.workspace_id ?? null,
            includeArchived: Boolean(payload?.include_archived),
          })
          .map(documentView),
    },
    'knowledge.search': {
      create: async (payload: any) => {
        const query = String(payload?.query ?? '')
        try {
          const hits = await knowledge.search({
            query,
            topK: Number(payload?.top_k ?? 5),
            workspaceId: payload?.workspace_id ?? null,
          })
          return hits.map((hit) => ({
            document_id: hit.documentId,
            title: hit.title,
            chunk_index: hit.chunkIndex,
            text: hit.text,
            score: Math.round(hit.score * 1e6) / 1e6,
          }))
        } catch (error) {
          throw new RpcError(
            'invalid_argument',
            error instanceof Error ? error.message : String(error),
          )
        }
      },
    },
    'settings.servers': {
      list: () => settings.servers().map((row: any) => serverDetailView(db, row)),
    },
    'settings.access-nodes': { list: () => accessNodeViews(db, settings.accessNodes()) },
    'settings.connections': { list: () => settings.connections().map(linkView) },
    'settings.interaction-profiles': {
      list: () => settings.interactionProfiles().map(profileView),
    },
    'settings.model-providers': {
      list: () => settings.modelProviders().map((row) => modelProviderView(db, row)),
    },
    'ops.wiki.pages': {
      get: (payload: any) => {
        const page = opsWiki.pages.get(String(payload?.page_id ?? ''))
        const notes = opsWiki.notes.list(page.id)
        return {
          ...pageView(page),
          note_md: notes.length > 0 ? (notes[notes.length - 1]?.contentMd ?? '') : '',
          versions: opsWiki.versions.list(page.id).map(versionView),
        }
      },
    },
    'ops.wiki.pages.versions': {
      get: (payload: any) => {
        const pageId = String(payload?.page_id ?? '')
        const version = Number(payload?.version ?? 0)
        const row = opsWiki.versions.list(pageId).find((item) => item.version === version)
        if (!row) throw new RpcError('not_found', 'Wiki 版本不存在')
        return versionView(row)
      },
    },
    'ops.wiki.search': {
      list: (payload: any) => {
        const query = String(payload?.q ?? payload?.query ?? '').trim()
        if (!query) throw new RpcError('invalid_argument', 'q 不能为空')
        const workspaceId = payload?.workspace_id ? String(payload.workspace_id) : null
        return opsWiki.search(query, workspaceId).map((row) => pageView(row, false))
      },
    },
    'ops.check-rules': {
      list: (payload: any) => opsHealth.checks.rules(payload ?? {}).map(checkRuleView),
    },
    'ops.finding-exceptions': {
      list: (payload: any) => {
        const workspaceId = String(payload?.workspace_id ?? '').trim()
        if (!workspaceId) throw new RpcError('invalid_argument', 'workspace_id 不能为空')
        return opsHealth.checks
          .exceptions()
          .filter((row: any) => row.workspaceId === workspaceId)
          .filter((row: any) =>
            payload?.server_id ? row.serverId === String(payload.server_id) : true,
          )
      },
    },
    'ops.alert-rules': {
      list: () => opsHealth.monitoring.alertRules().map(alertRuleView),
    },
    'ops.monitor-sources': {
      list: (payload: any) => opsHealth.monitoring.sources(payload?.workspace_id ?? null),
    },
    'ops.alerts': {
      get: (payload: any) => {
        const alertId = String(payload?.alert_id ?? '')
        const row = opsHealth.monitoring.alerts().find((item) => item.id === alertId)
        if (!row) throw new RpcError('not_found', '告警不存在')
        return row
      },
    },
    'ops.changes': {
      list: (payload: any) =>
        opsChanges
          .list({
            ...(payload?.workspace_id ? { workspaceId: String(payload.workspace_id) } : {}),
            ...(payload?.status ? { status: String(payload.status) } : {}),
          })
          .map((row) => changeView(db, row)),
      get: (payload: any) => {
        const row = opsChanges.get(String(payload?.change_id ?? ''))
        if (!row) throw new RpcError('not_found', '变更不存在')
        return changeView(db, row)
      },
    },
    'ops.data-sources': {
      list: (payload: any) => opsDataSources.list(payload?.workspace_id ?? undefined),
      get: (payload: any) => {
        const row = opsDataSources.get(String(payload?.source_id ?? ''))
        if (!row) throw new RpcError('not_found', '数据源不存在')
        return row
      },
    },
    'ops.data-sources.executions': {
      list: (payload: any) =>
        opsDataSources.executions(String(payload?.source_id ?? ''), {
          ...(payload?.limit !== undefined ? { limit: Number(payload.limit) } : {}),
        }),
    },
    'approvals.decision': {
      create: (payload: any) => {
        const approvalId = String(payload?.approval_id ?? '')
        if (!approvalId) throw new RpcError('invalid_argument', 'approval_id 不能为空')
        requireDeviceWrite(db, requestDevice, getApproval(db, approvalId)?.sessionId ?? null)
        const inactiveReason = inactiveApprovalRunReason(db, approvalId)
        if (inactiveReason) throw new RpcError('conflict', inactiveReason)
        const result = approvals.decide(approvalId, {
          decision: String(payload?.decision ?? ''),
          decidedBy: String(payload?.decided_by ?? 'user'),
          ...(payload?.lease_minutes !== undefined
            ? { leaseMinutes: Number(payload.lease_minutes) }
            : {}),
          ...(payload?.lease_scope !== undefined ? { leaseScope: payload.lease_scope } : {}),
        })
        if (result.outcome === 'not_found') throw new RpcError('not_found', '审批不存在')
        if (result.outcome === 'expired') throw new RpcError('conflict', '审批已过期')
        if (result.outcome === 'conflict') throw new RpcError('conflict', '审批状态冲突')
        if (result.outcome === 'lease_not_supported') {
          throw new RpcError('invalid_argument', '该审批不支持租约')
        }
        return result.approval
          ? approvalView(
              result.approval,
              loadExtensionPayload(db, 'approvals', result.approval.id, 'ops.approval_policy'),
            )
          : null
      },
    },
  }
  services['sessions']!.create = (payload: any) => {
    const p = payload ?? {}
    const row = writeSessions.create({
      title: p.title ?? null,
      modelProviderId: p.model_provider_id ?? null,
      modelEntryId: p.model_entry_id ?? null,
      workspaceId: p.workspace_id ?? null,
      projectAlias: p.project_alias ?? null,
      projectAliases: p.project_aliases ?? [],
      permissionMode: p.permission_mode ?? getAppSettings(db).defaultPermissionMode ?? null,
      planApproval: p.plan_approval ?? null,
      goalMode: p.goal_mode ?? null,
      goalMaxRounds: p.goal_max_rounds ?? null,
      shareMemory: p.share_memory ?? null,
    })
    return sessionView(row)
  }
  services['sessions']!.update = (payload: any) => {
    const raw = (payload?.patch ?? payload ?? {}) as Record<string, unknown>
    const row = writeSessions.update(
      String(payload?.session_id ?? ''),
      buildSessionPatch(sessions, raw),
    )
    if (!row) throw new RpcError('not_found', '会话不存在')
    return sessionView(row)
  }
  services['sessions']!.delete = (payload: any) => {
    const id = String(payload?.session_id ?? '')
    if (!writeSessions.remove(id)) throw new RpcError('not_found', '会话不存在')
    return { id, deleted: true }
  }
  services['sessions']!.read = (payload: any) => {
    const row = writeSessions.markRead(String(payload?.session_id ?? ''))
    if (!row) throw new RpcError('not_found', '会话不存在')
    return sessionView(row)
  }
  services['sessions']!.stop = (payload: any) => {
    const sessionId = String(payload?.session_id ?? '')
    if (!sessions.get(sessionId)) throw new RpcError('not_found', '会话不存在')
    return writeSessions.stop(sessionId)
  }

  services['settings.custom-tools'] = {
    ...(services['settings.custom-tools'] ?? {}),
    create: (payload: any) => {
      const row = writeSettings.customTools.create(payload ?? {})
      storeCustomToolHeaders(db, row.id, payload)
      return customView(row)
    },
    update: (payload: any) => {
      const id = String(payload?.tool_id ?? '')
      const row = writeSettings.customTools.update(id, payload ?? {})
      if (!row) throw new RpcError('not_found', '自定义工具不存在')
      storeCustomToolHeaders(db, id, payload)
      return customView(row)
    },
    delete: (payload: any) => {
      const id = String(payload?.tool_id ?? '')
      if (!writeSettings.customTools.remove(id)) throw new RpcError('not_found', '自定义工具不存在')
      deleteSecret(db, `secret://custom_tool/${id}/headers`)
      return { id, deleted: true }
    },
  }
  services['settings.mcp-servers'] = {
    ...(services['settings.mcp-servers'] ?? {}),
    create: (payload: any) => mcpView(writeSettings.mcpServers.create(payload ?? {})),
    update: (payload: any) => {
      const row = writeSettings.mcpServers.update(String(payload?.server_id ?? ''), payload ?? {})
      if (!row) throw new RpcError('not_found', 'MCP 服务不存在')
      return mcpView(row)
    },
    delete: (payload: any) => {
      const id = String(payload?.server_id ?? '')
      if (!writeSettings.mcpServers.remove(id)) throw new RpcError('not_found', 'MCP 服务不存在')
      return { id, deleted: true }
    },
  }
  services['settings.connections'] = {
    ...(services['settings.connections'] ?? {}),
    create: (payload: any) => {
      const name = String(payload?.name ?? '').trim()
      const targetId = String(payload?.target_id ?? '').trim()
      if (!name) throw new RpcError('invalid_argument', 'name 不能为空')
      if (!targetId) throw new RpcError('invalid_argument', 'target_id 不能为空')
      try {
        return linkView(
          writeSettings.connections.create({
            name,
            targetId,
            ...(payload?.description !== undefined
              ? { description: payload.description as string | null }
              : {}),
            ...(payload?.group_name !== undefined
              ? { groupName: payload.group_name as string | null }
              : {}),
            ...(payload?.node_ids !== undefined ? { nodeIds: payload.node_ids as string[] } : {}),
            ...(payload?.resource_strategy !== undefined
              ? { resourceStrategy: payload.resource_strategy as string | null }
              : {}),
            ...(payload?.resource_value !== undefined
              ? { resourceValue: payload.resource_value as string | null }
              : {}),
            ...(payload?.resource_pattern !== undefined
              ? { resourcePattern: payload.resource_pattern as string | null }
              : {}),
            ...(payload?.expected_address !== undefined
              ? { expectedAddress: payload.expected_address as string | null }
              : {}),
            ...(payload?.is_default !== undefined
              ? { isDefault: Boolean(payload.is_default) }
              : {}),
            ...(payload?.enabled !== undefined ? { enabled: Boolean(payload.enabled) } : {}),
          }),
        )
      } catch (error) {
        if (error instanceof RpcError) throw error
        throw new RpcError(
          'invalid_argument',
          error instanceof Error ? error.message : String(error),
        )
      }
    },
    update: (payload: any) => {
      const row = writeSettings.connections.update(String(payload?.link_id ?? ''), {
        ...(payload?.name !== undefined ? { name: String(payload.name) } : {}),
        ...(payload?.description !== undefined
          ? { description: payload.description as string | null }
          : {}),
        ...(payload?.group_name !== undefined
          ? { groupName: payload.group_name as string | null }
          : {}),
        ...(payload?.node_ids !== undefined ? { nodeIds: payload.node_ids as string[] } : {}),
        ...(payload?.expected_address !== undefined
          ? { expectedAddress: payload.expected_address as string | null }
          : {}),
        ...(payload?.enabled !== undefined ? { enabled: Boolean(payload.enabled) } : {}),
      })
      if (!row) throw new RpcError('not_found', '连接链路不存在')
      return linkView(row)
    },
    delete: (payload: any) => {
      const id = String(payload?.link_id ?? '')
      if (!writeSettings.connections.remove(id)) throw new RpcError('not_found', '连接链路不存在')
      return { id, deleted: true }
    },
  }
  services['settings.interaction-profiles'] = {
    ...(services['settings.interaction-profiles'] ?? {}),
    create: (payload: any) => {
      const name = String(payload?.name ?? '').trim()
      if (!name) throw new RpcError('invalid_argument', 'name 不能为空')
      return profileView(
        writeSettings.profiles.create({
          name,
          ...(payload?.description !== undefined
            ? { description: payload.description as string | null }
            : {}),
          ...(payload?.steps !== undefined ? { steps: String(payload.steps) } : {}),
          ...(payload?.timeout_seconds !== undefined
            ? { timeoutSeconds: Number(payload.timeout_seconds) }
            : {}),
          ...(payload?.enabled !== undefined ? { enabled: Boolean(payload.enabled) } : {}),
        }),
      )
    },
    update: (payload: any) => {
      const row = writeSettings.profiles.update(String(payload?.profile_id ?? ''), {
        ...(payload?.name !== undefined ? { name: String(payload.name) } : {}),
        ...(payload?.description !== undefined
          ? { description: payload.description as string | null }
          : {}),
        ...(payload?.steps !== undefined ? { steps: String(payload.steps) } : {}),
        ...(payload?.timeout_seconds !== undefined
          ? { timeoutSeconds: Number(payload.timeout_seconds) }
          : {}),
        ...(payload?.enabled !== undefined ? { enabled: Boolean(payload.enabled) } : {}),
      })
      if (!row) throw new RpcError('not_found', '交互流程不存在')
      return profileView(row)
    },
    delete: (payload: any) => {
      const id = String(payload?.profile_id ?? '')
      if (!writeSettings.profiles.remove(id)) throw new RpcError('not_found', '交互流程不存在')
      return { id, deleted: true }
    },
  }
  services['settings.command-policy.rules'] = {
    create: (payload: any) => {
      const name = String(payload?.name ?? '').trim()
      const reason = String(payload?.reason ?? '').trim()
      const effect = String(payload?.effect ?? '')
      if (!name) throw new RpcError('invalid_argument', 'name 不能为空')
      if (!reason) throw new RpcError('invalid_argument', 'reason 不能为空')
      if (!['allow', 'ask', 'deny'].includes(effect)) {
        throw new RpcError('invalid_argument', 'effect 非法')
      }
      return writeSettings.policy.createRule({
        name,
        reason,
        effect: effect as 'allow' | 'ask' | 'deny',
        ...(payload?.description !== undefined
          ? { description: payload.description as string | null }
          : {}),
        ...(payload?.enabled !== undefined ? { enabled: Boolean(payload.enabled) } : {}),
        ...(payload?.tools !== undefined ? { tools: payload.tools as string[] } : {}),
        ...(payload?.host_scope !== undefined
          ? { hostScope: payload.host_scope as Record<string, unknown> }
          : {}),
        ...(payload?.matcher !== undefined
          ? { matcher: payload.matcher as Record<string, unknown> }
          : {}),
      })
    },
    update: (payload: any) => {
      const row = writeSettings.policy.updateRule(String(payload?.rule_id ?? ''), {
        ...(payload?.name !== undefined ? { name: String(payload.name) } : {}),
        ...(payload?.description !== undefined
          ? { description: payload.description as string | null }
          : {}),
        ...(payload?.enabled !== undefined ? { enabled: Boolean(payload.enabled) } : {}),
        ...(payload?.effect !== undefined
          ? { effect: String(payload.effect) as 'allow' | 'ask' | 'deny' }
          : {}),
        ...(payload?.tools !== undefined ? { tools: payload.tools as string[] } : {}),
        ...(payload?.host_scope !== undefined
          ? { hostScope: payload.host_scope as Record<string, unknown> }
          : {}),
        ...(payload?.matcher !== undefined
          ? { matcher: payload.matcher as Record<string, unknown> }
          : {}),
        ...(payload?.reason !== undefined ? { reason: String(payload.reason) } : {}),
      })
      if (!row) throw new RpcError('not_found', '策略规则不存在')
      return row
    },
    delete: (payload: any) => {
      const id = String(payload?.rule_id ?? '')
      if (!writeSettings.policy.removeRule(id)) throw new RpcError('not_found', '策略规则不存在')
      return { id, deleted: true }
    },
    toggle: (payload: any) => {
      const row = writeSettings.policy.toggleRule(
        String(payload?.rule_id ?? ''),
        payload?.enabled === undefined ? undefined : Boolean(payload.enabled),
      )
      if (!row) throw new RpcError('not_found', '策略规则不存在')
      return row
    },
  }
  services['settings.command-policy.enforcement'] = {
    update: (payload: any) => writeSettings.policy.setEnforcement(payload ?? {}),
  }

  services.workspaces = {
    ...(services.workspaces ?? {}),
    create: (payload: any) => writeContent.workspaces.create(payload ?? {}),
    update: (payload: any) =>
      writeContent.workspaces.update(String(payload?.workspace_id ?? ''), payload ?? {}),
    delete: (payload: any) => writeContent.workspaces.remove(String(payload?.workspace_id ?? '')),
    restore: (payload: any) => writeContent.workspaces.restore(String(payload?.workspace_id ?? '')),
  }
  services['workspaces.memories'] = {
    ...(services['workspaces.memories'] ?? {}),
    create: (payload: any) =>
      writeContent.memories.create(String(payload?.workspace_id ?? ''), payload ?? {}),
    confirm: (payload: any) =>
      writeContent.memories.confirm(
        String(payload?.workspace_id ?? ''),
        String(payload?.memory_id ?? ''),
      ),
    forget: (payload: any) =>
      writeContent.memories.forget(
        String(payload?.workspace_id ?? ''),
        String(payload?.memory_id ?? ''),
        typeof payload?.reason === 'string' ? payload.reason : null,
      ),
  }
  services.agents = {
    ...(services.agents ?? {}),
    create: (payload: any) => writeContent.agents.create(payload ?? {}),
    update: (payload: any) =>
      writeContent.agents.update(String(payload?.agent_id ?? ''), payload ?? {}),
    delete: (payload: any) => writeContent.agents.remove(String(payload?.agent_id ?? '')),
    publish: (payload: any) => writeContent.agents.publish(String(payload?.agent_id ?? '')),
  }
  services.library = {
    ...(services.library ?? {}),
    create: (payload: any) => writeContent.library.create(payload ?? {}),
    update: (payload: any) =>
      writeContent.library.update(String(payload?.item_id ?? ''), payload ?? {}),
    delete: (payload: any) => writeContent.library.remove(String(payload?.item_id ?? '')),
    publish: (payload: any) =>
      writeContent.library.publish(String(payload?.item_id ?? ''), payload?.content ?? undefined),
  }

  services['ops.changes'] = {
    ...(services['ops.changes'] ?? {}),
    create: (payload: any) => {
      const workspaceId = String(payload?.workspace_id ?? '').trim()
      const title = String(payload?.title ?? '').trim()
      if (!workspaceId) throw new RpcError('invalid_argument', 'workspace_id 不能为空')
      if (!title) throw new RpcError('invalid_argument', 'title 不能为空')
      const steps = Array.isArray(payload?.steps)
        ? payload.steps.map((step: any) => ({
            kind: step?.kind,
            toolName: step?.tool_name ?? step?.toolName,
            arguments: step?.arguments,
            summary: step?.summary,
            host: step?.host,
            verifyToolName: step?.verify_tool_name ?? step?.verifyToolName,
            verifyArguments: step?.verify_arguments ?? step?.verifyArguments,
            rollbackToolName: step?.rollback_tool_name ?? step?.rollbackToolName,
            rollbackArguments: step?.rollback_arguments ?? step?.rollbackArguments,
          }))
        : undefined
      return changeView(
        db,
        writeOps.changes.create({
          workspaceId,
          title,
          ...(payload?.summary !== undefined ? { summary: payload.summary as string | null } : {}),
          ...(payload?.source !== undefined ? { source: payload.source as string | null } : {}),
          ...(payload?.risk_level !== undefined ? { riskLevel: String(payload.risk_level) } : {}),
          ...(payload?.impact !== undefined ? { impact: payload.impact as string | null } : {}),
          ...(payload?.created_by !== undefined
            ? { createdBy: payload.created_by as string | null }
            : {}),
          ...(steps !== undefined ? { steps } : {}),
        }),
      )
    },
    update: (payload: any) => {
      const row = writeOps.changes.update(String(payload?.change_id ?? ''), {
        ...(payload?.title !== undefined ? { title: String(payload.title) } : {}),
        ...(payload?.summary !== undefined ? { summary: payload.summary as string | null } : {}),
        ...(payload?.risk_level !== undefined ? { riskLevel: String(payload.risk_level) } : {}),
        ...(payload?.impact !== undefined ? { impact: payload.impact as string | null } : {}),
      })
      if (!row) throw new RpcError('not_found', '变更不存在')
      return changeView(db, row)
    },
    delete: (payload: any) => {
      const id = String(payload?.change_id ?? '')
      if (!writeOps.changes.remove(id)) throw new RpcError('not_found', '变更不存在')
      return { id, deleted: true }
    },
    submit: (payload: any) => {
      const row = writeOps.changes.submit(String(payload?.change_id ?? ''))
      if (!row) throw new RpcError('not_found', '变更不存在')
      return changeView(db, row)
    },
    cancel: (payload: any) => {
      const row = writeOps.changes.cancel(String(payload?.change_id ?? ''))
      if (!row) throw new RpcError('not_found', '变更不存在')
      return changeView(db, row)
    },
    execute: (payload: any) => {
      const row = writeOps.changes.execute(String(payload?.change_id ?? ''))
      if (!row) throw new RpcError('not_found', '变更不存在')
      return changeView(db, row)
    },
    rollback: (payload: any) => {
      const row = writeOps.changes.rollback(String(payload?.change_id ?? ''))
      if (!row) throw new RpcError('not_found', '变更不存在')
      return changeView(db, row)
    },
  }
  services['ops.data-sources'] = {
    ...(services['ops.data-sources'] ?? {}),
    list: (payload: any) =>
      opsDataSources.list(payload?.workspace_id ?? undefined).map(dataSourceView),
    get: (payload: any) => {
      const row = opsDataSources.get(String(payload?.source_id ?? ''))
      if (!row) throw new RpcError('not_found', '数据源不存在')
      return dataSourceView(row)
    },
    create: (payload: any) => {
      const name = String(payload?.name ?? '').trim()
      const workspaceId = String(payload?.workspace_id ?? payload?.workspaceId ?? '').trim()
      if (!name) throw new RpcError('invalid_argument', 'name 不能为空')
      if (!workspaceId) throw new RpcError('invalid_argument', 'workspace_id 不能为空')
      return dataSourceView(
        writeOps.dataSources.create({
          name,
          workspaceId,
          ...(payload?.kind !== undefined ? { kind: payload.kind as string | null } : {}),
          ...(payload?.endpoint !== undefined
            ? { endpoint: payload.endpoint as string | null }
            : {}),
          ...(payload?.port !== undefined ? { port: payload.port as number | null } : {}),
          ...(payload?.database !== undefined
            ? { database: payload.database as string | null }
            : {}),
          ...(payload?.username !== undefined
            ? { username: payload.username as string | null }
            : {}),
          ...(payload?.password_ciphertext !== undefined
            ? { passwordCiphertext: payload.password_ciphertext as string | null }
            : {}),
          ...(payload?.options !== undefined
            ? { options: payload.options as Record<string, unknown> }
            : {}),
          ...(payload?.server_id !== undefined
            ? { serverId: payload.server_id as string | null }
            : {}),
          ...(payload?.enabled !== undefined ? { enabled: Boolean(payload.enabled) } : {}),
          ...(payload?.read_only !== undefined ? { readOnly: Boolean(payload.read_only) } : {}),
        }),
      )
    },
    update: (payload: any) => {
      const row = writeOps.dataSources.update(String(payload?.source_id ?? ''), {
        ...(payload?.name !== undefined ? { name: String(payload.name) } : {}),
        ...(payload?.kind !== undefined ? { kind: payload.kind as string | null } : {}),
        ...(payload?.endpoint !== undefined ? { endpoint: payload.endpoint as string | null } : {}),
        ...(payload?.port !== undefined ? { port: payload.port as number | null } : {}),
        ...(payload?.database !== undefined ? { database: payload.database as string | null } : {}),
        ...(payload?.username !== undefined ? { username: payload.username as string | null } : {}),
        ...(payload?.password_ciphertext !== undefined
          ? { passwordCiphertext: payload.password_ciphertext as string | null }
          : {}),
        ...(payload?.options !== undefined
          ? { options: payload.options as Record<string, unknown> }
          : {}),
        ...(payload?.server_id !== undefined
          ? { serverId: payload.server_id as string | null }
          : {}),
        ...(payload?.enabled !== undefined ? { enabled: Boolean(payload.enabled) } : {}),
        ...(payload?.read_only !== undefined ? { readOnly: Boolean(payload.read_only) } : {}),
      })
      if (!row) throw new RpcError('not_found', '数据源不存在')
      return dataSourceView(row)
    },
    delete: (payload: any) => {
      const id = String(payload?.source_id ?? '')
      if (!writeOps.dataSources.remove(id)) throw new RpcError('not_found', '数据源不存在')
      return { id, deleted: true }
    },
  }
  services['ops.check-rules'] = {
    ...(services['ops.check-rules'] ?? {}),
    create: (payload: any) => checkRuleView(writeOps.checks.createRule(payload ?? {})),
    update: (payload: any) => {
      const row = writeOps.checks.updateRule(String(payload?.rule_id ?? ''), payload ?? {})
      if (!row) throw new RpcError('not_found', '规则不存在')
      return checkRuleView(row)
    },
    delete: (payload: any) => {
      const id = String(payload?.rule_id ?? '')
      if (!writeOps.checks.removeRule(id)) throw new RpcError('not_found', '规则不存在')
      return { id, deleted: true }
    },
  }
  services['ops.monitor-sources'] = {
    ...(services['ops.monitor-sources'] ?? {}),
    create: (payload: any) => writeOps.monitoring.createSource(payload ?? {}),
    update: (payload: any) => {
      const row = writeOps.monitoring.updateSource(String(payload?.source_id ?? ''), payload ?? {})
      if (!row) throw new RpcError('not_found', '监控源不存在')
      return row
    },
    delete: (payload: any) => {
      const id = String(payload?.source_id ?? '')
      if (!writeOps.monitoring.removeSource(id)) throw new RpcError('not_found', '监控源不存在')
      return { id, deleted: true }
    },
  }
  services['ops.alert-rules'] = {
    ...(services['ops.alert-rules'] ?? {}),
    create: (payload: any) => alertRuleView(writeOps.monitoring.createAlertRule(payload ?? {})),
    update: (payload: any) => {
      const row = writeOps.monitoring.updateAlertRule(String(payload?.rule_id ?? ''), payload ?? {})
      if (!row) throw new RpcError('not_found', '规则不存在')
      return alertRuleView(row)
    },
    delete: (payload: any) => {
      const id = String(payload?.rule_id ?? '')
      if (!writeOps.monitoring.removeAlertRule(id)) throw new RpcError('not_found', '规则不存在')
      return { id, deleted: true }
    },
  }
  services['ops.alerts'] = {
    ...(services['ops.alerts'] ?? {}),
    ack: (payload: any) => {
      const row = writeOps.alerts.acknowledge(String(payload?.alert_id ?? ''))
      if (!row) throw new RpcError('not_found', '告警不存在')
      return row
    },
  }

  services['sessions.leases'] = {
    ...(services['sessions.leases'] ?? {}),
    list: (payload: any) => sessionExtras.leases.list(String(payload?.session_id ?? '')),
    delete: (payload: any) => {
      const sessionId = String(payload?.session_id ?? '')
      const lease = sessionExtras.leases.revoke(sessionId, String(payload?.lease_id ?? ''))
      if (!lease) throw new RpcError('not_found', '授权租约不存在')
      return { id: lease.id, revoked: true }
    },
  }
  services['sessions.snapshot'] = {
    list: (payload: any) => {
      const sessionId = String(payload?.session_id ?? '')
      if (!sessionId) throw new RpcError('invalid_argument', 'session_id 不能为空')
      const snapshot = sessionExtras.snapshot(sessionId)
      // 与 REST /api/sessions/:id/snapshot 同形：消息缺 attachments 会让会话视图崩溃。
      return {
        messages: messageViews(db, sessions.messages(sessionId), sessionId),
        runs: snapshot.runs.map(runView),
        run_events: snapshot.run_events,
      }
    },
  }
  services['sessions.context'] = {
    list: (payload: any) => {
      const sessionId = String(payload?.session_id ?? '')
      return {
        session_id: sessionId,
        ...sessionExtras.inspect(sessionId, getAppSettings(db).contextMaxTokens),
        active_run: runs
          .listForSession(sessionId)
          .some((run: { status: string }) =>
            (ACTIVE_STATUSES as readonly string[]).includes(run.status),
          ),
      }
    },
    compact: (payload: any) => {
      const sessionId = String(payload?.session_id ?? '')
      const event = sessionExtras.compact(sessionId)
      return {
        session_id: sessionId,
        compacted: true,
        covers_event_id: (event.payload as any)?.covers_event_id ?? 0,
        message: event.content,
      }
    },
  }
  services['sessions.task-state'] = {
    list: (payload: any) =>
      taskStateView(sessionExtras.taskState.get(String(payload?.session_id ?? ''))),
    rebuild: (payload: any) => {
      const row = sessionExtras.taskState.rebuild(String(payload?.session_id ?? ''))
      return row ? taskStateView(row) : null
    },
  }
  services['sessions.messages.feedback'] = {
    update: (payload: any) =>
      sessionExtras.feedback.upsert(
        String(payload?.session_id ?? ''),
        Number(payload?.message_id ?? 0),
        payload ?? {},
      ),
    delete: (payload: any) => ({
      message_id: Number(payload?.message_id ?? 0),
      deleted: sessionExtras.feedback.remove(
        String(payload?.session_id ?? ''),
        Number(payload?.message_id ?? 0),
      ),
    }),
  }
  services['sessions.runs'] = {
    ...(services['sessions.runs'] ?? {}),
    list: (payload: any) => runs.listForSession(String(payload?.session_id ?? '')).map(runView),
    create: (payload: any) => {
      const row = runs.create(String(payload?.session_id ?? ''), {
        question: String(payload?.question ?? ''),
        ...(payload?.attachment_ids !== undefined ? { attachmentIds: payload.attachment_ids } : {}),
      })
      return runView(row)
    },
  }
  services['sessions.attachments'] = {
    list: (payload: any) => attachmentService.list(String(payload?.session_id ?? '')),
    create: async (payload: any) =>
      attachmentService.create(String(payload?.session_id ?? ''), {
        filename: String(payload?.filename ?? ''),
        contentType: payload?.content_type ?? null,
        dataBase64: String(payload?.data_base64 ?? ''),
      }),
  }
  services['attachments.download'] = {
    list: async (payload: any) =>
      attachmentService.readBinary(String(payload?.attachment_id ?? '')),
  }
  services.attachments = {
    delete: async (payload: any) => {
      const id = String(payload?.attachment_id ?? '')
      const removed = await attachmentService.remove(id)
      if (!removed) throw new RpcError('not_found', '附件不存在')
      return { id, deleted: true }
    },
  }

  services['settings.servers'] = {
    ...(services['settings.servers'] ?? {}),
    create: (payload: any) => settingsConnections.servers.create(payload ?? {}),
    update: (payload: any) =>
      settingsConnections.servers.update(String(payload?.target_id ?? ''), payload ?? {}),
    delete: (payload: any) => settingsConnections.servers.remove(String(payload?.target_id ?? '')),
  }
  services['settings.access-nodes'] = {
    ...(services['settings.access-nodes'] ?? {}),
    create: (payload: any) => settingsConnections.accessNodes.create(payload ?? {}),
    update: (payload: any) =>
      settingsConnections.accessNodes.update(String(payload?.node_id ?? ''), payload ?? {}),
    delete: (payload: any) =>
      settingsConnections.accessNodes.remove(String(payload?.node_id ?? '')),
  }
  services['settings.connection-groups.rename'] = {
    create: (payload: any) =>
      settingsConnections.groups.rename(String(payload?.from ?? ''), String(payload?.to ?? '')),
  }
  services['settings.connection-groups.delete'] = {
    create: (payload: any) => settingsConnections.groups.remove(String(payload?.name ?? '')),
  }
  services['settings.model-providers'] = {
    ...(services['settings.model-providers'] ?? {}),
    create: (payload: any) => {
      const row = settingsModels.providers.create(modelProviderInput(payload))
      storeProviderSecrets(db, row.id, payload)
      return modelProviderView(db, row)
    },
    update: (payload: any) => {
      const id = String(payload?.provider_id ?? payload?.providerId ?? '')
      const row = settingsModels.providers.update(id, modelProviderInput(payload))
      if (row) storeProviderSecrets(db, id, payload)
      return row ? modelProviderView(db, row) : null
    },
    delete: (payload: any) => {
      const id = String(payload?.provider_id ?? '')
      if (!settingsModels.providers.remove(id)) throw new RpcError('not_found', '模型服务不存在')
      deleteSecret(db, `secret://model/${id}/apiKey`)
      deleteSecret(db, `secret://model/${id}/embeddingApiKey`)
      return { id, deleted: true }
    },
  }
  services['settings.model-imports'] = {
    list: () => modelImport.scan(),
    import: (payload: any) => modelImport.apply(payload ?? {}),
  }
  services['settings.model-providers.set-default'] = {
    create: (payload: any) => {
      const row = settingsModels.providers.setDefault(String(payload?.provider_id ?? ''))
      if (!row) throw new RpcError('not_found', '模型服务不存在')
      return modelProviderView(db, row)
    },
  }
  services['settings.model-providers.models'] = {
    create: (payload: any) => {
      const providerId = String(payload?.provider_id ?? payload?.providerId ?? '')
      if (!providerId) throw new RpcError('invalid_argument', 'provider_id 不能为空')
      const input = (item: any) => ({
        id: item?.id ?? null,
        providerId,
        modelId: String(item?.model_id ?? item?.modelId ?? ''),
        displayName: item?.display_name ?? item?.displayName ?? null,
        protocol: item?.protocol ?? null,
        contextWindow: item?.context_window ?? item?.contextWindow ?? null,
        maxOutputTokens: item?.max_output_tokens ?? item?.maxOutputTokens ?? null,
        contextBudgetTokens: item?.context_budget_tokens ?? item?.contextBudgetTokens ?? null,
        contextSource: item?.context_source ?? item?.contextSource ?? null,
        inputPricePerMillion: item?.input_price_per_million ?? item?.inputPricePerMillion ?? null,
        outputPricePerMillion:
          item?.output_price_per_million ?? item?.outputPricePerMillion ?? null,
        reasoningMode: item?.reasoning_mode ?? item?.reasoningMode ?? null,
        reasoningEffort: item?.reasoning_effort ?? item?.reasoningEffort ?? null,
        reasoningBudgetTokens: item?.reasoning_budget_tokens ?? item?.reasoningBudgetTokens ?? null,
        extraBodyJson: item?.extra_body_json ?? item?.extraBodyJson ?? null,
        supportsTools: item?.supports_tools ?? item?.supportsTools ?? null,
        enabled: item?.enabled ?? null,
        isDefault: item?.is_default ?? item?.isDefault ?? null,
      })
      if (Array.isArray(payload?.models)) {
        const added: any[] = []
        const skipped: Array<{ model_id: string; reason: string }> = []
        for (const item of payload.models) {
          const body = input(item)
          if (!body.modelId) continue
          const duplicate = settingsModels.models
            .list(providerId)
            .some((model) => model.modelId === body.modelId)
          if (duplicate && !body.id) {
            skipped.push({ model_id: body.modelId, reason: '该模型已存在' })
            continue
          }
          added.push(settingsModels.models.create(body))
        }
        return { added, skipped }
      }
      const body = input(payload)
      if (!body.modelId) throw new RpcError('invalid_argument', 'model_id 不能为空')
      return settingsModels.models.create(body)
    },
  }
  services['settings.model-entries'] = {
    update: (payload: any) => {
      const id = String(payload?.entry_id ?? '')
      // REST 桥透传的是蛇形字段，仓储层只认驼峰；这里逐项归一，避免保存被静默忽略。
      const patch = {
        displayName: payload?.display_name ?? payload?.displayName,
        protocol: payload?.protocol,
        contextWindow: payload?.context_window ?? payload?.contextWindow,
        maxOutputTokens: payload?.max_output_tokens ?? payload?.maxOutputTokens,
        contextBudgetTokens: payload?.context_budget_tokens ?? payload?.contextBudgetTokens,
        contextSource: payload?.context_source ?? payload?.contextSource,
        inputPricePerMillion: payload?.input_price_per_million ?? payload?.inputPricePerMillion,
        outputPricePerMillion: payload?.output_price_per_million ?? payload?.outputPricePerMillion,
        reasoningMode: payload?.reasoning_mode ?? payload?.reasoningMode,
        reasoningEffort: payload?.reasoning_effort ?? payload?.reasoningEffort,
        reasoningBudgetTokens: payload?.reasoning_budget_tokens ?? payload?.reasoningBudgetTokens,
        extraBodyJson:
          typeof payload?.extra_body === 'object' && payload.extra_body !== null
            ? JSON.stringify(payload.extra_body)
            : (payload?.extra_body_json ?? payload?.extraBodyJson),
        supportsTools: payload?.supports_tools ?? payload?.supportsTools,
        enabled: payload?.enabled,
        isDefault: payload?.is_default ?? payload?.isDefault,
      }
      const row = settingsModels.models.update(id, patch)
      if (!row) throw new RpcError('not_found', '模型条目不存在')
      return row
    },
    delete: (payload: any) => {
      const id = String(payload?.entry_id ?? '')
      if (!settingsModels.models.remove(id)) throw new RpcError('not_found', '模型条目不存在')
      return { id, deleted: true }
    },
  }
  services['settings.model-entries.set-default'] = {
    create: (payload: any) => {
      const row = settingsModels.models.setDefault(String(payload?.entry_id ?? ''))
      if (!row) throw new RpcError('not_found', '模型条目不存在')
      return row
    },
  }
  services['settings.defaults'] = {
    ...(services['settings.defaults'] ?? {}),
    update: (payload: any) => {
      const p = (payload ?? {}) as Record<string, unknown>
      const rawPermission = p.default_permission_mode ?? p.defaultPermissionMode
      let defaultPermissionMode: string | undefined
      if (rawPermission !== undefined) {
        const candidate = String(rawPermission).trim()
        if (!['always_ask', 'auto', 'full'].includes(candidate)) {
          throw new RpcError(
            'invalid_argument',
            'default_permission_mode 仅支持 always_ask / auto / full',
          )
        }
        defaultPermissionMode = candidate
      }
      settingsModels.defaults.update({
        ...(defaultPermissionMode !== undefined ? { defaultPermissionMode } : {}),
        ...(p.default_max_iterations !== undefined || p.defaultMaxIterations !== undefined
          ? { defaultMaxIterations: Number(p.default_max_iterations ?? p.defaultMaxIterations) }
          : {}),
        ...(p.default_system_prompt !== undefined || p.defaultSystemPrompt !== undefined
          ? {
              defaultSystemPrompt: (p.default_system_prompt ?? p.defaultSystemPrompt) as
                | string
                | null,
            }
          : {}),
        ...(p.approval_ttl_minutes !== undefined || p.approvalTtlMinutes !== undefined
          ? { approvalTtlMinutes: Number(p.approval_ttl_minutes ?? p.approvalTtlMinutes) }
          : {}),
        ...(p.context_max_tokens !== undefined || p.contextMaxTokens !== undefined
          ? { contextMaxTokens: Number(p.context_max_tokens ?? p.contextMaxTokens) }
          : {}),
        ...(p.context_ref_retention_days !== undefined || p.contextRefRetentionDays !== undefined
          ? {
              contextRefRetentionDays: Number(
                p.context_ref_retention_days ?? p.contextRefRetentionDays,
              ),
            }
          : {}),
        ...(p.run_max_total_tokens !== undefined || p.runMaxTotalTokens !== undefined
          ? { runMaxTotalTokens: Number(p.run_max_total_tokens ?? p.runMaxTotalTokens) }
          : {}),
        ...(p.run_max_active_seconds !== undefined || p.runMaxActiveSeconds !== undefined
          ? { runMaxActiveSeconds: Number(p.run_max_active_seconds ?? p.runMaxActiveSeconds) }
          : {}),
        ...(p.run_max_tool_calls !== undefined || p.runMaxToolCalls !== undefined
          ? { runMaxToolCalls: Number(p.run_max_tool_calls ?? p.runMaxToolCalls) }
          : {}),
        ...(p.run_max_cost_usd !== undefined || p.runMaxCostUsd !== undefined
          ? { runMaxCostUsd: Number(p.run_max_cost_usd ?? p.runMaxCostUsd) }
          : {}),
      })
      return defaultsView(db)
    },
  }
  services['settings.embedding'] = {
    ...(services['settings.embedding'] ?? {}),
    update: (payload: any) => settingsModels.embedding.update(payload ?? {}),
  }
  services['settings.proxy'] = {
    list: () => proxySettingsView(db, { forceRefreshSystem: true }),
    update: (payload: any) => {
      try {
        return saveProxySettings(db, (payload ?? {}) as never, {
          encrypt: encryptSecret,
          decrypt: decryptSecret,
        })
      } catch (error) {
        throw new RpcError(
          'invalid_argument',
          error instanceof Error ? error.message : String(error),
        )
      }
    },
    test: (payload: any) =>
      testProxySettingsPayload(db, (payload ?? {}) as never, { decrypt: decryptSecret }),
  }
  services['settings.otp-credentials'] = {
    ...(services['settings.otp-credentials'] ?? {}),
    create: (payload: any) => settingsOtp.create(payload ?? {}),
    update: (payload: any) => {
      const row = settingsOtp.update(String(payload?.credential_id ?? ''), payload ?? {})
      if (!row) throw new RpcError('not_found', '口令不存在')
      return row
    },
    delete: (payload: any) => {
      const id = String(payload?.credential_id ?? '')
      if (!settingsOtp.remove(id)) throw new RpcError('not_found', '口令不存在')
      return { id, deleted: true }
    },
  }
  services['settings.otp-credentials.code'] = {
    list: (payload: any) => settingsOtp.code(String(payload?.credential_id ?? '')),
  }
  services['settings.otp-credentials.uri'] = {
    list: (payload: any) => ({
      id: payload?.credential_id,
      uri: settingsOtp.uri(String(payload?.credential_id ?? '')),
    }),
  }
  services['settings.otp-credentials.import'] = {
    create: (payload: any) => settingsOtp.importUris(payload?.entries ?? []),
  }
  services['settings.otp-credentials.export-backup'] = {
    create: () => settingsOtp.exportBackup(),
  }
  services['settings.otp-credentials.import-backup'] = {
    create: (payload: any) => settingsOtp.importBackup(payload?.credentials ?? []),
  }
  services['settings.local'] = {
    list: () => settingsMisc.local.getView(),
    update: (payload: any) => settingsMisc.local.updateView(payload ?? {}),
  }
  services['settings.ssh-config.hosts'] = {
    list: () => settingsMisc.sshConfig.listHostsView(),
  }
  services['settings.ssh-config.import'] = {
    create: (payload: any) => settingsMisc.sshConfig.import(payload?.aliases ?? []),
  }
  services['settings.mcp-presets'] = {
    list: () => settingsMisc.mcpPresets.list(),
  }
  services['settings.custom-tools.test'] = {
    create: (payload: any) => settingsMisc.customTools.test(String(payload?.tool_id ?? '')),
  }

  services['ops.backup-rules'] = {
    list: (payload: any) => opsBackup.rules.list(payload ?? {}),
    create: (payload: any) => {
      const namePattern = String(payload?.name_pattern ?? '').trim()
      if (!namePattern) throw new RpcError('invalid_argument', 'name_pattern 不能为空')
      return opsBackup.rules.create({
        ...(payload?.scope !== undefined ? { scope: String(payload.scope) } : {}),
        ...(payload?.workspace_id !== undefined
          ? { workspaceId: payload.workspace_id as string | null }
          : {}),
        ...(payload?.server_id !== undefined
          ? { serverId: payload.server_id as string | null }
          : {}),
        ...(payload?.path_glob !== undefined
          ? { pathGlob: payload.path_glob as string | null }
          : {}),
        ...(payload?.kind !== undefined ? { kind: String(payload.kind) } : {}),
        ...(payload?.destination !== undefined ? { destination: String(payload.destination) } : {}),
        namePattern,
        ...(payload?.max_size_bytes !== undefined
          ? { maxSizeBytes: Number(payload.max_size_bytes) }
          : {}),
        ...(payload?.retention_versions !== undefined
          ? { retentionVersions: Number(payload.retention_versions) }
          : {}),
        ...(payload?.retention_days !== undefined
          ? { retentionDays: Number(payload.retention_days) }
          : {}),
        ...(payload?.priority !== undefined ? { priority: Number(payload.priority) } : {}),
        ...(payload?.enabled !== undefined ? { enabled: Boolean(payload.enabled) } : {}),
        ...(payload?.options !== undefined
          ? { options: payload.options as Record<string, unknown> }
          : {}),
      })
    },
    update: (payload: any) => {
      const row = opsBackup.rules.update(String(payload?.rule_id ?? ''), {
        ...(payload?.scope !== undefined ? { scope: String(payload.scope) } : {}),
        ...(payload?.workspace_id !== undefined
          ? { workspaceId: payload.workspace_id as string | null }
          : {}),
        ...(payload?.server_id !== undefined
          ? { serverId: payload.server_id as string | null }
          : {}),
        ...(payload?.path_glob !== undefined
          ? { pathGlob: payload.path_glob as string | null }
          : {}),
        ...(payload?.kind !== undefined ? { kind: String(payload.kind) } : {}),
        ...(payload?.destination !== undefined ? { destination: String(payload.destination) } : {}),
        ...(payload?.name_pattern !== undefined
          ? { namePattern: String(payload.name_pattern) }
          : {}),
        ...(payload?.max_size_bytes !== undefined
          ? { maxSizeBytes: Number(payload.max_size_bytes) }
          : {}),
        ...(payload?.retention_versions !== undefined
          ? { retentionVersions: Number(payload.retention_versions) }
          : {}),
        ...(payload?.retention_days !== undefined
          ? { retentionDays: Number(payload.retention_days) }
          : {}),
        ...(payload?.priority !== undefined ? { priority: Number(payload.priority) } : {}),
        ...(payload?.enabled !== undefined ? { enabled: Boolean(payload.enabled) } : {}),
      })
      if (!row) throw new RpcError('not_found', '备份规则不存在')
      return row
    },
    delete: (payload: any) => {
      const id = String(payload?.rule_id ?? '')
      if (!opsBackup.rules.remove(id)) throw new RpcError('not_found', '备份规则不存在')
      return { id, deleted: true }
    },
  }
  services['ops.backups'] = {
    list: (payload: any) => {
      const workspaceId = String(payload?.workspace_id ?? '').trim()
      const serverId = String(payload?.server_id ?? '').trim()
      const sourcePath = String(payload?.path ?? '').trim()
      if (!workspaceId) throw new RpcError('invalid_argument', 'workspace_id 不能为空')
      if (!serverId) throw new RpcError('invalid_argument', 'server_id 不能为空')
      if (!sourcePath) throw new RpcError('invalid_argument', 'path 不能为空')
      return opsBackup.backups.list({
        workspaceId,
        serverId,
        sourcePath,
        ...(payload?.limit !== undefined ? { limit: Number(payload.limit) } : {}),
      })
    },
    get: (payload: any) => {
      const row = opsBackup.backups.get(String(payload?.backup_id ?? ''))
      if (!row) throw new RpcError('not_found', '备份不存在')
      return row
    },
  }
  services['ops.auto-remediation'] = {
    list: (payload: any) => opsRemediation.policies.list(payload ?? {}),
    get: (payload: any) => {
      const row = opsRemediation.policies.get(String(payload?.policy_id ?? ''))
      if (!row) throw new RpcError('not_found', '自动修复策略不存在')
      return row
    },
    create: (payload: any) => {
      const workspaceId = String(payload?.workspace_id ?? '').trim()
      const name = String(payload?.name ?? '').trim()
      const toolName = String(payload?.tool_name ?? '').trim()
      if (!workspaceId) throw new RpcError('invalid_argument', 'workspace_id 不能为空')
      if (!name) throw new RpcError('invalid_argument', 'name 不能为空')
      if (!toolName) throw new RpcError('invalid_argument', 'tool_name 不能为空')
      return opsRemediation.policies.create({
        workspaceId,
        name,
        toolName,
        ...(payload?.enabled !== undefined ? { enabled: Boolean(payload.enabled) } : {}),
        ...(payload?.rule_id !== undefined ? { ruleId: payload.rule_id as string | null } : {}),
        ...(payload?.metric !== undefined ? { metric: payload.metric as string | null } : {}),
        ...(payload?.server_id !== undefined
          ? { serverId: payload.server_id as string | null }
          : {}),
        ...(payload?.arguments !== undefined
          ? { arguments: payload.arguments as Record<string, unknown> }
          : {}),
        ...(payload?.verify_tool_name !== undefined
          ? { verifyToolName: payload.verify_tool_name as string | null }
          : {}),
        ...(payload?.verify_arguments !== undefined
          ? { verifyArguments: payload.verify_arguments as Record<string, unknown> }
          : {}),
        ...(payload?.rollback_tool_name !== undefined
          ? { rollbackToolName: payload.rollback_tool_name as string | null }
          : {}),
        ...(payload?.rollback_arguments !== undefined
          ? { rollbackArguments: payload.rollback_arguments as Record<string, unknown> }
          : {}),
        ...(payload?.dry_run !== undefined ? { dryRun: Boolean(payload.dry_run) } : {}),
        ...(payload?.auto_approve !== undefined
          ? { autoApprove: Boolean(payload.auto_approve) }
          : {}),
        ...(payload?.max_attempts_per_hour !== undefined
          ? { maxAttemptsPerHour: Number(payload.max_attempts_per_hour) }
          : {}),
        ...(payload?.cooldown_minutes !== undefined
          ? { cooldownMinutes: Number(payload.cooldown_minutes) }
          : {}),
        ...(payload?.allowed_start_hour !== undefined
          ? { allowedStartHour: Number(payload.allowed_start_hour) }
          : {}),
        ...(payload?.allowed_end_hour !== undefined
          ? { allowedEndHour: Number(payload.allowed_end_hour) }
          : {}),
      })
    },
    update: (payload: any) => {
      const row = opsRemediation.policies.update(String(payload?.policy_id ?? ''), {
        ...(payload?.name !== undefined ? { name: String(payload.name) } : {}),
        ...(payload?.enabled !== undefined ? { enabled: Boolean(payload.enabled) } : {}),
        ...(payload?.tool_name !== undefined ? { toolName: String(payload.tool_name) } : {}),
        ...(payload?.arguments !== undefined
          ? { arguments: payload.arguments as Record<string, unknown> }
          : {}),
        ...(payload?.dry_run !== undefined ? { dryRun: Boolean(payload.dry_run) } : {}),
        ...(payload?.auto_approve !== undefined
          ? { autoApprove: Boolean(payload.auto_approve) }
          : {}),
      })
      if (!row) throw new RpcError('not_found', '自动修复策略不存在')
      return row
    },
    delete: (payload: any) => {
      const id = String(payload?.policy_id ?? '')
      if (!opsRemediation.policies.remove(id)) throw new RpcError('not_found', '自动修复策略不存在')
      return { id, deleted: true }
    },
    reset: (payload: any) => {
      const row = opsRemediation.policies.reset(String(payload?.policy_id ?? ''))
      if (!row) throw new RpcError('not_found', '自动修复策略不存在')
      return row
    },
  }
  services['notifications.channels'] = {
    ...(services['notifications.channels'] ?? {}),
    list: () => notificationsAdmin.channels.list(),
    create: (payload: any) =>
      notificationsAdmin.channels.create({
        name: String(payload?.name ?? ''),
        kind: String(payload?.kind ?? ''),
        config: (payload?.config ?? {}) as Record<string, unknown>,
        events: (payload?.events ?? []) as string[],
        ...(payload?.enabled !== undefined ? { enabled: Boolean(payload.enabled) } : {}),
      }),
    update: (payload: any) =>
      notificationsAdmin.channels.update(String(payload?.channel_id ?? ''), {
        ...(payload?.name !== undefined ? { name: String(payload.name) } : {}),
        ...(payload?.kind !== undefined ? { kind: String(payload.kind) } : {}),
        ...(payload?.config !== undefined
          ? { config: payload.config as Record<string, unknown> }
          : {}),
        ...(payload?.events !== undefined ? { events: payload.events as string[] } : {}),
        ...(payload?.enabled !== undefined ? { enabled: Boolean(payload.enabled) } : {}),
      }),
    delete: (payload: any) => notificationsAdmin.channels.remove(String(payload?.channel_id ?? '')),
    test: (payload: any) => notificationsAdmin.channels.test(String(payload?.channel_id ?? '')),
  }
  services['notifications.routes'] = {
    ...(services['notifications.routes'] ?? {}),
    list: () => notificationsAdmin.routes.list(),
    create: (payload: any) =>
      notificationsAdmin.routes.create({
        name: String(payload?.name ?? ''),
        ...(payload?.workspace_id !== undefined
          ? { workspaceId: payload.workspace_id as string | null }
          : {}),
        ...(payload?.server_id !== undefined
          ? { serverId: payload.server_id as string | null }
          : {}),
        events: (payload?.events ?? []) as string[],
        ...(payload?.min_severity !== undefined
          ? { minSeverity: payload.min_severity as string | null }
          : {}),
        ...(payload?.metric_glob !== undefined
          ? { metricGlob: payload.metric_glob as string | null }
          : {}),
        channelIds: (payload?.channel_ids ?? []) as string[],
        ...(payload?.enabled !== undefined ? { enabled: Boolean(payload.enabled) } : {}),
      }),
    update: (payload: any) =>
      notificationsAdmin.routes.update(String(payload?.route_id ?? ''), {
        ...(payload?.name !== undefined ? { name: String(payload.name) } : {}),
        ...(payload?.workspace_id !== undefined
          ? { workspaceId: payload.workspace_id as string | null }
          : {}),
        ...(payload?.server_id !== undefined
          ? { serverId: payload.server_id as string | null }
          : {}),
        ...(payload?.events !== undefined ? { events: payload.events as string[] } : {}),
        ...(payload?.min_severity !== undefined
          ? { minSeverity: payload.min_severity as string | null }
          : {}),
        ...(payload?.metric_glob !== undefined
          ? { metricGlob: payload.metric_glob as string | null }
          : {}),
        ...(payload?.channel_ids !== undefined
          ? { channelIds: payload.channel_ids as string[] }
          : {}),
        ...(payload?.enabled !== undefined ? { enabled: Boolean(payload.enabled) } : {}),
      }),
    delete: (payload: any) => notificationsAdmin.routes.remove(String(payload?.route_id ?? '')),
  }
  services['notifications.deliveries'] = {
    ...(services['notifications.deliveries'] ?? {}),
    list: (payload: any) =>
      listDeliveries(db, {
        ...(payload?.channel_id ? { channelId: String(payload.channel_id) } : {}),
        ...(payload?.status ? { status: String(payload.status) } : {}),
        ...(payload?.event ? { event: String(payload.event) } : {}),
        ...(payload?.limit !== undefined ? { limit: Number(payload.limit) } : {}),
      }).map(deliveryView),
    retry: async (payload: any) => {
      const delivery = await notifications.retry(String(payload?.delivery_id ?? ''))
      if (!delivery) throw new RpcError('not_found', '通知投递不存在')
      return deliveryView(delivery)
    },
  }
  services['scheduled-tasks'] = {
    ...(services['scheduled-tasks'] ?? {}),
    list: (payload: any) =>
      listScheduledTasks(
        db,
        payload?.workspace_id ? { workspaceId: String(payload.workspace_id) } : {},
      ).map((task) => scheduledTaskView(db, task)),
    create: (payload: any) =>
      scheduledWrite.tasks.create(scheduledInput(payload ?? {}) as ScheduledTaskInput),
    update: (payload: any) =>
      scheduledWrite.tasks.update(String(payload?.task_id ?? ''), scheduledInput(payload ?? {})),
    delete: (payload: any) => scheduledWrite.tasks.remove(String(payload?.task_id ?? '')),
    run: (payload: any) => {
      const result = scheduledWrite.tasks.run(String(payload?.task_id ?? ''))
      return {
        task_id: result.taskId,
        run_id: result.runId,
        session_id: result.sessionId,
        status: result.status,
      }
    },
  }
  services['scheduled-tasks.runs'] = {
    list: (payload: any) => scheduledWrite.runs.list(String(payload?.task_id ?? '')),
  }

  services['context-refs'] = {
    get: (payload: any) => miscRead.contextRefs.get(String(payload?.ref_id ?? '')),
  }
  services['file-checkpoints.diff'] = {
    list: (payload: any) => miscRead.fileCheckpoints.diff(String(payload?.checkpoint_id ?? '')),
  }
  services['file-checkpoints'] = {
    restore: (payload: any) =>
      miscRead.fileCheckpoints.restore(String(payload?.checkpoint_id ?? '')),
  }
  services['sessions.file-checkpoints'] = {
    list: (payload: any) => miscRead.fileCheckpoints.list(String(payload?.session_id ?? '')),
  }
  services.evaluations = {
    list: () => miscRead.evaluations.list(),
    get: (payload: any) => miscRead.evaluations.get(String(payload?.eval_run_id ?? '')),
  }
  services.extensions = {
    list: () => miscRead.extensions.list(),
  }
  services['skill-presets'] = {
    list: () => miscRead.skillPresets.list(),
    install: (payload: any) => miscRead.skillPresets.install(String(payload?.preset_id ?? '')),
  }

  services.agent = {
    enroll: (payload: any) => agentProtocol.enroll(payload),
    heartbeat: (payload: any) => agentProtocol.heartbeat(payload),
    refresh: (payload: any) => agentProtocol.refresh(payload),
  }
  services['agent.me'] = { list: (payload: any) => agentProtocol.me(payload) }
  services['agent.jobs'] = {
    claim: (payload: any) => agentProtocol.claim(payload),
    get: (payload: any) => agentProtocol.jobGet(payload),
    output: (payload: any) => agentProtocol.jobOutput(payload),
    progress: (payload: any) => agentProtocol.jobProgress(payload),
    result: (payload: any) => agentProtocol.jobResult(payload),
    upload: (payload: any) => agentProtocol.jobUpload(payload),
  }
  services['agent.jobs.data'] = { list: (payload: any) => agentProtocol.jobGet(payload) }
  services['agent.jobs.upload'] = { list: (payload: any) => agentProtocol.jobUpload(payload) }

  services['ops.agent-endpoints'] = {
    list: (payload: any) =>
      opsEndpoints.endpoints
        .list({
          ...(payload?.workspace_id ? { workspaceId: String(payload.workspace_id) } : {}),
        })
        .map(endpointView),
    get: (payload: any) => {
      const row = opsEndpoints.endpoints.get(String(payload?.endpoint_id ?? ''))
      if (!row) throw new RpcError('not_found', 'Agent 端点不存在')
      return endpointView(row)
    },
    create: (payload: any) => {
      const workspaceId = String(payload?.workspace_id ?? '').trim()
      if (!workspaceId) throw new RpcError('invalid_argument', 'workspace_id 不能为空')
      const result = opsEndpoints.endpoints.create({
        workspaceId,
        name: String(payload?.name ?? '').trim(),
        serverAlias: String(payload?.server_alias ?? '').trim(),
        ...(payload?.enrollment_ttl_hours !== undefined
          ? {
              ttlHours:
                payload.enrollment_ttl_hours === null ||
                payload.enrollment_ttl_hours === 'never' ||
                Number(payload.enrollment_ttl_hours) === 0
                  ? null
                  : Number(payload.enrollment_ttl_hours),
            }
          : {}),
      })
      return { ...endpointView(result.endpoint), enrollment_token: result.enrollmentToken }
    },
    update: (payload: any) => {
      const updated = opsEndpoints.endpoints.update(String(payload?.endpoint_id ?? ''), {
        ...(payload?.name !== undefined ? { name: String(payload.name) } : {}),
        ...(payload?.server_alias !== undefined
          ? { serverAlias: String(payload.server_alias) }
          : {}),
        ...(payload?.enabled !== undefined ? { enabled: Boolean(payload.enabled) } : {}),
        ...(payload?.status !== undefined ? { status: String(payload.status) } : {}),
      })
      if (!updated) throw new RpcError('not_found', 'Agent 端点不存在')
      return endpointView(updated)
    },
    delete: (payload: any) => {
      const id = String(payload?.endpoint_id ?? '')
      if (!opsEndpoints.endpoints.remove(id)) throw new RpcError('not_found', 'Agent 端点不存在')
      return { id, deleted: true }
    },
  }
  services['ops.agent-endpoints.jobs'] = {
    list: (payload: any) =>
      opsEndpoints.endpoints
        .jobs(String(payload?.endpoint_id ?? ''), {
          ...(payload?.limit !== undefined ? { limit: Number(payload.limit) } : {}),
        })
        .map(jobView),
  }
  services['ops.agent-endpoints.rotate'] = {
    create: (payload: any) => {
      const result = opsEndpoints.endpoints.rotate(
        String(payload?.endpoint_id ?? ''),
        payload?.enrollment_ttl_hours !== undefined
          ? {
              ttlHours:
                payload.enrollment_ttl_hours === null ||
                payload.enrollment_ttl_hours === 'never' ||
                Number(payload.enrollment_ttl_hours) === 0
                  ? null
                  : Number(payload.enrollment_ttl_hours),
            }
          : {},
      )
      if (!result) throw new RpcError('not_found', 'Agent 端点不存在')
      return { ...endpointView(result.endpoint), enrollment_token: result.enrollmentToken }
    },
  }
  services['ops.alert-escalations'] = {
    list: () => opsEndpoints.alertEscalations.list(),
    create: (payload: any) => opsEndpoints.alertEscalations.create(payload ?? {}),
    update: (payload: any) => {
      const row = opsEndpoints.alertEscalations.update(
        String(payload?.rule_id ?? ''),
        payload ?? {},
      )
      if (!row) throw new RpcError('not_found', '升级规则不存在')
      return row
    },
    delete: (payload: any) => {
      const id = String(payload?.rule_id ?? '')
      if (!opsEndpoints.alertEscalations.remove(id))
        throw new RpcError('not_found', '升级规则不存在')
      return { id, deleted: true }
    },
  }
  services['ops.backups.cleanup-plan'] = {
    list: (payload: any) => {
      const workspaceId = String(payload?.workspace_id ?? '').trim()
      const serverId = String(payload?.server_id ?? '').trim()
      const sourcePath = String(payload?.path ?? '').trim()
      if (!workspaceId) throw new RpcError('invalid_argument', 'workspace_id 不能为空')
      if (!serverId) throw new RpcError('invalid_argument', 'server_id 不能为空')
      if (!sourcePath) throw new RpcError('invalid_argument', 'path 不能为空')
      const entries = opsEndpoints.backups
        .cleanupPlan({ workspaceId, serverId })
        .filter((entry) => entry.sourcePath === sourcePath)
      return {
        items: entries,
        total_bytes: entries.reduce((sum, entry) => sum + Number(entry.sizeBytes ?? 0), 0),
      }
    },
  }
  services['ops.backups.diff'] = {
    list: (payload: any) => {
      const row = opsEndpoints.backups.diff(String(payload?.backup_id ?? ''))
      if (!row) throw new RpcError('not_found', '备份不存在')
      return row
    },
  }
  services['ops.backups.pin'] = {
    create: (payload: any) => {
      const row = opsEndpoints.backups.pin(String(payload?.backup_id ?? ''))
      if (!row) throw new RpcError('not_found', '备份不存在')
      return row
    },
  }
  services['ops.jobs'] = {
    list: (payload: any) =>
      listOpsJobs(db, {
        workspace_id: payload?.workspace_id ? String(payload.workspace_id) : null,
        job_type: payload?.job_type ? String(payload.job_type) : null,
        status: payload?.status ? String(payload.status) : null,
        limit: Number(payload?.limit ?? 30),
      }),
    get: (payload: any) => {
      const row = getOpsJob(db, String(payload?.job_id ?? ''))
      if (!row) throw new RpcError('not_found', '任务不存在')
      return row
    },
  }

  services['ops.projects'] = {
    list: () => opsProjects.list(),
  }
  services['ops.projects.capacity'] = {
    list: (payload: any) =>
      opsProjects.capacity(String(payload?.workspace_id ?? ''), payload ?? {}),
  }
  services['ops.projects.check-coverage'] = {
    list: (payload: any) => {
      const workspaceId = String(payload?.workspace_id ?? '')
      const coverage = opsProjects.checkCoverage(workspaceId)
      return checkCoverageView(coverage, opsProjects.findings(workspaceId, { status: 'active' }))
    },
  }
  services['ops.projects.findings'] = {
    list: (payload: any) =>
      opsProjects.findings(String(payload?.workspace_id ?? ''), payload ?? {}).map(findingView),
  }
  services['ops.projects.metrics'] = {
    list: (payload: any) =>
      opsProjects.metrics(String(payload?.workspace_id ?? ''), payload ?? {}).map(metricSampleView),
  }
  services['ops.projects.monitoring'] = {
    list: (payload: any) => opsProjects.monitoring(String(payload?.workspace_id ?? '')),
  }
  services['ops.projects.reports'] = {
    list: (payload: any) => opsProjects.reports(String(payload?.workspace_id ?? ''), payload ?? {}),
  }
  services['ops.projects.resources'] = {
    list: (payload: any) =>
      opsProjects.resources
        .list(String(payload?.workspace_id ?? ''), {
          enabledOnly: Boolean(payload?.enabled_only),
        })
        .map(projectResourceView),
    create: (payload: any) => ({
      resource: projectResourceView(
        opsProjects.resources.create(String(payload?.workspace_id ?? ''), {
          resourceId: String(payload?.server_id ?? payload?.resource_id ?? '').trim() || undefined,
          resourceType: payload?.resource_type as string | undefined,
          environment: (payload?.environment as string | null | undefined) ?? null,
          role: (payload?.role as string | null | undefined) ?? null,
          enabled: payload?.enabled === undefined ? true : Boolean(payload.enabled),
        }),
      ),
      job_id: null,
    }),
    delete: (payload: any) => {
      const result = opsProjects.resources.delete(
        String(payload?.workspace_id ?? ''),
        String(payload?.server_id ?? ''),
      )
      return { removed: result.removed, server_id: result.resourceId }
    },
  }
  services['ops.projects.wiki'] = {
    list: (payload: any) =>
      opsProjects.wikiPages(String(payload?.workspace_id ?? ''), {
        scopeType: payload?.scope_type ? String(payload.scope_type) : undefined,
        scopeId: payload?.scope_id ? String(payload.scope_id) : undefined,
      }),
    refresh: (payload: any) => {
      const result = refreshWikiForWorkspace(db, {
        workspaceId: String(payload?.workspace_id ?? ''),
        serverIds: Array.isArray(payload?.servers) ? payload.servers.map(String) : [],
        createdBy: 'local-user',
      })
      return {
        job_id: result.job_id,
        status: 'succeeded',
        servers: result.servers,
        pages: result.pages,
      }
    },
  }
  services['ops.projects.scan'] = {
    create: (payload: any) => opsProjects.scan(String(payload?.workspace_id ?? '')),
  }
  services['ops.finding-exceptions'] = {
    ...(services['ops.finding-exceptions'] ?? {}),
    ...(crudPilot['ops.finding-exceptions'] ?? {}),
  }
  services['settings.connection-groups'] = {
    ...(services['settings.connection-groups'] ?? {}),
    ...(crudPilot['settings.connection-groups'] ?? {}),
  }
  services['ops.findings.exception'] = {
    create: (payload: any) =>
      opsFindings.exceptions.create({
        workspaceId: String(payload?.workspace_id ?? ''),
        serverId: String(payload?.server_id ?? ''),
        ruleId: String(payload?.rule_id ?? ''),
        fingerprint: String(payload?.fingerprint ?? ''),
        reason: String(payload?.reason ?? ''),
        createdBy: String(payload?.created_by ?? ''),
        expiresAt: payload?.expires_at ? String(payload.expires_at) : null,
      }),
  }
  services['ops.findings.workflow'] = {
    create: (payload: any) =>
      opsFindings.workflow.create(String(payload?.finding_id ?? ''), {
        action: String(payload?.action ?? ''),
      }),
  }
  const merged = createReadServiceRegistry(db)
  const remoteExecutor =
    sharedExecutor ??
    createRemoteToolExecutor({
      db,
      encrypt: encryptSecret,
      decrypt: decryptSecret,
    })
  for (const [service, operations] of Object.entries(services)) {
    merged[service] = { ...(merged[service] ?? {}), ...operations }
  }
  for (const batch of [
    createRpcBatchAServices(db),
    createRpcBatchBServices(db),
    createRpcBatchCServices(db),
    createRpcBatchDServices(db),
    createRpcBatchEServices(db),
    createRpcBatchFServices(db, remoteExecutor, { decrypt: decryptSecret }),
    createRpcBatchGServices(db, remoteExecutor, {
      notifications,
      notificationCooldownMinutes:
        Number(process.env.OPS_AGENT_MONITORING_NOTIFICATION_COOLDOWN_MINUTES ?? 30) || 30,
    }),
    createRpcBatchHServices(db, { encrypt: encryptSecret, decrypt: decryptSecret }, remoteExecutor),
    createRpcBatchIServices(db),
    createAlertEscalationService(db, { decrypt: decryptSecret }),
    createModelConnectivityService(db, { decrypt: decryptSecret }),
    createMcpConnectivityService(db, { encrypt: encryptSecret, decrypt: decryptSecret }),
    createMonitoringConnectivityService(db, { decrypt: decryptSecret }),
    createMonitoringSyncService(db, { decrypt: decryptSecret }),
    createNotificationSendService(db, { decrypt: decryptSecret }),
    createCustomToolTestService(db, { decrypt: decryptSecret }),
  ]) {
    for (const [service, operations] of Object.entries(batch)) {
      merged[service] = { ...(merged[service] ?? {}), ...operations }
    }
  }
  // 写路径 parity 修正：RPC 与 REST 使用同一组字段映射与副作用。
  merged['ops.check-rules'] = {
    ...(merged['ops.check-rules'] ?? {}),
    create: (payload: any) => {
      const body = payload ?? {}
      if (!String(body.name ?? '').trim()) throw new RpcError('invalid_argument', 'name 不能为空')
      return checkRuleView(
        createRule(db, {
          name: String(body.name),
          ...(body.workspace_id !== undefined ? { workspaceId: body.workspace_id } : {}),
          ...(body.server_id !== undefined ? { serverId: body.server_id } : {}),
          ...(body.category !== undefined ? { category: body.category } : {}),
          ...(body.severity !== undefined ? { severity: body.severity } : {}),
          ...(body.description !== undefined ? { description: body.description } : {}),
          ...(body.check_type !== undefined ? { checkType: body.check_type } : {}),
          ...(body.params !== undefined ? { params: body.params } : {}),
          ...(body.remediation !== undefined ? { remediation: body.remediation } : {}),
          ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
        }),
      )
    },
  }
  merged['knowledge.documents'] = {
    ...(merged['knowledge.documents'] ?? {}),
    create: (payload: any) => {
      const body = payload ?? {}
      const title = String(body.title ?? '').trim()
      const content = String(body.content ?? '')
      if (!title) throw new RpcError('invalid_argument', 'title 不能为空')
      const chunks = chunkText(content)
      if (chunks.length === 0) throw new RpcError('invalid_argument', '文档内容为空')
      const created = createDocument(db, {
        title,
        content,
        visibility: body.visibility ?? 'public',
        workspaceId: body.workspace_id ?? null,
      })
      replaceChunks(
        db,
        created.id,
        chunks.map((text, index) => ({ index, text })),
      )
      return documentView(getDocument(db, created.id) ?? created)
    },
  }
  return merged
}
