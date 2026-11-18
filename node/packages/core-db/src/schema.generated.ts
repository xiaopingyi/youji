/* Generated from contracts/schema.sql by node/tools/generate-schema.mjs. */
import { sql } from 'drizzle-orm'
import { integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const accessNodes = sqliteTable('access_nodes', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  kind: text('kind').notNull(),
  groupName: text('group_name'),
  description: text('description'),
  configAlias: text('config_alias'),
  address: text('address'),
  sshUser: text('ssh_user'),
  sshPort: integer('ssh_port').notNull(),
  identityFile: text('identity_file'),
  authMethod: text('auth_method').notNull(),
  passwordCiphertext: text('password_ciphertext'),
  otpCredentialId: text('otp_credential_id'),
  flow: text('flow', { mode: 'json' }).notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const agentEndpoints = sqliteTable('agent_endpoints', {
  id: text('id').primaryKey().notNull(),
  workspaceId: text('workspace_id').notNull(),
  name: text('name').notNull(),
  serverAlias: text('server_alias').notNull(),
  status: text('status').notNull(),
  tokenHash: text('token_hash'),
  tokenPrefix: text('token_prefix'),
  tokenExpiresAt: text('token_expires_at'),
  enrollmentHash: text('enrollment_hash'),
  enrollmentPrefix: text('enrollment_prefix'),
  enrollmentExpiresAt: text('enrollment_expires_at'),
  enrolledAt: text('enrolled_at'),
  hostname: text('hostname'),
  agentVersion: text('agent_version'),
  capabilities: text('capabilities', { mode: 'json' }).notNull(),
  lastSeenAt: text('last_seen_at'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const agents = sqliteTable('agents', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  description: text('description'),
  draftConfig: text('draft_config', { mode: 'json' }).notNull(),
  publishedVersionId: text('published_version_id'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const alertEscalationRules = sqliteTable('alert_escalation_rules', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  workspaceId: text('workspace_id'),
  afterMinutes: integer('after_minutes').notNull(),
  channelIds: text('channel_ids', { mode: 'json' }).notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const alertInstances = sqliteTable('alert_instances', {
  id: text('id').primaryKey().notNull(),
  workspaceId: text('workspace_id').notNull(),
  serverId: text('server_id').notNull(),
  ruleId: text('rule_id').notNull(),
  fingerprint: text('fingerprint').notNull(),
  metric: text('metric').notNull(),
  dimensions: text('dimensions', { mode: 'json' }).notNull(),
  severity: text('severity').notNull(),
  conditionState: text('condition_state').notNull(),
  workflowState: text('workflow_state').notNull(),
  value: real('value'),
  threshold: real('threshold').notNull(),
  firstFiredAt: text('first_fired_at'),
  lastFiredAt: text('last_fired_at'),
  lastValueAt: text('last_value_at'),
  recoveredAt: text('recovered_at'),
  lastNotifiedAt: text('last_notified_at'),
  notificationCount: integer('notification_count').notNull(),
  diagnosticRunId: text('diagnostic_run_id'),
  lastDiagnosedAt: text('last_diagnosed_at'),
  escalationLevel: integer('escalation_level').notNull(),
  lastEscalatedAt: text('last_escalated_at'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const alertRules = sqliteTable('alert_rules', {
  id: text('id').primaryKey().notNull(),
  workspaceId: text('workspace_id'),
  serverId: text('server_id'),
  pathGlob: text('path_glob'),
  name: text('name').notNull(),
  metric: text('metric').notNull(),
  comparator: text('comparator').notNull(),
  threshold: real('threshold').notNull(),
  recoveryThreshold: real('recovery_threshold'),
  consecutive: integer('consecutive').notNull(),
  severity: text('severity').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  builtin: integer('builtin', { mode: 'boolean' }).notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const appState = sqliteTable('app_state', {
  key: text('key').primaryKey().notNull(),
  valueJson: text('value_json', { mode: 'json' }).notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const auditLogs = sqliteTable('audit_logs', {
  id: text('id').primaryKey().notNull(),
  occurredAt: text('occurred_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  recordedAt: text('recorded_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  actorType: text('actor_type').notNull(),
  actorId: text('actor_id').notNull(),
  deviceId: text('device_id').notNull(),
  category: text('category').notNull(),
  action: text('action').notNull(),
  outcome: text('outcome').notNull(),
  severity: text('severity').notNull(),
  sessionId: text('session_id'),
  runId: text('run_id'),
  resourceType: text('resource_type'),
  resourceId: text('resource_id'),
  requestId: text('request_id'),
  source: text('source').notNull(),
  summary: text('summary').notNull(),
  changesJson: text('changes_json', { mode: 'json' }).notNull(),
  metadataJson: text('metadata_json', { mode: 'json' }).notNull(),
  errorCode: text('error_code'),
})

export const autoRemediationPolicies = sqliteTable('auto_remediation_policies', {
  id: text('id').primaryKey().notNull(),
  workspaceId: text('workspace_id').notNull(),
  name: text('name').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  ruleId: text('rule_id'),
  metric: text('metric'),
  serverId: text('server_id'),
  toolName: text('tool_name').notNull(),
  arguments: text('arguments', { mode: 'json' }).notNull(),
  verifyToolName: text('verify_tool_name'),
  verifyArguments: text('verify_arguments', { mode: 'json' }).notNull(),
  rollbackToolName: text('rollback_tool_name').notNull(),
  rollbackArguments: text('rollback_arguments', { mode: 'json' }).notNull(),
  dryRun: integer('dry_run', { mode: 'boolean' }).notNull(),
  autoApprove: integer('auto_approve', { mode: 'boolean' }).notNull(),
  maxAttemptsPerHour: integer('max_attempts_per_hour').notNull(),
  cooldownMinutes: integer('cooldown_minutes').notNull(),
  allowedStartHour: integer('allowed_start_hour').notNull(),
  allowedEndHour: integer('allowed_end_hour').notNull(),
  consecutiveFailures: integer('consecutive_failures').notNull(),
  disabledReason: text('disabled_reason'),
  lastTriggeredAt: text('last_triggered_at'),
  lastChangeId: text('last_change_id'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const backupReservations = sqliteTable('backup_reservations', {
  id: text('id').primaryKey().notNull(),
  serverId: text('server_id').notNull(),
  path: text('path').notNull(),
  reservedBytes: integer('reserved_bytes').notNull(),
  owner: text('owner').notNull(),
  expiresAt: text('expires_at').notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const backupRules = sqliteTable('backup_rules', {
  id: text('id').primaryKey().notNull(),
  scope: text('scope').notNull(),
  workspaceId: text('workspace_id'),
  serverId: text('server_id'),
  pathGlob: text('path_glob'),
  kind: text('kind').notNull(),
  destination: text('destination').notNull(),
  namePattern: text('name_pattern').notNull(),
  maxSizeBytes: integer('max_size_bytes').notNull(),
  retentionVersions: integer('retention_versions').notNull(),
  retentionDays: integer('retention_days').notNull(),
  priority: integer('priority').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  options: text('options', { mode: 'json' }).notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const changeRecords = sqliteTable('change_records', {
  id: text('id').primaryKey().notNull(),
  workspaceId: text('workspace_id').notNull(),
  title: text('title').notNull(),
  summary: text('summary'),
  source: text('source').notNull(),
  status: text('status').notNull(),
  riskLevel: text('risk_level').notNull(),
  impact: text('impact'),
  policyRevision: integer('policy_revision'),
  correlationId: text('correlation_id'),
  createdBy: text('created_by').notNull(),
  error: text('error'),
  startedAt: text('started_at'),
  finishedAt: text('finished_at'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const checkResults = sqliteTable('check_results', {
  id: text('id').primaryKey().notNull(),
  jobId: text('job_id'),
  workspaceId: text('workspace_id').notNull(),
  serverId: text('server_id').notNull(),
  ruleId: text('rule_id').notNull(),
  ruleName: text('rule_name').notNull(),
  category: text('category').notNull(),
  severity: text('severity').notNull(),
  status: text('status').notNull(),
  summary: text('summary'),
  details: text('details', { mode: 'json' }).notNull(),
  evidence: text('evidence'),
  checkedAt: text('checked_at').notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const checkRules = sqliteTable('check_rules', {
  id: text('id').primaryKey().notNull(),
  workspaceId: text('workspace_id'),
  serverId: text('server_id'),
  name: text('name').notNull(),
  category: text('category').notNull(),
  severity: text('severity').notNull(),
  description: text('description'),
  checkType: text('check_type').notNull(),
  params: text('params', { mode: 'json' }).notNull(),
  remediation: text('remediation'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  builtin: integer('builtin', { mode: 'boolean' }).notNull(),
  heavy: integer('heavy', { mode: 'boolean' }).notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const commandPolicyRules = sqliteTable('command_policy_rules', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  description: text('description'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  effect: text('effect').notNull(),
  tools: text('tools', { mode: 'json' }),
  hostScope: text('host_scope', { mode: 'json' }).notNull(),
  matcher: text('matcher', { mode: 'json' }).notNull(),
  matcherVersion: integer('matcher_version').notNull(),
  groupId: text('group_id'),
  groupName: text('group_name'),
  reason: text('reason').notNull(),
  version: integer('version').notNull(),
  createdBy: text('created_by').notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const configPlanSecrets = sqliteTable('config_plan_secrets', {
  id: text('id').primaryKey().notNull(),
  planId: text('plan_id').notNull(),
  secretKey: text('secret_key').notNull(),
  ciphertext: text('ciphertext').notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const configPlans = sqliteTable('config_plans', {
  id: text('id').primaryKey().notNull(),
  title: text('title').notNull(),
  workspaceId: text('workspace_id'),
  operations: text('operations', { mode: 'json' }).notNull(),
  plan: text('plan', { mode: 'json' }).notNull(),
  planHash: text('plan_hash').notNull(),
  status: text('status').notNull(),
  approvalId: text('approval_id'),
  result: text('result', { mode: 'json' }),
  error: text('error'),
  createdBy: text('created_by').notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  appliedAt: text('applied_at'),
})

export const configState = sqliteTable('config_state', {
  id: text('id').primaryKey().notNull(),
  revision: integer('revision').notNull(),
  sourcePath: text('source_path').notNull(),
  sourceHash: text('source_hash'),
  appliedAt: text('applied_at'),
  lastError: text('last_error'),
})

export const customTools = sqliteTable('custom_tools', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  description: text('description').notNull(),
  method: text('method').notNull(),
  url: text('url').notNull(),
  inputSchema: text('input_schema', { mode: 'json' }).notNull(),
  allowedHosts: text('allowed_hosts', { mode: 'json' }).notNull(),
  domain: text('domain'),
  tags: text('tags', { mode: 'json' }).notNull(),
  readOnly: integer('read_only', { mode: 'boolean' }).notNull(),
  approvalMode: text('approval_mode').notNull(),
  timeoutSeconds: integer('timeout_seconds').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  version: text('version').notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const dataSources = sqliteTable('data_sources', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  kind: text('kind').notNull(),
  endpoint: text('endpoint').notNull(),
  port: integer('port'),
  database: text('database'),
  username: text('username'),
  passwordCiphertext: text('password_ciphertext'),
  options: text('options', { mode: 'json' }).notNull(),
  workspaceId: text('workspace_id').notNull(),
  serverId: text('server_id'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  readOnly: integer('read_only', { mode: 'boolean' }).notNull(),
  lastStatus: text('last_status'),
  lastError: text('last_error'),
  lastCheckedAt: text('last_checked_at'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const documents = sqliteTable('documents', {
  id: text('id').primaryKey().notNull(),
  title: text('title').notNull(),
  content: text('content').notNull(),
  visibility: text('visibility').notNull(),
  workspaceId: text('workspace_id'),
  projectAlias: text('project_alias'),
  chunkCount: integer('chunk_count').notNull(),
  archivedAt: text('archived_at'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const evalRuns = sqliteTable('eval_runs', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  variantA: text('variant_a').notNull(),
  variantB: text('variant_b').notNull(),
  summary: text('summary', { mode: 'json' }).notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  finishedAt: text('finished_at'),
})

export const extensionContexts = sqliteTable('extension_contexts', {
  ownerTable: text('owner_table').primaryKey().notNull(),
  ownerId: text('owner_id').primaryKey().notNull(),
  namespace: text('namespace').primaryKey().notNull(),
  payload: text('payload', { mode: 'json' }).notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const fileBackups = sqliteTable('file_backups', {
  id: text('id').primaryKey().notNull(),
  workspaceId: text('workspace_id').notNull(),
  serverId: text('server_id').notNull(),
  sourcePath: text('source_path').notNull(),
  backupPath: text('backup_path').notNull(),
  kind: text('kind').notNull(),
  destination: text('destination').notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  sha256: text('sha256').notNull(),
  ruleId: text('rule_id'),
  version: integer('version').notNull(),
  pinned: integer('pinned', { mode: 'boolean' }).notNull(),
  status: text('status').notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  expiresAt: text('expires_at'),
  runId: text('run_id'),
  operationId: text('operation_id'),
})

export const fileOperations = sqliteTable('file_operations', {
  id: text('id').primaryKey().notNull(),
  workspaceId: text('workspace_id').notNull(),
  serverId: text('server_id').notNull(),
  path: text('path').notNull(),
  operation: text('operation').notNull(),
  beforeHash: text('before_hash'),
  afterHash: text('after_hash'),
  backupId: text('backup_id'),
  approvalId: text('approval_id'),
  status: text('status').notNull(),
  error: text('error'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  finishedAt: text('finished_at'),
})

export const findingExceptions = sqliteTable('finding_exceptions', {
  id: text('id').primaryKey().notNull(),
  workspaceId: text('workspace_id').notNull(),
  serverId: text('server_id').notNull(),
  ruleId: text('rule_id').notNull(),
  fingerprint: text('fingerprint').notNull(),
  reason: text('reason').notNull(),
  createdBy: text('created_by').notNull(),
  expiresAt: text('expires_at'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const findingInstances = sqliteTable('finding_instances', {
  id: text('id').primaryKey().notNull(),
  workspaceId: text('workspace_id').notNull(),
  serverId: text('server_id').notNull(),
  ruleId: text('rule_id').notNull(),
  fingerprint: text('fingerprint').notNull(),
  title: text('title').notNull(),
  category: text('category').notNull(),
  severity: text('severity').notNull(),
  status: text('status').notNull(),
  firstSeenAt: text('first_seen_at').notNull(),
  lastSeenAt: text('last_seen_at').notNull(),
  lastCheckedAt: text('last_checked_at'),
  resolvedAt: text('resolved_at'),
  details: text('details', { mode: 'json' }).notNull(),
  checkResultId: text('check_result_id'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const interactionProfiles = sqliteTable('interaction_profiles', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  description: text('description'),
  steps: text('steps').notNull(),
  timeoutSeconds: integer('timeout_seconds').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const libraryItems = sqliteTable('library_items', {
  id: text('id').primaryKey().notNull(),
  kind: text('kind').notNull(),
  name: text('name').notNull(),
  description: text('description'),
  draftContent: text('draft_content').notNull(),
  catalogKey: text('catalog_key'),
  permissions: text('permissions', { mode: 'json' }).notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const mcpServers = sqliteTable('mcp_servers', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  description: text('description'),
  command: text('command').notNull(),
  args: text('args', { mode: 'json' }).notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  approvalMode: text('approval_mode').notNull(),
  allowedTools: text('allowed_tools', { mode: 'json' }).notNull(),
  trustReadonlyAnnotations: integer('trust_readonly_annotations', { mode: 'boolean' }).notNull(),
  timeoutSeconds: integer('timeout_seconds').notNull(),
  presetId: text('preset_id'),
  workspaceId: text('workspace_id'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const memoryEntries = sqliteTable('memory_entries', {
  id: text('id').primaryKey().notNull(),
  workspaceId: text('workspace_id').notNull(),
  environmentAlias: text('environment_alias'),
  environmentKey: text('environment_key').notNull(),
  kind: text('kind').notNull(),
  title: text('title'),
  entity: text('entity').notNull(),
  predicate: text('predicate').notNull(),
  usageScenario: text('usage_scenario'),
  keywords: text('keywords'),
  source: text('source'),
  lastUsedAt: text('last_used_at'),
  status: text('status').notNull(),
  currentRevisionId: text('current_revision_id'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const memoryJobs = sqliteTable('memory_jobs', {
  id: integer('id').primaryKey({ autoIncrement: true }).notNull(),
  workspaceId: text('workspace_id').notNull(),
  sourceType: text('source_type').notNull(),
  sourceId: text('source_id').notNull(),
  pipelineVersion: text('pipeline_version').notNull(),
  state: text('state').notNull(),
  attempts: integer('attempts').notNull(),
  notBefore: text('not_before').notNull(),
  errorCode: text('error_code'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const memorySuppressions = sqliteTable('memory_suppressions', {
  id: integer('id').primaryKey({ autoIncrement: true }).notNull(),
  workspaceId: text('workspace_id').notNull(),
  entryId: text('entry_id'),
  sourceType: text('source_type'),
  sourceId: text('source_id'),
  reason: text('reason'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const metricRollups = sqliteTable('metric_rollups', {
  id: text('id').primaryKey().notNull(),
  workspaceId: text('workspace_id').notNull(),
  serverId: text('server_id').notNull(),
  metric: text('metric').notNull(),
  dimensions: text('dimensions', { mode: 'json' }).notNull(),
  dimensionsKey: text('dimensions_key').notNull(),
  bucket: text('bucket').notNull(),
  bucketStart: text('bucket_start').notNull(),
  valueAvg: real('value_avg').notNull(),
  valueMin: real('value_min').notNull(),
  valueMax: real('value_max').notNull(),
  sampleCount: integer('sample_count').notNull(),
  unit: text('unit'),
  source: text('source').notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const metricSamples = sqliteTable('metric_samples', {
  id: text('id').primaryKey().notNull(),
  workspaceId: text('workspace_id').notNull(),
  serverId: text('server_id').notNull(),
  metric: text('metric').notNull(),
  dimensions: text('dimensions', { mode: 'json' }).notNull(),
  value: real('value').notNull(),
  unit: text('unit'),
  source: text('source').notNull(),
  observedAt: text('observed_at').notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const monitorSources = sqliteTable('monitor_sources', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  kind: text('kind').notNull(),
  baseUrl: text('base_url').notNull(),
  tokenCiphertext: text('token_ciphertext'),
  workspaceId: text('workspace_id').notNull(),
  queries: text('queries', { mode: 'json' }).notNull(),
  instanceMap: text('instance_map', { mode: 'json' }).notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  lastStatus: text('last_status'),
  lastError: text('last_error'),
  lastCheckedAt: text('last_checked_at'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const notificationChannels = sqliteTable('notification_channels', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  kind: text('kind').notNull(),
  configCiphertext: text('config_ciphertext').notNull(),
  events: text('events', { mode: 'json' }).notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const notificationDeliveries = sqliteTable('notification_deliveries', {
  id: text('id').primaryKey().notNull(),
  channelId: text('channel_id').notNull(),
  channelName: text('channel_name').notNull(),
  kind: text('kind').notNull(),
  event: text('event').notNull(),
  title: text('title').notNull(),
  content: text('content').notNull(),
  status: text('status').notNull(),
  attempts: integer('attempts').notNull(),
  responseCode: integer('response_code'),
  error: text('error'),
  nextRetryAt: text('next_retry_at'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const notificationRoutes = sqliteTable('notification_routes', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  workspaceId: text('workspace_id'),
  serverId: text('server_id'),
  events: text('events', { mode: 'json' }).notNull(),
  metricGlob: text('metric_glob'),
  minSeverity: text('min_severity').notNull(),
  channelIds: text('channel_ids', { mode: 'json' }).notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const opsEvidence = sqliteTable('ops_evidence', {
  id: text('id').primaryKey().notNull(),
  workspaceId: text('workspace_id').notNull(),
  resourceId: text('resource_id').notNull(),
  batchId: text('batch_id'),
  sourceType: text('source_type').notNull(),
  collectorId: text('collector_id').notNull(),
  contentRedacted: text('content_redacted').notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  truncated: integer('truncated', { mode: 'boolean' }).notNull(),
  exitCode: integer('exit_code'),
  contentHash: text('content_hash'),
  observedAt: text('observed_at').notNull(),
  expiresAt: text('expires_at'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const opsFacts = sqliteTable('ops_facts', {
  workspaceId: text('workspace_id').primaryKey().notNull(),
  resourceId: text('resource_id').primaryKey().notNull(),
  category: text('category').primaryKey().notNull(),
  factKey: text('fact_key').primaryKey().notNull(),
  value: text('value', { mode: 'json' }).notNull(),
  unit: text('unit'),
  origin: text('origin').notNull(),
  collectorId: text('collector_id').notNull(),
  collectorVersion: text('collector_version').notNull(),
  observedAt: text('observed_at').notNull(),
  receivedAt: text('received_at').notNull(),
  expiresAt: text('expires_at'),
  evidenceId: text('evidence_id'),
  collectionStatus: text('collection_status').notNull(),
  coverage: text('coverage', { mode: 'json' }).notNull(),
  batchId: text('batch_id').notNull(),
  schemaVersion: integer('schema_version').notNull(),
})

export const opsJobEffects = sqliteTable('ops_job_effects', {
  eventId: text('event_id').primaryKey().notNull(),
  handler: text('handler').primaryKey().notNull(),
  processedAt: text('processed_at').notNull(),
})

export const opsJobs = sqliteTable('ops_jobs', {
  id: text('id').primaryKey().notNull(),
  workspaceId: text('workspace_id'),
  jobType: text('job_type').notNull(),
  scopeType: text('scope_type').notNull(),
  scopeId: text('scope_id'),
  status: text('status').notNull(),
  progress: text('progress', { mode: 'json' }).notNull(),
  payload: text('payload', { mode: 'json' }).notNull(),
  result: text('result', { mode: 'json' }),
  error: text('error'),
  idempotencyKey: text('idempotency_key'),
  createdBy: text('created_by').notNull(),
  attempts: integer('attempts').notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  startedAt: text('started_at'),
  finishedAt: text('finished_at'),
})

export const opsObservationBatches = sqliteTable('ops_observation_batches', {
  id: text('id').primaryKey().notNull(),
  workspaceId: text('workspace_id').notNull(),
  resourceId: text('resource_id').notNull(),
  mode: text('mode').notNull(),
  status: text('status').notNull(),
  planned: integer('planned').notNull(),
  succeeded: integer('succeeded').notNull(),
  failed: integer('failed').notNull(),
  skipped: integer('skipped').notNull(),
  coverage: text('coverage', { mode: 'json' }).notNull(),
  error: text('error'),
  startedAt: text('started_at'),
  finishedAt: text('finished_at'),
})

export const opsObservations = sqliteTable('ops_observations', {
  id: text('id').primaryKey().notNull(),
  batchId: text('batch_id').notNull(),
  workspaceId: text('workspace_id').notNull(),
  resourceId: text('resource_id').notNull(),
  category: text('category').notNull(),
  factKey: text('fact_key').notNull(),
  value: text('value', { mode: 'json' }).notNull(),
  unit: text('unit'),
  origin: text('origin').notNull(),
  collectorId: text('collector_id').notNull(),
  collectorVersion: text('collector_version').notNull(),
  observedAt: text('observed_at').notNull(),
  receivedAt: text('received_at').notNull(),
  expiresAt: text('expires_at'),
  evidenceId: text('evidence_id'),
  collectionStatus: text('collection_status').notNull(),
  coverage: text('coverage', { mode: 'json' }).notNull(),
  schemaVersion: integer('schema_version').notNull(),
})

export const opsOutbox = sqliteTable('ops_outbox', {
  id: text('id').primaryKey().notNull(),
  eventType: text('event_type').notNull(),
  payload: text('payload', { mode: 'json' }).notNull(),
  attempts: integer('attempts').notNull(),
  lastError: text('last_error'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  processedAt: text('processed_at'),
})

export const opsResourceLocks = sqliteTable('ops_resource_locks', {
  resourceKey: text('resource_key').primaryKey().notNull(),
  ownerToken: text('owner_token').notNull(),
  version: integer('version').notNull(),
  expiresAt: text('expires_at').notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const otpCredentials = sqliteTable('otp_credentials', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  issuer: text('issuer'),
  account: text('account'),
  groupName: text('group_name'),
  secretCiphertext: text('secret_ciphertext').notNull(),
  algorithm: text('algorithm').notNull(),
  digits: integer('digits').notNull(),
  period: integer('period').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const projectResources = sqliteTable('project_resources', {
  id: text('id').primaryKey().notNull(),
  workspaceId: text('workspace_id').notNull(),
  resourceType: text('resource_type').notNull(),
  resourceId: text('resource_id').notNull(),
  environment: text('environment'),
  role: text('role'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const scheduledTasks = sqliteTable('scheduled_tasks', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  prompt: text('prompt').notNull(),
  cronExpression: text('cron_expression').notNull(),
  agentId: text('agent_id'),
  agentVersionId: text('agent_version_id'),
  workspaceId: text('workspace_id'),
  projectAlias: text('project_alias'),
  notificationChannelIds: text('notification_channel_ids', { mode: 'json' }).notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  lastRunId: text('last_run_id'),
  lastRunAt: text('last_run_at'),
  lastStatus: text('last_status'),
  lastError: text('last_error'),
  lastFinishedAt: text('last_finished_at'),
  nextRunAt: text('next_run_at'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const secrets = sqliteTable('secrets', {
  ref: text('ref').primaryKey().notNull(),
  ciphertext: text('ciphertext').notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  rotatedAt: text('rotated_at'),
})

export const uploadJobs = sqliteTable('upload_jobs', {
  id: text('id').primaryKey().notNull(),
  host: text('host').notNull(),
  localPath: text('local_path').notNull(),
  remotePath: text('remote_path').notNull(),
  tempPath: text('temp_path').notNull(),
  totalBytes: integer('total_bytes').notNull(),
  mtimeNs: integer('mtime_ns').notNull(),
  sha256: text('sha256').notNull(),
  offsetBytes: integer('offset_bytes').notNull(),
  status: text('status').notNull(),
  error: text('error'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const usageRecords = sqliteTable('usage_records', {
  id: integer('id').primaryKey({ autoIncrement: true }).notNull(),
  runId: text('run_id'),
  sessionId: text('session_id'),
  model: text('model').notNull(),
  promptTokens: integer('prompt_tokens').notNull(),
  completionTokens: integer('completion_tokens').notNull(),
  totalTokens: integer('total_tokens').notNull(),
  usageSource: text('usage_source').notNull(),
  latencyMs: integer('latency_ms').notNull(),
  costUsd: real('cost_usd').notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const wikiNotes = sqliteTable('wiki_notes', {
  id: text('id').primaryKey().notNull(),
  pageId: text('page_id').notNull(),
  contentMd: text('content_md').notNull(),
  updatedBy: text('updated_by').notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const wikiPages = sqliteTable('wiki_pages', {
  id: text('id').primaryKey().notNull(),
  workspaceId: text('workspace_id').notNull(),
  scopeType: text('scope_type').notNull(),
  scopeId: text('scope_id').notNull(),
  category: text('category').notNull(),
  title: text('title').notNull(),
  contentMd: text('content_md').notNull(),
  contentJson: text('content_json', { mode: 'json' }).notNull(),
  contentHash: text('content_hash').notNull(),
  currentVersion: integer('current_version').notNull(),
  freshnessAt: text('freshness_at'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const wikiVersions = sqliteTable('wiki_versions', {
  id: text('id').primaryKey().notNull(),
  pageId: text('page_id').notNull(),
  version: integer('version').notNull(),
  contentMd: text('content_md').notNull(),
  contentHash: text('content_hash').notNull(),
  contentJson: text('content_json', { mode: 'json' }),
  sourceJson: text('source_json', { mode: 'json' }),
  changeKind: text('change_kind').notNull(),
  pinned: integer('pinned', { mode: 'boolean' }).notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const agentJobs = sqliteTable('agent_jobs', {
  id: text('id').primaryKey().notNull(),
  endpointId: text('endpoint_id').notNull(),
  workspaceId: text('workspace_id').notNull(),
  serverAlias: text('server_alias').notNull(),
  kind: text('kind').notNull(),
  sessionKey: text('session_key'),
  command: text('command').notNull(),
  timeoutSeconds: integer('timeout_seconds').notNull(),
  maxOutputChars: integer('max_output_chars').notNull(),
  status: text('status').notNull(),
  payload: text('payload', { mode: 'json' }),
  progressBytes: integer('progress_bytes').notNull(),
  exitCode: integer('exit_code'),
  stdout: text('stdout'),
  partialStdout: text('partial_stdout'),
  stderr: text('stderr'),
  error: text('error'),
  truncated: integer('truncated', { mode: 'boolean' }).notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  claimedAt: text('claimed_at'),
  finishedAt: text('finished_at'),
  expiresAt: text('expires_at'),
})

export const agentSessions = sqliteTable('agent_sessions', {
  id: text('id').primaryKey().notNull(),
  endpointId: text('endpoint_id').notNull(),
  workspaceId: text('workspace_id').notNull(),
  serverAlias: text('server_alias').notNull(),
  status: text('status').notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  lastUsedAt: text('last_used_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  closedAt: text('closed_at'),
})

export const agentVersions = sqliteTable('agent_versions', {
  id: text('id').primaryKey().notNull(),
  agentId: text('agent_id').notNull(),
  version: integer('version').notNull(),
  config: text('config', { mode: 'json' }).notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const attachments = sqliteTable('attachments', {
  id: text('id').primaryKey().notNull(),
  sessionId: text('session_id').notNull(),
  filename: text('filename').notNull(),
  contentType: text('content_type'),
  size: integer('size').notNull(),
  storagePath: text('storage_path'),
  textContent: text('text_content'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const changeSteps = sqliteTable('change_steps', {
  id: text('id').primaryKey().notNull(),
  changeId: text('change_id').notNull(),
  sequence: integer('sequence').notNull(),
  kind: text('kind').notNull(),
  toolName: text('tool_name').notNull(),
  arguments: text('arguments', { mode: 'json' }).notNull(),
  summary: text('summary').notNull(),
  host: text('host'),
  status: text('status').notNull(),
  approvalId: text('approval_id'),
  resultContent: text('result_content'),
  error: text('error'),
  readOnly: integer('read_only', { mode: 'boolean' }).notNull(),
  startedAt: text('started_at'),
  finishedAt: text('finished_at'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const connectionLinks = sqliteTable('connection_links', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  description: text('description'),
  groupName: text('group_name'),
  targetId: text('target_id').notNull(),
  nodeIds: text('node_ids', { mode: 'json' }).notNull(),
  resourceStrategy: text('resource_strategy').notNull(),
  resourceValue: text('resource_value'),
  resourcePattern: text('resource_pattern').notNull(),
  expectedAddress: text('expected_address'),
  accountPrompt: text('account_prompt').notNull(),
  passwordPrompt: text('password_prompt').notNull(),
  isDefault: integer('is_default', { mode: 'boolean' }).notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const contextRefs = sqliteTable('context_refs', {
  id: text('id').primaryKey().notNull(),
  sessionId: text('session_id').notNull(),
  runId: text('run_id'),
  kind: text('kind').notNull(),
  label: text('label'),
  preview: text('preview').notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  storedBytes: integer('stored_bytes').notNull(),
  storagePath: text('storage_path').notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  expiresAt: text('expires_at'),
})

export const documentChunks = sqliteTable('document_chunks', {
  id: integer('id').primaryKey({ autoIncrement: true }).notNull(),
  documentId: text('document_id').notNull(),
  seq: integer('seq').notNull(),
  content: text('content').notNull(),
  embedding: text('embedding', { mode: 'json' }).notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const evalResults = sqliteTable('eval_results', {
  id: integer('id').primaryKey({ autoIncrement: true }).notNull(),
  evalRunId: text('eval_run_id').notNull(),
  caseName: text('case_name').notNull(),
  variant: text('variant').notNull(),
  answer: text('answer'),
  hit: integer('hit', { mode: 'boolean' }).notNull(),
  latencyMs: integer('latency_ms').notNull(),
  totalTokens: integer('total_tokens').notNull(),
  error: text('error'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const fileCheckpoints = sqliteTable('file_checkpoints', {
  id: text('id').primaryKey().notNull(),
  sessionId: text('session_id').notNull(),
  runId: text('run_id'),
  workspaceId: text('workspace_id'),
  path: text('path').notNull(),
  operation: text('operation').notNull(),
  beforeExists: integer('before_exists', { mode: 'boolean' }).notNull(),
  beforeContent: text('before_content'),
  beforeMode: integer('before_mode'),
  beforeSha256: text('before_sha256'),
  afterSha256: text('after_sha256'),
  sizeBytes: integer('size_bytes').notNull(),
  status: text('status').notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  restoredAt: text('restored_at'),
})

export const libraryVersions = sqliteTable('library_versions', {
  id: text('id').primaryKey().notNull(),
  itemId: text('item_id').notNull(),
  version: integer('version').notNull(),
  content: text('content').notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const memoryRevisions = sqliteTable('memory_revisions', {
  id: text('id').primaryKey().notNull(),
  entryId: text('entry_id').notNull(),
  revisionNo: integer('revision_no').notNull(),
  content: text('content').notNull(),
  contentHash: text('content_hash').notNull(),
  origin: text('origin').notNull(),
  validFrom: text('valid_from').notNull(),
  validTo: text('valid_to'),
  embedding: text('embedding', { mode: 'json' }),
  embeddingModelKey: text('embedding_model_key').notNull(),
  embeddingStatus: text('embedding_status').notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const queryExecutions = sqliteTable('query_executions', {
  id: text('id').primaryKey().notNull(),
  dataSourceId: text('data_source_id').notNull(),
  workspaceId: text('workspace_id').notNull(),
  kind: text('kind').notNull(),
  statement: text('statement').notNull(),
  paramsDigest: text('params_digest'),
  status: text('status').notNull(),
  rowCount: integer('row_count').notNull(),
  elapsedMs: integer('elapsed_ms').notNull(),
  truncated: integer('truncated', { mode: 'boolean' }).notNull(),
  error: text('error'),
  actorId: text('actor_id').notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const wikiChunks = sqliteTable('wiki_chunks', {
  id: integer('id').primaryKey({ autoIncrement: true }).notNull(),
  pageId: text('page_id').notNull(),
  workspaceId: text('workspace_id').notNull(),
  seq: integer('seq').notNull(),
  heading: text('heading').notNull(),
  content: text('content').notNull(),
  contentHash: text('content_hash').notNull(),
  embedding: text('embedding', { mode: 'json' }),
  embeddingModelKey: text('embedding_model_key'),
  embeddingStatus: text('embedding_status').notNull(),
  embeddingAttempts: integer('embedding_attempts').notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const clientToolCalls = sqliteTable('client_tool_calls', {
  id: text('id').primaryKey().notNull(),
  runId: text('run_id').notNull(),
  callId: text('call_id').notNull(),
  toolName: text('tool_name').notNull(),
  arguments: text('arguments', { mode: 'json' }).notNull(),
  status: text('status').notNull(),
  resultContent: text('result_content'),
  isError: integer('is_error', { mode: 'boolean' }).notNull(),
  consumedAt: text('consumed_at'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const memorySources = sqliteTable('memory_sources', {
  id: integer('id').primaryKey({ autoIncrement: true }).notNull(),
  revisionId: text('revision_id').notNull(),
  sourceType: text('source_type').notNull(),
  sourceId: text('source_id').notNull(),
  sourceSessionId: text('source_session_id'),
  sourceTime: text('source_time'),
  sourceContentHash: text('source_content_hash'),
  readable: integer('readable', { mode: 'boolean' }).notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const messageFeedback = sqliteTable('message_feedback', {
  id: integer('id').primaryKey({ autoIncrement: true }).notNull(),
  sessionId: text('session_id').notNull(),
  messageId: integer('message_id').notNull(),
  runId: text('run_id'),
  rating: text('rating').notNull(),
  reasons: text('reasons', { mode: 'json' }).notNull(),
  comment: text('comment'),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  updatedAt: text('updated_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
})

export const runInjections = sqliteTable('run_injections', {
  id: text('id').primaryKey().notNull(),
  runId: text('run_id').notNull(),
  sessionId: text('session_id').notNull(),
  sourceRunId: text('source_run_id'),
  content: text('content').notNull(),
  status: text('status').notNull(),
  createdAt: text('created_at')
    .default(sql`CURRENT_TIMESTAMP`)
    .notNull(),
  deliveredAt: text('delivered_at'),
})
