export interface ExtensionInfo {
  id: string
  version: string
  display_name: string
  settings_namespace: string
  settings_sections: string[]
  owned_routes: string[]
}

export interface ExtensionsResponse {
  extensions: ExtensionInfo[]
}

export interface SessionInfo {
  id: string
  title: string | null
  model_provider_id: string | null
  model_entry_id: string | null
  workspace_id: string | null
  project_alias: string | null
  project_aliases: string[]
  skill_item_ids: string[]
  mcp_server_ids: string[] | null
  permission_mode: string
  plan_approval: boolean
  goal_mode: boolean
  goal_max_rounds: number
  share_memory: boolean
  pinned: boolean
  unread: boolean
  last_run_status: string | null
  last_run_at: string | null
  created_at: string | null
}

export interface WorkspaceInfo {
  id: string
  name: string
  description: string | null
  folders: string[]
  instructions: string | null
  icon: string | null
  color: string | null
  index_enabled: boolean
  enabled: boolean
  sort_order?: number
  retrieval_revision?: number
  archived_at?: string | null
  session_count: number | null
  created_at: string | null
  updated_at: string | null
}

export interface WorkspacePayload {
  name: string
  description?: string | null
  folders: string[]
  instructions?: string | null
  icon?: string | null
  color?: string | null
  index_enabled?: boolean
  enabled?: boolean
}

export interface WorkspaceBrowseEntry {
  name: string
  path: string
  hidden: boolean
}

export interface WorkspaceBrowseInfo {
  path: string
  parent: string | null
  entries: WorkspaceBrowseEntry[]
  shortcuts: { label: string; path: string }[]
  truncated: boolean
}

export interface AttachmentInfo {
  id: string
  session_id: string
  filename: string
  content_type: string | null
  size: number
  has_text: boolean
  created_at: string | null
}

export interface AvailableModelInfo {
  id: string
  provider_id: string
  provider_name: string
  name: string
  model: string
  display_name: string
  protocol: 'openai' | 'anthropic'
  context_window: number
  max_output_tokens: number
  context_budget_tokens: number
  is_default: boolean
  provider_is_default: boolean
  enabled: boolean
  supports_tools: boolean | null
  reasoning_mode: string
  reasoning_effort: string | null
  last_test_ok: boolean | null
  last_test_error: string | null
}

export interface ProviderModelInfo {
  id: string
  provider_id: string
  model_id: string
  display_name: string
  protocol: 'openai' | 'anthropic'
  context_window: number
  max_output_tokens: number
  context_budget_tokens: number
  context_source: string
  input_price_per_million: number
  output_price_per_million: number
  reasoning_mode: string
  reasoning_effort: string | null
  reasoning_budget_tokens: number
  extra_body: Record<string, unknown> | null
  supports_tools: boolean | null
  enabled: boolean
  is_default: boolean
  last_tested_at: string | null
  last_test_ok: boolean | null
  last_test_error: string | null
  created_at: string | null
  updated_at: string | null
}

export interface ProviderModelFetchCandidate {
  id: string
  display_name: string
  owned_by: string | null
  supported_endpoint_types: string[] | null
  context_window: number | null
  max_output_tokens: number | null
  context_source: string
  already_added: boolean
  entry_id: string | null
}

export interface ProviderModelFetchResult {
  provider_id: string | null
  base_url: string
  protocol: string
  models: ProviderModelFetchCandidate[]
}

export interface ModelCandidatesFetchRequest {
  base_url: string
  api_key?: string
  protocol?: 'openai' | 'anthropic'
  provider_id?: string
}

export interface ProviderModelTestResult {
  ok: boolean
  latency_ms: number
  reply: string | null
  usage: Record<string, unknown> | null
  error: string | null
}

export interface ProviderModelPayload {
  model_id: string
  display_name?: string | null
  protocol?: 'openai' | 'anthropic'
  context_window?: number | null
  max_output_tokens?: number | null
  context_budget_tokens?: number | null
  context_source?: string | null
  input_price_per_million?: number | null
  output_price_per_million?: number | null
  reasoning_mode?: string | null
  reasoning_effort?: string | null
  reasoning_budget_tokens?: number | null
  extra_body?: Record<string, unknown> | null
  supports_tools?: boolean | null
  enabled?: boolean
  is_default?: boolean
}

export interface ClientToolCallInfo {
  id: string
  run_id: string
  call_id: string
  tool_name: string
  arguments: Record<string, unknown>
  status: string
  is_error: boolean
  result_content: string | null
  created_at: string | null
  updated_at: string | null
  consumed_at: string | null
}

export interface MessageUsageInfo {
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  calls: number
}

export interface MessageFeedbackInfo {
  rating: 'up' | 'down'
  reasons: string[]
  comment: string | null
  updated_at: string | null
}

export interface MessageFeedbackInput {
  rating: 'up' | 'down'
  reasons?: string[]
  comment?: string | null
}

export interface MessageInfo {
  id: number
  role: string
  content: string
  attachment_ids: string[]
  attachments: AttachmentInfo[]
  run_id: string | null
  usage: MessageUsageInfo | null
  feedback: MessageFeedbackInfo | null
  created_at: string | null
}

