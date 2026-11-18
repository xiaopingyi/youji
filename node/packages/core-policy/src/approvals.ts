/**
 * 审批绑定、失效复查、过期与决策结果（纯函数移植）。
 *
 * 对齐后端：
 * - backend/src/ops_agent/repositories/runs.py::decide_approval —— outcome/状态机；
 * - backend/src/core/graph.py::_execute_approved_call —— 参数、指纹、过期复查；
 * - backend/src/core/leases.py —— 租约 scope 与分钟预算；
 * - backend/src/core/audit.py::command_fingerprint —— 命令 sha256。
 *
 * 本模块不读写数据库、文件或网络：时间由调用方注入，结果只描述「应该写入什么状态」。
 * 摘要使用 sha256，规范化规则与 Python 的 sort_keys/紧凑分隔符一致；跨语言摘要值不保证逐字节相同。
 */
import { createHash } from 'node:crypto'

import {
  LEASE_DEFAULT_MINUTES,
  LEASE_MAX_MINUTES,
  LEASE_SCOPE_KEYS,
  type LeaseScope,
} from './leases'

export type ApprovalArguments = Record<string, unknown>

/** 记录里的时间戳：ISO 字符串、毫秒数或 Date；没有时区标记时按 UTC 解释。 */
export type TimestampLike = string | number | Date | null | undefined

export const APPROVAL_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'expired',
  'executing',
  'executed',
  'failed',
] as const

export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number]

export const APPROVAL_DECISIONS = ['approved', 'rejected'] as const

export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number]

/** 与 backend/src/ops_agent/repositories/base.py 的 APPROVAL_TTL_MINUTES 一致。 */
export const APPROVAL_TTL_MINUTES = 30

/**
 * 审批记录的最小视图。字段以 Python 的 snake_case 为准，
 * 同时接受 core-db 行的 camelCase 别名，方便直接传入。
 */
export interface ApprovalLike {
  id?: string | null
  run_id?: string | null
  runId?: string | null
  session_id?: string | null
  sessionId?: string | null
  call_id?: string | null
  callId?: string | null
  tool_name?: string | null
  toolName?: string | null
  host?: string | null
  target_address?: string | null
  targetAddress?: string | null
  arguments?: ApprovalArguments | null
  status?: string | null
  lease_scope?: Record<string, unknown> | null
  leaseScope?: Record<string, unknown> | null
  policy_revision?: number | string | null
  policyRevision?: number | string | null
  policy_parser_version?: string | null
  policyParserVersion?: string | null
  command_fingerprint?: string | null
  commandFingerprint?: string | null
  file_hash?: string | null
  fileHash?: string | null
  expires_at?: TimestampLike
  expiresAt?: TimestampLike
  decided_by?: string | null
  decidedBy?: string | null
  decided_at?: TimestampLike
  decidedAt?: TimestampLike
}

export interface ApprovalFingerprintInput {
  tool: string
  host?: string | null
  target_address?: string | null
  arguments?: ApprovalArguments | null
  file_hash?: string | null
  policy_revision?: number | string | null
  policy_parser_version?: string | null
}

/** 参与摘要的字段；命名与 _APPROVAL_FIELDS / PolicyDecision 对齐。 */
export interface ApprovalFingerprintFields {
  tool: string
  host: string | null
  target_address: string | null
  policy_revision: number | null
  policy_parser_version: string | null
  command_fingerprint: string | null
  file_hash: string | null
  /** 规范化后的参数 JSON（键排序、字符串去首尾空白）。 */
  normalized_arguments: string
}

export type ApprovalDriftReason =
  | 'missing'
  | 'fingerprint'
  | 'tool'
  | 'host'
  | 'target_address'
  | 'arguments'
  | 'policy_revision'
  | 'parser_version'
  | 'command_fingerprint'
  | 'file_hash'

export interface ExpiryDecision {
  expired: boolean
  /** 过期即不可恢复执行。 */
  resumable: boolean
  code: 'approval_expired' | 'approval_missing' | ''
  reason: string
  approval_status: 'expired' | null
  /** 等待审批的运行需要被置为 failed。 */
  run_status: 'failed' | null
}

