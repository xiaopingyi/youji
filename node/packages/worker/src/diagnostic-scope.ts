import { createHash } from 'node:crypto'

import type { AgentTool, ToolExecution } from '@ops-agent/core-agent'
import {
  getApproval,
  getRun,
  getSession,
  listServerTargets,
  loadExtensionPayload,
  saveExtensionPayload,
  TERMINAL_STATUSES,
  type OpsDatabase,
  type ServerTargetRow,
} from '@ops-agent/core-db'

import {
  findHostTarget,
  selectedHostScopes,
  sshConfigAddress,
  type HostScopeOptions,
} from './host-scope'

export const DIAGNOSTIC_SCOPE_NAMESPACE = 'ops.diagnostic_scope'
export const DIAGNOSTIC_SCOPE_TOOL: AgentTool = {
  name: 'authorize_diagnostic_scope',
  description:
    '请求用户一次批准本运行的只读诊断范围：已配置服务器别名可作为来源、目标或跳板，cloud_profiles 可用于云只读查询。授权可在本运行复用，不授权任何服务器写操作，不读取私钥或凭据原文；子运行仅继承读取范围，不能扩大授权。hosts 和 cloud_profiles 各最多 5 项，可为空但合计至少一项；不确定对照来源时用 all_hosts=true 一次覆盖全部已启用服务器。',
  parameters: {
    type: 'object',
    properties: {
      hosts: {
        type: 'array',
        maxItems: 5,
        uniqueItems: true,
        items: { type: 'string', minLength: 1 },
      },
      cloud_profiles: {
        type: 'array',
        maxItems: 5,
        uniqueItems: true,
        items: { type: 'string', minLength: 1 },
      },
      all_hosts: {
        type: 'boolean',
        description: '为 true 时覆盖全部已启用的配置服务器，避免中途逐台扩展范围',
      },
      reason: { type: 'string', minLength: 1 },
    },
    required: ['hosts', 'cloud_profiles', 'reason'],
    anyOf: [
      { properties: { hosts: { minItems: 1 } } },
      { properties: { cloud_profiles: { minItems: 1 } } },
      { properties: { all_hosts: { const: true } } },
    ],
    additionalProperties: false,
  },
  read_only: false,
  destructive: false,
  requires_approval: true,
  always_ask: true,
  executor: 'server',
  source: 'builtin',
}