export interface RunInfo {
  id: string
  session_id: string
  status: string
  question: string
  question_message_id: number | null
  answer: string | null
  error: string | null
  cancel_requested: boolean
  agent_version_id: string | null
  parent_run_id?: string | null
  attachment_ids: string[]
  created_at: string | null
  started_at: string | null
  finished_at: string | null
}

export interface ActiveRunInfo extends RunInfo {
  session_title: string
  workspace_id: string | null
  pending_approvals: number
}

export interface NeedsMeItem {
  id: string
  kind: 'approval' | 'question' | 'failed' | string
  session_id: string
  run_id: string
  session_title: string
  question: string
  summary: string
  status: string
  created_at: string | null
}

export interface FileCheckpointDiff {
  id: string
  path: string
  diff: string
  truncated: boolean
}

export interface FileCheckpointInfo {
  id: string
  session_id: string
  run_id: string | null
  workspace_id: string | null
  path: string
  operation: string
  before_exists: boolean
  before_sha256: string | null
  after_sha256: string | null
  size_bytes: number
  status: string
  created_at: string | null
  restored_at: string | null
}

export interface TaskStateItem {
  id?: string
  key?: string
  kind?: string
  type?: string
  text?: string
  label?: string
  summary?: string
  server?: string | null
  path?: string | null
  ref?: string | null
  source?: string
  status?: string
  source_run_id?: string | null
  source_event_id?: number | null
}

export interface TaskStateInfo {
  session_id: string
  version: number
  status: string
  goal: string | null
  constraints: Array<string | TaskStateItem>
  decisions: TaskStateItem[]
  plan: TaskStateItem[]
  open_questions: TaskStateItem[]
  artifacts: TaskStateItem[]
  summary: string | null
  summary_covers_event_id: number
  last_event_id: number
  last_run_id: string | null
  parent_session_id: string | null
  forked_from_event_id: number | null
}

export interface RunEventInfo {
  seq: number
  kind: string
  payload: Record<string, unknown>
}

export interface SessionSnapshotInfo {
  messages: MessageInfo[]
  runs: RunInfo[]
  run_events: Record<string, RunEventInfo[]>
}

export interface LeaseOption {
  eligible: boolean
  minutes: number
  label: string
}

export interface LeaseInfo {
  id: string
  session_id: string
  session_title?: string
  run_id: string | null
  approval_id: string | null
  tool_name: string
  source: string
  host: string | null
  resource: string | null
  label: string
  digest?: string
  created_by: string
  created_at: string | null
  expires_at: string | null
  revoked_at: string | null
  revoked_by: string | null
  last_used_at: string | null
  use_count: number
}

export interface ApprovalInfo {
  id: string
  run_id: string
  call_id: string
  tool_name: string
  arguments: Record<string, unknown>
  summary: string
  status: string
  decided_by: string | null
  risk_level?: string | null
  risk_label?: string | null
  risk_source?: string | null
  risk_guidance?: string | null
  dangerous?: boolean
  tool_policy?: Record<string, unknown> | null
  lease: LeaseOption
  created_at: string | null
  expires_at: string | null
  decided_at: string | null
  executed_at: string | null
}

export interface DocumentInfo {
  id: string
  title: string
  visibility: string
  workspace_id: string | null
  chunk_count: number
  archived_at?: string | null
  created_at: string | null
}

export interface DocumentDetailInfo extends DocumentInfo {
  content: string
}

export interface MemoryIntentTarget {
  id: string
  environment: string | null
  entity: string
  predicate: string
  content: string
  status?: string
}

export interface MemoryIntentResult {
  status: 'applied' | 'preview' | 'clarify'
  action?: 'add' | 'update' | 'delete'
  summary?: string
  reason?: string | null
  question?: string
  targets?: MemoryIntentTarget[]
  applied?: string[]
  scope?: 'project' | 'global'
  target?: MemoryIntentTarget
}

export interface MemoryRevisionInfo {
  id: string
  revision_no: number
  content: string
  origin: string
  valid_from: string | null
  valid_to: string | null
  embedding_status: string
}

export interface MemorySourceInfo {
  source_type: string
  source_id: string
  source_session_id: string | null
  source_time: string | null
  readable: boolean
}

export interface MemoryInfo {
  id: string
  workspace_id: string
  kind: string
  title: string | null
  entity: string
  predicate: string
  environment_alias: string | null
  usage_scenario: string[]
  keywords: string[]
  source: string | null
  last_used_at: string | null
  status: 'active' | 'conflict' | 'forgotten' | string
  content: string
  revision_id: string | null
  revision_no: number | null
  updated_at: string | null
  memory_core_id?: string
  category?: string
  quality_score?: number | null
  timeliness?: string | null
  timeliness_time?: string | null
  retention_score?: number | null
  source_level?: string | null
  needs_verification?: boolean
  revisions: MemoryRevisionInfo[]
  sources: MemorySourceInfo[]
}

export interface ShortTermMemoryInfo {
  id: string
  scope_id: string
  session_ref: string | null
  run_ref: string | null
  category: string
  title: string
  digest: string
  summary: Record<string, string>
  completeness: number
  completeness_state?: 'completed' | 'partial' | 'failed' | 'unknown'
  keywords: string[]
  transcript_ref: string | null
  transcript_start_ref: string | null
  transcript_end_ref: string | null
  event_start: number | null
  event_end: number | null
  task_started_at: string | null
  task_finished_at: string | null
  status: string
  created_at: string
  updated_at: string
}

