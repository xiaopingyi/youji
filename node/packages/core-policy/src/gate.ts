export type GateEffect = 'allow' | 'ask' | 'deny'

export interface ToolLike {
  name: string
  source?: string
  read_only?: boolean
  destructive?: boolean
  requires_approval?: boolean
  executor?: 'server' | 'client'
  required_mode?: string | null
  required_mode_code?: string
  required_mode_reason?: string
  boundary_check?: (
    arguments_: Record<string, unknown>,
    settings: unknown,
  ) => [string, string] | null
  always_ask?: boolean
  always_ask_code?: string
  always_ask_reason?: string
  policy_driven?: boolean
  read_only_check?: (arguments_: Record<string, unknown>, settings: unknown) => boolean
}

export interface PolicyVerdict {
  effect: string
  code: string
  reason: string
  metadata?: Record<string, unknown>
  details?: Record<string, unknown>
}

export interface PolicyContext {
  settings: unknown
  permission_mode: string
  unattended: boolean
}

export interface GateHooks {
  metaTools?: ReadonlySet<string>
  untrustedSources?: ReadonlySet<string>
  validateBinding?: (
    settings: unknown,
    arguments_: Record<string, unknown>,
  ) => [string, string] | null
  decidePolicy?: (
    tool: ToolLike,
    arguments_: Record<string, unknown>,
    context: PolicyContext,
  ) => PolicyVerdict | null
  readonlyProof?: (
    tool: ToolLike,
    arguments_: Record<string, unknown>,
    settings: unknown,
  ) => boolean
  readonlyShellCall?: (tool: ToolLike, arguments_: Record<string, unknown>) => boolean
}

export interface GateOptions {
  permissionMode: string
  settings?: unknown
  unattended?: boolean
  leaseId?: string | null
  tainted?: boolean
  hooks?: GateHooks
}

export interface GateDecision {
  effect: GateEffect
  code: string
  reason: string
  source: string
  read_only: boolean
  destructive: boolean
  metadata: Record<string, unknown>
  asEvent(): Record<string, unknown>
}

export const DEFAULT_META_TOOLS: ReadonlySet<string> = new Set([
  'search_tools',
  'update_plan',
  'check_subagent',
  'complete_goal',
])

export const DEFAULT_UNTRUSTED_SOURCES: ReadonlySet<string> = new Set(['mcp', 'custom_http'])

function makeDecision(
  effect: GateEffect,
  code: string,
  reason: string,
  source: string,
  readOnly: boolean,
  destructive: boolean,
  metadata: Record<string, unknown>,
): GateDecision {
  return {
    effect,
    code,
    reason,
    source,
    read_only: readOnly,
    destructive,
    metadata,
    asEvent() {
      return {
        effect,
        code,
        reason,
        source,
        read_only: readOnly,
        destructive,
        ...metadata,
      }
    },
  }
}

function policyObject(verdict: PolicyVerdict | null): Record<string, unknown> | null {
  const policy = verdict?.metadata?.policy
  return policy && typeof policy === 'object' ? (policy as Record<string, unknown>) : null
}

function policyCode(verdict: PolicyVerdict | null): string | null {
  const code = policyObject(verdict)?.code
  return code ? String(code) : null
}

function policyUncertain(verdict: PolicyVerdict | null): boolean {
  const ids = policyObject(verdict)?.uncertain_rule_ids
  return Array.isArray(ids) && ids.length > 0
}

function escalatesCapability(tool: ToolLike): boolean {
  return (
    !(tool.read_only ?? false) ||
    Boolean(tool.requires_approval) ||
    Boolean(tool.destructive) ||
    (tool.executor ?? 'server') === 'client'
  )
}