export interface DiagnosticScope {
  hosts: Array<{ id: string; alias: string; identityDigest: string }>
  cloud_profiles: string[]
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function identity(
  target: ServerTargetRow,
  targets: readonly ServerTargetRow[],
  seen: Set<string>,
): unknown {
  if (seen.has(target.id)) return { cycle: target.id }
  seen.add(target.id)
  const jump = targets.find((item) => item.id === target.jumpTargetId)
  return {
    id: target.id,
    alias: target.alias,
    address: target.address,
    port: target.sshPort,
    user: target.sshUser,
    keyReference: target.identityFile,
    configAlias: target.configAlias,
    authMethod: target.authMethod,
    passwordCiphertext: target.passwordCiphertext,
    otpCredentialId: target.otpCredentialId,
    otpMode: target.otpMode,
    interactionProfileId: target.interactionProfileId,
    interactionVars: target.interactionVars,
    compatMode: target.compatMode,
    compatMenuPattern: target.compatMenuPattern,
    compatMenuChoice: target.compatMenuChoice,
    compatOtpPattern: target.compatOtpPattern,
    compatTsshPath: target.compatTsshPath,
    compatPostSteps: target.compatPostSteps,
    compatUser: target.compatUser,
    compatPasswordCiphertext: target.compatPasswordCiphertext,
    enabled: target.enabled,
    jumpOnly: target.jumpOnly,
    jumpTargetId: target.jumpTargetId,
    jump: jump ? identity(jump, targets, seen) : null,
  }
}

export function diagnosticHostIdentityDigest(
  target: ServerTargetRow,
  targets: readonly ServerTargetRow[] = [target],
): string {
  return createHash('sha256')
    .update(canonical(identity(target, targets, new Set())))
    .digest('hex')
}

function activeRun(db: OpsDatabase, runId: string) {
  const run = getRun(db, runId)
  return run &&
    !run.cancelRequested &&
    !run.finishedAt &&
    !(TERMINAL_STATUSES as readonly string[]).includes(run.status)
    ? run
    : null
}

/** 仅沿 parentRunId 读取；不复制授权，终止或身份变化立即失效。 */
export function readDiagnosticScope(
  db: OpsDatabase,
  runId: string | null,
  configurationDigest?: string,
): DiagnosticScope {
  const result: DiagnosticScope = { hosts: [], cloud_profiles: [] }
  const targets = listServerTargets(db)
  const seen = new Set<string>()
  let current = runId
  while (current && !seen.has(current)) {
    seen.add(current)
    const run = activeRun(db, current)
    if (!run) break
    if (run.parentRunId) {
      current = run.parentRunId
      continue
    }
    const payload = loadExtensionPayload(db, 'runs', current, DIAGNOSTIC_SCOPE_NAMESPACE)
    if (payload.read_only === true) {
      for (const entry of Array.isArray(payload.hosts) ? payload.hosts : []) {
        if (!entry || typeof entry !== 'object') continue
        const grant = entry as Record<string, unknown>
        const target = targets.find((item) => item.id === grant.id && item.alias === grant.alias)
        if (!target || diagnosticHostIdentityDigest(target, targets) !== grant.identityDigest)
          continue
        if (!result.hosts.some((item) => item.id === target.id)) {
          result.hosts.push({
            id: target.id,
            alias: target.alias,
            identityDigest: String(grant.identityDigest),
          })
        }
      }
      for (const profile of (!payload.configuration_digest ||
        payload.configuration_digest === configurationDigest) &&
      Array.isArray(payload.cloud_profiles)
        ? payload.cloud_profiles
        : []) {
        if (typeof profile === 'string' && profile && !result.cloud_profiles.includes(profile)) {
          result.cloud_profiles.push(profile)
        }
      }
    }
    current = run.parentRunId
  }
  return result
}

export function diagnosticHostAllowed(
  db: OpsDatabase,
  runId: string | null,
  host: string,
  options: HostScopeOptions = {},
): boolean {
  const requested = host.trim().toLowerCase()
  if (!requested) return false
  const scope = readDiagnosticScope(db, runId)
  const targets = listServerTargets(db)
  const resolve = options.addressForAlias ?? sshConfigAddress
  return scope.hosts.some((grant) => {
    const target = targets.find((item) => item.id === grant.id)
    if (!target) return false
    const sshAddress = resolve(target.configAlias?.trim() || target.alias)
    return [target.id, target.alias, target.address ?? '', sshAddress ?? ''].some(
      (value) => value.trim().toLowerCase() === requested,
    )
  })
}

function scopeList(args: Record<string, unknown>, field: string): string[] {
  const value = args[field]
  if (
    !Array.isArray(value) ||
    value.length > 5 ||
    value.some((item) => typeof item !== 'string' || !item.trim() || item.trim().length > 200)
  ) {
    throw new Error(`${field} 必须为最多 5 个非空字符串的数组`)
  }
  const entries = value.map((item) => String(item).trim())
  if (new Set(entries).size !== entries.length) throw new Error(`${field} 不能重复`)
  return entries
}

export function authorizeDiagnosticScope(
  db: OpsDatabase,
  runId: string | null,
  approvalId: string | null,
  args: Record<string, unknown>,
  configurationDigest?: string,
): ToolExecution {
  try {
    if (!runId || !approvalId) throw new Error('诊断范围授权必须经用户审批，缺少运行或审批上下文')
    const run = activeRun(db, runId)
    if (!run) throw new Error('运行不存在或已停止，不能授权诊断范围')
    if (run.parentRunId) throw new Error('子运行只能读取父运行的诊断范围，不能扩大授权')
    const approval = getApproval(db, approvalId)
    if (
      !approval ||
      !['approved', 'executed'].includes(approval.status) ||
      approval.runId !== runId ||
      approval.sessionId !== run.sessionId ||
      approval.toolName !== DIAGNOSTIC_SCOPE_TOOL.name ||
      canonical(approval.arguments) !== canonical(args)
    ) {
      throw new Error('审批未批准或与当前运行、工具及参数不匹配')
    }
    if (
      Object.keys(args).some(
        (key) => !['hosts', 'cloud_profiles', 'reason', 'all_hosts'].includes(key),
      )
    ) {
      throw new Error('诊断范围参数包含未知字段')
    }
    const allHosts = args.all_hosts === true
    const explicitHosts = scopeList(args, 'hosts')
    const profiles = scopeList(args, 'cloud_profiles')
    if (!allHosts && explicitHosts.length + profiles.length === 0)
      throw new Error('hosts 与 cloud_profiles 合计至少一项')
    if (typeof args.reason !== 'string' || !args.reason.trim()) throw new Error('reason 不能为空')
    const targets = listServerTargets(db)
    const hosts = allHosts
      ? targets.filter((target) => target.enabled).map((target) => target.alias)
      : explicitHosts
    if (allHosts && hosts.length === 0) throw new Error('没有已启用的服务器可授权')
    const grants = hosts.map((alias) => {
      const target = targets.find((item) => item.alias === alias && item.enabled)
      if (!target) throw new Error(`服务器别名未配置或已禁用：${alias}`)
      return {
        id: target.id,
        alias: target.alias,
        identityDigest: diagnosticHostIdentityDigest(target, targets),
      }
    })
    const existing = readDiagnosticScope(db, runId, configurationDigest)
    const payload = loadExtensionPayload(db, 'runs', runId, DIAGNOSTIC_SCOPE_NAMESPACE)
    const appliedApprovals = (
      Array.isArray(payload.approval_ids) ? payload.approval_ids : []
    ).filter((id): id is string => typeof id === 'string')
    if (appliedApprovals.includes(approvalId)) {
      if (
        grants.some(
          (grant) => !existing.hosts.some((item) => item.identityDigest === grant.identityDigest),
        ) ||
        profiles.some((profile) => !existing.cloud_profiles.includes(profile))
      ) {
        throw new Error('原诊断范围已失效，服务器身份变化后必须重新审批')
      }
      return { content: '本运行已批准的只读诊断范围可继续复用，未扩大授权。' }
    }
    const merged = new Map(existing.hosts.map((grant) => [grant.id, grant]))
    for (const grant of grants) merged.set(grant.id, grant)
    saveExtensionPayload(db, 'runs', runId, DIAGNOSTIC_SCOPE_NAMESPACE, {
      read_only: true,
      ...(configurationDigest ? { configuration_digest: configurationDigest } : {}),
      approval_ids: [...appliedApprovals, approvalId],
      hosts: [...merged.values()],
      cloud_profiles: [...new Set([...existing.cloud_profiles, ...profiles])],
    })
    return {
      content:
        '本运行只读诊断范围已授权，可复用来源、目标、跳板及云查询范围；服务器写操作仍需独立审批。',
    }
  } catch (error) {
    return { content: error instanceof Error ? error.message : String(error), isError: true }
  }
}

/**
 * 用户批准一次跨范围的只读诊断调用后，把该次涉及的主机/profile 并入本运行范围。
 * 同一批准只扩展一次；写操作、敏感读取和不同主机仍走原有审批。
 */
export function grantDiagnosticScopeFromApprovedCall(
  db: OpsDatabase,
  runId: string | null,
  approvalId: string | null,
  args: Record<string, unknown>,
  code: string,
  configurationDigest?: string,
): ToolExecution {
  try {
    if (!runId || !approvalId) throw new Error('缺少运行或审批上下文')
    const run = activeRun(db, runId)
    if (!run) throw new Error('运行不存在或已停止，不能扩展诊断范围')
    if (run.parentRunId) throw new Error('子运行只能读取父运行的诊断范围，不能扩大授权')
    const approval = getApproval(db, approvalId)
    if (
      !approval ||
      !['approved', 'executed'].includes(approval.status) ||
      approval.runId !== runId ||
      approval.sessionId !== run.sessionId ||
      canonical(approval.arguments) !== canonical(args)
    ) {
      throw new Error('审批未批准或与当前运行、参数不匹配')
    }
    if (approval.leaseScope) throw new Error('已有租约授权，无需扩展本运行范围')
    if (!['host_outside_selection', 'cloud_profile_outside_selection'].includes(code)) {
      throw new Error('该审批不是跨范围只读诊断')
    }
    const targets = listServerTargets(db)
    const enabled = targets.filter((target) => target.enabled)
    const payload = loadExtensionPayload(db, 'runs', runId, DIAGNOSTIC_SCOPE_NAMESPACE)
    const appliedApprovals = (
      Array.isArray(payload.approval_ids) ? payload.approval_ids : []
    ).filter((id): id is string => typeof id === 'string')
    if (appliedApprovals.includes(approvalId)) {
      return { content: '本次批准已并入本运行只读诊断范围，可继续复用。' }
    }
    const mergedHosts = new Map<string, { id: string; alias: string; identityDigest: string }>()
    for (const entry of Array.isArray(payload.hosts) ? payload.hosts : []) {
      if (!entry || typeof entry !== 'object') continue
      const grant = entry as Record<string, unknown>
      if (
        typeof grant.id !== 'string' ||
        typeof grant.alias !== 'string' ||
        typeof grant.identityDigest !== 'string'
      ) {
        continue
      }
      mergedHosts.set(grant.id, {
        id: grant.id,
        alias: grant.alias,
        identityDigest: grant.identityDigest,
      })
    }
    const cloudProfiles = new Set<string>(
      Array.isArray(payload.cloud_profiles)
        ? payload.cloud_profiles.filter((item): item is string => typeof item === 'string')
        : [],
    )
    let grantedHosts = 0
    if (code === 'host_outside_selection') {
      const requested: string[] = []
      for (const field of ['host', 'source_host', 'target', 'jump_host']) {
        const value = String(args[field] ?? '').trim()
        if (!value || (field === 'source_host' && value.toLowerCase() === 'local')) continue
        requested.push(value)
      }
      if (Array.isArray(args.jump_hosts)) {
        for (const item of args.jump_hosts) {
          if (typeof item === 'string' && item.trim()) requested.push(item.trim())
        }
      }
      for (const value of [...new Set(requested)]) {
        const resolved = findHostTarget(enabled, value)
        const target = resolved ? targets.find((item) => item.id === resolved.id) : null
        if (!target) continue
        mergedHosts.set(target.id, {
          id: target.id,
          alias: target.alias,
          identityDigest: diagnosticHostIdentityDigest(target, targets),
        })
        grantedHosts += 1
      }
      if (grantedHosts === 0) throw new Error('未能解析审批中的服务器身份')
    } else {
      const session = getSession(db, run.sessionId)
      const selected = selectedHostScopes(session?.projectAliases ?? [])
      const profile = String(
        args.profile ?? args.target_alias ?? args.host ?? args.target ?? selected[0] ?? 'default',
      ).trim()
      if (!profile) throw new Error('缺少云 profile')
      cloudProfiles.add(profile)
    }
    const digest =
      configurationDigest ??
      (typeof payload.configuration_digest === 'string'
        ? payload.configuration_digest
        : undefined)
    saveExtensionPayload(db, 'runs', runId, DIAGNOSTIC_SCOPE_NAMESPACE, {
      read_only: true,
      ...(digest ? { configuration_digest: digest } : {}),
      approval_ids: [...appliedApprovals, approvalId],
      hosts: [...mergedHosts.values()],
      cloud_profiles: [...cloudProfiles],
    })
    return {
      content:
        '本次批准已变更为本运行的只读诊断范围，同范围后续查询不再询问；写操作仍需独立审批。',
    }
  } catch (error) {
    return { content: error instanceof Error ? error.message : String(error), isError: true }
  }
}
