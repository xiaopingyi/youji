import type { AgentTool, GateVerdict } from '@ops-agent/core-agent'
import {
  agentVersions,
  getCommandPolicySnapshot,
  getLibraryItem,
  getRun,
  getSession,
  listServerTargets,
  taskStates,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { evaluateToolCall } from '@ops-agent/core-policy'
import type { PolicyRule, SkillCommandPolicy } from '@ops-agent/core-safety'
import {
  analyzeShellReadonly,
  decideCommandPolicy,
  hostMatches,
  isSensitivePath,
  matchRule,
  parseCommand,
  parseSkillPermissions,
  readonlyShellCommand,
  skillReadonlyAllowed,
} from '@ops-agent/core-safety'
import { eq } from 'drizzle-orm'
import skillPresets from '../../../../contracts/skill-presets.json'

import { COMMAND_PLAN_TOOL, matchPlannedCommand, parsePlannedCommands } from './command-plan'
import {
  DIAGNOSTIC_SCOPE_TOOL,
  diagnosticHostAllowed,
  readDiagnosticScope,
} from './diagnostic-scope'
import { hostOutsideSelection, selectedHostScopes } from './host-scope'
import { decideLocalTool } from './local-tools'
import { WEB_TOOL_NAMES } from './workspace'
import { sessionContextTainted, sessionHasPrivateData } from './untrusted'
import { workspaceRoot } from './workspace'

/** 仅在循环里真正调用容器 CLI（或探测 containerd-shim）时拦截，不误伤 /data/docker 等路径参数。 */
const CONTAINER_RUNTIME_CMD_RE =
  /(?:^|[;&|(\n`]|\b(?:do|then)\b)\s*(?:sudo\s+(?:-\S+\s+)*)?(?:timeout\s+(?:-\S+\s+)*\S+\s+)?(?:(?:\/[\w.-]+)+\/)?(?:docker|podman|containerd|crictl)(?=\s|$|[;&|)`])/i

function hasContainerRuntimeInvocation(command: string): boolean {
  return /\bcontainerd-shim\b/i.test(command) || CONTAINER_RUNTIME_CMD_RE.test(command)
}

export interface GateDeps {
  db: OpsDatabase
  permissionMode?: string
  localToolNames: Set<string>
  /** 测试注入：把别名解析成 SSH 配置地址；默认读取 ~/.ssh/config。 */
  addressForAlias?: (alias: string) => string | undefined
}

function policyNodes(command: string) {
  const segments: string[] = [command]
  let current = ''
  let quote: string | null = null
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!
    if (char === '\\' && quote !== "'") {
      current += char + (command[++index] ?? '')
      continue
    }
    if (quote) {
      current += char
      if (char === quote) quote = null
    } else if (char === '"' || char === "'") {
      quote = char
      current += char
    } else if (';|&\n()'.includes(char)) {
      if (current.trim()) segments.push(current.trim())
      current = ''
    } else current += char
  }
  if (current.trim()) segments.push(current.trim())
  return [...new Set(segments)].flatMap((segment) =>
    parseCommand(segment).nodes.map((node) => ({ ...node, raw_command: command })),
  )
}

export function createRunGate(deps: GateDeps): {
  evaluateForRun: (
    runId: string | null,
  ) => (tool: AgentTool, arguments_: Record<string, unknown>) => GateVerdict
} {
  const skillPoliciesForRun = (runId: string | null): SkillCommandPolicy[] => {
    const run = runId ? getRun(deps.db, runId) : null
    if (!run?.agentVersionId) return []
    const version = deps.db
      .select()
      .from(agentVersions)
      .where(eq(agentVersions.id, run.agentVersionId))
      .get()
    const config = (version?.config ?? {}) as { skills?: unknown }
    const policies: SkillCommandPolicy[] = []
    for (const raw of Array.isArray(config.skills) ? config.skills : []) {
      const itemId =
        raw && typeof raw === 'object' && 'item_id' in raw
          ? String((raw as { item_id?: unknown }).item_id ?? '')
          : ''
      const item = itemId ? getLibraryItem(deps.db, itemId) : null
      if (!item) continue
      let permissions = item.permissions as Record<string, unknown> | null
      if (!permissions?.commandPolicies && item.catalogKey) {
        const preset = (skillPresets as Array<Record<string, unknown>>).find(
          (entry) => entry.id === item.catalogKey,
        )
        permissions = (preset?.permissions as Record<string, unknown> | undefined) ?? permissions
      }
      policies.push(...parseSkillPermissions(permissions))
    }
    return policies
  }

  const evaluateForRun = (
    runId: string | null,
  ): ((tool: AgentTool, arguments_: Record<string, unknown>) => GateVerdict) => {
    const run = runId ? getRun(deps.db, runId) : null
    const session = run ? getSession(deps.db, run.sessionId) : null
    const mode = session?.permissionMode ?? deps.permissionMode ?? 'auto'
    const skillPolicies = skillPoliciesForRun(runId)
    let root: string | null = null
    try {
      root = workspaceRoot(deps.db, runId)
    } catch {
      root = null
    }
    const planGateRequired = (): boolean => {
      if (!session?.planApproval) return false
      const row = deps.db
        .select()
        .from(taskStates)
        .where(eq(taskStates.sessionId, session.id))
        .get()
      return !Boolean(row?.planApproved)
    }
    return (tool: AgentTool, arguments_: Record<string, unknown>) => {
      // 客户端工具在执行端（渲染器）执行，提问/回显本身不是服务器操作。
      if (tool.executor === 'client') {
        return { effect: 'allow', code: 'client_tool', reason: '客户端工具由客户端执行' }
      }
      if (tool.name === DIAGNOSTIC_SCOPE_TOOL.name) {
        const requested = Array.isArray(arguments_.hosts)
          ? arguments_.hosts.filter((host): host is string => typeof host === 'string')
          : []
        if (arguments_.all_hosts !== true && requested.length > 0) {
          const enabled = new Set(
            listServerTargets(deps.db)
              .filter((target) => target.enabled)
              .map((target) => target.alias),
          )
          const unknown = requested.filter((host) => host.trim() && !enabled.has(host.trim()))
          if (unknown.length > 0) {
            return {
              effect: 'deny',
              code: 'scope_unknown_host',
              reason: `服务器别名未配置或已禁用：${unknown.join('、')}；请先用 read_connection_config 核对别名后重新申请只读范围。`,
            }
          }
        }
        return {
          effect: 'ask',
          code: 'scope_approval',
          reason: '本运行只读诊断范围必须由用户明确批准',
        }
      }
      const trustedBuiltin = !tool.source || tool.source === 'builtin'
      const shellCommand =
        tool.name === 'workspace_shell' || tool.name === 'run_shell' || tool.name === 'run_command'
          ? String(arguments_.command ?? '')
          : ''
      const shellReadonly = shellCommand ? analyzeShellReadonly(shellCommand) : null
      // 有命令文本时以命令分析为准：run_shell 只是“可执行任意命令”的工具，
// 本次调用是否只读由具体命令决定；无命令文本才看工具静态标记。
      const scopeReadonly = shellCommand
        ? Boolean(shellReadonly?.readOnly && !shellReadonly.sensitive)
        : !tool.destructive && tool.read_only === true
      // 完全访问模式由用户显式承担风险，不因不可信内容额外拦截。
      const tainted = (): boolean =>
        mode !== 'full' && Boolean(session && sessionContextTainted(deps.db, session.id))
      const privateData = (): boolean =>
        Boolean(session && sessionHasPrivateData(deps.db, session.id))
      const taintedAsk: GateVerdict = {
        effect: 'ask',
        code: 'tainted_context_escalation',
        reason: '会话中已读入外部网页、MCP 或第三方接口内容，该操作不在严格只读范围内，需要确认',
      }
      const taintedWebExfilAsk: GateVerdict = {
        effect: 'ask',
        code: 'tainted_context_escalation',
        reason: '会话中同时读入了环境/私密数据与外部不可信内容，继续发起外部网页请求可能泄露信息，需要确认',
      }
      if (planGateRequired()) {
        if (tool.name === 'update_plan') {
          return {
            effect: 'ask',
            code: 'plan_approval_required',
            reason: '计划需要用户审批后才能执行写操作',
          }
        }
        if (
          tool.name !== COMMAND_PLAN_TOOL &&
          (!tool.read_only ||
            tool.destructive ||
            (tool.requires_approval &&
              !(trustedBuiltin && tool.read_only === true && !tool.always_ask)))
        ) {
          return {
            effect: 'deny',
            code: 'plan_not_approved',
            reason: '计划尚未审批：请先调用 update_plan 提交计划，等待用户批准后再执行写操作。',
          }
        }
      }
      // 记忆写入是 Agent 自身的低风险内部写入，但写入全局记忆（跨工作区生效）或会话已接触不可信内容时必须审批防投毒。
      if (tool.name === 'remember_fact' && mode !== 'always_ask') {
        if (tainted()) return taintedAsk
        const requestedScope = String(arguments_.scope ?? 'project').trim().toLowerCase()
        if (requestedScope === 'global') {
          return {
            effect: 'ask',
            code: 'global_memory_write',
            reason: '写入全局记忆会影响所有工作区，请确认后再写入',
          }
        }
        return { effect: 'allow', code: 'memory_write', reason: '记忆写入无需审批' }
      }
      const selectedHosts = selectedHostScopes(session?.projectAliases ?? [])
      const targets = listServerTargets(deps.db)
      // 注定被后续 deny 的命令不先触发跨主机审批；否则用户会为不会执行的操作点确认。
      const commandWouldDeny =
        (tool.name === 'run_command' &&
          Boolean(shellCommand) &&
          !shellReadonly?.readOnly &&
          !readonlyShellCommand(shellCommand) &&
          !skillReadonlyAllowed(skillPolicies, shellCommand)) ||
        (tool.name === 'run_shell' && mode !== 'full')
      const requestedHosts: string[] = []
      for (const field of ['host', 'source_host', 'target', 'jump_host']) {
        const requestedHost = String(arguments_[field] ?? '').trim()
        if (field === 'source_host' && requestedHost.toLowerCase() === 'local') continue
        if (requestedHost) requestedHosts.push(requestedHost)
      }
      if (Array.isArray(arguments_.jump_hosts)) {
        for (const item of arguments_.jump_hosts) {
          if (typeof item === 'string' && item.trim()) requestedHosts.push(item.trim())
        }
      }
      // 手工 ssh / bash -c 不是通用只读通道；跨主机时直接返回可替代路径，避免把工作区当跳板。
      const shellWorkaround =
        (tool.name === 'run_shell' || tool.name === 'workspace_shell') &&
        Boolean(shellCommand) &&
        !shellReadonly?.readOnly &&
        /\b(?:ssh|bash\s+-c|sh\s+-c|\/dev\/tcp)\b/i.test(shellCommand)
      const containerShellLoop =
        (tool.name === 'run_shell' || tool.name === 'workspace_shell') &&
        Boolean(shellCommand) &&
        /(?:^|[;&|]\s*)(?:for|while)\s+/i.test(shellCommand) &&
        hasContainerRuntimeInvocation(shellCommand)
      if (containerShellLoop) {
        return {
          effect: 'deny',
          code: 'use_structured_container_tool',
          reason:
            '容器状态查询不要用 for/while 循环或 /proc 拼接；请用 docker_ps/docker_logs/docker_stats，' +
            '或 run_command 的 jump_hosts 执行简单 docker ps -a。',
        }
      }
      for (const requestedHost of [...new Set(requestedHosts)]) {
        if (selectedHosts.length === 0 || commandWouldDeny) continue
        const outside = hostOutsideSelection(
          selectedHosts,
          targets,
          requestedHost,
          deps.addressForAlias ? { addressForAlias: deps.addressForAlias } : {},
        )
        if (!outside) continue
        const granted =
          scopeReadonly &&
          diagnosticHostAllowed(
            deps.db,
            runId,
            requestedHost,
            deps.addressForAlias ? { addressForAlias: deps.addressForAlias } : {},
          )
        if (shellWorkaround && !granted) {
          return {
            effect: 'deny',
            code: 'use_jump_channel',
            reason:
              '跨主机只读诊断不要用 Shell 手工 ssh/bash -c；请用 network_probe，或 run_command 的 jump_hosts（host=目标，jump_hosts=[来源]）。',
          }
        }
        if (!granted) {
          return {
            effect: 'ask',
            code: 'host_outside_selection',
            reason: `本运行只读范围扩展：访问 ${requestedHost}；批准后同范围复用，不含写操作。`,
          }
        }
      }
      if (tool.name === 'cloud_read') {
        const profile = String(
          arguments_.profile ??
            arguments_.target_alias ??
            arguments_.host ??
            arguments_.target ??
            selectedHosts[0] ??
            'default',
        ).trim()
        if (
          !selectedHosts.includes(profile) &&
          !(
            scopeReadonly &&
            readDiagnosticScope(deps.db, runId, tool.config_digest).cloud_profiles.includes(profile)
          )
        ) {
          return {
            effect: 'ask',
            code: 'cloud_profile_outside_selection',
            reason: `本运行只读范围扩展：云 profile ${profile}；批准后同范围复用，不含写操作。`,
          }
        }
      }
      const touchedPath = String(arguments_.path ?? arguments_.remote_path ?? '').trim()
      const connectionMetadata =
        tool.name === 'read_connection_config' && trustedBuiltin && scopeReadonly
      if (!connectionMetadata && touchedPath && isSensitivePath(touchedPath)) {
        return {
          effect: 'ask',
          code: 'sensitive_path',
          reason: `访问敏感文件需要确认：${touchedPath}`,
        }
      }
      // 只读快速放行不能越过用户禁止/审批规则和系统硬限制。
      const policyOverride = (toolName: string, command: string): GateVerdict | null => {
        const snapshot = getCommandPolicySnapshot(deps.db)
        const decision = decideCommandPolicy({
          command,
          tool: toolName,
          host: String(arguments_.host ?? ''),
          snapshot: { ...snapshot, rules: snapshot.rules as never },
          permissionMode: mode,
        })
        // 策略的敏感路径/opaque 提示可能早于用户规则返回，仍用同一解析器补验显式规则。
        if (
          decision.effect !== 'deny' &&
          snapshot.enabled !== false &&
          snapshot.enforcement !== 'observe'
        ) {
          const nodes = policyNodes(command)
          let explicitAsk: GateVerdict | null = null
          for (const rule of snapshot.rules as unknown as PolicyRule[]) {
            if (!hostMatches(rule.host_scope, String(arguments_.host ?? ''))) continue
            if (
              !(rule.tools?.length ? rule.tools : ['run_command', 'run_shell']).includes(toolName)
            )
              continue
            const statuses = nodes.map((node) => matchRule(rule, node).status)
            const matched = statuses.includes('match') || statuses.includes('possible')
            if (!matched) {
              if (statuses.includes('uncertain') && ['ask', 'deny'].includes(rule.effect)) {
                explicitAsk = {
                  effect: 'ask',
                  code: 'user_rule_uncertain',
                  reason: `无法确认规则「${rule.name}」是否命中，需要审批`,
                }
              }
              continue
            }
            const suffix = statuses.includes('match') ? '' : '_possible'
            if (rule.effect === 'deny') {
              return {
                effect: 'deny',
                code: `user_rule_denied${suffix}`,
                reason: `命中规则「${rule.name}」：${rule.reason}`,
              }
            }
            if (rule.effect === 'ask') {
              explicitAsk = {
                effect: 'ask',
                code: `user_rule_ask${suffix}`,
                reason: `命中规则「${rule.name}」：${rule.reason}`,
              }
            }
          }
          if (explicitAsk) return explicitAsk
        }
        const binding =
          decision.effect === 'deny' ||
          (decision.effect === 'ask' &&
            (decision.code.startsWith('user_rule') || decision.code.startsWith('system_')))
        return binding
          ? {
              effect: decision.effect as 'ask' | 'deny',
              code: decision.code,
              reason: decision.reason,
            }
          : null
      }
      const shellOverride = shellCommand ? policyOverride(tool.name, shellCommand) : null
      if (
        shellOverride &&
        (shellOverride.effect === 'deny' || shellOverride.code.startsWith('user_rule'))
      ) {
        return shellOverride
      }
      if (tool.always_ask) return evaluateBuiltin(tool, arguments_, mode, tainted())
      if (shellReadonly?.sensitive) {
        // 完全访问模式已允许任意 Shell/sudo；只读敏感读取不再逐条打断，
        // 写操作与灾难级命令仍由后续策略拦截。
        if (
          mode === 'full' &&
          (tool.name === 'run_shell' ||
            tool.name === 'workspace_shell' ||
            tool.name === 'run_command')
        ) {
          const override = policyOverride(tool.name, shellCommand)
          // 全权模式仍遵守灾难级拒绝和用户显式规则；系统敏感读提示不重复打断。
          if (override && (override.effect === 'deny' || override.code.startsWith('user_rule'))) {
            return override
          }
          return {
            effect: 'allow',
            code: 'full_sensitive_read',
            reason: '完全访问模式：只读敏感读取放行',
          }
        }
        return {
          effect: 'ask',
          code: 'sensitive_read',
          reason: `读取敏感内容需要确认：${shellReadonly.reason}`,
        }
      }
      if (tool.name === COMMAND_PLAN_TOOL) {
        const items = parsePlannedCommands(arguments_)
        const analyses = items.map((item) =>
          item.command ? analyzeShellReadonly(item.command) : null,
        )
        const sensitive = analyses.find((item) => item?.sensitive)
        if (sensitive) {
          return {
            effect: 'ask',
            code: 'sensitive_read',
            reason: `计划包含敏感读取，需要确认：${sensitive.reason}`,
          }
        }
        if (
          mode !== 'always_ask' &&
          items.length > 0 &&
          analyses.every((item) => item?.readOnly) &&
          !tainted()
        ) {
          for (const item of items) {
            const override = item.command ? policyOverride(item.tool, item.command) : null
            if (override) return override
          }
          return {
            effect: 'allow',
            code: 'plan_readonly',
            reason: '执行计划全部为只读命令，无需审批',
          }
        }
      }
      if (tool.name === 'run_shell' && mode !== 'full') {
        return { effect: 'deny', code: 'required_mode', reason: 'run_shell 仅完全访问模式可用' }
      }
      if (
        (tool.name === 'run_command' || tool.name === 'run_shell') &&
        mode !== 'always_ask' &&
        shellReadonly?.readOnly
      ) {
        const override = policyOverride(tool.name, shellCommand)
        if (override) return override
        if (tainted() && !readonlyShellCommand(shellCommand)) return taintedAsk
        return {
          effect: 'allow',
          code: 'readonly_command',
          reason: '只读诊断命令，自动放行',
        }
      }
      if (tool.name === 'run_command' || tool.name === 'run_shell') {
        // run_command 是只读通道：系统白名单或 Skill manifest 声明为只读时放行。
        const command = String(arguments_.command ?? '')
        if (
          tool.name === 'run_command' &&
          !readonlyShellCommand(command) &&
          !skillReadonlyAllowed(skillPolicies, command)
        ) {
          return {
            effect: 'deny',
            code: 'readonly_required',
            reason: 'run_command 只允许只读白名单命令（不允许管道、重定向或串联）',
          }
        }
        if (tool.name === 'run_shell' && mode !== 'full') {
          return { effect: 'deny', code: 'required_mode', reason: 'run_shell 仅完全访问模式可用' }
        }
        const snapshot = getCommandPolicySnapshot(deps.db)
        const decision = decideCommandPolicy({
          command: String(arguments_.command ?? ''),
          tool: tool.name,
          host: String(arguments_.host ?? ''),
          snapshot: { ...snapshot, rules: snapshot.rules as never },
          permissionMode: mode,
        })
        // 命中用户已批准的执行计划：仍需服从灾难级拒绝，其余直接放行。
        const planned =
          decision.effect !== 'deny'
            ? matchPlannedCommand(deps.db, runId, tool.name, arguments_)
            : null
        if (planned && !(decision.effect === 'ask' && decision.code.startsWith('user_rule'))) {
          return {
            effect: 'allow',
            code: 'planned_command',
            reason: `命中已批准的执行计划：${planned.purpose}`,
          }
        }
        // 完全访问模式下仍服从灾难级拒绝和用户显式规则，其余命令直接执行。
        if (tool.name === 'run_shell' && mode === 'full') {
          if (
            decision.effect === 'deny' ||
            (decision.effect === 'ask' && decision.code.startsWith('user_rule'))
          ) {
            return {
              effect: decision.effect as 'ask' | 'deny',
              code: decision.code,
              reason: decision.reason,
            }
          }
          return { effect: 'allow', code: decision.code, reason: decision.reason }
        }
        return {
          effect: decision.effect as 'allow' | 'ask' | 'deny',
          code: decision.code,
          reason: decision.reason,
        }
      }
      if (tool.name === 'workspace_shell' && mode === 'full' && trustedBuiltin) {
        return (
          shellOverride ?? {
            effect: 'allow',
            code: 'full_access',
            reason: '完全访问模式允许普通本机命令',
          }
        )
      }
      if (deps.localToolNames.has(tool.name)) {
        const decision = decideLocalTool(deps.db, tool.name, arguments_, root)
        return {
          effect: decision,
          code:
            decision === 'allow'
              ? 'local_granted'
              : decision === 'deny'
                ? 'local_denied'
                : 'local_approval',
          reason:
            decision === 'allow'
              ? '本机路径已在授权范围内'
              : decision === 'deny'
                ? '本机路径在敏感目录或已禁用'
                : '本机路径不在授权范围，需要审批',
        }
      }
      // 本机只读诊断命令（含管道、docker/psql/curl 只读用法）自动放行。
      if (
        tool.name === 'workspace_shell' &&
        mode !== 'always_ask' &&
        shellReadonly?.readOnly &&
        !tainted()
      ) {
        return (
          policyOverride(tool.name, shellCommand) ?? {
            effect: 'allow',
            code: 'readonly_command',
            reason: '只读诊断命令，自动放行',
          }
        )
      }
      // workspace_shell / 写文件工具：命中已批准计划时直接放行。
      const planned = matchPlannedCommand(deps.db, runId, tool.name, arguments_)
      if (planned) {
        return {
          effect: 'allow',
          code: 'planned_command',
          reason: `命中已批准的执行计划：${planned.purpose}`,
        }
      }
      if (tool.name === 'workspace_shell' && mode !== 'full' && mode !== 'always_ask') {
        return {
          effect: 'ask',
          code: 'tool_requires_approval',
          reason: '本机命令未通过只读证明，需要审批',
        }
      }
      if (trustedBuiltin && tool.read_only === true && !tool.destructive && mode !== 'always_ask') {
        if (tainted() && privateData() && WEB_TOOL_NAMES.has(tool.name)) return taintedWebExfilAsk
        return { effect: 'allow', code: 'readonly_tool', reason: '可信只读诊断工具，无需重复审批' }
      }
      return evaluateBuiltin(tool, arguments_, mode, tainted())
    }
  }

  const evaluateBuiltin = (
    tool: AgentTool,
    arguments_: Record<string, unknown>,
    mode: string,
    tainted = false,
  ) => {
    const decision = evaluateToolCall(
      {
        name: tool.name,
        source: tool.source ?? 'builtin',
        read_only: tool.read_only ?? true,
        destructive: Boolean(tool.destructive),
        requires_approval: Boolean(tool.requires_approval),
        executor: 'server',
        policy_driven: true,
        always_ask: tool.always_ask ?? tool.read_only === false,
      },
      arguments_,
      { permissionMode: mode, tainted },
    )
    return {
      effect: decision.effect as 'allow' | 'ask' | 'deny',
      code: decision.code,
      reason: decision.reason,
    }
  }

  return { evaluateForRun }
}