export type ApprovalOutcome =
  'ok' | 'already_same' | 'not_found' | 'expired' | 'conflict' | 'lease_not_supported'

/** 决策对执行闸门的影响。 */
export type ApprovalEffect = 'proceed' | 'blocked' | 'expired' | 'conflict' | 'missing'

export interface ApprovalDecisionInput {
  /** null 表示按 ID 未找到（对应 Python 的 not_found）。 */
  approval: ApprovalLike | null
  decision: ApprovalDecision | string
  /** 与 routes.DecisionRequest.lease_minutes 一致，0 表示只批准本次。 */
  lease_minutes?: number
  now?: TimestampLike
}

export interface ApprovalDecisionResult {
  outcome: ApprovalOutcome
  effect: ApprovalEffect
  code: string
  reason: string
  /** 与 runs.py 决策端点的 HTTP 状态码一致。 */
  http_status: 200 | 400 | 404 | 409
  status: ApprovalStatus | 'unknown'
  /** 决策后是否允许恢复执行。 */
  approved: boolean
  lease_minutes: number
}

export interface LeaseFromApprovalInput {
  approval: ApprovalLike | null
  decision: ApprovalDecision | string
  decided_by: string
  /** 缺省 LEASE_DEFAULT_MINUTES；0 表示不建租约。 */
  minutes?: number
  now?: TimestampLike
}

/** 批准后要写入 capability_leases 的内容；不负责落库。 */
export interface ApprovalLeaseDraft {
  approval_id: string | null
  run_id: string | null
  session_id: string | null
  tool_name: string
  source: string
  host: string | null
  resource: string | null
  scope: LeaseScope
  label: string
  created_by: string
  minutes: number
  created_at: string
  expires_at: string
  use_count: 0
}

const LEASE_LABEL_MAX_CHARS = 200
const TIMEZONE_SUFFIX = /(?:[zZ]|[+-]\d{2}:?\d{2})$/

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (value === null || value === undefined) return ''
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).trim()
  return ''
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  if (value instanceof Date) return null
  return value as Record<string, unknown>
}

function pick(record: ApprovalLike, ...keys: readonly (keyof ApprovalLike)[]): unknown {
  for (const key of keys) {
    const value = record[key]
    if (value !== undefined && value !== null) return value
  }
  return undefined
}

function normalizeRevision(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? Math.trunc(parsed) : null
  }
  return null
}

function toEpochMs(value: TimestampLike): number | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) {
    const time = value.getTime()
    return Number.isFinite(time) ? time : null
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const raw = value.trim()
  if (!raw) return null
  if (/^\d+$/.test(raw)) return Number(raw)
  // SQLite/Python 落库的是 UTC naive 时间；没有时区标记时按 UTC 解释，避免随本机时区漂移。
  const candidate = TIMEZONE_SUFFIX.test(raw) ? raw.replace(' ', 'T') : `${raw.replace(' ', 'T')}Z`
  const parsed = Date.parse(candidate)
  return Number.isFinite(parsed) ? parsed : null
}

function sanitize(value: unknown): unknown {
  if (typeof value === 'string') return value.trim()
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return value.map((item) => sanitize(item))
  const record = asRecord(value)
  if (record === null) return value
  const out: Record<string, unknown> = {}
  // 键排序 + 丢弃 undefined：与 json.dumps(sort_keys=True) 的稳定性目标一致。
  for (const key of Object.keys(record).sort()) {
    const item = record[key]
    if (item === undefined) continue
    out[key] = sanitize(item)
  }
  return out
}