export interface MemoryListInfo {
  workspace_id: string
  status_counts: Record<string, number>
  items: MemoryInfo[]
}

export interface MemoryCoreStatsInfo {
  workspace_id: string
  stats: {
    scopes: number
    shortTerm: number
    longTermActive: number
    longTermConflict: number
    longTermForgotten: number
    revisions: number
    longTermFtsRows: number
    shortTermFtsRows: number
    longTermVectors: number
    shortTermVectors: number
    pendingVectors: number
    operationLogs: number
    evaluations: number
    openReviews: number
    pendingOutbox: number
  }
  coverage: {
    longTerm: { total: number; fts: number; vectors: number; pendingEmbeddings: number }
    shortTerm: { total: number; fts: number; vectors: number }
    dimensions: Record<string, number>
    models: Record<string, number>
  }
  quota: { maxMemories: number; maxMirrorBytes: number; maxVectors: number; reflectPerHour: number }
}

export interface MemoryMirrorStatusInfo {
  workspace_id: string
  status: {
    total: number
    synced: number
    conflicts: number
    missing: number
    tombstones: number
    lastSyncedAt: string | null
  }
  items: Array<{
    memory_id: string
    path: string
    direction: string
    conflict_state: string
    last_synced_at: string | null
  }>
}

export interface MemoryStatusInfo {
  workspace_id: string
  archived_at: string | null
  retrieval_revision: number
  active: number
  conflict: number
  forgotten: number
  jobs_pending: number
  jobs_failed: number
  workspace_revision: number
  global_knowledge_revision: number
}

export interface ProjectContextItem {
  type: 'memory' | 'knowledge' | 'history' | string
  memory_id?: string
  revision_id?: string
  event_id?: number
  session_id?: string
  chunk_id?: number | string
  document_id?: string
  title?: string
  content?: string
  snippet?: string
  kind?: string
  role?: string
  tool_name?: string
  entity?: string
  predicate?: string
  workspace_id?: string | null
  environment_alias?: string | null
  score?: number
  created_at?: string | null
  valid_from?: string | null
}

export interface ProjectContextResult {
  workspace_id: string
  text: string
  items: ProjectContextItem[]
  degraded: boolean
  degraded_reason: string | null
  candidate_truncated: boolean
  versions: Record<string, number>
}

export interface KnowledgeHit {
  chunk_id: number | string
  document_id: string
  title: string
  content: string
  workspace_id?: string | null
  seq: number
  score: number
}

export interface LibraryItemInfo {
  id: string
  kind: string
  name: string
  description: string | null
  draft_content: string
  /** 内置目录安装来源；用户自建为 null */
  catalog_key?: string | null
  /** 技能声明的命令权限（只读子命令白名单等） */
  permissions?: Record<string, unknown>
  latest_version: number | null
  created_at: string | null
  updated_at: string | null
}

export interface SkillPresetInfo {
  id: string
  title: string
  description: string
  category: string
  icon: string
  tags: string[]
  permissions?: Record<string, unknown>
  installed: boolean
  item_id: string | null
  version: number | null
  /** 有多少专家的草稿引用了这个技能 */
  used_by: number
}

export interface LibraryVersionInfo {
  id: string
  item_id: string
  version: number
  content: string
  created_at: string | null
}

export interface AgentInfo {
  id: string
  name: string
  description: string | null
  draft_config: Record<string, unknown>
  published_version_id: string | null
  created_at: string | null
  updated_at: string | null
}

export interface AgentVersionInfo {
  id: string
  agent_id: string
  version: number
  config: Record<string, unknown>
  created_at: string | null
}

export interface NotificationChannelInfo {
  id: string
  name: string
  kind: 'dingtalk' | 'wecom' | 'feishu' | 'slack' | 'email' | 'webhook'
  enabled: boolean
  events: string[]
  config: Record<string, unknown>
  created_at: string | null
  updated_at: string | null
}

export interface NotificationRouteInfo {
  id: string
  name: string
  scope: 'global' | 'project' | 'server'
  workspace_id: string | null
  server_id: string | null
  events: string[]
  min_severity: 'info' | 'warning' | 'critical'
  metric_glob: string | null
  channel_ids: string[]
  enabled: boolean
  created_at: string | null
  updated_at: string | null
}

export interface NotificationDeliveryInfo {
  id: string
  channel_id: string
  channel_name: string
  kind: 'dingtalk' | 'wecom' | 'feishu' | 'slack' | 'email' | 'webhook'
  event: string
  title: string
  status: 'sent' | 'failed' | 'dropped' | 'pending'
  attempts: number
  response_code: number | null
  error: string | null
  next_retry_at: string | null
  created_at: string | null
  updated_at: string | null
}

export interface ContextSegment {
  id: number
  kind: string
  role: string
  tool_name: string | null
  label: string
  tokens: number
  preview: string
  ref: string | null
}

export interface SessionContextCompaction {
  event_id: number
  covers_through_event_id: number
  method: string | null
  event_count: number | null
  summary: string
  created_at: string | null
}