export function evaluateToolCall(
  tool: ToolLike,
  arguments_: Record<string, unknown> | null | undefined,
  options: GateOptions,
): GateDecision {
  const parsed = { ...(arguments_ ?? {}) }
  const source = String(tool.source ?? '')
  const readOnly = Boolean(tool.read_only)
  const destructive = Boolean(tool.destructive)
  const executor = tool.executor ?? 'server'
  const unattended = Boolean(options.unattended)
  const settings = options.settings ?? null
  const hooks = options.hooks ?? {}
  const metaTools = hooks.metaTools ?? DEFAULT_META_TOOLS
  const untrustedSources = hooks.untrustedSources ?? DEFAULT_UNTRUSTED_SOURCES

  const decide = (
    effect: GateEffect,
    code: string,
    reason: string,
    metadata: Record<string, unknown> = {},
  ): GateDecision => {
    if (unattended && effect !== 'allow') {
      return makeDecision(
        'deny',
        'unattended_approval',
        '无人值守运行不允许需要审批的操作',
        source,
        readOnly,
        destructive,
        { ...metadata, original_effect: effect, original_code: code },
      )
    }
    return makeDecision(effect, code, reason, source, readOnly, destructive, metadata)
  }

  if (metaTools.has(tool.name)) {
    return decide('allow', 'meta_tool', '工具发现工具无需审批')
  }

  if (unattended && (executor === 'client' || !readOnly || Boolean(tool.requires_approval))) {
    return makeDecision(
      'deny',
      'unattended_unsafe_tool',
      '无人值守运行只允许无审批的只读工具',
      source,
      readOnly,
      destructive,
      {},
    )
  }

  if (executor === 'client') {
    return decide('allow', 'client_tool', '客户端工具由客户端执行')
  }

  const bindingError = hooks.validateBinding?.(settings, parsed) ?? null
  if (bindingError) {
    return decide('deny', bindingError[0], bindingError[1])
  }

  if (tool.required_mode && options.permissionMode !== tool.required_mode) {
    return decide(
      'deny',
      tool.required_mode_code ?? 'required_mode',
      tool.required_mode_reason ?? '当前权限模式不满足工具要求',
    )
  }

  const boundary = tool.boundary_check?.(parsed, settings) ?? null
  if (boundary) {
    return decide('ask', boundary[0], boundary[1])
  }

  const verdict =
    hooks.decidePolicy?.(tool, parsed, {
      settings,
      permission_mode: options.permissionMode,
      unattended,
    }) ?? null
  const metadata = verdict?.metadata ? { ...verdict.metadata } : {}

  if (verdict?.effect === 'deny') {
    return decide('deny', verdict.code, verdict.reason, metadata)
  }

  if (verdict?.effect === 'ask') {
    if (policyCode(verdict) === 'policy_unresolved' && !policyUncertain(verdict)) {
      const proven =
        hooks.readonlyProof?.(tool, parsed, settings) ??
        (tool.read_only_check ? Boolean(tool.read_only_check(parsed, settings)) : false)
      if (proven) {
        return decide('allow', 'readonly_proof', '只读命令已通过静态证明，自动执行', metadata)
      }
      if (options.leaseId) {
        return decide('allow', 'lease_active', '命中本次运行的同命令授权租约', {
          ...metadata,
          lease_id: options.leaseId,
        })
      }
    }
    return decide('ask', verdict.code, verdict.reason, metadata)
  }

  if (
    options.tainted &&
    escalatesCapability(tool) &&
    !(hooks.readonlyShellCall?.(tool, parsed) ?? false)
  ) {
    return decide(
      'ask',
      'tainted_context_escalation',
      '上下文中已出现不可信指令内容，该操作会扩大权限范围，需要重新确认',
      { ...metadata, tainted: true },
    )
  }

  if (tool.name === 'workspace_shell') {
    const proven =
      hooks.readonlyProof?.(tool, parsed, settings) ??
      (tool.read_only_check ? Boolean(tool.read_only_check(parsed, settings)) : false)
    if (proven) {
      return decide('allow', 'workspace_shell_readonly', '本地只读命令自动执行', metadata)
    }
    if (options.leaseId) {
      return decide('allow', 'lease_active', '命中本次运行的同命令授权租约', {
        ...metadata,
        lease_id: options.leaseId,
      })
    }
  }

  if (tool.always_ask) {
    if (options.leaseId) {
      return decide('allow', 'lease_active', '命中有效授权租约', {
        ...metadata,
        lease_id: options.leaseId,
      })
    }
    return decide(
      'ask',
      tool.always_ask_code ?? 'always_ask',
      tool.always_ask_reason ?? '工具声明每次调用都需要审批',
      metadata,
    )
  }

  if (tool.policy_driven) {
    if (options.permissionMode === 'always_ask') {
      return decide('ask', 'always_ask', '当前模式要求每次审批', metadata)
    }
    if (tool.read_only && !tool.requires_approval) {
      return decide(
        'allow',
        verdict?.code ?? 'readonly_tool',
        verdict?.reason ?? '只读结构化工具自动执行',
        metadata,
      )
    }
    if (options.permissionMode === 'full') {
      return decide(
        'allow',
        verdict?.code ?? 'full_access',
        verdict?.reason ?? '完全访问模式允许内建非灾难操作',
        metadata,
      )
    }
    if (options.leaseId) {
      return decide('allow', 'lease_active', '命中有效授权租约', { lease_id: options.leaseId })
    }
    return decide('ask', 'tool_requires_approval', '工具声明需要审批', metadata)
  }

  if (options.permissionMode === 'full') {
    if (
      untrustedSources.has(source) &&
      (!readOnly || destructive || Boolean(tool.requires_approval))
    ) {
      if (options.leaseId) {
        return decide('allow', 'lease_active', '命中有效授权租约', {
          lease_id: options.leaseId,
        })
      }
      return decide('ask', 'untrusted_full_access', '第三方工具在完全访问模式下仍需审批')
    }
    return decide('allow', 'full_access', '完全访问模式允许内建非灾难操作')
  }

  if (options.permissionMode === 'always_ask') {
    return decide('ask', 'always_ask', '当前模式要求每次审批')
  }

  if (options.permissionMode === 'auto') {
    if (tool.requires_approval) {
      if (options.leaseId) {
        return decide('allow', 'lease_active', '命中有效授权租约', {
          lease_id: options.leaseId,
        })
      }
      return decide('ask', 'tool_requires_approval', '工具声明需要审批')
    }
    return decide('allow', 'auto_allowed', '只读或已审核工具自动执行')
  }

  return decide('ask', 'unknown_mode', `未知权限模式 ${options.permissionMode}，保守要求审批`)
}

export function requiresApprovalFor(
  tool: ToolLike,
  permissionMode: string,
  arguments_: Record<string, unknown> | null | undefined,
  options?: Omit<GateOptions, 'permissionMode'>,
): boolean {
  return evaluateToolCall(tool, arguments_, { ...options, permissionMode }).effect !== 'allow'
}