function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`
  switch (typeof value) {
    case 'number':
      return Number.isFinite(value) ? JSON.stringify(value) : 'null'
    case 'boolean':
    case 'string':
      return JSON.stringify(value)
    case 'object': {
      const record = asRecord(value)
      if (record === null) return 'null'
      const entries = Object.keys(record)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      return `{${entries.join(',')}}`
    }
    default:
      return 'null'
  }
}

/**
 * 规范化参数：键排序、字符串去首尾空白、丢弃 undefined、Date 转 ISO。
 * 与 leases.py::_normalized / changes.py::_digest 的「稳定摘要」目标一致。
 */
export function normalizeApprovalArguments(arguments_?: ApprovalArguments | null): string {
  return stableStringify(sanitize(asRecord(arguments_) ?? {}))
}

/** 命令摘要：与 core/audit.py::command_fingerprint 一致，取 command/cmd/script 中首个非空串。 */
export function commandFingerprint(arguments_?: ApprovalArguments | null): string | null {
  const record = asRecord(arguments_)
  if (record === null) return null
  for (const key of ['command', 'cmd', 'script']) {
    const command = textOf(record[key])
    if (command) return sha256(command)
  }
  return null
}

export function approvalFingerprintFields(
  input: ApprovalFingerprintInput,
): ApprovalFingerprintFields {
  const args = asRecord(input.arguments) ?? {}
  return {
    tool: textOf(input.tool),
    host: textOf(input.host) || null,
    target_address: textOf(input.target_address) || null,
    policy_revision: normalizeRevision(input.policy_revision),
    policy_parser_version: textOf(input.policy_parser_version) || null,
    command_fingerprint: commandFingerprint(args),
    file_hash: textOf(input.file_hash) || null,
    normalized_arguments: normalizeApprovalArguments(args),
  }
}

/** 审批指纹：绑定工具、主机、目标地址、规范化参数、文件哈希、策略修订号与解析器版本。 */
export function approvalFingerprint(input: ApprovalFingerprintInput): string {
  return sha256(stableStringify(approvalFingerprintFields(input)))
}

function fingerprintInputOf(record: ApprovalLike): ApprovalFingerprintInput {
  const leaseScope = asRecord(pick(record, 'lease_scope', 'leaseScope'))
  const args = asRecord(pick(record, 'arguments'))
  const host =
    textOf(pick(record, 'host')) || textOf(leaseScope?.host) || textOf(args?.host) || null
  return {
    tool: textOf(pick(record, 'tool_name', 'toolName')),
    host,
    target_address: textOf(pick(record, 'target_address', 'targetAddress')) || null,
    arguments: args,
    file_hash:
      textOf(pick(record, 'file_hash', 'fileHash')) ||
      textOf(args?.file_hash) ||
      textOf(args?.fileHash) ||
      null,
    policy_revision: normalizeRevision(pick(record, 'policy_revision', 'policyRevision')),
    policy_parser_version:
      textOf(pick(record, 'policy_parser_version', 'policyParserVersion')) || null,
  }
}

/**
 * 复查审批绑定：指纹、工具、主机、参数、策略修订号任一变化即失效。
 *
 * 只做绑定比较，不含过期判定（见 isApprovalExpired / expiryDecision）；
 * record 或 current 缺失都视为失效（fail-closed）。
 */
export function approvalDrift(
  record: ApprovalLike | null,
  current: ApprovalLike | null,
): ApprovalDriftReason[] {
  if (record === null || current === null) return ['missing']

  const recordFields = approvalFingerprintFields(fingerprintInputOf(record))
  const currentFields = approvalFingerprintFields(fingerprintInputOf(current))
  const reasons: ApprovalDriftReason[] = []

  if (textOf(pick(record, 'tool_name', 'toolName')) === '') reasons.push('tool')
  if (asRecord(pick(record, 'arguments')) === null) reasons.push('arguments')

  if (recordFields.tool !== currentFields.tool) reasons.push('tool')
  if (recordFields.host !== currentFields.host) reasons.push('host')
  if (recordFields.target_address !== currentFields.target_address) {
    reasons.push('target_address')
  }
  if (recordFields.policy_revision !== currentFields.policy_revision) {
    reasons.push('policy_revision')
  }
  if (recordFields.policy_parser_version !== currentFields.policy_parser_version) {
    reasons.push('parser_version')
  }
  if (recordFields.file_hash !== currentFields.file_hash) reasons.push('file_hash')
  if (recordFields.normalized_arguments !== currentFields.normalized_arguments) {
    if (!reasons.includes('arguments')) reasons.push('arguments')
  }

  const recordCommandPrint = textOf(pick(record, 'command_fingerprint', 'commandFingerprint'))
  const currentCommandPrint = textOf(pick(current, 'command_fingerprint', 'commandFingerprint'))
  if (recordCommandPrint && currentCommandPrint && recordCommandPrint !== currentCommandPrint) {
    reasons.push('command_fingerprint')
  }

  if (reasons.length === 0) {
    const recordDigest = sha256(stableStringify(recordFields))
    const currentDigest = sha256(stableStringify(currentFields))
    if (recordDigest !== currentDigest) reasons.push('fingerprint')
  }

  return [...new Set(reasons)]
}

export function approvalStillValid(
  record: ApprovalLike | null,
  current: ApprovalLike | null,
): boolean {
  return approvalDrift(record, current).length === 0
}

/**
 * 是否过期。记录缺失也返回 true（与 repo.is_approval_expired 一致）；
 * expires_at 缺失或无法解析时按已过期处理，避免无期限审批。
 */
export function isApprovalExpired(
  approval: ApprovalLike | null,
  now: TimestampLike = Date.now(),
): boolean {
  if (approval === null) return true
  const expiresAt = toEpochMs(pick(approval, 'expires_at', 'expiresAt') as TimestampLike)
  if (expiresAt === null) return true
  const moment = toEpochMs(now)
  return expiresAt <= (moment === null ? Date.now() : moment)
}

/**
 * 过期判定结果：过期即不可恢复执行；等待审批的运行需要收尾为 failed。
 * 对应 worker.expire_stale_approvals 与 decide_approval 的 expired 分支。
 */
export function expiryDecision(
  approval: ApprovalLike | null,
  options: { now?: TimestampLike; run_status?: string | null; runStatus?: string | null } = {},
): ExpiryDecision {
  if (approval === null) {
    return {
      expired: true,
      resumable: false,
      code: 'approval_missing',
      reason: '审批记录不存在，需要重新发起',
      approval_status: null,
      run_status: null,
    }
  }
  const expired = isApprovalExpired(approval, options.now ?? Date.now())
  if (!expired) {
    return {
      expired: false,
      resumable: true,
      code: '',
      reason: '',
      approval_status: null,
      run_status: null,
    }
  }
  const runStatus = textOf(options.run_status ?? options.runStatus)
  return {
    expired: true,
    resumable: false,
    code: 'approval_expired',
    reason: '审批已过期，需要重新发起',
    approval_status: 'expired',
    run_status: runStatus === 'waiting_approval' ? 'failed' : null,
  }
}

function normalizeDecision(value: string): ApprovalDecision {
  if (value === 'approved' || value === 'rejected') return value
  throw new TypeError('decision 必须是 approved 或 rejected')
}

function normalizeLeaseMinutes(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < 0 || value > LEASE_MAX_MINUTES) {
    throw new RangeError(`lease_minutes 必须在 0-${LEASE_MAX_MINUTES} 之间`)
  }
  return value
}

function normalizeStatus(value: unknown): ApprovalStatus | 'unknown' {
  const status = textOf(value)
  return (APPROVAL_STATUSES as readonly string[]).includes(status)
    ? (status as ApprovalStatus)
    : 'unknown'
}

function hasLeaseScope(approval: ApprovalLike): boolean {
  const scope = asRecord(pick(approval, 'lease_scope', 'leaseScope'))
  if (scope === null) return false
  return ['tool', 'source', 'host', 'resource', 'kind', 'label', 'digest'].some(
    (key) => textOf(scope[key]) !== '',
  )
}

/**
 * 审批决策结果。
 *
 * outcome/顺序与 repo.decide_approval 对齐：not_found → already_same → conflict →
 * expired → lease_not_supported → ok。effect 描述对执行闸门的影响，code 供事件与响应使用。
 */
export function decideApprovalResult(input: ApprovalDecisionInput): ApprovalDecisionResult {
  const decision = normalizeDecision(input.decision)
  const leaseMinutes = normalizeLeaseMinutes(input.lease_minutes, 0)
  const approval = input.approval

  if (approval === null) {
    return {
      outcome: 'not_found',
      effect: 'missing',
      code: 'approval_not_found',
      reason: '审批不存在',
      http_status: 404,
      status: 'unknown',
      approved: false,
      lease_minutes: leaseMinutes,
    }
  }

  const status = normalizeStatus(approval.status)
  const allowed = decision === 'approved'

  if (status === decision) {
    return {
      outcome: 'already_same',
      effect: allowed ? 'proceed' : 'blocked',
      code: 'approval_already_same',
      reason: `审批已处于 ${status} 状态，无需重复决策`,
      http_status: 200,
      status,
      approved: allowed,
      lease_minutes: leaseMinutes,
    }
  }

  if (status === 'expired') {
    return {
      outcome: 'expired',
      effect: 'expired',
      code: 'approval_expired',
      reason: '审批已过期，需要重新发起',
      http_status: 409,
      status: 'expired',
      approved: false,
      lease_minutes: leaseMinutes,
    }
  }

  if (status !== 'pending') {
    return {
      outcome: 'conflict',
      effect: 'conflict',
      code: 'approval_conflict',
      reason: `审批已处于 ${status} 状态，不能重复决策`,
      http_status: 409,
      status,
      approved: false,
      lease_minutes: leaseMinutes,
    }
  }

  if (isApprovalExpired(approval, input.now ?? Date.now())) {
    return {
      outcome: 'expired',
      effect: 'expired',
      code: 'approval_expired',
      reason: '审批已过期，需要重新发起',
      http_status: 409,
      status: 'expired',
      approved: false,
      lease_minutes: leaseMinutes,
    }
  }

  if (allowed && leaseMinutes > 0 && !hasLeaseScope(approval)) {
    return {
      outcome: 'lease_not_supported',
      effect: 'blocked',
      code: 'approval_lease_not_supported',
      reason: '该操作不支持授权租约，请选择仅本次批准',
      http_status: 400,
      status,
      approved: false,
      lease_minutes: leaseMinutes,
    }
  }

  return {
    outcome: 'ok',
    effect: allowed ? 'proceed' : 'blocked',
    code: allowed ? 'approval_approved' : 'approval_rejected',
    reason: allowed ? '审批已通过，运行可以恢复' : '审批已拒绝，操作不会执行',
    http_status: 200,
    status: decision,
    approved: allowed,
    lease_minutes: leaseMinutes,
  }
}

function leaseScopeOf(approval: ApprovalLike): LeaseScope | null {
  const raw = asRecord(pick(approval, 'lease_scope', 'leaseScope'))
  if (raw === null) return null
  const hasContent = ['tool', 'source', 'host', 'resource', 'kind', 'label', 'digest'].some(
    (key) => textOf(raw[key]) !== '',
  )
  if (!hasContent) return null
  const tool = textOf(raw.tool) || textOf(pick(approval, 'tool_name', 'toolName'))
  if (!tool) return null
  return {
    tool,
    source: textOf(raw.source) || 'builtin',
    host: textOf(raw.host) || null,
    resource: textOf(raw.resource) || null,
    kind: textOf(raw.kind) || 'tool',
    label: textOf(raw.label) || tool,
    digest: textOf(raw.digest),
  }
}

/**
 * 批准后生成租约草稿；拒绝、0 分钟、无租约范围时返回 null。
 * 字段与 leases.py 的 build_lease_scope / repo.create_lease 对齐，落库由仓储层负责。
 */
export function leaseFromApproval(input: LeaseFromApprovalInput): ApprovalLeaseDraft | null {
  const decision = normalizeDecision(input.decision)
  const minutes = normalizeLeaseMinutes(input.minutes, LEASE_DEFAULT_MINUTES)
  if (decision !== 'approved' || input.approval === null || minutes <= 0) return null

  const scope = leaseScopeOf(input.approval)
  if (scope === null) return null

  const nowMs = toEpochMs(input.now ?? Date.now())
  const baseMs = nowMs === null ? Date.now() : nowMs
  return {
    approval_id: textOf(pick(input.approval, 'id')) || null,
    run_id: textOf(pick(input.approval, 'run_id', 'runId')) || null,
    session_id: textOf(pick(input.approval, 'session_id', 'sessionId')) || null,
    tool_name: scope.tool,
    source: scope.source,
    host: scope.host,
    resource: scope.resource,
    scope,
    label: (scope.label || scope.tool).slice(0, LEASE_LABEL_MAX_CHARS),
    created_by: input.decided_by,
    minutes,
    created_at: new Date(baseMs).toISOString(),
    expires_at: new Date(baseMs + minutes * 60_000).toISOString(),
    use_count: 0,
  }
}