export interface SessionContextInfo {
  session_id: string
  model: string | null
  event_count: number
  live_event_count: number
  dropped_event_count: number
  dropped_turns: number
  folded_results: number
  truncated_results: number
  raw_tokens: number
  projected_tokens: number
  used_tokens: number
  usage_source: 'run' | 'estimate'
  summary_tokens: number
  budget_tokens: number
  model_window: number
  percent: number
  has_compaction: boolean
  last_compaction: SessionContextCompaction | null
  segments: ContextSegment[]
  hidden_segments: number
  active_run: boolean
}

export interface ContextCompactResult {
  summary: string
  method: string
  covered_event_id: number
  event_count: number
  before_tokens: number
  after_tokens: number
  saved_tokens: number
  context: SessionContextInfo
}

export interface ScheduledRunInfo {
  id: string
  session_id: string
  status: string
  answer: string | null
  error: string | null
  created_at: string | null
  finished_at: string | null
}

export interface ScheduledTaskInfo {
  id: string
  name: string
  prompt: string
  cron_expression: string
  agent_id: string | null
  agent_name: string | null
  agent_version_id: string | null
  workspace_id: string | null
  workspace_name: string | null
  project_alias: string | null
  notification_channel_ids: string[]
  notification_channel_names: string[]
  enabled: boolean
  last_run_id: string | null
  last_run_at: string | null
  last_status: string | null
  last_error: string | null
  last_finished_at: string | null
  next_run_at: string | null
  last_run: ScheduledRunInfo | null
  created_at: string | null
  updated_at: string | null
}

export interface ScheduledTaskPayload {
  name: string
  prompt: string
  cron_expression: string
  agent_id: string | null
  workspace_id: string | null
  project_alias: string | null
  notification_channel_ids: string[]
  enabled: boolean
}

export interface ToolCatalogItem {
  name: string
  description: string
  source: string
  domain: string | null
  tags: string[]
  read_only: boolean
  destructive: boolean
  requires_approval: boolean
  version: string
  defer_loading: boolean
}

export interface ToolCatalogInfo {
  tools: ToolCatalogItem[]
  warnings: { server_id: string; message: string }[]
}

export interface UsageSummary {
  days: number
  totals: {
    calls: number
    prompt_tokens: number
    completion_tokens: number
    total_tokens: number
    cost_usd: number
    avg_latency_ms: number
    p50_latency_ms: number
    p95_latency_ms: number
    estimated_calls: number
    provider_calls: number
  }
  run_stats: {
    total: number
    succeeded: number
    failed: number
    cancelled: number
    active: number
  }
  top_errors: Array<{
    error: string
    count: number
  }>
  by_model: Array<{
    model: string
    calls: number
    total_tokens: number
    avg_latency_ms: number
    cost_usd: number
  }>
  by_session: Array<{
    session_id: string
    title: string
    calls: number
    total_tokens: number
    cost_usd: number
    last_used_at: string | null
  }>
  by_day: Array<{
    date: string
    calls: number
    total_tokens: number
    estimated_calls: number
    cost_usd: number
    runs: number
    failed_runs: number
  }>
}

export interface UsageAlerts {
  failed_runs: Array<{
    id: string
    question: string
    error: string | null
    finished_at: string | null
  }>
  stale_approvals: Array<{
    id: string
    run_id: string
    summary: string
    created_at: string | null
  }>
}

export interface AuditLogInfo {
  id: string
  occurred_at: string | null
  recorded_at: string | null
  actor_type: string
  actor_id: string
  device_id: string
  category: string
  action: string
  outcome: string
  severity: string
  session_id: string | null
  run_id: string | null
  resource_type: string | null
  resource_id: string | null
  request_id: string | null
  source: string
  summary: string
  changes: Record<string, unknown>
  metadata: Record<string, unknown>
  error_code: string | null
}

export interface AuditLogPage {
  items: AuditLogInfo[]
  total: number
  page: number
  limit: number
}

export interface AuditLogFilters {
  category?: string
  action?: string
  outcome?: string
  actor_id?: string
  device_id?: string
  session_id?: string
  run_id?: string
  resource_type?: string
  resource_id?: string
  q?: string
  start?: string
  end?: string
}

export interface EvalRunInfo {
  id: string
  name: string
  variant_a: string
  variant_b: string
  summary: Record<string, unknown>
  created_at: string | null
  finished_at: string | null
}

export interface EvalResultInfo {
  id: number
  eval_run_id: string
  case_name: string
  variant: string
  answer: string | null
  hit: boolean
  latency_ms: number
  total_tokens: number
  error: string | null
}

export interface ModelProviderInfo {
  id: string
  name: string
  base_url: string
  protocol: 'openai' | 'anthropic'
  model: string
  model_count: number
  default_model_id: string | null
  default_model_name: string | null
  models: ProviderModelInfo[]
  context_window: number
  max_output_tokens: number
  context_source: string
  context_budget_tokens: number
  input_price_per_million: number
  output_price_per_million: number
  reasoning_effort: string | null
  embedding_base_url: string | null
  embedding_model: string | null
  supports_tool_list_change: boolean
  proxy_mode: ProviderProxyMode
  has_api_key: boolean
  has_embedding_api_key: boolean
  is_default: boolean
  enabled: boolean
  created_at: string | null
  updated_at: string | null
}

