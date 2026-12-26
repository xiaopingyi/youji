import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  appSettings,
  getSecret,
  getSession,
  listActiveLeases,
  listModelProviders,
  listServerTargets,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { validatePolicyMatcher } from '@ops-agent/core-safety'
import type { FastifyInstance } from 'fastify'
import {
  commandPolicyView,
  createCommandPolicyRule,
  createCommandPolicyRuleGroup,
  deleteCommandPolicyGroup,
  deleteCommandPolicyRule,
  getAppSettings,
  getCommandPolicyRule,
  getCommandPolicySnapshot,
  getPolicyState,
  setCommandPolicyGroupEnabled,
  setPolicyState,
  updateCommandPolicyRule,
  upsertAppSettings,
} from '@ops-agent/core-db'
import {
  appStatusView,
  commandPolicyEventView,
  commandPolicyObservability,
  defaultsView,
  draftCommandPolicyRules,
  embeddingView,
  previewCommandPolicyRules,
  proxySettingsView,
  saveProxySettings,
  testProxySettingsPayload,
  validateDraftRules,
} from '@ops-agent/core-app'
import { decideCommandPolicy, PARSER_VERSION } from '@ops-agent/core-safety'

import commandSystemRules from '../../../../../contracts/command-system-rules.json'

import { decryptSecret, encryptSecret } from '../secret-box'
import { HttpError } from '../views'

type Body = Record<string, unknown>
const bodyOf = (request: any): Body => (request.body ?? {}) as Body

function required(body: Body, key: string): string {
  const value = String(body[key] ?? '').trim()
  if (!value) throw new HttpError(422, `${key} 不能为空`)
  return value
}

