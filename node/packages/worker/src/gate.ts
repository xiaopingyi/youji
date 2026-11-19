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
import type { SkillCommandPolicy } from '@ops-agent/core-safety'
import {
  analyzeShellReadonly,
  decideCommandPolicy,
  isSensitivePath,
  parseSkillPermissions,
  readonlyShellCommand,
  skillReadonlyAllowed,
} from '@ops-agent/core-safety'
import { eq } from 'drizzle-orm'
import skillPresets from '../../../../contracts/skill-presets.json'

import {
  COMMAND_PLAN_TOOL,
  matchPlannedCommand,
  parsePlannedCommands,
} from './command-plan'
import { hostOutsideSelection, selectedHostScopes } from './host-scope'
import { decideLocalTool } from './local-tools'
import { sessionContextTainted } from './untrusted'
import { workspaceRoot } from './workspace'

export interface GateDeps {
  db: OpsDatabase
  permissionMode?: string
  localToolNames: Set<string>
}

export function createRunGate(deps: GateDeps): {
  evaluateForRun: (runId: string | null) => (
    tool: AgentTool,
    arguments_: Record<string, unknown>,
  ) => GateVerdict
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
      // 完全访问模式由用户显式承担风险，不因不可信内容额外拦截。
      const tainted = (): boolean =>
        mode !== 'full' && Boolean(session && sessionContextTainted(deps.db, session.id))
      const taintedAsk: GateVerdict = {
        effect: 'ask',
        code: 'tainted_context_escalation',
        reason: '会话中已读入外部网页、MCP 或第三方接口内容，该操作不在严格只读范围内，需要确认',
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
          (!tool.read_only || tool.destructive || tool.requires_approval)
        ) {
          return {
            effect: 'deny',
            code: 'plan_not_approved',
            reason: '计划尚未审批：请先调用 update_plan 提交计划，等待用户批准后再执行写操作。',
          }
        }
      }
      // 记忆写入是 Agent 自身的低风险内部写入，不打断排查流程。
      if (tool.name === 'remember_fact' && mode !== 'always_ask') {
        return { effect: 'allow', code: 'memory_write', reason: '记忆写入无需审批' }
      }
      // 会话选定了服务器时，访问选择外的主机一律转审批（只读工具也不例外）。
      const selectedHosts = selectedHostScopes(session?.projectAliases ?? [])
      const requestedHost = String(arguments_.host ?? '').trim()
      if (
        selectedHosts.length > 0 &&
        requestedHost &&
        hostOutsideSelection(selectedHosts, listServerTargets(deps.db), requestedHost)
      ) {
        return {
          effect: 'ask',
          code: 'host_outside_selection',
          reason: `当前会话只选择了 ${selectedHosts.join('、')}；访问 ${requestedHost} 需要审批`,
        }
      }
      const touchedPath = String(arguments_.path ?? arguments_.remote_path ?? '').trim()
      if (touchedPath && isSensitivePath(touchedPath)) {
        return {
          effect: 'ask',
          code: 'sensitive_path',
          reason: `访问敏感文件需要确认：${touchedPath}`,
        }
      }
      const shellCommand =
        tool.name === 'workspace_shell' || tool.name === 'run_shell' || tool.name === 'run_command'
          ? String(arguments_.command ?? '')
          : ''
      const shellReadonly = shellCommand ? analyzeShellReadonly(shellCommand) : null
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
        const binding =
          decision.effect === 'deny' ||
          (decision.effect === 'ask' &&
            (decision.code.startsWith('user_rule') || decision.code.startsWith('system_')))
        return binding
          ? { effect: decision.effect as 'ask' | 'deny', code: decision.code, reason: decision.reason }
          : null
      }
      if (shellReadonly?.sensitive) {
        // 完全访问模式已允许任意 Shell/sudo；只读敏感读取不再逐条打断，
        // 写操作与灾难级命令仍由后续策略拦截。
        if (
          mode === 'full' &&
          (tool.name === 'run_shell' ||
            tool.name === 'workspace_shell' ||
            tool.name === 'run_command')
        ) {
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
        if (planned) {
          return {
            effect: 'allow',
            code: 'planned_command',
            reason: `命中已批准的执行计划：${planned.purpose}`,
          }
        }
        // 完全访问模式下，run_shell 只保留灾难级拒绝，其余命令直接执行。
        if (tool.name === 'run_shell' && mode === 'full' && decision.effect !== 'deny') {
          return { effect: 'allow', code: decision.code, reason: decision.reason }
        }
        return {
          effect: decision.effect as 'allow' | 'ask' | 'deny',
          code: decision.code,
          reason: decision.reason,
        }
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