export interface ModelProviderPayload {
  name: string
  base_url: string
  api_key?: string
  clear_api_key?: boolean
  protocol?: 'openai' | 'anthropic'
  model?: string
  context_window?: number | null
  max_output_tokens?: number | null
  context_budget_tokens?: number | null
  input_price_per_million?: number | null
  output_price_per_million?: number | null
  reasoning_effort?: string | null
  embedding_base_url?: string | null
  embedding_api_key?: string
  clear_embedding_api_key?: boolean
  embedding_model?: string | null
  supports_tool_list_change?: boolean
  proxy_mode?: ProviderProxyMode
  is_default?: boolean
  enabled?: boolean
}

export interface ModelImportModelOptionInfo {
  id: string
  source: 'qoder' | 'workbuddy' | 'opencode' | 'claude' | 'codex'
  source_label: string
  provider_name: string
  base_url: string
  protocol: 'openai' | 'anthropic'
  has_api_key: boolean
  api_key_hint: string | null
  model_id: string
  display_name: string
  context_window: number | null
  max_output_tokens: number | null
  supports_tools: boolean | null
  reasoning_mode: string
  reasoning_effort: string | null
  already_added: boolean
  warnings: string[]
}

export interface ModelImportSourceGroupInfo {
  source: 'qoder' | 'workbuddy' | 'opencode' | 'claude' | 'codex'
  label: string
  models: ModelImportModelOptionInfo[]
}

export interface ModelImportScanErrorInfo {
  source: string
  path: string
  error: string
}

export interface ModelImportScanResult {
  available: boolean
  reason: string | null
  sources: ModelImportSourceGroupInfo[]
  errors: ModelImportScanErrorInfo[]
}

export interface ModelImportApplyCandidateInfo {
  id: string
  name: string
  provider_id: string
  created_provider: boolean
  added_models: number
  skipped_models: number
  warnings: string[]
}

export interface ModelImportApplyResult {
  imported_providers: number
  imported_models: number
  skipped_models: number
  skipped_providers: number
  candidates: ModelImportApplyCandidateInfo[]
  errors: ModelImportScanErrorInfo[]
}

export type ServerAuthMethod = 'key' | 'password' | 'agent'

export interface ResolvedSshInfo {
  hostname: string | null
  user: string | null
  port: number
  identity_file: string | null
  proxy_jump: string | null
}

export interface ServerTargetInfo {
  id: string
  alias: string
  name: string
  group_name: string | null
  description: string | null
  config_alias: string | null
  interaction_profile_id: string | null
  interaction_profile_name: string | null
  interaction_vars: Record<string, string>
  address: string | null
  ssh_user: string | null
  ssh_port: number
  identity_file: string | null
  resolved_ssh: ResolvedSshInfo | null
  auth_method: ServerAuthMethod
  has_password: boolean
  otp_credential_id: string | null
  otp_mode: 'interactive' | 'append_password'
  jump_target_id: string | null
  jump_target_alias: string | null
  jump_only: boolean
  compat_mode: 'native' | 'tssh' | 'native_tssh'
  compat_menu_pattern: string
  compat_menu_choice: string
  compat_otp_pattern: string
  compat_tssh_path: string | null
  compat_post_steps: string
  compat_user: string | null
  has_compat_password: boolean
  connections: ConnectionSummary[]
  default_connection: ConnectionSummary | null
  legacy_connection: boolean
  restartable_services: string[]
  read_roots: string[]
  enabled: boolean
  last_tested_at: string | null
  last_test_ok: boolean | null
  last_test_error: string | null
  created_at: string | null
  updated_at: string | null
}

export interface SshConfigHostCandidate {
  alias: string
  hostname: string | null
  user: string | null
  port: number
  identity_file: string | null
  proxy_jump: string | null
  proxy_command: string | null
  error: string | null
  already_imported: boolean
  duplicate_of: string | null
}

export interface SshConfigHostList {
  config_path: string
  hosts: SshConfigHostCandidate[]
  error: string | null
}

export interface SshConfigImportResult {
  created: ServerTargetInfo[]
  skipped: { alias: string; reason: string }[]
}

export interface ServerTestBatchResult {
  results: { id: string; alias: string; ok: boolean; error: string | null }[]
  ok: number
  failed: number
}

export interface InteractionProfileInfo {
  id: string
  name: string
  description: string | null
  steps: string
  timeout_seconds: number
  enabled: boolean
  created_at: string | null
  updated_at: string | null
}

export interface InteractionProfilePayload {
  name: string
  description?: string | null
  steps: string
  timeout_seconds?: number
  enabled?: boolean
}

export interface ConnectSessionSpec {
  target_id: string
  target_alias: string
  display_target: string
  mode: 'system_ssh' | 'agent_hosted'
  agent_managed: boolean
  command: string
  inner_command: string
  script: string
  launched: boolean
  capabilities: {
    default_terminal: boolean
    securecrt_native: boolean
    securecrt_reason: string
    sftp: boolean
  }
}

export interface InteractionRecordingStep {
  prompt: string
  send: string
  secret: boolean
  at: number
}

