import { sql } from 'drizzle-orm'
import { integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

const createdAt = () =>
  text('created_at')
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`)
const updatedAt = () =>
  text('updated_at')
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`)

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  title: text('title'),
  modelProviderId: text('model_provider_id'),
  modelEntryId: text('model_entry_id'),
  workspaceId: text('workspace_id'),
  projectAlias: text('project_alias'),
  projectAliases: text('project_aliases', { mode: 'json' }).$type<string[]>(),
  skillItemIds: text('skill_item_ids', { mode: 'json' }).$type<string[]>(),
  mcpServerIds: text('mcp_server_ids', { mode: 'json' }).$type<string[] | null>(),
  permissionMode: text('permission_mode').notNull(),
  planApproval: integer('plan_approval', { mode: 'boolean' }).notNull(),
  goalMode: integer('goal_mode', { mode: 'boolean' }).notNull(),
  goalMaxRounds: integer('goal_max_rounds').notNull(),
  shareMemory: integer('share_memory', { mode: 'boolean' }).notNull(),
  pinned: integer('pinned', { mode: 'boolean' }).notNull(),
  unread: integer('unread', { mode: 'boolean' }).notNull(),
  lastRunStatus: text('last_run_status'),
  lastRunAt: text('last_run_at'),
  createdAt: createdAt(),
})

export const messages = sqliteTable('messages', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  sessionId: text('session_id').notNull(),
  role: text('role').notNull(),
  content: text('content').notNull(),
  attachmentIds: text('attachment_ids', { mode: 'json' }).$type<string[]>().notNull(),
  createdAt: createdAt(),
})

export const runs = sqliteTable('runs', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull(),
  questionMessageId: integer('question_message_id'),
  agentVersionId: text('agent_version_id'),
  parentRunId: text('parent_run_id'),
  scheduledTaskId: text('scheduled_task_id'),
  status: text('status').notNull(),
  cancelRequested: integer('cancel_requested', { mode: 'boolean' }).notNull(),
  autoContinue: integer('auto_continue', { mode: 'boolean' }).notNull(),
  readOnly: integer('read_only', { mode: 'boolean' }).notNull(),
  question: text('question').notNull(),
  attachmentIds: text('attachment_ids', { mode: 'json' }).$type<string[]>().notNull(),
  answer: text('answer'),
  error: text('error'),
  createdAt: createdAt(),
  startedAt: text('started_at'),
  finishedAt: text('finished_at'),
})

export const runEvents = sqliteTable(
  'run_events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    runId: text('run_id').notNull(),
    seq: integer('seq').notNull(),
    kind: text('kind').notNull(),
    payload: text('payload', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    createdAt: createdAt(),
  },
  (table) => ({
    runSeq: uniqueIndex('uq_run_events_run_seq').on(table.runId, table.seq),
  }),
)

export const sessionEvents = sqliteTable(
  'session_events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    sessionId: text('session_id').notNull(),
    runId: text('run_id'),
    kind: text('kind').notNull(),
    role: text('role').notNull(),
    content: text('content').notNull(),
    callId: text('call_id'),
    toolName: text('tool_name'),
    payload: text('payload', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    createdAt: createdAt(),
  },
  (table) => ({
    runKindCall: uniqueIndex('uq_session_events_run_kind_call').on(
      table.runId,
      table.kind,
      table.callId,
    ),
  }),
)