export function registerSettingsPolicyRoutes(app: FastifyInstance, db: OpsDatabase): void {
  app.get('/api/settings/command-policy', async () => ({
    ...getCommandPolicySnapshot(db),
    parser_version: 'phase1-simple',
    system_rules: commandSystemRules,
  }))

  /** 跨会话的有效临时放行，供权限页直接查看和撤销。 */
  app.get('/api/settings/command-policy/leases', async () =>
    listActiveLeases(db).map((row) => ({
      id: row.id,
      session_id: row.sessionId,
      session_title: getSession(db, row.sessionId)?.title ?? '',
      run_id: row.runId,
      approval_id: row.approvalId,
      tool_name: row.toolName,
      source: row.source,
      host: row.host,
      resource: row.resource,
      label: row.label,
      created_by: row.createdBy,
      created_at: row.createdAt,
      expires_at: row.expiresAt,
      revoked_at: row.revokedAt,
      revoked_by: row.revokedBy,
      last_used_at: row.lastUsedAt,
      use_count: row.useCount,
    })),
  )

  /** 自然语言 → 规则草稿；只生成禁止规则，不落库。 */
  app.post('/api/settings/command-policy/draft', async (request: any) => {
    const body = bodyOf(request)
    const text = String(body.text ?? '').trim()
    if (!text) throw new HttpError(422, 'text 不能为空')
    if (text.length > 5000) throw new HttpError(422, '描述过长，请控制在 5000 字以内')
    const samples = Array.isArray(body.sample_commands)
      ? body.sample_commands.map(String).filter(Boolean).slice(0, 10)
      : []
    try {
      return await draftCommandPolicyRules(
        db,
        { decrypt: decryptSecret },
        {
          text,
          sampleCommands: samples,
          hostScope: (body.host_scope as Record<string, unknown> | undefined) ?? undefined,
          providerId: body.provider_id ? String(body.provider_id) : null,
          modelId: body.model_id ? String(body.model_id) : null,
        },
      )
    } catch (error) {
      throw new HttpError(
        502,
        error instanceof Error ? error.message : '模型生成规则失败',
      )
    }
  })

  /** 对草稿规则做确定性试跑；不执行命令、不创建审批。 */
  app.post('/api/settings/command-policy/preview', async (request: any) => {
    const body = bodyOf(request)
    const { rules } = validateDraftRules(body.rules)
    if (rules.length === 0) throw new HttpError(422, '没有可预览的规则')
    return previewCommandPolicyRules(db, {
      rules,
      sampleCommands: Array.isArray(body.sample_commands)
        ? body.sample_commands.map(String)
        : [],
      includeRecent: body.include_recent !== false,
      host: body.host ? String(body.host) : null,
    })
  })

  /** 一次保存一组自然语言生成的规则；默认停用，显式 enabled=true 才启用。 */
  app.post('/api/settings/command-policy/rules/batch', async (request: any, reply: any) => {
    const body = bodyOf(request)
    const { rules, warnings } = validateDraftRules(body.rules)
    if (rules.length === 0) throw new HttpError(422, '没有可保存的规则')
    const groupName = String(body.group_name ?? '自然语言规则').trim().slice(0, 100)
    const created = createCommandPolicyRuleGroup(db, {
      groupName: groupName || '自然语言规则',
      enabled: Boolean(body.enabled),
      createdBy: String(body.created_by ?? 'local-user'),
      rules: rules.map((rule) => ({
        name: rule.name,
        description: body.description ? String(body.description).slice(0, 500) : null,
        effect: rule.effect,
        tools: rule.tools,
        hostScope: rule.host_scope,
        matcher: rule.matcher,
        reason: rule.reason,
      })),
    })
    reply.code(201)
    return {
      group_id: created[0]?.groupId ?? null,
      group_name: groupName,
      enabled: Boolean(body.enabled),
      warnings,
      rules: created.map(commandPolicyView),
    }
  })

  app.post('/api/settings/command-policy/groups/:groupId/toggle', async (request: any) => {
    const groupId = String(request.params.groupId)
    const body = bodyOf(request)
    const enabled = body.enabled !== false && body.enabled !== 'false'
    const rules = setCommandPolicyGroupEnabled(db, groupId, enabled)
    if (rules.length === 0) throw new HttpError(404, '规则组不存在')
    return { group_id: groupId, enabled, rules: rules.map(commandPolicyView) }
  })

  app.delete('/api/settings/command-policy/groups/:groupId', async (request: any) => {
    const groupId = String(request.params.groupId)
    const deleted = deleteCommandPolicyGroup(db, groupId)
    if (deleted === 0) throw new HttpError(404, '规则组不存在')
    return { group_id: groupId, deleted }
  })

  app.post('/api/settings/command-policy/rules', async (request: any, reply: any) => {
    const body = bodyOf(request)
    const effect = String(body.effect ?? '')
    if (!['allow', 'ask', 'deny'].includes(effect)) throw new HttpError(422, 'effect 非法')
    if (body.matcher !== undefined) {
      const matcherErrors = validatePolicyMatcher(body.matcher as Record<string, unknown>)
      if (matcherErrors.length > 0) throw new HttpError(422, matcherErrors.join('；'))
    }
    const rule = createCommandPolicyRule(db, {
      name: required(body, 'name'),
      reason: required(body, 'reason'),
      effect: effect as 'allow' | 'ask' | 'deny',
      ...(body.description !== undefined ? { description: body.description as string | null } : {}),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
      ...(body.tools !== undefined ? { tools: body.tools as string[] } : {}),
      ...(body.host_scope !== undefined
        ? { hostScope: body.host_scope as Record<string, unknown> }
        : {}),
      ...(body.matcher !== undefined ? { matcher: body.matcher as Record<string, unknown> } : {}),
      createdBy: String(body.created_by ?? 'local-user'),
    })
    reply.code(201)
    return commandPolicyView(rule)
  })

  app.patch('/api/settings/command-policy/rules/:ruleId', async (request: any) => {
    const body = bodyOf(request)
    if (body.matcher !== undefined) {
      const matcherErrors = validatePolicyMatcher(body.matcher as Record<string, unknown>)
      if (matcherErrors.length > 0) throw new HttpError(422, matcherErrors.join('；'))
    }
    const rule = updateCommandPolicyRule(db, String(request.params.ruleId), {
      ...(body.name !== undefined ? { name: String(body.name) } : {}),
      ...(body.description !== undefined ? { description: body.description as string | null } : {}),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
      ...(body.effect !== undefined ? { effect: body.effect as 'allow' | 'ask' | 'deny' } : {}),
      ...(body.tools !== undefined ? { tools: body.tools as string[] } : {}),
      ...(body.host_scope !== undefined
        ? { hostScope: body.host_scope as Record<string, unknown> }
        : {}),
      ...(body.matcher !== undefined ? { matcher: body.matcher as Record<string, unknown> } : {}),
      ...(body.reason !== undefined ? { reason: String(body.reason) } : {}),
    })
    if (!rule) throw new HttpError(404, '规则不存在')
    return commandPolicyView(rule)
  })

  app.delete('/api/settings/command-policy/rules/:ruleId', async (request: any) => {
    const id = String(request.params.ruleId)
    if (!deleteCommandPolicyRule(db, id)) throw new HttpError(404, '规则不存在')
    return { deleted: true }
  })

  app.post('/api/settings/command-policy/rules/:ruleId/toggle', async (request: any) => {
    const existing = getCommandPolicyRule(db, String(request.params.ruleId))
    if (!existing) throw new HttpError(404, '规则不存在')
    const raw = request.query?.enabled ?? bodyOf(request).enabled
    const enabled =
      raw === undefined || raw === ''
        ? true
        : raw === false || raw === 'false'
          ? false
          : Boolean(raw)
    const rule = updateCommandPolicyRule(db, existing.id, { enabled })
    return commandPolicyView(rule as any)
  })

  app.patch('/api/settings/command-policy/enforcement', async (request: any) => {
    const body = bodyOf(request)
    const enforcement = body.enforcement === undefined ? undefined : String(body.enforcement)
    if (enforcement !== undefined && !['enforce', 'observe'].includes(enforcement)) {
      throw new HttpError(422, 'enforcement 非法')
    }
    setPolicyState(db, {
      ...(enforcement ? { enforcement: enforcement as 'enforce' | 'observe' } : {}),
      ...(body.strict !== undefined ? { strict: Boolean(body.strict) } : {}),
      ...(body.enabled !== undefined ? { enabled: Boolean(body.enabled) } : {}),
    })
    return getPolicyState(db)
  })

  app.post('/api/settings/command-policy/test', async (request: any) => {
    const body = bodyOf(request)
    const args: Record<string, unknown> = {
      ...((body.arguments as Record<string, unknown> | undefined) ?? {}),
    }
    if (body.command) args.command ??= body.command
    if (body.service) args.service ??= body.service
    if (body.host) args.host ??= body.host
    const snapshot = getCommandPolicySnapshot(db)
    const tool = String(body.tool ?? 'run_command')
    const host = typeof args.host === 'string' && args.host ? args.host : null
    const permissionMode = String(body.mode ?? 'auto')
    const run = (enforcement: string) =>
      decideCommandPolicy({
        command: required(args, 'command'),
        tool,
        host,
        permissionMode,
        snapshot: {
          revision: snapshot.revision,
          enforcement,
          strict: snapshot.strict,
          enabled: snapshot.enabled,
          rules: snapshot.rules.map((rule: any) => ({
            id: rule.id,
            name: rule.name,
            effect: rule.effect,
            reason: rule.reason,
            tools: rule.tools,
            host_scope: rule.host_scope,
            matcher: rule.matcher,
            version: rule.version,
            created_at: rule.created_at,
          })),
        },
      })
    const event = (enforcement: string) =>
      commandPolicyEventView(run(enforcement), {
        tool,
        host,
        enforcement,
        revision: snapshot.revision,
      })
    return {
      decision: event(snapshot.enforcement),
      enforced: event('enforce'),
      policy_revision: snapshot.revision,
      parser_version: PARSER_VERSION,
      executed: false,
    }
  })

  app.get('/api/settings/command-policy/observability', async (request: any) => {
    const days = Number(request.query?.days ?? 7)
    return commandPolicyObservability(db, Number.isFinite(days) ? days : 7)
  })

  app.get('/api/settings/defaults', async () => defaultsView(db))

  app.put('/api/settings/defaults', async (request: any) => {
    const body = bodyOf(request)
    let defaultPermissionMode: string | undefined
    if (body.default_permission_mode !== undefined) {
      const candidate = String(body.default_permission_mode).trim()
      if (!['always_ask', 'auto', 'full'].includes(candidate)) {
        throw new HttpError(422, 'default_permission_mode 仅支持 always_ask / auto / full')
      }
      defaultPermissionMode = candidate
    }
    upsertAppSettings(db, {
      ...(defaultPermissionMode !== undefined ? { defaultPermissionMode } : {}),
      ...(body.default_max_iterations !== undefined
        ? { defaultMaxIterations: Number(body.default_max_iterations) }
        : {}),
      ...(body.default_system_prompt !== undefined
        ? { defaultSystemPrompt: body.default_system_prompt as string | null }
        : {}),
      ...(body.approval_ttl_minutes !== undefined
        ? { approvalTtlMinutes: Number(body.approval_ttl_minutes) }
        : {}),
      ...(body.context_max_tokens !== undefined
        ? { contextMaxTokens: Number(body.context_max_tokens) }
        : {}),
      ...(body.context_ref_retention_days !== undefined
        ? { contextRefRetentionDays: Number(body.context_ref_retention_days) }
        : {}),
      ...(body.run_max_total_tokens !== undefined
        ? { runMaxTotalTokens: Number(body.run_max_total_tokens) }
        : {}),
      ...(body.run_max_active_seconds !== undefined
        ? { runMaxActiveSeconds: Number(body.run_max_active_seconds) }
        : {}),
      ...(body.run_max_tool_calls !== undefined
        ? { runMaxToolCalls: Number(body.run_max_tool_calls) }
        : {}),
      ...(body.run_max_cost_usd !== undefined
        ? { runMaxCostUsd: Number(body.run_max_cost_usd) }
        : {}),
    })
    return defaultsView(db)
  })

  app.get('/api/settings/embedding', async () => embeddingView(db))

  app.put('/api/settings/embedding', async (request: any) => {
    const body = bodyOf(request)
    const settings = upsertAppSettings(db, {
      ...(body.enabled !== undefined ? { embeddingEnabled: Boolean(body.enabled) } : {}),
      ...(body.base_url !== undefined ? { embeddingBaseUrl: body.base_url as string | null } : {}),
      ...(body.model !== undefined ? { embeddingModel: body.model as string | null } : {}),
    })
    return embeddingView(db)
  })

  app.get('/api/settings/proxy', async () =>
    proxySettingsView(db, { forceRefreshSystem: true }),
  )

  app.put('/api/settings/proxy', async (request: any) => {
    const body = bodyOf(request)
    try {
      return saveProxySettings(db, body as never, {
        encrypt: encryptSecret,
        decrypt: decryptSecret,
      })
    } catch (error) {
      throw new HttpError(422, error instanceof Error ? error.message : String(error))
    }
  })

  app.post('/api/settings/proxy/test', async (request: any) => {
    const body = bodyOf(request)
    return testProxySettingsPayload(db, body as never, { decrypt: decryptSecret })
  })

  app.get('/api/settings/status', async () => appStatusView(db))
}