export interface InteractionRecording {
  recording_id: string
  target_id: string | null
  target_alias: string
  created_at: string
  updated_at: string
  status: 'recording' | 'completed' | 'failed'
  completed: boolean
  login_detected: boolean
  steps: InteractionRecordingStep[]
  draft_steps: string
  error: string | null
  warning: string | null
  stale?: boolean
}

export interface InteractionRecordingStart {
  recording_id: string
  target_alias: string
  command: string
  script: string
  launched: boolean
}

export type AccessNodeKind = 'jump' | 'bastion'

export interface AccessNodeInfo {
  id: string
  name: string
  kind: AccessNodeKind
  group_name: string | null
  description: string | null
  config_alias: string | null
  address: string | null
  ssh_user: string | null
  ssh_port: number
  identity_file: string | null
  auth_method: ServerAuthMethod
  has_password: boolean
  otp_credential_id: string | null
  flow: Record<string, string>
  used_by_links: string[]
  enabled: boolean
  created_at: string | null
  updated_at: string | null
}

export interface AccessNodePayload {
  name: string
  kind: AccessNodeKind
  group_name?: string | null
  description?: string | null
  config_alias?: string | null
  address?: string | null
  ssh_user?: string | null
  ssh_port?: number
  identity_file?: string | null
  auth_method?: ServerAuthMethod
  password?: string | null
  otp_credential_id?: string | null
  flow?: Record<string, string>
  enabled?: boolean
}

export interface ConnectionNodeSummary {
  id: string
  name: string
  kind: AccessNodeKind
  config_alias?: string | null
  address: string | null
  ssh_user: string | null
  enabled: boolean
}

export interface ConnectionSummary {
  id: string
  name: string
  group_name: string | null
  description?: string | null
  target_id: string
  target_alias: string | null
  target_address: string | null
  nodes: ConnectionNodeSummary[]
  summary: string
  resource_strategy: 'index' | 'match' | string
  resource_value: string | null
  resource_pattern: string
  expected_address: string | null
  is_default: boolean
  enabled: boolean
}

export interface ConnectionLinkInfo extends ConnectionSummary {
  node_ids: string[]
  account_prompt: string
  password_prompt: string
  created_at: string | null
  updated_at: string | null
}

export interface ConnectionLinkPayload {
  name: string
  description?: string | null
  group_name?: string | null
  target_id: string
  node_ids: string[]
  resource_strategy?: 'index' | 'match'
  resource_value?: string | null
  resource_pattern?: string
  expected_address?: string | null
  account_prompt?: string
  password_prompt?: string
  is_default?: boolean
  enabled?: boolean
}

export interface ConnectionGroupInfo {
  name: string
  servers: number
  nodes: number
  links: number
  otp: number
  total: number
}

export interface ServerTargetPayload {
  alias: string
  name?: string | null
  group_name?: string | null
  description?: string | null
  config_alias?: string | null
  interaction_profile_id?: string | null
  interaction_vars?: Record<string, string>
  address?: string | null
  ssh_user?: string | null
  ssh_port?: number
  identity_file?: string | null
  auth_method?: ServerAuthMethod
  password?: string | null
  otp_credential_id?: string | null
  otp_mode?: 'interactive' | 'append_password'
  jump_target_id?: string | null
  jump_only?: boolean
  compat_mode?: 'native' | 'tssh' | 'native_tssh'
  compat_menu_pattern?: string
  compat_menu_choice?: string
  compat_otp_pattern?: string
  compat_tssh_path?: string | null
  compat_post_steps?: string
  compat_user?: string | null
  compat_password?: string | null
  restartable_services?: string[]
  read_roots?: string[]
  enabled?: boolean
}

export interface OtpCredentialInfo {
  id: string
  name: string
  issuer: string | null
  account: string | null
  group_name: string | null
  algorithm: string
  digits: number
  period: number
  enabled: boolean
  has_secret: boolean
  linked_servers: string[]
  code?: string | null
  remaining_seconds?: number
  created_at: string | null
  updated_at: string | null
}

export interface OtpCredentialPayload {
  name: string
  issuer?: string | null
  account?: string | null
  group_name?: string | null
  secret?: string
  algorithm?: string
  digits?: number
  period?: number
  enabled?: boolean
}

export interface OtpImportResult {
  imported: number
  items: OtpCredentialInfo[]
  skipped: Array<{ name: string; reason: string }>
  total_in_backup?: number
}

export interface SettingsDefaults {
  default_provider_id: string | null
  default_permission_mode?: 'always_ask' | 'auto' | 'full'
  default_max_iterations: number
  default_system_prompt: string | null
  approval_ttl_minutes: number
  context_max_tokens: number
  context_ref_retention_days: number
  run_max_total_tokens: number
  run_max_active_seconds?: number
  run_max_tool_calls?: number
  run_max_cost_usd: number
  updated_at: string | null
}

export type ProxyMode = 'system' | 'custom' | 'direct'
export type ProviderProxyMode = 'inherit' | 'direct' | 'proxy'

export interface ProxySettingsInfo {
  mode: ProxyMode
  url: string
  username: string
  has_password: boolean
  no_proxy: string
  system_proxy_detected: string | null
  system_proxy_source: 'env' | 'macos' | 'windows' | 'none'
  effective_proxy: string | null
}

