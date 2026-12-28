// 由 scripts/generate-bridged-schemas.mjs 从 Python FastAPI OpenAPI 生成，请勿手改。
import { z } from 'zod'

/** 69 条桥接写路由的请求体字段（必填项 + 基础类型），可选字段保持 passthrough。 */
export const GENERATED_BRIDGED_BODY_SCHEMAS: Record<string, z.ZodTypeAny> = {
  'config-plans.secrets.create': z
    .object({
      secrets: z.record(z.string(), z.unknown()).optional(),
    })
    .passthrough(),
  'ops.actions.create': z
    .object({
      workspace_id: z.string(),
      server_id: z.string(),
      action: z.enum(['backup', 'restore', 'delete', 'cleanup'] as const),
      backup_id: z.string().nullable().optional(),
      path: z.string().nullable().optional(),
    })
    .passthrough(),
  'ops.agent-endpoints.create': z
    .object({
      workspace_id: z.string(),
      name: z.string(),
      server_alias: z.string(),
      enrollment_ttl_hours: z.number().optional(),
    })
    .passthrough(),
  'ops.agent-endpoints.update': z
    .object({
      name: z.string().nullable().optional(),
      enabled: z.boolean().nullable().optional(),
    })
    .passthrough(),
  'ops.agent-endpoints.rotate.create': z
    .object({
      enrollment_ttl_hours: z.number().optional(),
    })
    .passthrough(),
  'ops.alert-escalations.update': z
    .object({
      name: z.string().nullable().optional(),
      after_minutes: z.number().nullable().optional(),
      channel_ids: z.array(z.string()).nullable().optional(),
      enabled: z.boolean().nullable().optional(),
    })
    .passthrough(),
  'ops.alert-rules.import': z
    .object({
      workspace_id: z.string().nullable().optional(),
      replace: z.boolean().optional(),
      rules: z.array(z.unknown()).optional(),
    })
    .passthrough(),
  'ops.alert-rules.update': z
    .object({
      name: z.string().nullable().optional(),
      metric: z.string().nullable().optional(),
      comparator: z
        .enum(['>', '>='] as const)
        .nullable()
        .optional(),
      threshold: z.number().nullable().optional(),
      recovery_threshold: z.number().nullable().optional(),
      consecutive: z.number().nullable().optional(),
      severity: z
        .enum(['info', 'warning', 'critical'] as const)
        .nullable()
        .optional(),
      enabled: z.boolean().nullable().optional(),
      server_id: z.string().nullable().optional(),
      path_glob: z.string().nullable().optional(),
    })
    .passthrough(),
  'ops.alerts.workflow.create': z
    .object({
      state: z.enum(['open', 'acknowledged', 'investigating', 'resolved', 'suppressed'] as const),
    })
    .passthrough(),
  'ops.backup-rules.create': z
    .object({
      workspace_id: z.string().nullable().optional(),
      server_id: z.string().nullable().optional(),
      path_glob: z.string().nullable().optional(),
      kind: z.enum(['auto', 'text', 'artifact'] as const).optional(),
      destination: z.enum(['auto', 'local', 'same_dir'] as const).optional(),
      name_pattern: z.string().optional(),
      max_size_bytes: z.number().optional(),
      retention_versions: z.number().optional(),
      retention_days: z.number().optional(),
      priority: z.number().optional(),
      enabled: z.boolean().optional(),
    })
    .passthrough(),
  'ops.backup-rules.update': z
    .object({
      server_id: z.string().nullable().optional(),
      path_glob: z.string().nullable().optional(),
      kind: z
        .enum(['auto', 'text', 'artifact'] as const)
        .nullable()
        .optional(),
      destination: z
        .enum(['auto', 'local', 'same_dir'] as const)
        .nullable()
        .optional(),
      name_pattern: z.string().nullable().optional(),
      max_size_bytes: z.number().nullable().optional(),
      retention_versions: z.number().nullable().optional(),
      retention_days: z.number().nullable().optional(),
      priority: z.number().nullable().optional(),
      enabled: z.boolean().nullable().optional(),
    })
    .passthrough(),
  'ops.backups.pin.create': z
    .object({
      pinned: z.boolean(),
    })
    .passthrough(),
  'ops.check-rules.import': z
    .object({
      workspace_id: z.string().nullable().optional(),
      replace: z.boolean().optional(),
      rules: z.array(z.unknown()).optional(),
    })
    .passthrough(),
  'ops.check-rules.update': z
    .object({
      name: z.string().nullable().optional(),
      category: z
        .enum(['security_baseline', 'fault_sign', 'anomaly', 'virus'] as const)
        .nullable()
        .optional(),
      severity: z
        .enum(['info', 'warning', 'critical'] as const)
        .nullable()
        .optional(),
      check_type: z.string().nullable().optional(),
      params: z.record(z.string(), z.unknown()).nullable().optional(),
      description: z.string().nullable().optional(),
      remediation: z.string().nullable().optional(),
      server_id: z.string().nullable().optional(),
      enabled: z.boolean().nullable().optional(),
      heavy: z.boolean().nullable().optional(),
    })
    .passthrough(),
  'ops.data-sources.query.create': z
    .object({
      statement: z.string(),
      params: z.record(z.string(), z.unknown()).optional(),
      max_rows: z.number().optional(),
      timeout_seconds: z.number().optional(),
    })
    .passthrough(),
  'ops.findings.exception.create': z
    .object({
      reason: z.string(),
      expires_at: z.string().nullable().optional(),
    })
    .passthrough(),
  'ops.findings.workflow.create': z
    .object({
      state: z.enum(['open', 'acknowledged', 'investigating', 'resolved', 'suppressed'] as const),
    })
    .passthrough(),
  'ops.monitor-sources.update': z
    .object({
      name: z.string().nullable().optional(),
      base_url: z.string().nullable().optional(),
      token: z.string().nullable().optional(),
      queries: z.record(z.string(), z.unknown()).nullable().optional(),
      instance_map: z.record(z.string(), z.unknown()).nullable().optional(),
      enabled: z.boolean().nullable().optional(),
    })
    .passthrough(),
  'ops.projects.check-scan.create': z
    .object({
      servers: z.array(z.string()).optional(),
    })
    .passthrough(),
  'ops.projects.resources.create': z
    .object({
      server_id: z.string(),
      environment: z.string().nullable().optional(),
      role: z.string().nullable().optional(),
    })
    .passthrough(),
  'ops.projects.scan.create': z
    .object({
      servers: z.array(z.string()).optional(),
      mode: z.enum(['quick', 'full'] as const).optional(),
    })
    .passthrough(),
  'ops.projects.wiki.refresh': z
    .object({
      servers: z.array(z.string()).optional(),
      mode: z.enum(['quick', 'full'] as const).optional(),
    })
    .passthrough(),
  'ops.wiki.pages.update': z
    .object({
      content_md: z.string().optional(),
    })
    .passthrough(),
  'ops.wiki.pages.create': z
    .object({
      pinned: z.boolean(),
    })
    .passthrough(),
  'runs.client-tools.result.create': z
    .object({
      content: z.string().optional(),
      is_error: z.boolean().optional(),
    })
    .passthrough(),
  'runs.move': z
    .object({
      direction: z.string(),
    })
    .passthrough(),
  'runs.question.update': z
    .object({
      content: z.string(),
    })
    .passthrough(),
  'sessions.attachments.create': z
    .object({
      filename: z.string(),
      content_type: z.string().nullable().optional(),
      data_base64: z.string(),
    })
    .passthrough(),
  'sessions.messages.edit': z
    .object({
      content: z.string(),
    })
    .passthrough(),
  'settings.custom-tools.test': z
    .object({
      arguments: z.record(z.string(), z.unknown()).optional(),
    })
    .passthrough(),
  'settings.embedding.test': z
    .object({
      base_url: z.string().nullable().optional(),
      model: z.string().nullable().optional(),
      api_key: z.string().nullable().optional(),
    })
    .passthrough(),
  'settings.local.update': z
    .object({
      enabled: z.boolean().optional(),
      mode: z.enum(['ask', 'auto', 'readonly', 'deny'] as const).optional(),
      roots: z.array(z.unknown()).optional(),
      rules: z.array(z.unknown()).optional(),
      sensitive_paths: z.array(z.string()).optional(),
      limits: z.record(z.string(), z.unknown()).optional(),
    })
    .passthrough(),
  'settings.mcp-presets.install': z
    .object({
      name: z.string().nullable().optional(),
      values: z.record(z.string(), z.unknown()).optional(),
    })
    .passthrough(),
  'settings.mcp-servers.duplicate': z
    .object({
      name: z.string(),
    })
    .passthrough(),
  'settings.model-candidates.fetch': z
    .object({
      base_url: z.string(),
      api_key: z.string().nullable().optional(),
      protocol: z.string().optional(),
      provider_id: z.string().nullable().optional(),
    })
    .passthrough(),
  'settings.model-entries.update': z
    .object({
      display_name: z.string().nullable().optional(),
      protocol: z.string().nullable().optional(),
      context_window: z.number().nullable().optional(),
      max_output_tokens: z.number().nullable().optional(),
      context_budget_tokens: z.number().nullable().optional(),
      context_source: z.string().nullable().optional(),
      input_price_per_million: z.number().nullable().optional(),
      output_price_per_million: z.number().nullable().optional(),
      reasoning_mode: z.string().nullable().optional(),
      reasoning_effort: z.string().nullable().optional(),
      reasoning_budget_tokens: z.number().nullable().optional(),
      extra_body: z.record(z.string(), z.unknown()).nullable().optional(),
      supports_tools: z.boolean().nullable().optional(),
      enabled: z.boolean().nullable().optional(),
      is_default: z.boolean().nullable().optional(),
    })
    .passthrough(),
  'settings.model-providers.update': z
    .object({
      name: z.string().nullable().optional(),
      base_url: z.string().nullable().optional(),
      api_key: z.string().nullable().optional(),
      clear_api_key: z.boolean().optional(),
      protocol: z.string().nullable().optional(),
      model: z.string().nullable().optional(),
      context_window: z.number().nullable().optional(),
      max_output_tokens: z.number().nullable().optional(),
      context_budget_tokens: z.number().nullable().optional(),
      input_price_per_million: z.number().nullable().optional(),
      output_price_per_million: z.number().nullable().optional(),
      reasoning_effort: z.string().nullable().optional(),
      embedding_base_url: z.string().nullable().optional(),
      embedding_api_key: z.string().nullable().optional(),
      clear_embedding_api_key: z.boolean().optional(),
      embedding_model: z.string().nullable().optional(),
      supports_tool_list_change: z.boolean().nullable().optional(),
      proxy_mode: z.string().nullable().optional(),
      is_default: z.boolean().nullable().optional(),
      enabled: z.boolean().nullable().optional(),
    })
    .passthrough(),
  'settings.servers.connect': z
    .object({
      launch: z.boolean().optional(),
      link_id: z.string().nullable().optional(),
    })
    .passthrough(),
  'settings.servers.recordings.create': z
    .object({
      launch: z.boolean().optional(),
    })
    .passthrough(),
  'settings.ssh-config.import': z
    .object({
      aliases: z.array(z.string()),
      group_name: z.string().nullable().optional(),
    })
    .passthrough(),
  'workspaces.context.search.create': z
    .object({
      query: z.string(),
      types: z.array(z.string()).optional(),
      limit: z.number().optional(),
      per_type_limit: z.number().optional(),
      environment_alias: z.string().nullable().optional(),
    })
    .passthrough(),
}

/** OpenAPI 没有 JSON 请求体的桥接写路由（仅路径参数/非 JSON 载荷）。 */
export const BRIDGED_WRITE_ROUTES_WITHOUT_BODY: string[] = [
  'ops.actions.execute',
  'ops.agent-endpoints.delete',
  'ops.alert-rules.reset',
  'ops.backup-rules.delete',
  'ops.check-rules.reset',
  'ops.data-sources.test',
  'ops.monitor-sources.sync.create',
  'ops.monitor-sources.test',
  'ops.projects.monitoring.escalate',
  'ops.projects.monitoring.sample',
  'ops.projects.resources.delete',
  'ops.wiki.pages.rollback',
  'runs.interject',
  'runs.queued.delete',
  'sessions.branch',
  'settings.connections.test',
  'settings.local.pick-folder.create',
  'settings.mcp-servers.discover',
  'settings.model-entries.delete',
  'settings.model-entries.set-default.create',
  'settings.model-entries.test',
  'settings.model-providers.detect',
  'settings.model-providers.models.fetch',
  'settings.model-providers.set-default.create',
  'settings.model-providers.test',
  'settings.servers.test-all.create',
  'settings.servers.test',
  'workspaces.browse-native.create',
]
