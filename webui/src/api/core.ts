import { auditQuery, authFetch, request, withBase } from './client'
import type { ActiveRunInfo, AgentInfo, AgentVersionInfo, ApprovalInfo, AttachmentInfo, AuditLogFilters, AuditLogInfo, AuditLogPage, AvailableModelInfo, ClientToolCallInfo, ContextCompactResult, ContextRefInfo, CustomToolInfo, CustomToolPayload, CustomToolTestResult, DocumentDetailInfo, DocumentInfo, EmbeddingSettingsInfo, EmbeddingSettingsPayload, EmbeddingTestResult, EvalResultInfo, EvalRunInfo, FileCheckpointDiff, FileCheckpointInfo, KnowledgeHit, LeaseInfo, LibraryItemInfo, LibraryVersionInfo, LocalSettingsInfo, McpPresetInfo, McpServerInfo, McpServerPayload, McpToolInfo, MemoryCoreStatsInfo, MemoryInfo, MemoryIntentResult, MemoryListInfo, MemoryMirrorStatusInfo, MemoryStatusInfo, ShortTermMemoryInfo, MessageFeedbackInfo, MessageFeedbackInput, MessageInfo, ModelCandidatesFetchRequest, ModelProviderInfo, NeedsMeItem, ModelProviderPayload, ModelImportApplyResult, ModelImportScanResult, NotificationChannelInfo, NotificationDeliveryInfo, NotificationRouteInfo, ProjectContextResult, ProviderModelFetchResult, ProviderModelInfo, ProviderModelPayload, ProviderModelTestResult, ProviderTestResult, ProxySettingsInfo, ProxySettingsPayload, ProxyTestResult, RunEventInfo, RunInfo, ScheduledRunInfo, ScheduledTaskInfo, ScheduledTaskPayload, SessionContextInfo, SessionInfo, SessionSnapshotInfo, SettingsDefaults, SettingsStatus, SkillPresetInfo, TaskStateInfo, ToolCatalogInfo, UsageAlerts, UsageSummary } from './types'