export interface ProxySettingsPayload {
  mode?: ProxyMode
  url?: string | null
  username?: string | null
  password?: string | null
  clear_password?: boolean
  no_proxy?: string | null
}

export interface ProxyTestResult {
  ok: boolean
  mode: ProxyMode
  effective_proxy: string | null
  target_url: string
  status?: number
  latency_ms: number
  error?: string
}


export interface CommandPolicyMatcher {
  executables?: string[]
  subcommands?: string[]
  flags_any?: string[]
  flags_all?: string[]
  path_prefixes?: string[]
  redirect_prefixes?: string[]
  path_match?: 'within' | 'within_or_ancestor'
  services?: string[]
  containers?: string[]
  kinds?: string[]
  namespaces?: string[]
  names?: string[]
  command_regex?: string[]
}

export interface CommandPolicyRuleInfo {
  id: string
  name: string
  description: string | null
  enabled: boolean
  effect: 'deny' | 'ask'
  tools: string[]
  host_scope: { aliases?: string[] }
  matcher: CommandPolicyMatcher
  matcher_version: number
  group_id?: string | null
  group_name?: string | null
  reason: string
  version: number
  created_by: string
  created_at: string | null
  updated_at: string | null
}

export interface CommandPolicyRulePayload {
  name: string
  description?: string | null
  effect: 'deny' | 'ask'
  tools?: string[]
  host_scope?: { aliases?: string[] }
  matcher: CommandPolicyMatcher
  reason: string
}

export interface CommandPolicyDraftRule {
  name: string
  effect: 'deny'
  tools: string[]
  matcher: CommandPolicyMatcher
  reason: string
  host_scope: { aliases?: string[] }
}

export interface CommandPolicyDraft {
  summary: string
  questions: string[]
  rules: CommandPolicyDraftRule[]
  warnings: string[]
  model: string
}

export interface CommandPolicyPreviewCommand {
  command: string
  source: 'sample' | 'recent'
  decision: 'allow' | 'ask' | 'deny' | 'invalid'
  matched_rules: string[]
  reason: string
}

export interface CommandPolicyPreview {
  commands: CommandPolicyPreviewCommand[]
  rules: Array<{ name: string; matched: number; examples: string[] }>
  sampled: number
  warnings: string[]
}

export interface CommandPolicySystemRule {
  code: string
  effect: 'deny' | 'ask'
  summary: string
  source: string
}

export interface CommandPolicyPayload {
  revision: number
  enforcement: 'enforce' | 'observe'
  strict: boolean
  enabled: boolean
  parser_version: string
  system_rules: CommandPolicySystemRule[]
  rules: CommandPolicyRuleInfo[]
}

export interface CommandPolicyMatchedRule {
  rule_id: string
  rule_name: string
  rule_version: number
  effect: 'deny' | 'ask'
  reason: string
  confidence: 'match' | 'possible' | 'uncertain'
  source: string
}

export interface CommandPolicyDecision {
  tool: string
  host: string | null
  target_address: string | null
  decision: 'allow' | 'ask' | 'deny'
  code: string
  reason: string
  rule_ids: string[]
  matched_rules: CommandPolicyMatchedRule[]
  parser_status: string
  parser_version: string
  fingerprint: string
  policy_revision: number
  enforcement: 'enforce' | 'observe'
  lease_eligible: boolean
  command_preview: string
  observed_effect?: 'allow' | 'ask' | 'deny'
  observed_code?: string
  observed_reason?: string
}

export interface CommandPolicyTestResult {
  decision: CommandPolicyDecision | null
  enforced: CommandPolicyDecision | null
  policy_revision: number
  parser_version: string
  executed: boolean
}

export interface CommandPolicyObservability {
  days: number
  decisions: number
  allow: number
  ask: number
  deny: number
  observed_hits: number
  observed_ask: number
  observed_deny: number
  truncated: boolean
  by_code: { code: string; count: number }[]
  by_tool: { tool: string; count: number }[]
  by_host: { host: string; count: number }[]
  by_day: {
    date: string
    decisions: number
    allow: number
    ask: number
    deny: number
    observed: number
  }[]
  top_rules: { rule_id: string; rule_name: string; effect: string; count: number }[]
  top_commands: { command: string; count: number }[]
}

export interface ContextRefInfo {
  id: string
  session_id: string
  run_id: string | null
  kind: string
  label: string | null
  size_bytes: number
  content: string
  created_at: string | null
  expires_at: string | null
}

export interface CustomToolInfo {
  id: string
  name: string
  description: string
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  url: string
  has_headers: boolean
  header_keys: string[]
  input_schema: Record<string, unknown>
  allowed_hosts: string[]
  domain: string | null
  tags: string[]
  read_only: boolean
  approval_mode: 'auto' | 'always'
  timeout_seconds: number
  enabled: boolean
  version: string
  created_at: string | null
  updated_at: string | null
}

export interface CustomToolPayload {
  name: string
  description?: string | null
  method: CustomToolInfo['method']
  url: string
  headers?: Record<string, string>
  clear_headers?: boolean
  input_schema: Record<string, unknown>
  allowed_hosts: string[]
  domain?: string | null
  tags: string[]
  read_only: boolean
  approval_mode: 'auto' | 'always'
  timeout_seconds: number
  enabled: boolean
  version: string
}

