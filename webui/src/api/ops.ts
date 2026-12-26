import { request } from './client'
import type { AccessNodeInfo, AccessNodePayload, ApprovalInfo, CommandPolicyDraft, CommandPolicyMatcher, CommandPolicyObservability, CommandPolicyPayload, CommandPolicyPreview, CommandPolicyRuleInfo, CommandPolicyRulePayload, CommandPolicyTestResult, ConnectSessionSpec, ConnectionGroupInfo, ConnectionLinkInfo, ConnectionLinkPayload, ExternalToolAction, ExternalToolAvailability, ExternalToolCategory, ExternalToolDefinition, ExternalToolLaunchResult, ExternalToolPreset, ExternalToolsConfig, InteractionProfileInfo, InteractionProfilePayload, InteractionRecording, InteractionRecordingStart, LeaseInfo, OtpCredentialInfo, OtpCredentialPayload, OtpImportResult, ServerTargetInfo, ServerTargetPayload, ServerTestBatchResult, ServerTestResult, SshConfigHostList, SshConfigImportResult } from './types'

const legacyOpsApi = {
    getExternalToolsConfig: () =>
    request<ExternalToolsConfig>('/api/external-tools/config'),
    selectExternalToolPath: () =>
    request<{ path: string | null }>('/api/external-tools/select-path', {
      method: 'POST',
    }),
    listExternalToolPresets: () =>
    request<{
      presets: ExternalToolPreset[]
      availability: ExternalToolAvailability
    }>('/api/external-tools/presets'),
    saveExternalToolsConfig: (payload: {
    tools: ExternalToolDefinition[]
    defaults: Record<ExternalToolCategory, string>
  }) =>
    request<ExternalToolsConfig>('/api/external-tools/config', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
    launchExternalTool: (payload: {
    action: ExternalToolAction
    workspace_id?: string
    folder_index?: number
    server_target_id?: string
    environment_alias?: string
    dry_run?: boolean
  }) =>
    request<ExternalToolLaunchResult>('/api/external-tools/launch', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    getCommandPolicy: () => request<CommandPolicyPayload>('/api/settings/command-policy'),
    getActiveCommandPolicyLeases: () =>
      request<LeaseInfo[]>('/api/settings/command-policy/leases'),
    getCommandPolicyObservability: (days = 7) =>
    request<CommandPolicyObservability>(
      `/api/settings/command-policy/observability?days=${days}`,
    ),
    updateCommandPolicyEnforcement: (payload: {
    enforcement?: 'enforce' | 'observe'
    strict?: boolean
    enabled?: boolean
  }) =>
    request<{ revision: number; enforcement: 'enforce' | 'observe'; strict: boolean; enabled: boolean }>(
      '/api/settings/command-policy/enforcement',
      { method: 'PATCH', body: JSON.stringify(payload) },
    ),
    createCommandPolicyRule: (payload: CommandPolicyRulePayload) =>
    request<CommandPolicyRuleInfo>('/api/settings/command-policy/rules', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    updateCommandPolicyRule: (ruleId: string, payload: Partial<CommandPolicyRulePayload>) =>
    request<CommandPolicyRuleInfo>(
      `/api/settings/command-policy/rules/${encodeURIComponent(ruleId)}`,
      { method: 'PATCH', body: JSON.stringify(payload) },
    ),
    toggleCommandPolicyRule: (ruleId: string, enabled: boolean) =>
    request<CommandPolicyRuleInfo>(
      `/api/settings/command-policy/rules/${encodeURIComponent(ruleId)}/toggle?enabled=${enabled}`,
      { method: 'POST' },
    ),
    deleteCommandPolicyRule: (ruleId: string) =>
    request<{ deleted: boolean }>(
      `/api/settings/command-policy/rules/${encodeURIComponent(ruleId)}`,
      { method: 'DELETE' },
    ),
    draftCommandPolicy: (payload: {
      text: string
      sample_commands?: string[]
      host_scope?: { aliases?: string[] }
      provider_id?: string | null
      model_id?: string | null
    }) =>
      request<CommandPolicyDraft>('/api/settings/command-policy/draft', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    previewCommandPolicy: (payload: {
      rules: unknown[]
      sample_commands?: string[]
      include_recent?: boolean
      host?: string | null
    }) =>
      request<CommandPolicyPreview>('/api/settings/command-policy/preview', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    createCommandPolicyRulesBatch: (payload: {
      group_name: string
      enabled: boolean
      description?: string | null
      rules: Array<{
        name: string
        effect: 'deny'
        tools?: string[]
        host_scope?: { aliases?: string[] }
        matcher: CommandPolicyMatcher
        reason: string
      }>
    }) =>
      request<{
        group_id: string | null
        group_name: string
        enabled: boolean
        warnings: string[]
        rules: CommandPolicyRuleInfo[]
      }>('/api/settings/command-policy/rules/batch', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    toggleCommandPolicyGroup: (groupId: string, enabled: boolean) =>
      request<{ group_id: string; enabled: boolean; rules: CommandPolicyRuleInfo[] }>(
        `/api/settings/command-policy/groups/${encodeURIComponent(groupId)}/toggle`,
        { method: 'POST', body: JSON.stringify({ enabled }) },
      ),
    deleteCommandPolicyGroup: (groupId: string) =>
      request<{ group_id: string; deleted: number }>(
        `/api/settings/command-policy/groups/${encodeURIComponent(groupId)}`,
        { method: 'DELETE' },
      ),
    testCommandPolicy: (payload: {
    command?: string
    host?: string | null
    service?: string | null
    arguments?: Record<string, unknown>
    tool?: string
    mode?: 'full' | 'auto' | 'always_ask'
    unattended?: boolean
  }) =>
    request<CommandPolicyTestResult>('/api/settings/command-policy/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    listServerTargets: () => request<ServerTargetInfo[]>('/api/settings/servers'),
    createServerTarget: (payload: ServerTargetPayload) =>
    request<ServerTargetInfo>('/api/settings/servers', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    updateServerTarget: (targetId: string, payload: Partial<ServerTargetPayload>) =>
    request<ServerTargetInfo>(`/api/settings/servers/${targetId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
    deleteServerTarget: (targetId: string) =>
    request<{ id: string; deleted: boolean }>(`/api/settings/servers/${targetId}`, {
      method: 'DELETE',
    }),
    listOtpCredentials: (includeCode = false) =>
    request<OtpCredentialInfo[]>(
      `/api/settings/otp-credentials?include_code=${includeCode}`,
    ),
    createOtpCredential: (payload: OtpCredentialPayload) =>
    request<OtpCredentialInfo>('/api/settings/otp-credentials', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    updateOtpCredential: (
    credentialId: string,
    payload: Partial<OtpCredentialPayload>,
  ) =>
    request<OtpCredentialInfo>(
      `/api/settings/otp-credentials/${credentialId}`,
      { method: 'PUT', body: JSON.stringify(payload) },
    ),
    deleteOtpCredential: (credentialId: string) =>
    request<{ id: string; deleted: boolean }>(
      `/api/settings/otp-credentials/${credentialId}`,
      { method: 'DELETE' },
    ),
    getOtpCode: (credentialId: string) =>
    request<{ id: string; code: string; remaining_seconds: number; period: number }>(
      `/api/settings/otp-credentials/${credentialId}/code`,
    ),
    importOtpCredentials: (uris: string[]) =>
    request<OtpImportResult>('/api/settings/otp-credentials/import', {
      method: 'POST',
      body: JSON.stringify({ uris }),
    }),
    importOtpBackup: (data: Record<string, unknown>, password: string) =>
    request<OtpImportResult>('/api/settings/otp-credentials/import-backup', {
      method: 'POST',
      body: JSON.stringify({ data, password }),
    }),
    exportOtpUri: (credentialId: string) =>
    request<{ uri: string }>(
      `/api/settings/otp-credentials/${credentialId}/uri`,
    ),
    testServerTarget: (targetId: string) =>
    request<ServerTestResult>(`/api/settings/servers/${targetId}/test`, {
      method: 'POST',
    }),
    testAllServerTargets: () =>
    request<ServerTestBatchResult>('/api/settings/servers/test-all', {
      method: 'POST',
    }),
    connectServerTarget: (
    targetId: string,
    options?: { launch?: boolean; linkId?: string | null },
  ) =>
    request<ConnectSessionSpec>(`/api/settings/servers/${targetId}/connect`, {
      method: 'POST',
      body: JSON.stringify({
        launch: options?.launch ?? true,
        link_id: options?.linkId ?? null,
      }),
    }),
    startInteractionRecording: (targetId: string, options?: { launch?: boolean }) =>
    request<InteractionRecordingStart>(
      `/api/settings/servers/${targetId}/recordings`,
      {
        method: 'POST',
        body: JSON.stringify({ launch: options?.launch ?? true }),
      },
    ),
    getInteractionRecording: (recordingId: string) =>
    request<InteractionRecording>(
      `/api/settings/interaction-recordings/${recordingId}`,
    ),
    listInteractionProfiles: () =>
    request<InteractionProfileInfo[]>('/api/settings/interaction-profiles'),
    createInteractionProfile: (payload: InteractionProfilePayload) =>
    request<InteractionProfileInfo>('/api/settings/interaction-profiles', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    updateInteractionProfile: (
    profileId: string,
    payload: Partial<InteractionProfilePayload>,
  ) =>
    request<InteractionProfileInfo>(
      `/api/settings/interaction-profiles/${profileId}`,
      { method: 'PUT', body: JSON.stringify(payload) },
    ),
    deleteInteractionProfile: (profileId: string) =>
    request<{ id: string; deleted: boolean }>(
      `/api/settings/interaction-profiles/${profileId}`,
      { method: 'DELETE' },
    ),
    listSshConfigHosts: () =>
    request<SshConfigHostList>('/api/settings/ssh-config/hosts'),
    importSshConfig: (aliases: string[], groupName?: string | null) =>
    request<SshConfigImportResult>('/api/settings/ssh-config/import', {
      method: 'POST',
      body: JSON.stringify({
        aliases,
        group_name: groupName ?? null,
      }),
    }),
    listAccessNodes: () => request<AccessNodeInfo[]>('/api/settings/access-nodes'),
    createAccessNode: (payload: AccessNodePayload) =>
    request<AccessNodeInfo>('/api/settings/access-nodes', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    updateAccessNode: (nodeId: string, payload: Partial<AccessNodePayload>) =>
    request<AccessNodeInfo>(`/api/settings/access-nodes/${nodeId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
    deleteAccessNode: (nodeId: string) =>
    request<{ id: string; deleted: boolean }>(
      `/api/settings/access-nodes/${nodeId}`,
      { method: 'DELETE' },
    ),
    listConnections: () =>
    request<ConnectionLinkInfo[]>('/api/settings/connections'),
    createConnection: (payload: ConnectionLinkPayload) =>
    request<ConnectionLinkInfo>('/api/settings/connections', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
    updateConnection: (
    linkId: string,
    payload: Partial<ConnectionLinkPayload>,
  ) =>
    request<ConnectionLinkInfo>(`/api/settings/connections/${linkId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
    deleteConnection: (linkId: string) =>
    request<{ id: string; deleted: boolean }>(
      `/api/settings/connections/${linkId}`,
      { method: 'DELETE' },
    ),
    testConnection: (linkId: string) =>
    request<ServerTestResult>(`/api/settings/connections/${linkId}/test`, {
      method: 'POST',
    }),
    listConnectionGroups: () =>
    request<ConnectionGroupInfo[]>('/api/settings/connection-groups'),
    renameConnectionGroup: (fromName: string, toName: string) =>
    request<{
      from_name: string
      to_name: string
      updated: number
      groups: ConnectionGroupInfo[]
    }>('/api/settings/connection-groups/rename', {
      method: 'POST',
      body: JSON.stringify({ from_name: fromName, to_name: toName }),
    }),
    deleteConnectionGroup: (name: string) =>
    request<{
      name: string
      updated: number
      groups: ConnectionGroupInfo[]
    }>('/api/settings/connection-groups/delete', {
      method: 'POST',
      body: JSON.stringify({ name }),
    })
}

export interface OpsResourceInfo {
  id: string
  workspace_id: string
  resource_type: string
  resource_id: string
  environment: string | null
  role: string | null
  enabled: boolean
  created_at: string | null
}

export interface OpsJobInfo {
  id: string
  workspace_id: string | null
  job_type: string
  scope_type: string
  scope_id: string | null
  status: string
  progress: Record<string, unknown>
  result: Record<string, unknown> | null
  error: string | null
  created_at: string | null
  started_at: string | null
  finished_at: string | null
}

export interface OpsWikiPageInfo {
  id: string
  workspace_id: string
  scope_type: string
  scope_id: string
  category: string
  title: string
  current_version: number
  freshness_at: string | null
  updated_at: string | null
  content_md?: string
  content_json?: Record<string, unknown>
}

export interface OpsWikiPageDetail extends OpsWikiPageInfo {
  content_md: string
  note_md: string
  versions: {
    version: number
    content_hash: string
    content_json?: Record<string, unknown> | null
    source_json?: Record<string, unknown> | null
    change_kind: string
    pinned: boolean
    created_at: string | null
  }[]
}

export interface OpsWikiVersionDetail {
  page_id: string
  version: number
  content_md: string
  content_hash: string
  content_json?: Record<string, unknown> | null
  source_json?: Record<string, unknown> | null
  change_kind: string
  pinned: boolean
  created_at: string | null
}

export interface OpsBackupInfo {
  id: string
  workspace_id: string
  server_id: string
  source_path: string
  backup_path: string
  kind: string
  destination: string
  size_bytes: number
  sha256: string
  version: number
  pinned: boolean
  status: string
  created_at: string | null
  expires_at: string | null
}

export interface OpsBackupRuleInfo {
  id: string
  scope: string
  workspace_id: string | null
  server_id: string | null
  path_glob: string | null
  kind: string
  destination: string
  name_pattern: string
  max_size_bytes: number
  retention_versions: number
  retention_days: number
  priority: number
  enabled: boolean
  created_at: string | null
  updated_at: string | null
}

export interface OpsBackupRulePayload {
  workspace_id?: string | null
  server_id?: string | null
  path_glob?: string | null
  kind: 'auto' | 'text' | 'artifact'
  destination: 'auto' | 'local' | 'same_dir'
  name_pattern?: string
  max_size_bytes?: number
  retention_versions: number
  retention_days: number
  priority?: number
  enabled: boolean
}

export interface OpsActionPayload {
  workspace_id: string
  server_id: string
  action: 'backup' | 'restore' | 'delete' | 'cleanup'
  backup_id?: string
  path?: string
}

export interface OpsActionRequestResult {
  approval: ApprovalInfo
  tool: string
  arguments: Record<string, unknown>
  summary: string
}

export interface OpsActionResult {
  ok: boolean
  content: string
  approval: ApprovalInfo
}

export interface OpsCleanupPlanItem {
  backup_id: string
  version: number
  path: string
  size_bytes: number
  reason: string
}

export interface OpsCleanupPlan {
  items: OpsCleanupPlanItem[]
  total_bytes: number
}

export interface OpsMetricInfo {
  metric: string
  dimensions: Record<string, unknown>
  value: number
  unit: string | null
  observed_at: string | null
}

export interface OpsAlertInfo {
  id: string
  workspace_id: string
  server_id: string
  rule_id: string
  rule_name: string | null
  metric: string
  dimensions: Record<string, unknown>
  severity: string
  condition_state: string
  workflow_state: string
  value: number | null
  threshold: number
  first_fired_at: string | null
  last_fired_at: string | null
  last_value_at: string | null
  recovered_at: string | null
  notification_count: number
  escalation_level?: number
  last_escalated_at?: string | null
  diagnostic_run_id: string | null
  last_diagnosed_at: string | null
}

export interface OpsAlertDiagnostic {
  run_id: string
  session_id: string
  status: string
  answer_preview: string | null
  error: string | null
  finished_at: string | null
}

export interface OpsAlertDetail extends OpsAlertInfo {
  diagnostic: OpsAlertDiagnostic | null
}

export interface OpsServerMonitoring {
  server_id: string
  last_sample_at: string | null
  metrics: OpsMetricInfo[]
  alerts: OpsAlertInfo[]
}

export interface OpsAlertRuleInfo {
  id: string
  workspace_id: string | null
  server_id: string | null
  path_glob: string | null
  name: string
  metric: string
  comparator: string
  threshold: number
  recovery_threshold: number | null
  consecutive: number
  severity: string
  enabled: boolean
  builtin: boolean
  created_at: string | null
  updated_at: string | null
}

export interface OpsAlertRulePayload {
  name: string
  metric: string
  comparator: '>' | '>='
  threshold: number
  recovery_threshold?: number | null
  consecutive: number
  severity: 'info' | 'warning' | 'critical'
  enabled: boolean
  workspace_id?: string | null
  server_id?: string | null
  path_glob?: string | null
}

export interface OpsMonitoringInfo {
  enabled: boolean
  rules: OpsAlertRuleInfo[]
  servers: OpsServerMonitoring[]
  alerts: OpsAlertInfo[]
}

export interface OpsMonitoringSettings {
  enabled: boolean
  runtime_enabled: boolean
  env_enabled: boolean
  interval_seconds: number
}

export interface OpsMetricTrendPoint {
  bucket_start: string | null
  value_avg: number
  value_min: number
  value_max: number
  sample_count: number
}

export interface OpsMetricTrend {
  workspace_id: string
  server_id: string
  metric: string
  bucket: string
  hours: number
  last_sample_at: string | null
  gap_seconds: number | null
  stale: boolean
  sample_interval_seconds: number
  points: OpsMetricTrendPoint[]
}

export interface OpsSampleResult {
  workspace_id: string
  servers: string[]
  sample_count: number
  transitions: number
  notifications: number
  errors: { server_id: string; error: string }[]
}

export interface OpsAlertEscalationInfo {
  id: string
  name: string
  workspace_id: string | null
  scope: 'global' | 'project'
  after_minutes: number
  channel_ids: string[]
  enabled: boolean
  created_at: string | null
  updated_at: string | null
}

export interface OpsMonitorSourceInfo {
  id: string
  name: string
  kind: 'prometheus' | 'zabbix'
  base_url: string
  workspace_id: string
  queries: Record<string, string>
  instance_map: Record<string, string>
  enabled: boolean
  token_set: boolean
  last_status: string | null
  last_error: string | null
  last_checked_at: string | null
  created_at: string | null
  updated_at: string | null
}

export interface OpsMonitorSourceTestResult {
  ok: boolean
  checks: {
    metric: string
    ok: boolean
    series?: number
    error?: string
    sample?: Record<string, unknown>[]
  }[]
}

export interface OpsMonitorSourcePayload {
  name: string
  workspace_id: string
  kind?: 'prometheus' | 'zabbix'
  base_url: string
  token?: string | null
  queries: Record<string, string>
  instance_map: Record<string, string>
  enabled?: boolean
}

export type OpsDataSourceKind = 'postgres' | 'mysql' | 'sqlite' | 'redis'

export interface OpsDataSourceInfo {
  id: string
  name: string
  kind: OpsDataSourceKind
  kind_label: string
  endpoint: string
  port: number | null
  database: string | null
  username: string | null
  options: Record<string, unknown>
  workspace_id: string
  server_id: string | null
  enabled: boolean
  read_only: boolean
  password_set: boolean
  last_status: string | null
  last_error: string | null
  last_checked_at: string | null
  created_at: string | null
  updated_at: string | null
}

export interface OpsDataSourcePayload {
  name: string
  workspace_id: string
  kind: OpsDataSourceKind
  endpoint: string
  port?: number | null
  database?: string | null
  username?: string | null
  password?: string | null
  options?: Record<string, unknown>
  server_id?: string | null
  enabled?: boolean
}

export interface OpsDataSourceTestResult {
  ok: boolean
  kind: string
  latency_ms: number
  columns: string[]
  row_count: number
}

export interface OpsDataSourceQueryResult {
  execution_id: string
  kind: string
  columns: string[]
  rows: unknown[][]
  row_count: number
  truncated: boolean
  elapsed_ms: number
  statement: string
}

export interface OpsQueryExecutionInfo {
  id: string
  data_source_id: string
  workspace_id: string
  kind: string
  statement: string
  params_digest: string | null
  status: string
  row_count: number
  elapsed_ms: number
  truncated: boolean
  error: string | null
  actor_id: string
  created_at: string | null
}

export interface OpsDataSourceMetricSummary {
  total: number
  succeeded: number
  failed: number
  success_rate: number | null
  avg_elapsed_ms: number | null
  p50_elapsed_ms: number | null
  p95_elapsed_ms: number | null
  max_elapsed_ms: number | null
  slow_count: number
  truncated_count: number
  rows_returned: number
}

export interface OpsDataSourceMetricPoint {
  bucket_start: string
  total: number
  succeeded: number
  failed: number
  avg_elapsed_ms: number | null
  p95_elapsed_ms: number | null
  rows_returned: number
}

export interface OpsDataSourceTopStatement {
  statement: string
  count: number
  failed: number
  avg_elapsed_ms: number | null
  p95_elapsed_ms: number | null
}

export interface OpsDataSourceMetrics {
  data_source_id: string
  workspace_id: string
  kind: string
  hours: number
  bucket_seconds: number
  window_start: string | null
  window_end: string | null
  summary: OpsDataSourceMetricSummary
  trend: OpsDataSourceMetricPoint[]
  top_statements: OpsDataSourceTopStatement[]
  last_success_at: string | null
  last_error_at: string | null
  last_error: string | null
  slow_threshold_ms: number
}

export interface OpsWorkspaceDataSourceMetrics {
  workspace_id: string
  hours: number
  window_start: string | null
  window_end: string | null
  summary: OpsDataSourceMetricSummary
  sources: (OpsDataSourceMetricSummary & {
    data_source_id: string
    name: string
    kind: string
    enabled: boolean
    last_status: string | null
  })[]
  slow_threshold_ms: number
}

export type OpsChangeStatus =
  | 'draft'
  | 'awaiting_approval'
  | 'executing'
  | 'verifying'
  | 'succeeded'
  | 'failed'
  | 'executing_unknown'
  | 'rollback_required'
  | 'awaiting_rollback_approval'
  | 'rolling_back'
  | 'rollback_verified'
  | 'cancelled'

export type OpsChangeStepKind = 'forward' | 'verify' | 'rollback'

export interface OpsChangeStepInfo {
  id: string
  change_id: string
  sequence: number
  kind: OpsChangeStepKind
  tool_name: string
  arguments: Record<string, unknown>
  summary: string
  host: string | null
  status: string
  approval_id: string | null
  result_content: string | null
  error: string | null
  read_only: boolean
  started_at: string | null
  finished_at: string | null
  created_at: string | null
}

export interface OpsChangeInfo {
  id: string
  workspace_id: string
  title: string
  summary: string | null
  source: string
  status: OpsChangeStatus | string
  risk_level: string
  impact: string | null
  policy_revision: number | null
  correlation_id: string | null
  created_by: string
  error: string | null
  started_at: string | null
  finished_at: string | null
  created_at: string | null
  updated_at: string | null
  steps: OpsChangeStepInfo[]
}

export interface OpsChangeStepPayload {
  kind: OpsChangeStepKind
  tool_name: string
  arguments: Record<string, unknown>
  summary?: string | null
}

export interface OpsChangePayload {
  workspace_id: string
  title: string
  summary?: string | null
  impact?: string | null
  source?: 'manual' | 'agent' | 'scheduled'
  correlation_id?: string | null
  steps: OpsChangeStepPayload[]
}

export interface OpsChangeBatchPayload {
  workspace_id: string
  title: string
  tool_name: string
  arguments: Record<string, unknown>
  servers: string[]
  summary?: string | null
  impact?: string | null
  verify_tool_name?: string | null
  verify_arguments?: Record<string, unknown>
  rollback_tool_name?: string | null
  rollback_arguments?: Record<string, unknown>
  source?: 'manual' | 'agent' | 'scheduled'
}

export interface OpsRemediationPolicyInfo {
  id: string
  workspace_id: string
  name: string
  enabled: boolean
  rule_id: string | null
  metric: string | null
  server_id: string | null
  tool_name: string
  arguments: Record<string, unknown>
  verify_tool_name: string | null
  verify_arguments: Record<string, unknown>
  rollback_tool_name: string
  rollback_arguments: Record<string, unknown>
  dry_run: boolean
  auto_approve: boolean
  max_attempts_per_hour: number
  cooldown_minutes: number
  allowed_start_hour: number
  allowed_end_hour: number
  consecutive_failures: number
  disabled_reason: string | null
  last_triggered_at: string | null
  last_change_id: string | null
  created_at: string | null
  updated_at: string | null
}

export interface OpsRemediationPolicyPayload {
  workspace_id: string
  name: string
  server_id: string
  rule_id?: string | null
  metric?: string | null
  tool_name: string
  arguments: Record<string, unknown>
  rollback_tool_name: string
  rollback_arguments: Record<string, unknown>
  verify_tool_name?: string | null
  verify_arguments?: Record<string, unknown>
  dry_run?: boolean
  auto_approve?: boolean
  enabled?: boolean
  max_attempts_per_hour?: number
  cooldown_minutes?: number
  allowed_start_hour?: number
  allowed_end_hour?: number
}

export type OpsCheckSeverity = 'info' | 'warning' | 'critical'
export type OpsCheckCategory =
  | 'security_baseline'
  | 'fault_sign'
  | 'anomaly'
  | 'virus'
export type OpsFindingStatus =
  | 'open'
  | 'acknowledged'
  | 'investigating'
  | 'resolved'
  | 'suppressed'

export interface OpsCheckRuleInfo {
  id: string
  workspace_id: string | null
  server_id: string | null
  name: string
  category: OpsCheckCategory | string
  category_title: string
  severity: OpsCheckSeverity | string
  description: string | null
  check_type: string
  params: Record<string, unknown>
  remediation: string | null
  enabled: boolean
  builtin: boolean
  heavy: boolean
  created_at: string | null
  updated_at: string | null
}

export interface OpsCheckRulePayload {
  name: string
  category: OpsCheckCategory
  severity: OpsCheckSeverity
  check_type: string
  params?: Record<string, unknown>
  description?: string | null
  remediation?: string | null
  workspace_id?: string | null
  server_id?: string | null
  enabled?: boolean
  heavy?: boolean
}

export interface OpsCheckResultInfo {
  id: string
  job_id: string | null
  workspace_id: string
  server_id: string
  rule_id: string
  rule_name: string
  category: string
  severity: string
  status: 'pass' | 'fail' | 'error' | 'skipped' | string
  summary: string | null
  details: Record<string, unknown>
  evidence: string | null
  checked_at: string | null
}

export interface OpsFindingInfo {
  id: string
  workspace_id: string
  server_id: string
  rule_id: string
  fingerprint: string
  title: string
  category: string
  category_title: string
  severity: OpsCheckSeverity | string
  status: OpsFindingStatus | string
  first_seen_at: string | null
  last_seen_at: string | null
  last_checked_at: string | null
  resolved_at: string | null
  details: Record<string, unknown>
  check_result_id: string | null
}

export interface OpsFindingDetail {
  finding: OpsFindingInfo
  results: OpsCheckResultInfo[]
}

export interface OpsFindingExceptionInfo {
  id: string
  workspace_id: string
  server_id: string
  rule_id: string
  fingerprint: string
  reason: string
  created_by: string
  expires_at: string | null
  created_at: string | null
}

export interface OpsCheckCoverageRule {
  rule_id: string
  name: string
  category: string
  category_title: string
  severity: string
  enabled: boolean
  builtin: boolean
  heavy: boolean
  servers_checked: number
  pass: number
  fail: number
  error: number
  skipped: number
}

export interface OpsCheckCoverage {
  servers: string[]
  rules: OpsCheckCoverageRule[]
  last_checked_at: string | null
  summary: {
    servers: number
    rules: number
    enabled_rules: number
    findings: {
      open: number
      acknowledged: number
      investigating: number
      active: number
    }
  }
}

export type OpsReportPeriod = 'daily' | 'weekly' | 'monthly'

export interface OpsReportServer {
  server_id: string
  sample_count: number
  expected_samples: number
  coverage_ratio: number
  availability: 'unknown' | 'estimated' | string
  last_sample_at: string | null
  cpu_avg: number | null
  memory_avg: number | null
  load_avg: number | null
  disk_max: number | null
  disk_mounts: { mount: string; value: number }[]
  failed_services_max: number | null
}

export interface OpsReport {
  workspace_id: string
  period: OpsReportPeriod
  title: string
  start: string
  end: string
  timezone: string
  generated_at: string
  formula_version: string
  coverage: {
    servers: number
    servers_with_samples: number
    servers_missing: string[]
    sample_count: number
    expected_samples_per_server: number
    coverage_ratio: number
    sample_interval_seconds: number
  }
  servers: OpsReportServer[]
  alerts: {
    opened: number
    recovered: number
    active_now: number
    mttr_seconds: number | null
    mttr_samples: number
    by_severity: Record<string, number>
  }
  findings: {
    opened: number
    resolved: number
    active_now: number
    by_severity: Record<string, number>
    by_category: Record<string, number>
  }
  backups: {
    created: number
    verified: number
    failed: number
    pinned: number
    total_bytes: number
  }
  jobs: {
    total: number
    succeeded: number
    partial: number
    failed: number
    running: number
    by_type: Record<string, number>
  }
  notes: string[]
}

export interface OpsCapacitySeries {
  server_id: string
  metric: string
  dimensions: Record<string, unknown>
  dimensions_key: string
  threshold: number
  last_value: number
  sample_count: number
  expected_samples: number
  coverage_ratio: number
  window_start: string
  window_end: string
  first_sample_at: string | null
  last_sample_at: string | null
  span_hours: number
  method: string
  formula_version: string
  status:
    | 'insufficient_data'
    | 'exceeded'
    | 'stable'
    | 'no_forecast'
    | 'low_confidence'
    | 'forecast'
    | string
  reason: string
  slope_per_day: number | null
  r2: number | null
  days_to_threshold: number | null
  predicted_at: string | null
}

export interface OpsCapacity {
  workspace_id: string
  metric: string
  days: number
  threshold: number
  start: string
  end: string
  formula_version: string
  sample_interval_seconds: number
  servers: string[]
  series: OpsCapacitySeries[]
  summary: {
    series: number
    by_status: Record<string, number>
    min_samples: number
    min_span_hours: number
    min_r2: number
  }
  notes: string[]
}

const opsP0Api = {
  listProjectResources: (workspaceId: string) =>
    request<OpsResourceInfo[]>(
      `/api/ops/projects/${encodeURIComponent(workspaceId)}/resources`,
    ),
  addProjectResource: (
    workspaceId: string,
    payload: { server_id: string; environment?: string | null; role?: string | null },
  ) =>
    request<{ resource: OpsResourceInfo; job_id: string | null }>(
      `/api/ops/projects/${encodeURIComponent(workspaceId)}/resources`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  removeProjectResource: (workspaceId: string, serverId: string) =>
    request<{ removed: boolean; server_id: string }>(
      `/api/ops/projects/${encodeURIComponent(workspaceId)}/resources/${encodeURIComponent(serverId)}`,
      { method: 'DELETE' },
    ),
  scanProject: (
    workspaceId: string,
    payload: { servers?: string[]; mode?: 'quick' | 'full' },
  ) =>
    request<OpsJobInfo>(
      `/api/ops/projects/${encodeURIComponent(workspaceId)}/scan`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  refreshWiki: (
    workspaceId: string,
    payload: { servers?: string[]; mode?: 'quick' | 'full' } = {},
  ) =>
    request<OpsJobInfo>(
      `/api/ops/projects/${encodeURIComponent(workspaceId)}/wiki/refresh`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  listWikiPages: (
    workspaceId: string,
    scopeType?: string,
    scopeId?: string,
  ) => {
    const params = new URLSearchParams()
    if (scopeType) params.set('scope_type', scopeType)
    if (scopeId) params.set('scope_id', scopeId)
    const suffix = params.toString() ? `?${params.toString()}` : ''
    return request<OpsWikiPageInfo[]>(
      `/api/ops/projects/${encodeURIComponent(workspaceId)}/wiki/pages${suffix}`,
    )
  },
  getWikiPage: (pageId: string) =>
    request<OpsWikiPageDetail>(`/api/ops/wiki/pages/${encodeURIComponent(pageId)}`),
  updateWikiNote: (pageId: string, contentMd: string) =>
    request<{ page_id: string; note_md: string; updated_at: string | null }>(
      `/api/ops/wiki/pages/${encodeURIComponent(pageId)}/note`,
      { method: 'PUT', body: JSON.stringify({ content_md: contentMd }) },
    ),
  searchWiki: (workspaceId: string, query: string) =>
    request<OpsWikiPageInfo[]>(
      `/api/ops/wiki/search?workspace_id=${encodeURIComponent(workspaceId)}&q=${encodeURIComponent(query)}`,
    ),
  getWikiVersion: (pageId: string, version: number) =>
    request<OpsWikiVersionDetail>(
      `/api/ops/wiki/pages/${encodeURIComponent(pageId)}/versions/${version}`,
    ),
  rollbackWikiVersion: (pageId: string, version: number) =>
    request<OpsWikiPageInfo>(
      `/api/ops/wiki/pages/${encodeURIComponent(pageId)}/versions/${version}/rollback`,
      { method: 'POST' },
    ),
  pinWikiVersion: (pageId: string, version: number, pinned: boolean) =>
    request<{ page_id: string; version: number; pinned: boolean }>(
      `/api/ops/wiki/pages/${encodeURIComponent(pageId)}/versions/${version}/pin`,
      { method: 'POST', body: JSON.stringify({ pinned }) },
    ),
  listJobs: (workspaceId?: string, limit = 30) =>
    request<OpsJobInfo[]>(
      `/api/ops/jobs?${new URLSearchParams({
        ...(workspaceId ? { workspace_id: workspaceId } : {}),
        limit: String(limit),
      }).toString()}`,
    ),
  getJob: (jobId: string) =>
    request<OpsJobInfo>(`/api/ops/jobs/${encodeURIComponent(jobId)}`),
  listBackups: (workspaceId: string, serverId: string, path: string) =>
    request<OpsBackupInfo[]>(
      `/api/ops/backups?${new URLSearchParams({
        workspace_id: workspaceId,
        server_id: serverId,
        path,
      }).toString()}`,
    ),
  getBackup: (backupId: string) =>
    request<OpsBackupInfo>(`/api/ops/backups/${encodeURIComponent(backupId)}`),
  getBackupCleanupPlan: (workspaceId: string, serverId: string, path: string) =>
    request<OpsCleanupPlan>(
      `/api/ops/backups/cleanup-plan?${new URLSearchParams({
        workspace_id: workspaceId,
        server_id: serverId,
        path,
      }).toString()}`,
    ),
  pinBackup: (backupId: string, pinned: boolean) =>
    request<OpsBackupInfo>(
      `/api/ops/backups/${encodeURIComponent(backupId)}/pin`,
      { method: 'POST', body: JSON.stringify({ pinned }) },
    ),
  listBackupRules: (workspaceId?: string) =>
    request<OpsBackupRuleInfo[]>(
      `/api/ops/backup-rules${
        workspaceId
          ? `?workspace_id=${encodeURIComponent(workspaceId)}`
          : ''
      }`,
    ),
  createBackupRule: (payload: OpsBackupRulePayload) =>
    request<OpsBackupRuleInfo>('/api/ops/backup-rules', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateBackupRule: (
    ruleId: string,
    payload: Partial<OpsBackupRulePayload>,
  ) =>
    request<OpsBackupRuleInfo>(
      `/api/ops/backup-rules/${encodeURIComponent(ruleId)}`,
      { method: 'PATCH', body: JSON.stringify(payload) },
    ),
  deleteBackupRule: (ruleId: string) =>
    request<{ deleted: boolean; rule_id: string }>(
      `/api/ops/backup-rules/${encodeURIComponent(ruleId)}`,
      { method: 'DELETE' },
    ),
  getRunArtifacts: (runId: string) =>
    request<OpsRunArtifacts>(
      `/api/ops/runs/${encodeURIComponent(runId)}/artifacts`,
    ),
  requestOpsAction: (payload: OpsActionPayload) =>
    request<OpsActionRequestResult>('/api/ops/actions', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  executeOpsAction: (approvalId: string) =>
    request<OpsActionResult>(
      `/api/ops/actions/${encodeURIComponent(approvalId)}/execute`,
      { method: 'POST' },
    ),
  getMonitoring: (workspaceId: string) =>
    request<OpsMonitoringInfo>(
      `/api/ops/projects/${encodeURIComponent(workspaceId)}/monitoring`,
    ),
  getMonitoringSettings: () =>
    request<OpsMonitoringSettings>('/api/ops/monitoring/settings'),
  updateMonitoringSettings: (enabled: boolean) =>
    request<OpsMonitoringSettings>('/api/ops/monitoring/settings', {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    }),
  getMetricTrend: (
    workspaceId: string,
    serverId: string,
    metric: string,
    bucket: 'hour' | 'day',
    hours: number,
  ) =>
    request<OpsMetricTrend>(
      `/api/ops/projects/${encodeURIComponent(workspaceId)}/metrics?${new URLSearchParams(
        {
          server_id: serverId,
          metric,
          bucket,
          hours: String(hours),
        },
      ).toString()}`,
    ),
  listAlertEscalations: (workspaceId?: string) =>
    request<OpsAlertEscalationInfo[]>(
      `/api/ops/alert-escalations${
        workspaceId ? `?workspace_id=${encodeURIComponent(workspaceId)}` : ''
      }`,
    ),
  createAlertEscalation: (payload: {
    name: string
    workspace_id?: string | null
    after_minutes: number
    channel_ids: string[]
    enabled?: boolean
  }) =>
    request<OpsAlertEscalationInfo>('/api/ops/alert-escalations', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateAlertEscalation: (
    ruleId: string,
    payload: {
      name?: string
      after_minutes?: number
      channel_ids?: string[]
      enabled?: boolean
    },
  ) =>
    request<OpsAlertEscalationInfo>(
      `/api/ops/alert-escalations/${encodeURIComponent(ruleId)}`,
      { method: 'PATCH', body: JSON.stringify(payload) },
    ),
  deleteAlertEscalation: (ruleId: string) =>
    request<{ id: string; deleted: boolean }>(
      `/api/ops/alert-escalations/${encodeURIComponent(ruleId)}`,
      { method: 'DELETE' },
    ),
  escalateAlertsNow: (workspaceId: string) =>
    request<{ escalated: number; errors: { alert_id: string; error: string }[] }>(
      `/api/ops/projects/${encodeURIComponent(workspaceId)}/monitoring/escalate`,
      { method: 'POST' },
    ),
  listMonitorSources: (workspaceId: string) =>
    request<OpsMonitorSourceInfo[]>(
      `/api/ops/monitor-sources?workspace_id=${encodeURIComponent(workspaceId)}`,
    ),
  createMonitorSource: (payload: OpsMonitorSourcePayload) =>
    request<OpsMonitorSourceInfo>('/api/ops/monitor-sources', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateMonitorSource: (
    sourceId: string,
    payload: Partial<OpsMonitorSourcePayload>,
  ) =>
    request<OpsMonitorSourceInfo>(
      `/api/ops/monitor-sources/${encodeURIComponent(sourceId)}`,
      { method: 'PATCH', body: JSON.stringify(payload) },
    ),
  deleteMonitorSource: (sourceId: string) =>
    request<{ id: string; deleted: boolean }>(
      `/api/ops/monitor-sources/${encodeURIComponent(sourceId)}`,
      { method: 'DELETE' },
    ),
  testMonitorSource: (sourceId: string) =>
    request<OpsMonitorSourceTestResult>(
      `/api/ops/monitor-sources/${encodeURIComponent(sourceId)}/test`,
      { method: 'POST' },
    ),
  syncMonitorSource: (sourceId: string) =>
    request<{
      source_id: string
      sample_count: number
      transitions: number
      notifications: number
      errors: { error: string }[]
    }>(`/api/ops/monitor-sources/${encodeURIComponent(sourceId)}/sync`, {
      method: 'POST',
    }),
  listDataSources: (workspaceId: string) =>
    request<OpsDataSourceInfo[]>(
      `/api/ops/data-sources?workspace_id=${encodeURIComponent(workspaceId)}`,
    ),
  createDataSource: (payload: OpsDataSourcePayload) =>
    request<OpsDataSourceInfo>('/api/ops/data-sources', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateDataSource: (
    sourceId: string,
    payload: Partial<OpsDataSourcePayload>,
  ) =>
    request<OpsDataSourceInfo>(
      `/api/ops/data-sources/${encodeURIComponent(sourceId)}`,
      { method: 'PATCH', body: JSON.stringify(payload) },
    ),
  deleteDataSource: (sourceId: string) =>
    request<{ id: string; deleted: boolean }>(
      `/api/ops/data-sources/${encodeURIComponent(sourceId)}`,
      { method: 'DELETE' },
    ),
  testDataSource: (sourceId: string) =>
    request<OpsDataSourceTestResult>(
      `/api/ops/data-sources/${encodeURIComponent(sourceId)}/test`,
      { method: 'POST' },
    ),
  queryDataSource: (
    sourceId: string,
    payload: {
      statement: string
      params?: Record<string, unknown>
      max_rows?: number
      timeout_seconds?: number
    },
  ) =>
    request<OpsDataSourceQueryResult>(
      `/api/ops/data-sources/${encodeURIComponent(sourceId)}/query`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  listQueryExecutions: (sourceId: string, limit = 50) =>
    request<OpsQueryExecutionInfo[]>(
      `/api/ops/data-sources/${encodeURIComponent(sourceId)}/executions?limit=${limit}`,
    ),
  getDataSourceMetrics: (sourceId: string, hours = 24) =>
    request<OpsDataSourceMetrics>(
      `/api/ops/data-sources/${encodeURIComponent(sourceId)}/metrics?hours=${hours}`,
    ),
  getWorkspaceDataSourceMetrics: (workspaceId: string, hours = 24) =>
    request<OpsWorkspaceDataSourceMetrics>(
      `/api/ops/projects/${encodeURIComponent(workspaceId)}/data-source-metrics?hours=${hours}`,
    ),
  listChanges: (workspaceId: string, status?: string) =>
    request<OpsChangeInfo[]>(
      `/api/ops/changes?workspace_id=${encodeURIComponent(workspaceId)}${
        status ? `&status=${encodeURIComponent(status)}` : ''
      }`,
    ),
  createChange: (payload: OpsChangePayload) =>
    request<OpsChangeInfo>('/api/ops/changes', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  createBatchChange: (payload: OpsChangeBatchPayload) =>
    request<OpsChangeInfo>('/api/ops/changes/batch', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getChange: (changeId: string) =>
    request<OpsChangeInfo>(`/api/ops/changes/${encodeURIComponent(changeId)}`),
  updateChange: (changeId: string, payload: Partial<OpsChangePayload>) =>
    request<OpsChangeInfo>(`/api/ops/changes/${encodeURIComponent(changeId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteChange: (changeId: string) =>
    request<{ id: string; deleted: boolean }>(
      `/api/ops/changes/${encodeURIComponent(changeId)}`,
      { method: 'DELETE' },
    ),
  submitChange: (changeId: string) =>
    request<OpsChangeInfo>(
      `/api/ops/changes/${encodeURIComponent(changeId)}/submit`,
      { method: 'POST' },
    ),
  cancelChange: (changeId: string) =>
    request<OpsChangeInfo>(
      `/api/ops/changes/${encodeURIComponent(changeId)}/cancel`,
      { method: 'POST' },
    ),
  executeChange: (changeId: string) =>
    request<OpsChangeInfo>(
      `/api/ops/changes/${encodeURIComponent(changeId)}/execute`,
      { method: 'POST' },
    ),
  requestChangeRollback: (changeId: string) =>
    request<OpsChangeInfo>(
      `/api/ops/changes/${encodeURIComponent(changeId)}/rollback`,
      { method: 'POST' },
    ),
  executeChangeRollback: (changeId: string) =>
    request<OpsChangeInfo>(
      `/api/ops/changes/${encodeURIComponent(changeId)}/rollback/execute`,
      { method: 'POST' },
    ),
  listRemediationPolicies: (workspaceId: string) =>
    request<OpsRemediationPolicyInfo[]>(
      `/api/ops/auto-remediation?workspace_id=${encodeURIComponent(workspaceId)}`,
    ),
  createRemediationPolicy: (payload: OpsRemediationPolicyPayload) =>
    request<OpsRemediationPolicyInfo>('/api/ops/auto-remediation', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateRemediationPolicy: (
    policyId: string,
    payload: Partial<OpsRemediationPolicyPayload>,
  ) =>
    request<OpsRemediationPolicyInfo>(
      `/api/ops/auto-remediation/${encodeURIComponent(policyId)}`,
      { method: 'PATCH', body: JSON.stringify(payload) },
    ),
  deleteRemediationPolicy: (policyId: string) =>
    request<{ id: string; deleted: boolean }>(
      `/api/ops/auto-remediation/${encodeURIComponent(policyId)}`,
      { method: 'DELETE' },
    ),
  resetRemediationPolicy: (policyId: string) =>
    request<OpsRemediationPolicyInfo>(
      `/api/ops/auto-remediation/${encodeURIComponent(policyId)}/reset`,
      { method: 'POST' },
    ),
  sampleMonitoring: (workspaceId: string) =>
    request<OpsSampleResult>(
      `/api/ops/projects/${encodeURIComponent(workspaceId)}/monitoring/sample`,
      { method: 'POST' },
    ),
  acknowledgeAlert: (alertId: string) =>
    request<OpsAlertInfo>(`/api/ops/alerts/${encodeURIComponent(alertId)}/ack`, {
      method: 'POST',
    }),
  getAlert: (alertId: string) =>
    request<OpsAlertDetail>(`/api/ops/alerts/${encodeURIComponent(alertId)}`),
  updateAlertWorkflow: (
    alertId: string,
    state: 'open' | 'acknowledged' | 'investigating' | 'resolved' | 'suppressed',
  ) =>
    request<OpsAlertInfo>(
      `/api/ops/alerts/${encodeURIComponent(alertId)}/workflow`,
      { method: 'POST', body: JSON.stringify({ state }) },
    ),
  listAlertRules: (workspaceId?: string) =>
    request<OpsAlertRuleInfo[]>(
      `/api/ops/alert-rules${
        workspaceId
          ? `?workspace_id=${encodeURIComponent(workspaceId)}`
          : ''
      }`,
    ),
  createAlertRule: (payload: OpsAlertRulePayload) =>
    request<OpsAlertRuleInfo>('/api/ops/alert-rules', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateAlertRule: (ruleId: string, payload: Partial<OpsAlertRulePayload>) =>
    request<OpsAlertRuleInfo>(
      `/api/ops/alert-rules/${encodeURIComponent(ruleId)}`,
      { method: 'PATCH', body: JSON.stringify(payload) },
    ),
  deleteAlertRule: (ruleId: string) =>
    request<{ deleted: boolean; rule_id: string }>(
      `/api/ops/alert-rules/${encodeURIComponent(ruleId)}`,
      { method: 'DELETE' },
    ),
  exportAlertRules: (workspaceId?: string) =>
    request<{ rules: OpsAlertRulePayload[] }>(
      `/api/ops/alert-rules/export${
        workspaceId
          ? `?workspace_id=${encodeURIComponent(workspaceId)}`
          : ''
      }`,
    ),
  importAlertRules: (payload: {
    workspace_id?: string | null
    replace: boolean
    rules: OpsAlertRulePayload[]
  }) =>
    request<{ created: number; rules: OpsAlertRuleInfo[] }>(
      '/api/ops/alert-rules/import',
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  resetAlertRules: (workspaceId: string) =>
    request<{ deleted: number; rules: OpsAlertRuleInfo[] }>(
      `/api/ops/alert-rules/reset?workspace_id=${encodeURIComponent(workspaceId)}`,
      { method: 'POST' },
    ),
  listCheckRules: (workspaceId?: string) =>
    request<OpsCheckRuleInfo[]>(
      `/api/ops/check-rules${
        workspaceId ? `?workspace_id=${encodeURIComponent(workspaceId)}` : ''
      }`,
    ),
  createCheckRule: (payload: OpsCheckRulePayload) =>
    request<OpsCheckRuleInfo>('/api/ops/check-rules', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateCheckRule: (
    ruleId: string,
    payload: Partial<OpsCheckRulePayload>,
  ) =>
    request<OpsCheckRuleInfo>(
      `/api/ops/check-rules/${encodeURIComponent(ruleId)}`,
      { method: 'PATCH', body: JSON.stringify(payload) },
    ),
  deleteCheckRule: (ruleId: string) =>
    request<{ deleted: boolean; rule_id: string }>(
      `/api/ops/check-rules/${encodeURIComponent(ruleId)}`,
      { method: 'DELETE' },
    ),
  exportCheckRules: (workspaceId?: string) =>
    request<{ rules: OpsCheckRulePayload[] }>(
      `/api/ops/check-rules/export${
        workspaceId ? `?workspace_id=${encodeURIComponent(workspaceId)}` : ''
      }`,
    ),
  importCheckRules: (payload: {
    workspace_id?: string | null
    replace: boolean
    rules: OpsCheckRulePayload[]
  }) =>
    request<{ created: number; rules: OpsCheckRuleInfo[] }>(
      '/api/ops/check-rules/import',
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  resetCheckRules: (workspaceId: string) =>
    request<{ deleted: number; rules: OpsCheckRuleInfo[] }>(
      `/api/ops/check-rules/reset?workspace_id=${encodeURIComponent(workspaceId)}`,
      { method: 'POST' },
    ),
  scanChecks: (workspaceId: string, servers: string[] = []) =>
    request<OpsJobInfo>(
      `/api/ops/projects/${encodeURIComponent(workspaceId)}/check-scan`,
      { method: 'POST', body: JSON.stringify({ servers }) },
    ),
  listFindings: (
    workspaceId: string,
    filters: {
      server_id?: string
      status?: string
      severity?: string
      category?: string
      limit?: number
    } = {},
  ) => {
    const params = new URLSearchParams()
    if (filters.server_id) params.set('server_id', filters.server_id)
    if (filters.status) params.set('status', filters.status)
    if (filters.severity) params.set('severity', filters.severity)
    if (filters.category) params.set('category', filters.category)
    if (filters.limit) params.set('limit', String(filters.limit))
    const suffix = params.toString() ? `?${params.toString()}` : ''
    return request<OpsFindingInfo[]>(
      `/api/ops/projects/${encodeURIComponent(workspaceId)}/findings${suffix}`,
    )
  },
  getFinding: (findingId: string) =>
    request<OpsFindingDetail>(
      `/api/ops/findings/${encodeURIComponent(findingId)}`,
    ),
  updateFindingWorkflow: (findingId: string, state: OpsFindingStatus) =>
    request<OpsFindingInfo>(
      `/api/ops/findings/${encodeURIComponent(findingId)}/workflow`,
      { method: 'POST', body: JSON.stringify({ state }) },
    ),
  createFindingException: (
    findingId: string,
    payload: { reason: string; expires_at?: string | null },
  ) =>
    request<{
      exception: OpsFindingExceptionInfo
      finding: OpsFindingInfo | null
    }>(`/api/ops/findings/${encodeURIComponent(findingId)}/exception`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  listFindingExceptions: (workspaceId: string, serverId?: string) =>
    request<OpsFindingExceptionInfo[]>(
      `/api/ops/finding-exceptions?${new URLSearchParams({
        workspace_id: workspaceId,
        ...(serverId ? { server_id: serverId } : {}),
      }).toString()}`,
    ),
  deleteFindingException: (exceptionId: string) =>
    request<{ deleted: boolean; exception_id: string }>(
      `/api/ops/finding-exceptions/${encodeURIComponent(exceptionId)}`,
      { method: 'DELETE' },
    ),
  getCheckCoverage: (workspaceId: string) =>
    request<OpsCheckCoverage>(
      `/api/ops/projects/${encodeURIComponent(workspaceId)}/check-coverage`,
    ),
  getReport: (
    workspaceId: string,
    period: OpsReportPeriod = 'daily',
    timezone = 'UTC',
  ) =>
    request<OpsReport>(
      `/api/ops/projects/${encodeURIComponent(workspaceId)}/reports?${new URLSearchParams(
        { period, timezone },
      ).toString()}`,
    ),
  getCapacity: (
    workspaceId: string,
    options: {
      metric?: string
      days?: number
      threshold?: number | null
    } = {},
  ) => {
    const params = new URLSearchParams({
      metric: options.metric || 'disk.percent',
      days: String(options.days ?? 30),
    })
    if (options.threshold !== null && options.threshold !== undefined) {
      params.set('threshold', String(options.threshold))
    }
    return request<OpsCapacity>(
      `/api/ops/projects/${encodeURIComponent(workspaceId)}/capacity?${params.toString()}`,
    )
  },
  listAgentEndpoints: (workspaceId: string) =>
    request<OpsAgentEndpointInfo[]>(
      `/api/ops/agent-endpoints?workspace_id=${encodeURIComponent(workspaceId)}`,
    ),
  createAgentEndpoint: (payload: OpsAgentEndpointPayload) =>
    request<OpsAgentEndpointCreated>('/api/ops/agent-endpoints', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateAgentEndpoint: (
    endpointId: string,
    payload: { name?: string; enabled?: boolean },
  ) =>
    request<OpsAgentEndpointInfo>(
      `/api/ops/agent-endpoints/${encodeURIComponent(endpointId)}`,
      { method: 'PATCH', body: JSON.stringify(payload) },
    ),
  installAgentEndpoint: (payload: {
    endpoint_id: string
    server_url: string
    enrollment_token: string
  }) =>
    request<OpsAgentInstallResult>('/api/ops/agent-endpoints/install', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  rotateAgentEndpoint: (endpointId: string, enrollmentTtlHours: number | null = 24) =>
    request<OpsAgentEndpointCreated>(
      `/api/ops/agent-endpoints/${encodeURIComponent(endpointId)}/rotate`,
      {
        method: 'POST',
        body: JSON.stringify({ enrollment_ttl_hours: enrollmentTtlHours }),
      },
    ),
  deleteAgentEndpoint: (endpointId: string) =>
    request<{ id: string; deleted: boolean }>(
      `/api/ops/agent-endpoints/${encodeURIComponent(endpointId)}`,
      { method: 'DELETE' },
    ),
  listAgentJobs: (endpointId: string, limit = 50) =>
    request<OpsAgentJobInfo[]>(
      `/api/ops/agent-endpoints/${encodeURIComponent(endpointId)}/jobs?limit=${limit}`,
    ),
}

export interface OpsRunArtifacts {
  backups: {
    id: string
    server_id: string
    source_path: string
    version: number
    size_bytes: number
    status: string
    pinned: boolean
    created_at: string | null
  }[]
  files: {
    id: string
    server_id: string
    path: string
    operation: string
    status: string
    backup_id: string | null
    created_at: string | null
  }[]
  changes: {
    id: string
    title: string
    status: string
    risk_level: string
    created_at: string | null
  }[]
}

export const opsApi = {
  ...legacyOpsApi,
  ...opsP0Api,
}

export type OpsAgentEndpointStatus = 'pending' | 'active' | 'disabled'

export interface OpsAgentEndpointInfo {
  id: string
  workspace_id: string
  name: string
  server_alias: string
  status: OpsAgentEndpointStatus | string
  token_prefix: string | null
  token_expires_at: string | null
  enrollment_prefix: string | null
  enrollment_expires_at: string | null
  enrolled_at: string | null
  hostname: string | null
  agent_version: string | null
  capabilities: Record<string, unknown>
  last_seen_at: string | null
  created_at: string | null
  updated_at: string | null
}

export interface OpsAgentEndpointCreated extends OpsAgentEndpointInfo {
  enrollment_token: string
}

export interface OpsAgentEndpointPayload {
  workspace_id: string
  name: string
  server_alias: string
  enrollment_ttl_hours?: number | null
}

export interface OpsAgentInstallStep {
  label: string
  ok: boolean
  detail: string
}

export interface OpsAgentInstallResult {
  endpoint_id: string
  server_alias: string
  server_url: string
  status: 'installed' | 'failed'
  node_path: string | null
  client_path: string
  env_path: string
  service_path: string
  state_dir: string
  steps: OpsAgentInstallStep[]
  error?: string
}

export interface OpsAgentJobInfo {
  id: string
  endpoint_id: string
  workspace_id: string
  server_alias: string
  command: string
  timeout_seconds: number
  max_output_chars: number
  status: string
  exit_code: number | null
  stdout: string | null
  stderr: string | null
  error: string | null
  truncated: boolean
  created_at: string | null
  claimed_at: string | null
  finished_at: string | null
  expires_at: string | null
}