export const coreApi = {
    listSessionLeases: (sessionId: string) =>
    request<LeaseInfo[]>(`/api/sessions/${sessionId}/leases`),
    revokeSessionLease: (sessionId: string, leaseId: string) =>
    request<{ id: string; revoked: boolean }>(
      `/api/sessions/${sessionId}/leases/${leaseId}`,
      { method: 'DELETE' },
    ),
    getSessionContext: (sessionId: string) =>
    request<SessionContextInfo>(`/api/sessions/${sessionId}/context`),
    compactSessionContext: (sessionId: string) =>
    request<ContextCompactResult>(
      `/api/sessions/${sessionId}/context/compact`,
      { method: 'POST' },
    ),
    getSessionSnapshot: (sessionId: string) =>
    request<SessionSnapshotInfo>(
      `/api/sessions/${encodeURIComponent(sessionId)}/snapshot`,
    ),
    listSessions: (workspaceId?: string | null) =>
    request<SessionInfo[]>(
      `/api/sessions${workspaceId ? `?workspace_id=${encodeURIComponent(workspaceId)}` : ''}`,
    ),
    branchSession: (sessionId: string) =>
    request<SessionInfo>(`/api/sessions/${sessionId}/branch`, { method: 'POST' }),
    createSession: (
    title?: string,
    modelProviderId?: string | null,
    permissionMode?: string,
    workspaceId?: string | null,
    modelEntryId?: string | null,
  ) =>
    request<SessionInfo>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({
        title,
        workspace_id: workspaceId ?? null,
        model_provider_id: modelProviderId ?? null,
        model_entry_id: modelEntryId ?? null,
        ...(permissionMode !== undefined ? { permission_mode: permissionMode } : {}),
      }),
    }),
    updateSession: (
    sessionId: string,
    payload: {
      title?: string
      pinned?: boolean
      model_provider_id?: string | null
      model_entry_id?: string | null
      workspace_id?: string | null
      project_alias?: string | null
      project_aliases?: string[]
      permission_mode?: string
      plan_approval?: boolean
      goal_mode?: boolean
      goal_max_rounds?: number
      share_memory?: boolean
      skill_item_ids?: string[]
      mcp_server_ids?: string[] | null
    },
  ) =>
    request<SessionInfo>(`/api/sessions/${sessionId}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
    deleteSession: (sessionId: string) =>
    request<{ id: string; deleted: boolean }>(`/api/sessions/${sessionId}`, {
      method: 'DELETE',
    }),
    markSessionRead: (sessionId: string) =>
    request<SessionInfo>(`/api/sessions/${sessionId}/read`, {
      method: 'POST',
    }),
    exportSession: async (sessionId: string): Promise<Blob> => {
    const response = await authFetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/export`,
    )
    if (!response.ok) {
      throw new Error(`${response.status} ${await response.text()}`)
    }
    return response.blob()
  },
    listAvailableModels: () => request<AvailableModelInfo[]>('/api/models'),
    listAttachments: (sessionId: string) =>
    request<AttachmentInfo[]>(`/api/sessions/${sessionId}/attachments`),
    uploadAttachment: (
    sessionId: string,
    payload: { filename: string; content_type: string | null; data_base64: string },
  ) =>
    request<AttachmentInfo>(`/api/sessions/${sessionId}/attachments`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    deleteAttachment: (attachmentId: string) =>
    request<{ id: string; deleted: boolean }>(`/api/attachments/${attachmentId}`, {
      method: 'DELETE',
    }),
    getContextRef: (refId: string) =>
    request<ContextRefInfo>(`/api/context-refs/${encodeURIComponent(refId)}`),
    attachmentDownloadUrl: (attachmentId: string, options?: { inline?: boolean }) =>
    withBase(
      `/api/attachments/${attachmentId}/download${options?.inline ? '?inline=1' : ''}`,
    ),
    listMessages: (sessionId: string) => request<MessageInfo[]>(`/api/sessions/${sessionId}/messages`),
    upsertMessageFeedback: (
    sessionId: string,
    messageId: number,
    payload: MessageFeedbackInput,
  ) =>
    request<MessageFeedbackInfo>(
      `/api/sessions/${sessionId}/messages/${messageId}/feedback`,
      { method: 'PUT', body: JSON.stringify(payload) },
    ),
    deleteMessageFeedback: (sessionId: string, messageId: number) =>
    request<{ message_id: number; deleted: boolean }>(
      `/api/sessions/${sessionId}/messages/${messageId}/feedback`,
      { method: 'DELETE' },
    ),
    listRuns: (sessionId: string) => request<RunInfo[]>(`/api/sessions/${sessionId}/runs`),
    listActiveRuns: () => request<ActiveRunInfo[]>('/api/runs/active'),
    listNeedsMe: () => request<NeedsMeItem[]>('/api/needs-me'),
    listFileCheckpoints: (sessionId: string) =>
    request<FileCheckpointInfo[]>(`/api/sessions/${sessionId}/file-checkpoints`),
    fileCheckpointDiff: (checkpointId: string) =>
    request<FileCheckpointDiff>(`/api/file-checkpoints/${checkpointId}/diff`),
    restoreFileCheckpoint: (checkpointId: string, force = false) =>
    request<FileCheckpointInfo>(`/api/file-checkpoints/${checkpointId}/restore`, {
      method: 'POST',
      body: JSON.stringify({ force }),
    }),
    getTaskState: (sessionId: string) =>
    request<TaskStateInfo>(`/api/sessions/${sessionId}/task-state`),
    rebuildTaskState: (sessionId: string) =>
    request<TaskStateInfo>(`/api/sessions/${sessionId}/task-state/rebuild`, {
      method: 'POST',
    }),
    createRun: (sessionId: string, question: string, agentId?: string, attachmentIds: string[] = []) =>
    request<RunInfo>(`/api/sessions/${sessionId}/runs`, {
      method: 'POST',
      body: JSON.stringify({
        question,
        agent_id: agentId ?? null,
        attachment_ids: attachmentIds,
      }),
    }),
    getRun: (runId: string) => request<RunInfo>(`/api/runs/${runId}`),
    getRunEvents: (runId: string) =>
    request<RunEventInfo[]>(`/api/runs/${runId}/events/history`),
    cancelRun: (runId: string) =>
    request<{ id: string; status: string }>(`/api/runs/${runId}/cancel`, { method: 'POST' }),
    stopSession: (sessionId: string) =>
    request<{ stopped_run_ids: string[]; running: boolean }>(
      `/api/sessions/${sessionId}/stop`,
      { method: 'POST' },
    ),
    interjectRun: (runId: string) =>
    request<{ run: RunInfo; active_run: RunInfo }>(
      `/api/runs/${runId}/interject`,
      { method: 'POST' },
    ),
    updateQueuedRun: (runId: string, content: string) =>
    request<RunInfo>(`/api/runs/${runId}/question`, {
      method: 'PATCH',
      body: JSON.stringify({ content }),
    }),
    moveQueuedRun: (runId: string, direction: 'up' | 'down') =>
    request<RunInfo[]>(`/api/runs/${runId}/move`, {
      method: 'POST',
      body: JSON.stringify({ direction }),
    }),
    deleteQueuedRun: (runId: string) =>
    request<{ id: string; deleted: boolean }>(
      `/api/runs/${runId}/queued`,
      { method: 'DELETE' },
    ),
    editLastMessage: (sessionId: string, messageId: number, content: string) =>
    request<RunInfo>(
      `/api/sessions/${sessionId}/messages/${messageId}/edit`,
      { method: 'POST', body: JSON.stringify({ content }) },
    ),
    listApprovals: (runId: string) => request<ApprovalInfo[]>(`/api/runs/${runId}/approvals`),
    decideApproval: (
    approvalId: string,
    decision: 'approved' | 'rejected',
    leaseMinutes = 0,
    rememberRoots = false,
    grantDirectory = false,
    alwaysAllow = false,
  ) =>
    request<{
      outcome: string;
      approval: ApprovalInfo;
      lease: LeaseInfo | null;
      granted_directories?: string[];
      always_allowed?: string | null;
      always_allow_error?: string | null;
    }>(
      `/api/approvals/${approvalId}/decision`,
      {
        method: 'POST',
        body: JSON.stringify({ decision, lease_minutes: leaseMinutes, remember_roots: rememberRoots, grant_directory: grantDirectory, always_allow: alwaysAllow }),
      },
    ),
    reopenApproval: (approvalId: string) =>
    request<ApprovalInfo>(`/api/approvals/${approvalId}/reopen`, {
      method: 'POST',
    }),
    listClientTools: (runId: string) =>
    request<ClientToolCallInfo[]>(`/api/runs/${runId}/client-tools`),
    submitClientToolResult: (
    runId: string,
    callId: string,
    payload: { content: string; is_error?: boolean },
  ) =>
    request<ClientToolCallInfo>(`/api/runs/${runId}/client-tools/${callId}/result`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    listDocuments: () => request<DocumentInfo[]>('/api/knowledge/documents'),
    createDocument: (payload: {
    title: string
    content: string
    visibility: 'public' | 'restricted'
    workspace_id?: string | null
  }) =>
    request<DocumentInfo>('/api/knowledge/documents', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    getDocument: (documentId: string) =>
    request<DocumentDetailInfo>(`/api/knowledge/documents/${documentId}`),
    updateDocument: (
      documentId: string,
      payload: { title?: string; content?: string; visibility?: 'public' | 'restricted' },
    ) =>
    request<DocumentDetailInfo>(`/api/knowledge/documents/${documentId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
    deleteDocument: (documentId: string) =>
    request<{ id: string; deleted: boolean }>(`/api/knowledge/documents/${documentId}`, {
      method: 'DELETE',
    }),
    searchKnowledge: (query: string, topK = 5, workspaceId?: string | null, signal?: AbortSignal) =>
    request<KnowledgeHit[]>('/api/knowledge/search', {
      method: 'POST',
      body: JSON.stringify({ query, top_k: topK, workspace_id: workspaceId || null }),
      signal,
    }),
    listMemories: (
    workspaceId: string,
    options: {
      status?: string
      kind?: string
      environment?: string
      query?: string
      include_global?: boolean
    } = {},
  ) => {
    const params = new URLSearchParams()
    if (options.status) params.set('status', options.status)
    if (options.kind) params.set('kind', options.kind)
    if (options.environment) params.set('environment', options.environment)
    if (options.query) params.set('query', options.query)
    if (options.include_global) params.set('include_global', 'true')
    const query = params.toString()
    return request<MemoryListInfo>(
      `/api/workspaces/${workspaceId}/memories${query ? `?${query}` : ''}`,
    )
  },
    searchMemories: (workspaceId: string, query: string, limit = 8) =>
    request<{ hits: MemoryInfo[] }>(
      `/api/workspaces/${workspaceId}/memories/search?query=${encodeURIComponent(query)}&limit=${limit}`,
    ),
    updateMemory: (
    workspaceId: string,
    memoryId: string,
    payload: {
      value: string
      title?: string | null
      kind?: string
      usage_scenario?: string[]
      keywords?: string[]
      source?: string | null
      timeliness?: string
    },
  ) =>
    request<MemoryInfo>(`/api/workspaces/${workspaceId}/memories/${memoryId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
    createMemory: (
    workspaceId: string,
    payload: {
      content?: string
      value?: string
      kind?: string
      title?: string | null
      entity?: string
      predicate?: string
      environment_alias?: string | null
      usage_scenario?: string[]
      keywords?: string[]
      source?: string | null
      timeliness?: string
    },
  ) =>
    request<{ workspace_id: string; outcome: string }>(
      `/api/workspaces/${workspaceId}/memories`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
    confirmMemory: (workspaceId: string, memoryId: string, revisionId?: string | null) =>
    request<MemoryInfo>(
      `/api/workspaces/${workspaceId}/memories/${memoryId}/confirm`,
      {
        method: 'POST',
        body: JSON.stringify({ revision_id: revisionId ?? null }),
      },
    ),
    forgetMemory: (workspaceId: string, memoryId: string) =>
    request<{ id: string; forgotten: boolean }>(
      `/api/workspaces/${workspaceId}/memories/${memoryId}/forget`,
      { method: 'POST' },
    ),
    resolveMemoryIntent: (payload: {
      scope_id: string
      text: string
      confirm?: boolean
      target_ids?: string[]
    }) =>
    request<MemoryIntentResult>('/api/memory/intent', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    memoryStatus: (workspaceId: string) =>
    request<MemoryStatusInfo>(`/api/workspaces/${workspaceId}/memory-status`),
    memoryCoreStats: (workspaceId: string) =>
    request<MemoryCoreStatsInfo>(`/api/workspaces/${workspaceId}/memories/stats`),
    memoryMirrorStatus: (workspaceId: string) =>
    request<MemoryMirrorStatusInfo>(`/api/workspaces/${workspaceId}/memories/mirror`),
    resolveMirrorConflict: (workspaceId: string, memoryId: string, choose: 'db' | 'md') =>
    request<{ resolved: boolean; memory: MemoryInfo | null }>(
      `/api/workspaces/${workspaceId}/memories/${memoryId}/mirror/resolve`,
      { method: 'POST', body: JSON.stringify({ choose }) },
    ),
    listShortTermMemories: (
    workspaceId: string,
    options: { query?: string; limit?: number } = {},
  ) => {
    const params = new URLSearchParams()
    if (options.query) params.set('query', options.query)
    if (options.limit) params.set('limit', String(options.limit))
    const suffix = params.toString() ? `?${params.toString()}` : ''
    return request<{ workspace_id: string; items: ShortTermMemoryInfo[] }>(
      `/api/workspaces/${workspaceId}/memories/short-term${suffix}`,
    )
  },
    searchProjectContext: (
    workspaceId: string,
    payload: {
      query: string
      types?: Array<'memory' | 'knowledge' | 'history'>
      limit?: number
      per_type_limit?: number
      environment_alias?: string | null
    },
    signal?: AbortSignal,
  ) =>
    request<ProjectContextResult>(
      `/api/workspaces/${workspaceId}/context/search`,
      { method: 'POST', body: JSON.stringify(payload), signal },
    ),
    listLibrary: (kind?: 'prompt' | 'skill') =>
    request<LibraryItemInfo[]>(`/api/library${kind ? `?kind=${kind}` : ''}`),
    createLibraryItem: (payload: {
    kind: 'prompt' | 'skill'
    name: string
    content: string
    description?: string
  }) =>
    request<LibraryItemInfo>('/api/library', { method: 'POST', body: JSON.stringify(payload) }),
    updateLibraryItem: (
    itemId: string,
    payload: { name?: string; content?: string; description?: string },
  ) =>
    request<LibraryItemInfo>(`/api/library/${itemId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
    publishLibraryItem: (itemId: string) =>
    request<LibraryVersionInfo>(`/api/library/${itemId}/publish`, { method: 'POST' }),
    deleteLibraryItem: (itemId: string) =>
    request<{ id: string; deleted: boolean }>(`/api/library/${itemId}`, { method: 'DELETE' }),
    listSkillPresets: () => request<SkillPresetInfo[]>('/api/skill-presets'),
    installSkillPreset: (presetId: string) =>
    request<{ item: LibraryItemInfo; created: boolean }>(
      `/api/skill-presets/${presetId}/install`,
      { method: 'POST' },
    ),
    listAgents: () => request<AgentInfo[]>('/api/agents'),
    listNotificationChannels: () =>
    request<NotificationChannelInfo[]>('/api/notifications/channels'),
    createNotificationChannel: (payload: {
    name: string
    kind: 'dingtalk' | 'wecom' | 'feishu' | 'slack' | 'email' | 'webhook'
    config: Record<string, unknown>
    events: string[]
    enabled: boolean
  }) =>
    request<NotificationChannelInfo>('/api/notifications/channels', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    updateNotificationChannel: (
    channelId: string,
    payload: {
      name?: string
      kind?: 'dingtalk' | 'wecom' | 'feishu' | 'slack' | 'email' | 'webhook'
      config?: Record<string, unknown>
      events?: string[]
      enabled?: boolean
    },
  ) =>
    request<NotificationChannelInfo>(`/api/notifications/channels/${channelId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
    deleteNotificationChannel: (channelId: string) =>
    request<{ id: string; deleted: boolean }>(
      `/api/notifications/channels/${channelId}`,
      { method: 'DELETE' },
    ),
    testNotificationChannel: (channelId: string) =>
    request<{ ok: boolean; message: string }>(
      `/api/notifications/channels/${channelId}/test`,
      { method: 'POST' },
    ),
    listNotificationRoutes: () =>
    request<NotificationRouteInfo[]>('/api/notifications/routes'),
    createNotificationRoute: (payload: {
    name: string
    workspace_id?: string | null
    server_id?: string | null
    events: string[]
    min_severity: 'info' | 'warning' | 'critical'
    metric_glob?: string | null
    channel_ids: string[]
    enabled: boolean
  }) =>
    request<NotificationRouteInfo>('/api/notifications/routes', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    updateNotificationRoute: (
    routeId: string,
    payload: {
      name?: string
      workspace_id?: string | null
      server_id?: string | null
      events?: string[]
      min_severity?: 'info' | 'warning' | 'critical'
      metric_glob?: string | null
      channel_ids?: string[]
      enabled?: boolean
    },
  ) =>
    request<NotificationRouteInfo>(`/api/notifications/routes/${routeId}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
    deleteNotificationRoute: (routeId: string) =>
    request<{ id: string; deleted: boolean }>(
      `/api/notifications/routes/${routeId}`,
      { method: 'DELETE' },
    ),
    listNotificationDeliveries: (params?: { limit?: number; event?: string }) => {
      const query = new URLSearchParams()
      if (params?.limit) query.set('limit', String(params.limit))
      if (params?.event) query.set('event', params.event)
      const suffix = query.toString() ? `?${query.toString()}` : ''
      return request<NotificationDeliveryInfo[]>(
        `/api/notifications/deliveries${suffix}`,
      )
    },
    retryNotificationDelivery: (deliveryId: string) =>
    request<NotificationDeliveryInfo>(
      `/api/notifications/deliveries/${deliveryId}/retry`,
      { method: 'POST' },
    ),
    listScheduledTasks: () =>
    request<ScheduledTaskInfo[]>('/api/scheduled-tasks'),
    createScheduledTask: (payload: ScheduledTaskPayload) =>
    request<ScheduledTaskInfo>('/api/scheduled-tasks', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    updateScheduledTask: (
    taskId: string,
    payload: Partial<ScheduledTaskPayload>,
  ) =>
    request<ScheduledTaskInfo>(`/api/scheduled-tasks/${taskId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
    deleteScheduledTask: (taskId: string) =>
    request<{ id: string; deleted: boolean }>(`/api/scheduled-tasks/${taskId}`, {
      method: 'DELETE',
    }),
    runScheduledTask: (taskId: string) =>
    request<{ task_id: string; run_id: string; session_id: string; status: string }>(
      `/api/scheduled-tasks/${taskId}/run`,
      { method: 'POST' },
    ),
    listScheduledTaskRuns: (taskId: string) =>
    request<ScheduledRunInfo[]>(`/api/scheduled-tasks/${taskId}/runs`),
    getToolCatalog: () => request<ToolCatalogInfo>('/api/tools/catalog'),
    createAgent: (payload: {
    name: string
    description?: string
    draft_config: Record<string, unknown>
  }) =>
    request<AgentInfo>('/api/agents', { method: 'POST', body: JSON.stringify(payload) }),
    updateAgent: (
    agentId: string,
    payload: { name?: string; description?: string; draft_config?: Record<string, unknown> },
  ) =>
    request<AgentInfo>(`/api/agents/${agentId}`, { method: 'PUT', body: JSON.stringify(payload) }),
    publishAgent: (agentId: string) =>
    request<AgentVersionInfo>(`/api/agents/${agentId}/publish`, { method: 'POST' }),
    deleteAgent: (agentId: string) =>
    request<{ id: string; deleted: boolean }>(`/api/agents/${agentId}`, { method: 'DELETE' }),
    getUsageSummary: (days = 7, tzOffset = 0) =>
      request<UsageSummary>(
        `/api/usage/summary?days=${days}&tz_offset=${tzOffset}`,
      ),
    getUsageAlerts: () => request<UsageAlerts>('/api/usage/alerts'),
    listAuditLogs: (params: AuditLogFilters & { page?: number; limit?: number } = {}) =>
    request<AuditLogPage>(`/api/audit-logs?${auditQuery(params)}`),
    getAuditLog: (auditId: string) =>
    request<AuditLogInfo>(`/api/audit-logs/${encodeURIComponent(auditId)}`),
    exportAuditLogs: async (
    format: 'jsonl' | 'csv',
    params: AuditLogFilters = {},
  ): Promise<Blob> => {
    const response = await authFetch(
      `/api/audit-logs/export?${auditQuery({ ...params, format })}`,
    )
    if (!response.ok) {
      throw new Error(`${response.status} ${await response.text()}`)
    }
    return response.blob()
  },
    listEvaluations: () => request<EvalRunInfo[]>('/api/evaluations'),
    getEvaluation: (evalRunId: string) =>
    request<{ run: EvalRunInfo; results: EvalResultInfo[] }>(`/api/evaluations/${evalRunId}`),
    getSettingsStatus: () => request<SettingsStatus>('/api/settings/status'),
    listModelProviders: () => request<ModelProviderInfo[]>('/api/settings/model-providers'),
    createModelProvider: (payload: ModelProviderPayload) =>
    request<ModelProviderInfo>('/api/settings/model-providers', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    updateModelProvider: (providerId: string, payload: Partial<ModelProviderPayload>) =>
    request<ModelProviderInfo>(`/api/settings/model-providers/${providerId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
    deleteModelProvider: (providerId: string) =>
    request<{ id: string; deleted: boolean }>(`/api/settings/model-providers/${providerId}`, {
      method: 'DELETE',
    }),
    setDefaultModelProvider: (providerId: string) =>
    request<ModelProviderInfo>(`/api/settings/model-providers/${providerId}/set-default`, {
      method: 'POST',
    }),
    detectModelProvider: (providerId: string) =>
    request<ModelProviderInfo>(`/api/settings/model-providers/${providerId}/detect`, {
      method: 'POST',
    }),
    listProviderModels: (providerId: string) =>
    request<ProviderModelInfo[]>(
      `/api/settings/model-providers/${providerId}/models`,
    ),
    fetchProviderModels: (providerId: string) =>
    request<ProviderModelFetchResult>(
      `/api/settings/model-providers/${providerId}/models/fetch`,
      { method: 'POST' },
    ),
    fetchModelCandidates: (payload: ModelCandidatesFetchRequest) =>
    request<ProviderModelFetchResult>('/api/settings/model-candidates/fetch', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    addProviderModels: (providerId: string, models: ProviderModelPayload[]) =>
    request<{
      added: ProviderModelInfo[]
      skipped: { model_id: string; reason: string }[]
      provider: ModelProviderInfo
    }>(`/api/settings/model-providers/${providerId}/models`, {
      method: 'POST',
      body: JSON.stringify({ models }),
    }),
    updateProviderModel: (entryId: string, payload: Partial<ProviderModelPayload>) =>
    request<ProviderModelInfo>(`/api/settings/model-entries/${entryId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
    deleteProviderModel: (entryId: string) =>
    request<{ id: string; deleted: boolean }>(
      `/api/settings/model-entries/${entryId}`,
      { method: 'DELETE' },
    ),
    testProviderModel: (entryId: string) =>
    request<ProviderModelTestResult>(
      `/api/settings/model-entries/${entryId}/test`,
      { method: 'POST' },
    ),
    setDefaultProviderModel: (entryId: string) =>
    request<ProviderModelInfo>(
      `/api/settings/model-entries/${entryId}/set-default`,
      { method: 'POST' },
    ),
    testModelProvider: (providerId: string) =>
    request<ProviderTestResult>(`/api/settings/model-providers/${providerId}/test`, {
      method: 'POST',
    }),
    scanModelImports: () =>
    request<ModelImportScanResult>('/api/settings/model-imports'),
    applyModelImports: (ids: string[]) =>
    request<ModelImportApplyResult>('/api/settings/model-imports/import', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    }),
    exportOtpBackup: async (password: string): Promise<Blob> => {
    const response = await authFetch(
      '/api/settings/otp-credentials/export-backup',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      },
    )
    if (!response.ok) {
      throw new Error(`${response.status} ${await response.text()}`)
    }
    return response.blob()
  },
    listCustomTools: () => request<CustomToolInfo[]>('/api/settings/custom-tools'),
    createCustomTool: (payload: CustomToolPayload) =>
    request<CustomToolInfo>('/api/settings/custom-tools', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    updateCustomTool: (toolId: string, payload: Partial<CustomToolPayload>) =>
    request<CustomToolInfo>(`/api/settings/custom-tools/${toolId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
    deleteCustomTool: (toolId: string) =>
    request<{ id: string; deleted: boolean }>(`/api/settings/custom-tools/${toolId}`, {
      method: 'DELETE',
    }),
    testCustomTool: (toolId: string, argumentsPayload: Record<string, unknown>) =>
    request<CustomToolTestResult>(`/api/settings/custom-tools/${toolId}/test`, {
      method: 'POST',
      body: JSON.stringify({ arguments: argumentsPayload }),
    }),
    listMcpServers: () => request<McpServerInfo[]>('/api/settings/mcp-servers'),
    createMcpServer: (payload: McpServerPayload) =>
    request<McpServerInfo>('/api/settings/mcp-servers', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    updateMcpServer: (serverId: string, payload: Partial<McpServerPayload>) =>
    request<McpServerInfo>(`/api/settings/mcp-servers/${serverId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
    duplicateMcpServer: (serverId: string, name: string) =>
    request<McpServerInfo>(`/api/settings/mcp-servers/${serverId}/duplicate`, {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),
    deleteMcpServer: (serverId: string) =>
    request<{ id: string; deleted: boolean }>(`/api/settings/mcp-servers/${serverId}`, {
      method: 'DELETE',
    }),
    discoverMcpTools: (serverId: string) =>
    request<McpToolInfo[]>(`/api/settings/mcp-servers/${serverId}/discover`, {
      method: 'POST',
    }),
    listMcpPresets: () => request<McpPresetInfo[]>('/api/settings/mcp-presets'),
    installMcpPreset: (
    presetId: string,
    payload: { name?: string; values: Record<string, string> },
  ) =>
    request<McpServerInfo>(`/api/settings/mcp-presets/${presetId}/install`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    getEmbeddingSettings: () =>
    request<EmbeddingSettingsInfo>('/api/settings/embedding'),
    updateEmbeddingSettings: (payload: EmbeddingSettingsPayload) =>
    request<EmbeddingSettingsInfo>('/api/settings/embedding', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
    testEmbeddingSettings: (payload: { base_url?: string; model?: string; api_key?: string }) =>
    request<EmbeddingTestResult>('/api/settings/embedding/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    getLocalSettings: () => request<LocalSettingsInfo>('/api/settings/local'),
    pickLocalFolder: () =>
      request<{ paths: string[] }>('/api/settings/local/pick-folder', {
        method: 'POST',
      }),
    updateLocalSettings: (payload: LocalSettingsInfo) =>
    request<LocalSettingsInfo>('/api/settings/local', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
    getSettingsDefaults: () => request<SettingsDefaults>('/api/settings/defaults'),
    updateSettingsDefaults: (payload: Partial<SettingsDefaults>) =>
    request<SettingsDefaults>('/api/settings/defaults', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
    getProxySettings: () => request<ProxySettingsInfo>('/api/settings/proxy'),
    updateProxySettings: (payload: ProxySettingsPayload) =>
    request<ProxySettingsInfo>('/api/settings/proxy', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
    testProxySettings: (payload: ProxySettingsPayload & { target_url?: string }) =>
    request<ProxyTestResult>('/api/settings/proxy/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    eventsUrl: (runId: string) => withBase(`/api/runs/${runId}/events`)
}