export interface CustomToolTestResult {
  ok: boolean
  output?: string
  error?: string
}

export interface McpServerInfo {
  id: string
  name: string
  description: string | null
  command: string
  args: string[]
  has_env: boolean
  env_keys: string[]
  enabled: boolean
  approval_mode: 'auto' | 'always'
  allowed_tools: string[]
  trust_readonly_annotations: boolean
  timeout_seconds: number
  preset_id: string | null
  workspace_id: string | null
  created_at: string | null
  updated_at: string | null
}

export interface McpServerPayload {
  name: string
  description?: string | null
  command: string
  args: string[]
  env?: Record<string, string> | null
  clear_env?: boolean
  enabled?: boolean
  approval_mode?: 'auto' | 'always'
  allowed_tools?: string[]
  trust_readonly_annotations?: boolean
  timeout_seconds?: number
  workspace_id?: string | null
}

export interface McpToolInfo {
  name: string
  description: string
  input_schema: Record<string, unknown>
  annotations: Record<string, unknown>
  requires_approval: boolean
  allowed: boolean
}

export interface McpPresetField {
  key: string
  label: string
  target: 'env' | 'arg'
  kind?: 'text' | 'directory'
  secret?: boolean
  placeholder?: string
  help?: string
  suggestions?: string[]
}

export interface McpPresetInfo {
  id: string
  title: string
  name: string
  category: string
  description: string
  command: string
  args: string[]
  fields: McpPresetField[]
  approval_mode: 'auto' | 'always'
  allowed_tools: string[]
  trust_readonly_annotations: boolean
  timeout_seconds: number
  homepage: string
  notes: string
  runtime_available: boolean
  runtime_hint: string
  installed_server_ids: string[]
}

export interface EmbeddingSettingsInfo {
  enabled: boolean
  base_url: string | null
  model: string | null
  has_api_key: boolean
  legacy: boolean
  configured: boolean
}

export interface EmbeddingSettingsPayload {
  enabled?: boolean
  base_url?: string | null
  model?: string | null
  api_key?: string
  clear_api_key?: boolean
}

export interface EmbeddingTestResult {
  ok: boolean
  error?: string
  dimension?: number
  expected_dimension?: number
  warning?: string | null
}

export interface SettingsStatus {
  needs_setup: boolean
  model_configured: boolean
  server_count: number
  database: string
  config_source: 'database' | 'env'
  default_provider_name: string | null
  default_model: string | null
  servers: string[]
  version?: string
  data_dir?: string
  database_path?: string | null
  database_size_bytes?: number | null
}

export interface ProviderTestResult {
  provider: string
  chat: {
    ok: boolean
    latency_ms?: number
    reply?: string
    error?: string
  }
  proxy?: {
    mode: ProviderProxyMode
    effective_proxy: string | null
    bypassed: boolean
    reason: string
  }
  embedding?: {
    ok: boolean | null
    latency_ms?: number
    dimensions?: number
    message?: string
    error?: string
  }
}

export interface ServerTestStep {
  node: string | null
  stage: string
  status: 'running' | 'ok' | 'failed'
  detail: string
  duration_ms?: number
}

export interface ServerTestResult {
  ok: boolean
  latency_ms?: number
  output?: string
  error?: string
  steps?: ServerTestStep[]
  connection?: ConnectionSummary | null
}

export type ExternalToolCategory = 'terminal' | 'sftp' | 'editor'
export type ExternalToolAction = 'open_workspace' | 'ssh' | 'sftp'

export interface ExternalToolDefinition {
  id: string
  name: string
  category: ExternalToolCategory
  preset_id: string | null
  executable_path: string
  argv_template: string[]
}

export interface ExternalToolAvailability {
  available: boolean
  local: boolean
  execution_scope: string
  storage_mode: string
  reason: string | null
}

export interface ExternalToolsConfig {
  tools: ExternalToolDefinition[]
  defaults: Record<ExternalToolCategory, string>
  availability: ExternalToolAvailability
  tool_availability: Record<string, boolean>
}

export interface ExternalToolPreset {
  id: string
  name: string
  category: ExternalToolCategory
  argv_template: string[]
  detected_path: string | null
  available: boolean
}

export interface ExternalToolLaunchResult {
  success: boolean
  launched: boolean
  action: ExternalToolAction
  tool_id: string
  effective_argv: string[]
  display_target: string
  available: boolean
}


export interface LocalRootInfo {
  path: string
  label?: string | null
  read: boolean
  write: boolean
  upload: boolean
}

export interface LocalRuleInfo {
  path_prefix: string
  effect: 'allow' | 'deny' | 'ask'
}

export interface LocalLimitsInfo {
  read_max_bytes: number
  write_max_bytes: number
  upload_max_bytes: number
}

export interface LocalSettingsInfo {
  enabled: boolean
  mode: 'ask' | 'auto' | 'readonly' | 'deny'
  roots: LocalRootInfo[]
  rules: LocalRuleInfo[]
  sensitive_paths: string[]
  limits: LocalLimitsInfo
}
