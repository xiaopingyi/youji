import type { ApprovalReviewer } from '@ops-agent/core-agent'
import { getSession, listServerTargets, recentCommandHistory } from '@ops-agent/core-db'
import { approvalRiskFields, reviewCommand, reviewToolApproval } from '@ops-agent/core-policy'
import { dangerousCommandReason } from '@ops-agent/core-safety'

import { COMMAND_PLAN_TOOL } from './command-plan'
import { diagnosticHostAllowed } from './diagnostic-scope'

export const OPS_COMPACTION_PROMPT = `你是会话压缩器。把较早的运维排查对话压缩成可供后续轮次参考的摘要。
要求：
- 只保留已确认的事实、关键数字/路径/服务名、做出的决定、未解决的问题和下一步。
- 工具结果只保留结论，不要逐行复制日志；保留 ref 编号。
- 不要编造未出现的信息。
- 用中文输出 6-12 条要点，总长度不超过 1200 字。`

/** 运维审批：命令走解析状态 + AI 风险审查，执行计划单独摘要并延长有效期。 */
export const opsApprovalReviewer: ApprovalReviewer = async (input) => {
  const { db, sessionId, pending } = input
  if (pending.toolName === 'authorize_diagnostic_scope') {
    const allHosts = pending.arguments.all_hosts === true
    const hosts = allHosts
      ? listServerTargets(db)
          .filter((target) => target.enabled)
          .map((target) => target.alias)
      : Array.isArray(pending.arguments.hosts)
        ? pending.arguments.hosts.map(String)
        : []
    const profiles = Array.isArray(pending.arguments.cloud_profiles)
      ? pending.arguments.cloud_profiles.map(String)
      : []
    const labels = [...hosts, ...profiles.map((profile) => `云 ${profile}`)]
    const shown =
      labels.slice(0, 12).join('、') + (labels.length > 12 ? ` 等 ${labels.length} 项` : '')
    return {
      summary: `本任务只读诊断范围：${shown}${allHosts ? '（全部已启用服务器）' : ''}。不授权写操作。`,
      eventFields: {
        diagnostic_scope: true,
        risk_level: 'low',
        risk_label: allHosts ? '全部只读范围' : '只读范围授权',
      },
    }
  }
  if (
    pending.code === 'host_outside_selection' ||
    pending.code === 'cloud_profile_outside_selection'
  ) {
    const requested: string[] = []
    for (const field of ['host', 'source_host', 'target', 'jump_host']) {
      const value = String(pending.arguments[field] ?? '').trim()
      if (value && !(field === 'source_host' && value.toLowerCase() === 'local')) {
        requested.push(value)
      }
    }
    if (Array.isArray(pending.arguments.jump_hosts)) {
      for (const item of pending.arguments.jump_hosts) {
        if (typeof item === 'string' && item.trim()) requested.push(item.trim())
      }
    }
    const alreadyScoped =
      pending.code === 'host_outside_selection' &&
      requested.some((host) => diagnosticHostAllowed(db, input.runId ?? null, host))
    if (alreadyScoped) {
      return {
        summary:
          '该主机已在本运行只读范围；当前命令未通过只读证明，批准只放行本次调用，不扩大范围。',
        eventFields: { risk_level: 'low', risk_label: '命令需确认' },
      }
    }
    const summary =
      pending.code === 'host_outside_selection'
        ? `本运行只读范围扩展：${[...new Set(requested)].join('、') || '目标主机'}。批准后同范围复用；不含写操作。`
        : `本运行只读范围扩展：云 profile ${String(
            pending.arguments.profile ??
              pending.arguments.target_alias ??
              pending.arguments.host ??
              pending.arguments.target ??
              'default',
          )}。批准后同范围复用；不含写操作。`
    return {
      summary,
      eventFields: {
        diagnostic_scope: true,
        diagnostic_scope_extension: true,
        risk_level: 'low',
        risk_label: '只读范围扩展',
      },
    }
  }
  const session = getSession(db, sessionId)
  const mode = session?.permissionMode ?? 'auto'
  if (pending.toolName === 'model_provider_upsert') {
    const args = pending.arguments
    const name = String(args.name ?? '未命名模型服务').trim()
    const baseUrl = String(args.base_url ?? '').trim()
    const protocol = String(args.protocol ?? 'openai').trim() || 'openai'
    const rawModels = Array.isArray(args.models) ? args.models : []
    const modelIds = rawModels
      .map((item) =>
        typeof item === 'string'
          ? item.trim()
          : item && typeof item === 'object'
            ? String((item as Record<string, unknown>).model_id ?? (item as Record<string, unknown>).id ?? '').trim()
            : '',
      )
      .filter(Boolean)
    const modelPreview =
      modelIds.length > 0
        ? `${modelIds.slice(0, 5).join('、')}${modelIds.length > 5 ? ` 等 ${modelIds.length} 个模型` : ''}`
        : '默认模型'
    const hasKey = Boolean(String(args.api_key ?? '').trim())
    const setDefault = args.set_as_default === true
    const summary = `保存模型服务「${name}」· ${baseUrl || '未指定地址'}${modelIds.length ? `（${modelIds.length} 个模型）` : ''}`
    const intent = `在 YOUJI 本地${args.provider_id ? '更新' : '添加'}模型服务「${name}」（${baseUrl || '未指定地址'}，协议 ${protocol}，模型：${modelPreview}）${setDefault ? '，并设为默认通道' : ''}。`
    const whyApproval = `将写入本机模型服务配置${hasKey ? '并加密保存 API Key' : ''}；请核对名称、接口地址与模型列表是否正确。`
    const deterministicReview: Record<string, unknown> = {
      status: 'ok',
      advisory: true,
      risk: 'low',
      risk_raw: 'low',
      intent,
      why_approval: whyApproval,
      summary,
      categories: ['config_write'],
      evidence: [baseUrl ? `base_url=${baseUrl}` : 'model_provider_upsert'],
      recommendation: 'allow',
      confidence: 'high',
      history_count: 0,
      model: 'builtin-policy',
      prompt_version: 'deterministic-1',
      latency_ms: 0,
    }
    const fields = {
      dangerous: false,
      parser_status: '',
      risk_review: deterministicReview,
      risk_level: 'low',
      risk_label: '低风险',
      risk_source: 'policy',
      risk_guidance: '将修改本机模型服务配置，可随时在「设置 → 模型服务」编辑或删除。',
    }
    return {
      summary,
      extension: {
        key: 'ops.approval_policy',
        payload: {
          ...fields,
          policy_decision: { effect: 'ask', code: pending.code },
          mode_at_creation: mode,
        },
      },
      eventFields: fields,
    }
  }
  if (pending.toolName === 'model_provider_delete') {
    const args = pending.arguments
    const providerId = String(args.provider_id ?? '').trim()
    const providerName = String(args.provider_name ?? '').trim()
    const modelIds = Array.isArray(args.model_ids)
      ? args.model_ids.map((item) => String(item ?? '').trim()).filter(Boolean)
      : []
    const targetLabel = providerName || providerId || '指定模型服务'
    const isModelsOnly = modelIds.length > 0
    const summary = isModelsOnly
      ? `从「${targetLabel}」删除模型：${modelIds.slice(0, 5).join('、')}${modelIds.length > 5 ? ` 等 ${modelIds.length} 个` : ''}`
      : `删除模型服务「${targetLabel}」及其下属模型与密钥`
    const intent = isModelsOnly
      ? `将从本机模型服务「${targetLabel}」中移除 ${modelIds.length} 个模型条目（${modelIds.slice(0, 5).join('、')}）。`
      : `将永久删除本机模型服务「${targetLabel}」、其加密 API Key 及全部下属模型条目。`
    const deterministicReview: Record<string, unknown> = {
      status: 'ok',
      advisory: true,
      risk: isModelsOnly ? 'medium' : 'high',
      risk_raw: isModelsOnly ? 'medium' : 'high',
      intent,
      why_approval: '删除操作不可撤销，请核对目标模型服务与待删模型列表，避免误删当前在用通道。',
      summary,
      categories: ['destructive', 'config_write'],
      evidence: [isModelsOnly ? `model_ids=${modelIds.join(',')}` : `provider=${targetLabel}`],
      recommendation: 'ask',
      confidence: 'high',
      history_count: 0,
      model: 'builtin-policy',
      prompt_version: 'deterministic-1',
      latency_ms: 0,
    }
    const riskLevel = isModelsOnly ? 'medium' : 'high'
    const fields = {
      dangerous: !isModelsOnly,
      parser_status: '',
      risk_review: deterministicReview,
      risk_level: riskLevel,
      risk_label: isModelsOnly ? '中风险' : '高风险',
      risk_source: 'policy',
      risk_guidance: '删除后如需恢复，需要重新填写接口地址与 API Key。',
    }
    return {
      summary,
      extension: {
        key: 'ops.approval_policy',
        payload: {
          ...fields,
          policy_decision: { effect: 'ask', code: pending.code },
          mode_at_creation: mode,
        },
      },
      eventFields: fields,
    }
  }
  const command = String(pending.arguments.command ?? '')
  const host = String(pending.arguments.host ?? '') || null
  const isCommandPlan = pending.toolName === COMMAND_PLAN_TOOL
  const plannedCount =
    isCommandPlan && Array.isArray(pending.arguments.commands)
      ? pending.arguments.commands.length
      : 0
  const parserStatus = pending.code.includes('unresolved')
    ? 'unresolved'
    : pending.code.includes('partial')
      ? 'partial'
      : ''
  const riskReview =
    command && parserStatus
      ? await reviewCommand({
          client: input.model,
          model: input.modelName ?? 'unknown',
          tool: pending.toolName,
          host,
          command,
          parserStatus,
          mode,
          matchedRules: [],
          history: recentCommandHistory(db, host, { workspaceId: session?.workspaceId ?? null }),
        })
      : await reviewToolApproval({
          client: input.model,
          model: input.modelName ?? 'unknown',
          tool: pending.toolName,
          host,
          arguments: pending.arguments,
          reason: pending.reason || pending.code,
          mode,
        })
  const dangerous = command ? dangerousCommandReason(command) !== null : false
  const riskReviewRecord = riskReview as unknown as Record<string, unknown> | null
  const riskFields = approvalRiskFields({
    effect: 'ask',
    code: pending.code,
    dangerous,
    parserStatus,
    riskReview: riskReviewRecord,
  })
  const fields = {
    dangerous,
    parser_status: parserStatus,
    risk_review: riskReviewRecord,
    risk_level: riskFields.risk_level,
    risk_label: riskFields.risk_label,
    risk_source: riskFields.risk_source,
    risk_guidance: riskFields.risk_guidance,
  }
  return {
    ...(isCommandPlan && plannedCount > 0
      ? { summary: `执行计划：${plannedCount} 项命令/文件写入` }
      : {}),
    ...(isCommandPlan ? { ttlMinutes: 240 } : {}),
    extension: {
      key: 'ops.approval_policy',
      payload: {
        ...fields,
        policy_decision: { effect: 'ask', code: pending.code },
        mode_at_creation: mode,
      },
    },
    eventFields: fields,
  }
}