export const approvals = sqliteTable(
  'approvals',
  {
    id: text('id').primaryKey(),
    runId: text('run_id').notNull(),
    sessionId: text('session_id').notNull(),
    callId: text('call_id').notNull(),
    toolName: text('tool_name').notNull(),
    arguments: text('arguments', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    summary: text('summary').notNull(),
    leaseScope: text('lease_scope', { mode: 'json' }).$type<Record<string, unknown>>(),
    status: text('status').notNull(),
    decidedBy: text('decided_by'),
    resultContent: text('result_content'),
    createdAt: createdAt(),
    expiresAt: text('expires_at').notNull(),
    decidedAt: text('decided_at'),
    executedAt: text('executed_at'),
    consumedAt: text('consumed_at'),
  },
  (table) => ({
    runCall: uniqueIndex('uq_approvals_run_call').on(table.runId, table.callId),
  }),
)

export const capabilityLeases = sqliteTable('capability_leases', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull(),
  runId: text('run_id'),
  approvalId: text('approval_id'),
  toolName: text('tool_name').notNull(),
  source: text('source').notNull(),
  host: text('host'),
  resource: text('resource'),
  scope: text('scope', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  label: text('label').notNull(),
  createdBy: text('created_by').notNull(),
  createdAt: createdAt(),
  expiresAt: text('expires_at').notNull(),
  revokedAt: text('revoked_at'),
  revokedBy: text('revoked_by'),
  lastUsedAt: text('last_used_at'),
  useCount: integer('use_count').notNull(),
})

export const taskStates = sqliteTable('task_states', {
  sessionId: text('session_id').primaryKey(),
  version: integer('version').notNull(),
  status: text('status').notNull(),
  goal: text('goal'),
  constraints: text('constraints', { mode: 'json' }).$type<unknown[]>().notNull(),
  decisions: text('decisions', { mode: 'json' }).$type<unknown[]>().notNull(),
  plan: text('plan', { mode: 'json' }).$type<unknown[]>().notNull(),
  planApproved: integer('plan_approved', { mode: 'boolean' }).notNull(),
  goalStatus: text('goal_status').notNull(),
  goalRounds: integer('goal_rounds').notNull(),
  goalMaxRounds: integer('goal_max_rounds').notNull(),
  openQuestions: text('open_questions', { mode: 'json' }).$type<unknown[]>().notNull(),
  artifacts: text('artifacts', { mode: 'json' }).$type<unknown[]>().notNull(),
  summary: text('summary'),
  summaryCoversEventId: integer('summary_covers_event_id').notNull(),
  lastEventId: integer('last_event_id').notNull(),
  lastRunId: text('last_run_id'),
  parentSessionId: text('parent_session_id'),
  forkedFromEventId: integer('forked_from_event_id'),
  updatedAt: updatedAt(),
})

/** 已绑定设备。一个用户多台设备，按设备凭证区分，无账号体系。 */
export const devices = sqliteTable('devices', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  platform: text('platform'),
  /** 设备凭证的 sha256，不存明文。 */
  tokenHash: text('token_hash').notNull(),
  /** admin | operator | viewer */
  role: text('role').notNull().default('viewer'),
  /** active | revoked */
  status: text('status').notNull().default('active'),
  /** 首次绑定时的平台/UA 等信息，仅作展示，不参与放行判定。 */
  inventory: text('inventory', { mode: 'json' }).$type<Record<string, unknown>>(),
  requestsSeen: integer('requests_seen').notNull().default(1),
  createdAt: createdAt(),
  lastSeenAt: text('last_seen_at')
    .notNull()
    .default(sql`CURRENT_TIMESTAMP`),
  approvedAt: text('approved_at'),
  revokedAt: text('revoked_at'),
})

/** 待主设备确认的接入请求。 */
export const deviceRequests = sqliteTable('device_requests', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  platform: text('platform'),
  userAgent: text('user_agent'),
  clientIp: text('client_ip'),
  tokenHash: text('token_hash').notNull(),
  /** pending | approved | denied */
  status: text('status').notNull().default('pending'),
  decidedAt: text('decided_at'),
  deviceId: text('device_id'),
  createdAt: createdAt(),
})

/** 会话写入权租约：同一会话同一时刻只有一个设备可写。 */
export const sessionLeases = sqliteTable(
  'session_leases',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    deviceId: text('device_id').notNull(),
    deviceName: text('device_name').notNull(),
    // 注意：列名是 acquired_at，不能用 createdAt()（那会映射成 created_at）。
    acquiredAt: text('acquired_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    lastUsedAt: text('last_used_at')
      .notNull()
      .default(sql`CURRENT_TIMESTAMP`),
    expiresAt: text('expires_at').notNull(),
  },
  (table) => [uniqueIndex('ix_session_leases_session').on(table.sessionId)],
)

export const appSettings = sqliteTable('app_settings', {
  id: text('id').primaryKey(),
  defaultMaxIterations: integer('default_max_iterations').notNull(),
  defaultKnowledgeScope: text('default_knowledge_scope').notNull(),
  defaultSystemPrompt: text('default_system_prompt'),
  approvalTtlMinutes: integer('approval_ttl_minutes').notNull(),
  contextMaxTokens: integer('context_max_tokens').notNull(),
  contextRefRetentionDays: integer('context_ref_retention_days').notNull(),
  runMaxTotalTokens: integer('run_max_total_tokens').notNull(),
  runMaxActiveSeconds: integer('run_max_active_seconds').notNull(),
  runMaxToolCalls: integer('run_max_tool_calls').notNull(),
  runMaxCostUsd: real('run_max_cost_usd').notNull(),
  embeddingEnabled: integer('embedding_enabled', { mode: 'boolean' }).notNull(),
  embeddingBaseUrl: text('embedding_base_url'),
  embeddingModel: text('embedding_model'),
  opsMonitoringEnabled: integer('ops_monitoring_enabled', { mode: 'boolean' }).notNull(),
  defaultPermissionMode: text('default_permission_mode').notNull().default('auto'),
  proxyMode: text('proxy_mode').notNull().default('direct'),
  proxyUrl: text('proxy_url'),
  proxyUsername: text('proxy_username'),
  proxyNoProxy: text('proxy_no_proxy'),
  updatedAt: updatedAt(),
})

export const workspaces = sqliteTable('workspaces', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description'),
  folders: text('folders', { mode: 'json' }).$type<string[]>().notNull(),
  instructions: text('instructions'),
  icon: text('icon'),
  color: text('color'),
  indexEnabled: integer('index_enabled', { mode: 'boolean' }).notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
  retrievalRevision: integer('retrieval_revision').notNull(),
  archivedAt: text('archived_at'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
})

export const serverTargets = sqliteTable(
  'server_targets',
  {
    id: text('id').primaryKey(),
    alias: text('alias').notNull(),
    name: text('name').notNull(),
    groupName: text('group_name'),
    description: text('description'),
    configAlias: text('config_alias'),
    interactionProfileId: text('interaction_profile_id'),
    interactionVars: text('interaction_vars', { mode: 'json' })
      .$type<Record<string, unknown>>()
      .notNull(),
    address: text('address'),
    sshUser: text('ssh_user'),
    sshPort: integer('ssh_port').notNull(),
    identityFile: text('identity_file'),
    authMethod: text('auth_method').notNull(),
    passwordCiphertext: text('password_ciphertext'),
    otpCredentialId: text('otp_credential_id'),
    otpMode: text('otp_mode').notNull(),
    jumpTargetId: text('jump_target_id'),
    jumpOnly: integer('jump_only', { mode: 'boolean' }).notNull(),
    compatMode: text('compat_mode').notNull(),
    compatMenuPattern: text('compat_menu_pattern').notNull(),
    compatMenuChoice: text('compat_menu_choice').notNull(),
    compatOtpPattern: text('compat_otp_pattern').notNull(),
    compatTsshPath: text('compat_tssh_path'),
    compatPostSteps: text('compat_post_steps'),
    compatUser: text('compat_user'),
    compatPasswordCiphertext: text('compat_password_ciphertext'),
    restartableServices: text('restartable_services', { mode: 'json' }).$type<string[]>().notNull(),
    readRoots: text('read_roots', { mode: 'json' }).$type<string[]>().notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull(),
    lastTestedAt: text('last_tested_at'),
    lastTestOk: integer('last_test_ok', { mode: 'boolean' }),
    lastTestError: text('last_test_error'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => ({
    alias: uniqueIndex('uq_server_targets_alias').on(table.alias),
  }),
)

export const modelProviders = sqliteTable('model_providers', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  baseUrl: text('base_url').notNull(),
  protocol: text('protocol').notNull(),
  model: text('model').notNull(),
  contextWindow: integer('context_window').notNull(),
  maxOutputTokens: integer('max_output_tokens').notNull(),
  contextBudgetTokens: integer('context_budget_tokens').notNull(),
  contextSource: text('context_source').notNull(),
  inputPricePerMillion: real('input_price_per_million').notNull(),
  outputPricePerMillion: real('output_price_per_million').notNull(),
  reasoningEffort: text('reasoning_effort'),
  embeddingBaseUrl: text('embedding_base_url'),
  embeddingModel: text('embedding_model'),
  supportsToolListChange: integer('supports_tool_list_change', { mode: 'boolean' }).notNull(),
  isDefault: integer('is_default', { mode: 'boolean' }).notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  proxyMode: text('proxy_mode').notNull().default('inherit'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
})

export const providerModels = sqliteTable(
  'provider_models',
  {
    id: text('id').primaryKey(),
    providerId: text('provider_id').notNull(),
    modelId: text('model_id').notNull(),
    displayName: text('display_name'),
    protocol: text('protocol').notNull(),
    contextWindow: integer('context_window').notNull(),
    maxOutputTokens: integer('max_output_tokens').notNull(),
    contextBudgetTokens: integer('context_budget_tokens').notNull(),
    contextSource: text('context_source').notNull(),
    inputPricePerMillion: real('input_price_per_million').notNull(),
    outputPricePerMillion: real('output_price_per_million').notNull(),
    reasoningMode: text('reasoning_mode').notNull(),
    reasoningEffort: text('reasoning_effort'),
    reasoningBudgetTokens: integer('reasoning_budget_tokens').notNull(),
    extraBodyJson: text('extra_body_json'),
    supportsTools: integer('supports_tools', { mode: 'boolean' }),
    enabled: integer('enabled', { mode: 'boolean' }).notNull(),
    isDefault: integer('is_default', { mode: 'boolean' }).notNull(),
    lastTestedAt: text('last_tested_at'),
    lastTestOk: integer('last_test_ok', { mode: 'boolean' }),
    lastTestError: text('last_test_error'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => ({
    providerModel: uniqueIndex('uq_provider_models_provider_model').on(
      table.providerId,
      table.modelId,
    ),
  }),
)
