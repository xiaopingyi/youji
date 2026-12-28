import { createHash, randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'

import {
  configPlanSecrets,
  configPlans,
  createAccessNode,
  createConnectionLink,
  createInteractionProfile,
  createServerTarget,
  createWorkspace,
  getAccessNode,
  getConnectionLink,
  getInteractionProfile,
  getServerTarget,
  getWorkspace,
  listAccessNodes,
  listConnectionLinks,
  listInteractionProfiles,
  listServerTargets,
  listWorkspaces,
  sqliteNow,
  updateAccessNode,
  updateConnectionLink,
  updateInteractionProfile,
  updateServerTarget,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { execSshCommand } from '@ops-agent/core-connect'
import { createOpsProjectsService } from '@ops-agent/core-app'
import type { AgentTool } from '@ops-agent/core-agent'

/**
 * 配置助手工具：查询 → 生成可审批计划 → 执行计划。
 * 与 Python config_tools/config_plan_service 对齐：计划先落 config_plans，
 * 应用时按步骤执行，缺少密钥或存在冲突时拒绝执行。
 * 支持新建（create_*）和修改已有配置（update_*），计划中展示变更前后对比。
 */

const ALLOWED_OPS = new Set([
  'create_workspace',
  'create_access_node',
  'create_server',
  'create_interaction_profile',
  'create_connection_link',
  'update_server',
  'update_access_node',
  'update_interaction_profile',
  'update_connection_link',
  'bind_server',
  'test_server',
])

interface FieldChange {
  field: string
  label: string
  before: unknown
  after: unknown
  before_label?: string | null
  after_label?: string | null
}

interface SecretRequest {
  index: number
  field: string
  key: string
  kind: string
  label: string
  target: string
  reason: string
}

interface Step {
  op: string
  ref?: string
  reuse_existing?: boolean
  status?: string
  error?: string
  title?: string
  summary?: string
  changes?: FieldChange[]
  target_id?: string
  target_label?: string
  patch?: Record<string, unknown>
  password_secret_key?: string
  [key: string]: unknown
}

interface PlanPayload {
  title: string
  summary: string
  workspace_id: string | null
  steps: Step[]
  missing: Array<{ index: number; field: string; message: string }>
  conflicts: Array<{ index: number; message: string }>
  secret_requests: SecretRequest[]
  warnings: string[]
}

interface PlanContext {
  db: OpsDatabase
  payload: PlanPayload
  index: number
  planRefs: Set<string>
  missing: (field: string, message: string) => void
  conflict: (message: string) => void
  addSecret: (field: string, target: string, label: string, reason: string) => string
}

function json(value: unknown): string {
  return JSON.stringify(value)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function hasValue(raw: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== undefined
}

function nullableText(value: unknown): string | null {
  if (value === null || value === undefined) return null
  const trimmed = text(value)
  return trimmed ? trimmed : null
}

function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (left === null || left === undefined || right === null || right === undefined) return false
  if (typeof left === 'object' || typeof right === 'object') {
    return JSON.stringify(left) === JSON.stringify(right)
  }
  return false
}

function hashSteps(steps: Step[]): string {
  const stable = steps.map(({ status: _status, error: _error, ...rest }) => rest)
  return createHash('sha256').update(JSON.stringify(stable)).digest('hex')
}

function findServer(db: OpsDatabase, selector: unknown) {
  const raw = text(selector)
  if (!raw) return null
  const servers = listServerTargets(db)
  return (
    servers.find((item) => item.id === raw || item.alias === raw) ??
    servers.find((item) => item.name === raw) ??
    servers.find(
      (item) =>
        item.alias.toLowerCase() === raw.toLowerCase() ||
        item.name.toLowerCase() === raw.toLowerCase(),
    ) ??
    null
  )
}

function findAccessNode(db: OpsDatabase, selector: unknown) {
  const raw = text(selector)
  if (!raw) return null
  const nodes = listAccessNodes(db)
  return (
    nodes.find((item) => item.id === raw || item.name === raw) ??
    nodes.find((item) => item.name.toLowerCase() === raw.toLowerCase()) ??
    null
  )
}

function findInteractionProfile(db: OpsDatabase, selector: unknown) {
  const raw = text(selector)
  if (!raw) return null
  const profiles = listInteractionProfiles(db)
  return (
    profiles.find((item) => item.id === raw || item.name === raw) ??
    profiles.find((item) => item.name.toLowerCase() === raw.toLowerCase()) ??
    null
  )
}

function findConnectionLink(db: OpsDatabase, selector: unknown) {
  const raw = text(selector)
  if (!raw) return null
  const links = listConnectionLinks(db)
  return (
    links.find((item) => item.id === raw || item.name === raw) ??
    links.find((item) => item.name.toLowerCase() === raw.toLowerCase()) ??
    null
  )
}

function serverLabel(row: { alias: string; name?: string | null }): string {
  return row.name && row.name !== row.alias ? `${row.name} (${row.alias})` : row.alias
}

function serverLabelById(db: OpsDatabase, id: string | null): string | null {
  if (!id) return null
  const row = getServerTarget(db, id)
  return row ? serverLabel(row) : id
}

function profileLabelById(db: OpsDatabase, id: string | null): string | null {
  if (!id) return null
  const row = getInteractionProfile(db, id)
  return row ? row.name : id
}

function formatChangeSide(value: unknown, label?: string | null): string {
  if (label) return label
  if (value === null || value === undefined || value === '') return '无'
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function changeSummary(change: FieldChange): string {
  return `${change.label} ${formatChangeSide(change.before, change.before_label)} → ${formatChangeSide(change.after, change.after_label)}`
}

function pushChange(
  changes: FieldChange[],
  field: string,
  label: string,
  before: unknown,
  after: unknown,
  beforeLabel?: string | null,
  afterLabel?: string | null,
): void {
  if (sameValue(before, after)) return
  changes.push({
    field,
    label,
    before,
    after,
    ...(beforeLabel !== undefined ? { before_label: beforeLabel } : {}),
    ...(afterLabel !== undefined ? { after_label: afterLabel } : {}),
  })
}

function wouldCreateJumpCycle(db: OpsDatabase, serverId: string, jumpId: string): boolean {
  const visited = new Set<string>()
  let current: string | null = jumpId
  while (current) {
    if (current === serverId) return true
    if (visited.has(current)) return false
    visited.add(current)
    current = getServerTarget(db, current)?.jumpTargetId ?? null
  }
  return false
}

function isRefValue(value: unknown, planRefs: Set<string>): boolean {
  if (value && typeof value === 'object' && '$ref' in (value as Record<string, unknown>))
    return true
  const raw = text(value)
  return Boolean(raw && planRefs.has(raw))
}

function refNameOf(value: unknown): string {
  if (value && typeof value === 'object' && '$ref' in (value as Record<string, unknown>)) {
    return String((value as Record<string, unknown>).$ref ?? '')
  }
  return text(value)
}

function resolveRefValue(value: unknown, refs: Map<string, string>): unknown {
  if (value && typeof value === 'object' && '$ref' in (value as Record<string, unknown>)) {
    return refs.get(String((value as Record<string, unknown>).$ref)) ?? null
  }
  const raw = text(value)
  if (raw && refs.has(raw)) return refs.get(raw) ?? null
  return value
}

function resolveServerId(
  db: OpsDatabase,
  value: unknown,
  refs: Map<string, string>,
): string | null {
  const resolved = resolveRefValue(value, refs)
  if (resolved === null || resolved === undefined) return null
  const raw = text(resolved)
  if (!raw) return null
  return findServer(db, raw)?.id ?? raw
}

function resolveProfileId(
  db: OpsDatabase,
  value: unknown,
  refs: Map<string, string>,
): string | null {
  const resolved = resolveRefValue(value, refs)
  if (resolved === null || resolved === undefined) return null
  const raw = text(resolved)
  if (!raw) return null
  return findInteractionProfile(db, raw)?.id ?? raw
}

function resolveNodeId(db: OpsDatabase, value: unknown, refs: Map<string, string>): string | null {
  const resolved = resolveRefValue(value, refs)
  if (resolved === null || resolved === undefined) return null
  const raw = text(resolved)
  if (!raw) return null
  return findAccessNode(db, raw)?.id ?? raw
}

function listResources(db: OpsDatabase, kind: string, query: string): unknown[] {
  const needle = query.trim().toLowerCase()
  const match = (...values: unknown[]) =>
    !needle ||
    values.some((value) =>
      String(value ?? '')
        .toLowerCase()
        .includes(needle),
    )
  if (kind === 'workspaces') {
    return listWorkspaces(db)
      .filter((item) => match(item.name, item.description))
      .map((item) => ({
        id: item.id,
        name: item.name,
        description: item.description,
        folders: item.folders ?? [],
        icon: item.icon,
        color: item.color,
        archived_at: item.archivedAt ?? null,
      }))
  }
  if (kind === 'servers') {
    const servers = listServerTargets(db)
    const profiles = new Map(listInteractionProfiles(db).map((item) => [item.id, item.name]))
    return servers
      .filter((item) => match(item.alias, item.name, item.groupName, item.address))
      .map((item) => ({
        id: item.id,
        alias: item.alias,
        name: item.name,
        group_name: item.groupName,
        address: item.address,
        ssh_user: item.sshUser,
        ssh_port: item.sshPort,
        auth_method: item.authMethod,
        config_alias: item.configAlias,
        compat_mode: item.compatMode,
        interaction_profile_id: item.interactionProfileId,
        interaction_profile_name: item.interactionProfileId
          ? (profiles.get(item.interactionProfileId) ?? null)
          : null,
        jump_target_id: item.jumpTargetId,
        jump_target_alias: item.jumpTargetId
          ? (servers.find((server) => server.id === item.jumpTargetId)?.alias ?? null)
          : null,
        has_password: Boolean(item.passwordCiphertext),
        enabled: item.enabled,
      }))
  }
  if (kind === 'access_nodes') {
    return listAccessNodes(db)
      .filter((item) => match(item.name, item.groupName, item.address))
      .map((item) => ({
        id: item.id,
        name: item.name,
        kind: item.kind,
        group_name: item.groupName,
        address: item.address,
        ssh_user: item.sshUser,
        ssh_port: item.sshPort,
        auth_method: item.authMethod,
        config_alias: item.configAlias,
        has_password: Boolean(item.passwordCiphertext),
        enabled: item.enabled,
      }))
  }
  if (kind === 'connection_links') {
    return listConnectionLinks(db)
      .filter((item) => match(item.name, item.targetId))
      .map((item) => ({
        id: item.id,
        name: item.name,
        target_id: item.targetId,
        node_ids: item.nodeIds ?? [],
        resource_strategy: item.resourceStrategy,
        resource_value: item.resourceValue,
        enabled: item.enabled,
      }))
  }
  if (kind === 'interaction_profiles') {
    return listInteractionProfiles(db)
      .filter((item) => match(item.name, item.description))
      .map((item) => ({
        id: item.id,
        name: item.name,
        description: item.description,
        steps: item.steps,
        timeout_seconds: item.timeoutSeconds,
        enabled: item.enabled,
      }))
  }
  if (kind === 'otp_credentials') {
    return []
  }
  if (kind === 'groups') {
    const groups = new Set<string>()
    for (const item of listServerTargets(db)) if (item.groupName) groups.add(item.groupName)
    for (const item of listAccessNodes(db)) if (item.groupName) groups.add(item.groupName)
    return [...groups].map((name) => ({ name }))
  }
  throw new Error(`不支持的配置类型：${kind}`)
}

function planNetworkFields(
  ctx: PlanContext,
  raw: Record<string, unknown>,
  existing: {
    address: string | null
    sshUser: string | null
    sshPort: number
    authMethod: string
  },
  patch: Record<string, unknown>,
  changes: FieldChange[],
): void {
  const { missing } = ctx
  const addressRaw = hasValue(raw, 'address')
    ? raw.address
    : hasValue(raw, 'host')
      ? raw.host
      : undefined
  if (addressRaw !== undefined) {
    const nextAddress = nullableText(addressRaw)
    if (!sameValue(existing.address, nextAddress)) {
      patch.address = nextAddress
      pushChange(changes, 'address', '地址', existing.address, nextAddress)
    }
  }
  const userRaw = hasValue(raw, 'ssh_user')
    ? raw.ssh_user
    : hasValue(raw, 'user')
      ? raw.user
      : undefined
  if (userRaw !== undefined) {
    const nextUser = nullableText(userRaw)
    if (!sameValue(existing.sshUser, nextUser)) {
      patch.sshUser = nextUser
      pushChange(changes, 'ssh_user', 'SSH 用户', existing.sshUser, nextUser)
    }
  }
  const portRaw = hasValue(raw, 'ssh_port')
    ? raw.ssh_port
    : hasValue(raw, 'port')
      ? raw.port
      : undefined
  if (portRaw !== undefined) {
    const port = Number(portRaw)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      missing('ssh_port', 'SSH 端口必须是 1-65535 的整数')
    } else if (port !== existing.sshPort) {
      patch.sshPort = port
      pushChange(changes, 'ssh_port', 'SSH 端口', existing.sshPort, port)
    }
  }
  if (hasValue(raw, 'auth_method')) {
    const auth = text(raw.auth_method)
    if (!['key', 'password', 'agent'].includes(auth)) {
      missing('auth_method', 'auth_method 必须是 key、password 或 agent')
    } else if (auth !== existing.authMethod) {
      patch.authMethod = auth
      pushChange(changes, 'auth_method', '认证方式', existing.authMethod, auth)
    }
  }
}

function planPasswordSecret(
  ctx: PlanContext,
  raw: Record<string, unknown>,
  existing: { authMethod: string; passwordCiphertext: string | null },
  patch: Record<string, unknown>,
  changes: FieldChange[],
  step: Step,
  kindLabel: string,
  target: string,
): void {
  const nextAuth = 'authMethod' in patch ? String(patch.authMethod) : existing.authMethod
  const wantsPassword =
    hasValue(raw, 'password') ||
    raw.request_password === true ||
    (nextAuth === 'password' && !existing.passwordCiphertext)
  if (!wantsPassword) return
  const key = ctx.addSecret(
    'password',
    target,
    `${kindLabel} ${target} 的登录密码`,
    `需要在${kindLabel}配置登录密码`,
  )
  step.password_secret_key = key
  pushChange(
    changes,
    'password',
    '登录密码',
    existing.passwordCiphertext ? '已保存' : null,
    '待填写',
    existing.passwordCiphertext ? '已保存' : '未设置',
    '待填写（在计划卡片中填写）',
  )
}

function planUpdateServer(ctx: PlanContext, raw: Record<string, unknown>, step: Step): void {
  const { db, missing, conflict, planRefs } = ctx
  const selectorProvided = hasValue(raw, 'server') || hasValue(raw, 'target') || hasValue(raw, 'id')
  const selector =
    text(raw.server) ||
    text(raw.target) ||
    text(raw.id) ||
    (!selectorProvided ? text(raw.alias) : '')
  if (!selector) {
    step.title = '修改服务器'
    missing('server', '修改服务器需要指定 server（别名或 ID）')
    return
  }
  const existing = findServer(db, selector)
  if (!existing) {
    step.title = `修改服务器 ${selector}`
    missing('server', `服务器不存在：${selector}`)
    return
  }
  step.target_id = existing.id
  step.target_label = serverLabel(existing)
  step.title = `修改服务器 ${existing.alias}`
  const changes: FieldChange[] = []
  const patch: Record<string, unknown> = {}

  const newAliasRaw = hasValue(raw, 'new_alias')
    ? raw.new_alias
    : selectorProvided && hasValue(raw, 'alias')
      ? raw.alias
      : undefined
  if (newAliasRaw !== undefined) {
    const nextAlias = text(newAliasRaw)
    if (!nextAlias) missing('alias', '服务器别名不能为空')
    else if (nextAlias !== existing.alias) {
      const clash = listServerTargets(db).find(
        (item) => item.id !== existing.id && item.alias === nextAlias,
      )
      if (clash) conflict(`服务器别名已存在：${nextAlias}`)
      else {
        patch.alias = nextAlias
        pushChange(changes, 'alias', '别名', existing.alias, nextAlias)
      }
    }
  }

  if (hasValue(raw, 'name')) {
    const nextName = text(raw.name)
    if (!nextName) missing('name', '服务器名称不能为空')
    else if (nextName !== existing.name) {
      patch.name = nextName
      pushChange(changes, 'name', '名称', existing.name, nextName)
    }
  }

  planNetworkFields(ctx, raw, existing, patch, changes)

  const jumpProvided =
    hasValue(raw, 'jump_target_id') ||
    hasValue(raw, 'jump_target') ||
    raw.clear_jump_target === true
  if (jumpProvided) {
    const jumpRaw =
      raw.clear_jump_target === true
        ? null
        : hasValue(raw, 'jump_target_id')
          ? raw.jump_target_id
          : raw.jump_target
    if (jumpRaw === null || text(jumpRaw) === '') {
      if (existing.jumpTargetId !== null) {
        patch.jumpTargetId = null
        pushChange(
          changes,
          'jump_target_id',
          '跳板机',
          existing.jumpTargetId,
          null,
          serverLabelById(db, existing.jumpTargetId),
          null,
        )
      }
    } else if (isRefValue(jumpRaw, planRefs)) {
      const refName = refNameOf(jumpRaw)
      patch.jumpTargetId = jumpRaw
      pushChange(
        changes,
        'jump_target_id',
        '跳板机',
        existing.jumpTargetId,
        refName,
        serverLabelById(db, existing.jumpTargetId),
        `待创建（${refName}）`,
      )
    } else {
      const jump = findServer(db, jumpRaw)
      if (!jump) missing('jump_target_id', `跳板机服务器不存在：${text(jumpRaw)}`)
      else if (jump.id === existing.id) conflict('跳板机不能指向服务器自身')
      else if (wouldCreateJumpCycle(db, existing.id, jump.id)) conflict('跳板机链路存在循环')
      else if (jump.id !== existing.jumpTargetId) {
        patch.jumpTargetId = jump.id
        pushChange(
          changes,
          'jump_target_id',
          '跳板机',
          existing.jumpTargetId,
          jump.id,
          serverLabelById(db, existing.jumpTargetId),
          serverLabel(jump),
        )
      }
    }
  }

  const profileProvided =
    hasValue(raw, 'interaction_profile_id') ||
    hasValue(raw, 'interaction_profile_name') ||
    raw.clear_interaction_profile === true
  if (profileProvided) {
    const profileRaw =
      raw.clear_interaction_profile === true
        ? null
        : hasValue(raw, 'interaction_profile_id')
          ? raw.interaction_profile_id
          : raw.interaction_profile_name
    if (profileRaw === null || text(profileRaw) === '') {
      if (existing.interactionProfileId !== null) {
        patch.interactionProfileId = null
        pushChange(
          changes,
          'interaction_profile_id',
          '交互流程',
          existing.interactionProfileId,
          null,
          profileLabelById(db, existing.interactionProfileId),
          null,
        )
      }
    } else if (isRefValue(profileRaw, planRefs)) {
      const refName = refNameOf(profileRaw)
      patch.interactionProfileId = profileRaw
      pushChange(
        changes,
        'interaction_profile_id',
        '交互流程',
        existing.interactionProfileId,
        refName,
        profileLabelById(db, existing.interactionProfileId),
        `待创建（${refName}）`,
      )
    } else {
      const profile = findInteractionProfile(db, profileRaw)
      if (!profile) missing('interaction_profile_id', `交互流程不存在：${text(profileRaw)}`)
      else if (profile.id !== existing.interactionProfileId) {
        patch.interactionProfileId = profile.id
        pushChange(
          changes,
          'interaction_profile_id',
          '交互流程',
          existing.interactionProfileId,
          profile.id,
          profileLabelById(db, existing.interactionProfileId),
          profile.name,
        )
      }
    }
  }

  const scalarFields: Array<{
    rawKey: string
    patchKey: string
    label: string
    current: unknown
    normalize: (value: unknown) => unknown
  }> = [
    {
      rawKey: 'config_alias',
      patchKey: 'configAlias',
      label: '本机别名',
      current: existing.configAlias,
      normalize: nullableText,
    },
    {
      rawKey: 'group_name',
      patchKey: 'groupName',
      label: '分组',
      current: existing.groupName,
      normalize: nullableText,
    },
    {
      rawKey: 'description',
      patchKey: 'description',
      label: '描述',
      current: existing.description,
      normalize: nullableText,
    },
    {
      rawKey: 'identity_file',
      patchKey: 'identityFile',
      label: '私钥文件',
      current: existing.identityFile,
      normalize: nullableText,
    },
    {
      rawKey: 'otp_credential_id',
      patchKey: 'otpCredentialId',
      label: 'OTP 凭据',
      current: existing.otpCredentialId,
      normalize: nullableText,
    },
    {
      rawKey: 'compat_mode',
      patchKey: 'compatMode',
      label: '兼容模式',
      current: existing.compatMode,
      normalize: (value) => text(value) || null,
    },
    {
      rawKey: 'compat_tssh_path',
      patchKey: 'compatTsshPath',
      label: 'tssh 路径',
      current: existing.compatTsshPath,
      normalize: nullableText,
    },
    {
      rawKey: 'compat_user',
      patchKey: 'compatUser',
      label: '兼容用户',
      current: existing.compatUser,
      normalize: nullableText,
    },
  ]
  for (const field of scalarFields) {
    if (!hasValue(raw, field.rawKey)) continue
    const next = field.normalize(raw[field.rawKey])
    if (
      field.rawKey === 'compat_mode' &&
      next !== null &&
      !['native', 'tssh', 'native_tssh'].includes(String(next))
    ) {
      missing('compat_mode', 'compat_mode 必须是 native、tssh 或 native_tssh')
      continue
    }
    if (!sameValue(field.current, next)) {
      patch[field.patchKey] = next
      pushChange(changes, field.rawKey, field.label, field.current, next)
    }
  }
  if (hasValue(raw, 'interaction_vars')) {
    const next =
      raw.interaction_vars && typeof raw.interaction_vars === 'object'
        ? (raw.interaction_vars as Record<string, unknown>)
        : {}
    if (!sameValue(existing.interactionVars ?? {}, next)) {
      patch.interactionVars = next
      pushChange(changes, 'interaction_vars', '交互变量', existing.interactionVars ?? {}, next)
    }
  }
  if (hasValue(raw, 'enabled')) {
    const next = Boolean(raw.enabled)
    if (next !== Boolean(existing.enabled)) {
      patch.enabled = next
      pushChange(changes, 'enabled', '启用', Boolean(existing.enabled), next)
    }
  }
  if (hasValue(raw, 'jump_only')) {
    const next = Boolean(raw.jump_only)
    if (next !== Boolean(existing.jumpOnly)) {
      patch.jumpOnly = next
      pushChange(changes, 'jump_only', '仅作跳板', Boolean(existing.jumpOnly), next)
    }
  }

  const nextAddress = 'address' in patch ? patch.address : existing.address
  const nextConfigAlias = 'configAlias' in patch ? patch.configAlias : existing.configAlias
  if (!nextAddress && !nextConfigAlias) missing('address', '地址或本机别名至少填一个')

  planPasswordSecret(ctx, raw, existing, patch, changes, step, '服务器', existing.alias)

  if (changes.length === 0 && !step.password_secret_key) {
    missing('changes', '没有需要修改的字段')
  }
  step.patch = patch
  step.changes = changes
  step.summary = `修改服务器 ${existing.alias}：${changes.map(changeSummary).join('；')}`
}

function planUpdateAccessNode(ctx: PlanContext, raw: Record<string, unknown>, step: Step): void {
  const { db, missing, conflict } = ctx
  const selectorProvided =
    hasValue(raw, 'access_node') || hasValue(raw, 'node') || hasValue(raw, 'id')
  const selector =
    text(raw.access_node) ||
    text(raw.node) ||
    text(raw.id) ||
    (!selectorProvided ? text(raw.name) : '')
  if (!selector) {
    step.title = '修改接入节点'
    missing('access_node', '修改接入节点需要指定 access_node（名称或 ID）')
    return
  }
  const existing = findAccessNode(db, selector)
  if (!existing) {
    step.title = `修改接入节点 ${selector}`
    missing('access_node', `接入节点不存在：${selector}`)
    return
  }
  step.target_id = existing.id
  step.target_label = existing.name
  step.title = `修改接入节点 ${existing.name}`
  const changes: FieldChange[] = []
  const patch: Record<string, unknown> = {}

  const newNameRaw = hasValue(raw, 'new_name')
    ? raw.new_name
    : selectorProvided && hasValue(raw, 'name')
      ? raw.name
      : undefined
  if (newNameRaw !== undefined) {
    const nextName = text(newNameRaw)
    if (!nextName) missing('name', '接入节点名称不能为空')
    else if (nextName !== existing.name) {
      const clash = listAccessNodes(db).find(
        (item) => item.id !== existing.id && item.name === nextName,
      )
      if (clash) conflict(`接入节点已存在：${nextName}`)
      else {
        patch.name = nextName
        pushChange(changes, 'name', '名称', existing.name, nextName)
      }
    }
  }
  if (hasValue(raw, 'kind')) {
    const kind = text(raw.kind)
    if (!['jump', 'bastion'].includes(kind)) missing('kind', 'kind 必须是 jump 或 bastion')
    else if (kind !== existing.kind) {
      patch.kind = kind
      pushChange(changes, 'kind', '类型', existing.kind, kind)
    }
  }

  planNetworkFields(ctx, raw, existing, patch, changes)

  const scalarFields: Array<{
    rawKey: string
    patchKey: string
    label: string
    current: unknown
    normalize: (value: unknown) => unknown
  }> = [
    {
      rawKey: 'config_alias',
      patchKey: 'configAlias',
      label: '本机别名',
      current: existing.configAlias,
      normalize: nullableText,
    },
    {
      rawKey: 'group_name',
      patchKey: 'groupName',
      label: '分组',
      current: existing.groupName,
      normalize: nullableText,
    },
    {
      rawKey: 'description',
      patchKey: 'description',
      label: '描述',
      current: existing.description,
      normalize: nullableText,
    },
    {
      rawKey: 'identity_file',
      patchKey: 'identityFile',
      label: '私钥文件',
      current: existing.identityFile,
      normalize: nullableText,
    },
    {
      rawKey: 'otp_credential_id',
      patchKey: 'otpCredentialId',
      label: 'OTP 凭据',
      current: existing.otpCredentialId,
      normalize: nullableText,
    },
  ]
  for (const field of scalarFields) {
    if (!hasValue(raw, field.rawKey)) continue
    const next = field.normalize(raw[field.rawKey])
    if (!sameValue(field.current, next)) {
      patch[field.patchKey] = next
      pushChange(changes, field.rawKey, field.label, field.current, next)
    }
  }
  if (hasValue(raw, 'flow')) {
    const next =
      raw.flow && typeof raw.flow === 'object' ? (raw.flow as Record<string, unknown>) : {}
    if (!sameValue(existing.flow ?? {}, next)) {
      patch.flow = next
      pushChange(changes, 'flow', '交互流程配置', existing.flow ?? {}, next)
    }
  }
  if (hasValue(raw, 'enabled')) {
    const next = Boolean(raw.enabled)
    if (next !== Boolean(existing.enabled)) {
      patch.enabled = next
      pushChange(changes, 'enabled', '启用', Boolean(existing.enabled), next)
    }
  }

  const nextAddress = 'address' in patch ? patch.address : existing.address
  const nextConfigAlias = 'configAlias' in patch ? patch.configAlias : existing.configAlias
  if (!nextAddress && !nextConfigAlias) missing('address', '地址或本机别名至少填一个')

  planPasswordSecret(ctx, raw, existing, patch, changes, step, '接入节点', existing.name)

  if (changes.length === 0 && !step.password_secret_key) {
    missing('changes', '没有需要修改的字段')
  }
  step.patch = patch
  step.changes = changes
  step.summary = `修改接入节点 ${existing.name}：${changes.map(changeSummary).join('；')}`
}

function planUpdateInteractionProfile(
  ctx: PlanContext,
  raw: Record<string, unknown>,
  step: Step,
): void {
  const { db, missing, conflict } = ctx
  const selectorProvided =
    hasValue(raw, 'interaction_profile') || hasValue(raw, 'profile') || hasValue(raw, 'id')
  const selector =
    text(raw.interaction_profile) ||
    text(raw.profile) ||
    text(raw.id) ||
    (!selectorProvided ? text(raw.name) : '')
  if (!selector) {
    step.title = '修改交互流程'
    missing('interaction_profile', '修改交互流程需要指定 interaction_profile（名称或 ID）')
    return
  }
  const existing = findInteractionProfile(db, selector)
  if (!existing) {
    step.title = `修改交互流程 ${selector}`
    missing('interaction_profile', `交互流程不存在：${selector}`)
    return
  }
  step.target_id = existing.id
  step.target_label = existing.name
  step.title = `修改交互流程 ${existing.name}`
  const changes: FieldChange[] = []
  const patch: Record<string, unknown> = {}

  const newNameRaw = hasValue(raw, 'new_name')
    ? raw.new_name
    : selectorProvided && hasValue(raw, 'name')
      ? raw.name
      : undefined
  if (newNameRaw !== undefined) {
    const nextName = text(newNameRaw)
    if (!nextName) missing('name', '交互流程名称不能为空')
    else if (nextName !== existing.name) {
      const clash = listInteractionProfiles(db).find(
        (item) => item.id !== existing.id && item.name === nextName,
      )
      if (clash) conflict(`交互流程已存在：${nextName}`)
      else {
        patch.name = nextName
        pushChange(changes, 'name', '名称', existing.name, nextName)
      }
    }
  }
  if (hasValue(raw, 'description')) {
    const next = nullableText(raw.description)
    if (!sameValue(existing.description, next)) {
      patch.description = next
      pushChange(changes, 'description', '描述', existing.description, next)
    }
  }
  if (hasValue(raw, 'steps')) {
    const next = text(raw.steps)
    if (!next) missing('steps', '交互步骤不能为空')
    else if (next !== existing.steps) {
      patch.steps = next
      pushChange(changes, 'steps', '交互步骤', existing.steps, next)
    }
  }
  if (hasValue(raw, 'timeout_seconds')) {
    const timeout = Number(raw.timeout_seconds)
    if (!Number.isInteger(timeout) || timeout <= 0) {
      missing('timeout_seconds', 'timeout_seconds 必须是正整数')
    } else if (timeout !== existing.timeoutSeconds) {
      patch.timeoutSeconds = timeout
      pushChange(changes, 'timeout_seconds', '超时秒数', existing.timeoutSeconds, timeout)
    }
  }
  if (hasValue(raw, 'enabled')) {
    const next = Boolean(raw.enabled)
    if (next !== Boolean(existing.enabled)) {
      patch.enabled = next
      pushChange(changes, 'enabled', '启用', Boolean(existing.enabled), next)
    }
  }
  if (!('steps' in patch) && !text(existing.steps)) missing('steps', '交互步骤不能为空')
  if (changes.length === 0) missing('changes', '没有需要修改的字段')
  step.patch = patch
  step.changes = changes
  step.summary = `修改交互流程 ${existing.name}：${changes.map(changeSummary).join('；')}`
}

function planUpdateConnectionLink(
  ctx: PlanContext,
  raw: Record<string, unknown>,
  step: Step,
): void {
  const { db, missing, conflict, planRefs } = ctx
  const selectorProvided =
    hasValue(raw, 'connection_link') || hasValue(raw, 'link') || hasValue(raw, 'id')
  const selector =
    text(raw.connection_link) ||
    text(raw.link) ||
    text(raw.id) ||
    (!selectorProvided ? text(raw.name) : '')
  if (!selector) {
    step.title = '修改连接链路'
    missing('connection_link', '修改连接链路需要指定 connection_link（名称或 ID）')
    return
  }
  const existing = findConnectionLink(db, selector)
  if (!existing) {
    step.title = `修改连接链路 ${selector}`
    missing('connection_link', `连接链路不存在：${selector}`)
    return
  }
  step.target_id = existing.id
  step.target_label = existing.name
  step.title = `修改连接链路 ${existing.name}`
  const changes: FieldChange[] = []
  const patch: Record<string, unknown> = {}

  const newNameRaw = hasValue(raw, 'new_name')
    ? raw.new_name
    : selectorProvided && hasValue(raw, 'name')
      ? raw.name
      : undefined
  if (newNameRaw !== undefined) {
    const nextName = text(newNameRaw)
    if (!nextName) missing('name', '链路名称不能为空')
    else if (nextName !== existing.name) {
      const clash = listConnectionLinks(db).find(
        (item) => item.id !== existing.id && item.name === nextName,
      )
      if (clash) conflict(`连接链路已存在：${nextName}`)
      else {
        patch.name = nextName
        pushChange(changes, 'name', '名称', existing.name, nextName)
      }
    }
  }
  if (hasValue(raw, 'description')) {
    const next = nullableText(raw.description)
    if (!sameValue(existing.description, next)) {
      patch.description = next
      pushChange(changes, 'description', '描述', existing.description, next)
    }
  }
  if (hasValue(raw, 'group_name')) {
    const next = nullableText(raw.group_name)
    if (!sameValue(existing.groupName, next)) {
      patch.groupName = next
      pushChange(changes, 'group_name', '分组', existing.groupName, next)
    }
  }

  const targetRaw = hasValue(raw, 'target')
    ? raw.target
    : hasValue(raw, 'server')
      ? raw.server
      : undefined
  if (targetRaw !== undefined) {
    if (isRefValue(targetRaw, planRefs)) {
      const refName = refNameOf(targetRaw)
      patch.targetId = targetRaw
      pushChange(
        changes,
        'target',
        '目标服务器',
        existing.targetId,
        refName,
        serverLabelById(db, existing.targetId),
        `待创建（${refName}）`,
      )
    } else {
      const target = findServer(db, targetRaw)
      if (!target) missing('target', `链路目标服务器不存在：${text(targetRaw)}`)
      else if (target.id !== existing.targetId) {
        patch.targetId = target.id
        pushChange(
          changes,
          'target',
          '目标服务器',
          existing.targetId,
          target.id,
          serverLabelById(db, existing.targetId),
          serverLabel(target),
        )
      }
    }
  }

  if (hasValue(raw, 'nodes')) {
    if (!Array.isArray(raw.nodes)) missing('nodes', 'nodes 必须是接入节点名称或 ID 的数组')
    const rawNodes = Array.isArray(raw.nodes) ? raw.nodes : []
    const resolved: unknown[] = []
    const labels: string[] = []
    for (const nodeRaw of rawNodes) {
      if (isRefValue(nodeRaw, planRefs)) {
        resolved.push(nodeRaw)
        labels.push(`待创建（${refNameOf(nodeRaw)}）`)
      } else {
        const node = findAccessNode(db, nodeRaw)
        if (!node) missing('nodes', `接入节点不存在：${text(nodeRaw)}`)
        else {
          resolved.push(node.id)
          labels.push(node.name)
        }
      }
    }
    const currentIds = Array.isArray(existing.nodeIds) ? existing.nodeIds : []
    if (!sameValue(currentIds, resolved)) {
      patch.nodeIds = resolved
      const currentLabels = currentIds
        .map((id) => findAccessNode(db, id)?.name ?? String(id))
        .join('、')
      pushChange(
        changes,
        'nodes',
        '接入节点',
        currentIds,
        resolved,
        currentLabels || '无',
        labels.join('、') || '无',
      )
    }
  }

  if (hasValue(raw, 'resource_strategy')) {
    const strategy = text(raw.resource_strategy)
    if (!['address', 'index', 'match'].includes(strategy)) {
      missing('resource_strategy', 'resource_strategy 必须是 address、index 或 match')
    } else if (strategy !== existing.resourceStrategy) {
      patch.resourceStrategy = strategy
      pushChange(changes, 'resource_strategy', '资源策略', existing.resourceStrategy, strategy)
    }
  }
  if (hasValue(raw, 'resource_value')) {
    const next = nullableText(raw.resource_value)
    if (!sameValue(existing.resourceValue, next)) {
      patch.resourceValue = next
      pushChange(changes, 'resource_value', '资源值', existing.resourceValue, next)
    }
  }
  if (hasValue(raw, 'resource_pattern')) {
    const next = text(raw.resource_pattern)
    if (!sameValue(existing.resourcePattern, next)) {
      patch.resourcePattern = next
      pushChange(changes, 'resource_pattern', '资源匹配', existing.resourcePattern, next)
    }
  }
  if (hasValue(raw, 'expected_address')) {
    const next = nullableText(raw.expected_address)
    if (!sameValue(existing.expectedAddress, next)) {
      patch.expectedAddress = next
      pushChange(changes, 'expected_address', '预期地址', existing.expectedAddress, next)
    }
  }
  if (hasValue(raw, 'account_prompt')) {
    const next = text(raw.account_prompt)
    if (!sameValue(existing.accountPrompt, next)) {
      patch.accountPrompt = next
      pushChange(changes, 'account_prompt', '账号提示', existing.accountPrompt, next)
    }
  }
  if (hasValue(raw, 'password_prompt')) {
    const next = text(raw.password_prompt)
    if (!sameValue(existing.passwordPrompt, next)) {
      patch.passwordPrompt = next
      pushChange(changes, 'password_prompt', '密码提示', existing.passwordPrompt, next)
    }
  }
  if (hasValue(raw, 'is_default')) {
    const next = Boolean(raw.is_default)
    if (next !== Boolean(existing.isDefault)) {
      patch.isDefault = next
      pushChange(changes, 'is_default', '默认链路', Boolean(existing.isDefault), next)
    }
  }
  if (hasValue(raw, 'enabled')) {
    const next = Boolean(raw.enabled)
    if (next !== Boolean(existing.enabled)) {
      patch.enabled = next
      pushChange(changes, 'enabled', '启用', Boolean(existing.enabled), next)
    }
  }
  if (changes.length === 0) missing('changes', '没有需要修改的字段')
  step.patch = patch
  step.changes = changes
  step.summary = `修改连接链路 ${existing.name}：${changes.map(changeSummary).join('；')}`
}

function buildPlan(
  db: OpsDatabase,
  input: { title: string; operations: Step[]; workspaceId?: string | null },
): PlanPayload {
  const payload: PlanPayload = {
    title: input.title,
    summary: '',
    workspace_id: input.workspaceId ?? null,
    steps: [],
    missing: [],
    conflicts: [],
    secret_requests: [],
    warnings: [],
  }
  const aliases = new Set(listServerTargets(db).map((item) => item.alias))
  const names = new Set(listWorkspaces(db).map((item) => item.name))
  const nodeNames = new Set(listAccessNodes(db).map((item) => item.name))
  const profileNames = new Set(listInteractionProfiles(db).map((item) => item.name))
  const linkNames = new Set(listConnectionLinks(db).map((item) => item.name))
  const planRefs = new Set(input.operations.map((operation) => text(operation.ref)).filter(Boolean))

  input.operations.forEach((rawInput, index) => {
    const raw = { ...rawInput }
    const op = text(raw.op)
    if (!ALLOWED_OPS.has(op)) {
      throw new Error(`不支持的配置操作：${op || '(空)'}`)
    }
    const step: Step = { ...raw, op, status: 'pending' }
    if (hasValue(raw, 'password')) {
      if (text(raw.password)) {
        payload.warnings.push(`第 ${index + 1} 步包含明文密码，已忽略；请通过计划卡片的密钥项填写`)
      }
      delete step.password
    }
    payload.steps.push(step)
    const missing = (field: string, message: string) =>
      payload.missing.push({ index, field, message })
    const conflict = (message: string) => payload.conflicts.push({ index, message })
    const addSecret = (field: string, target: string, label: string, reason: string): string => {
      const existing = payload.secret_requests.find(
        (item) => item.index === index && item.field === field,
      )
      if (existing) return existing.key
      const key = `${field}:${index}`
      payload.secret_requests.push({
        index,
        field,
        key,
        kind: field,
        label,
        target,
        reason,
      })
      return key
    }
    const ctx: PlanContext = { db, payload, index, planRefs, missing, conflict, addSecret }

    if (op === 'create_workspace') {
      const name = text(raw.name)
      step.title = `创建工作区 ${name || '(未命名)'}`
      step.summary = step.title
      if (!name) missing('name', '工作区名称不能为空')
      else if (names.has(name) && !raw.reuse_existing) {
        conflict(`工作区已存在：${name}`)
      }
    }
    if (op === 'create_access_node') {
      const name = text(raw.name)
      step.title = `创建接入节点 ${name || '(未命名)'}`
      step.summary = step.title
      if (!name) missing('name', '接入节点名称不能为空')
      else if (nodeNames.has(name) && !raw.reuse_existing) {
        conflict(`接入节点已存在：${name}`)
      }
      if (!['jump', 'bastion'].includes(text(raw.kind))) {
        missing('kind', 'kind 必须是 jump 或 bastion')
      }
      if (!text(raw.address) && !text(raw.host) && !text(raw.config_alias)) {
        missing('address', '地址或本机别名至少填一个')
      }
      if (
        hasValue(raw, 'auth_method') &&
        !['key', 'password', 'agent'].includes(text(raw.auth_method))
      ) {
        missing('auth_method', 'auth_method 必须是 key、password 或 agent')
      }
      if (
        text(raw.auth_method) === 'password' ||
        hasValue(raw, 'password') ||
        raw.request_password === true
      ) {
        const key = addSecret(
          'password',
          name,
          `接入节点 ${name || '(未命名)'} 的登录密码`,
          '需要在该接入节点配置密码',
        )
        step.password_secret_key = key
      }
    }
    if (op === 'create_server') {
      const alias = text(raw.alias)
      step.title = `创建服务器 ${alias || '(未命名)'}`
      step.summary = step.title
      if (!alias) missing('alias', '服务器别名不能为空')
      else if (aliases.has(alias) && !raw.reuse_existing) {
        conflict(`服务器别名已存在：${alias}`)
      }
      if (!text(raw.address) && !text(raw.host) && !text(raw.config_alias)) {
        missing('address', '地址或本机别名至少填一个')
      }
      if (
        hasValue(raw, 'auth_method') &&
        !['key', 'password', 'agent'].includes(text(raw.auth_method))
      ) {
        missing('auth_method', 'auth_method 必须是 key、password 或 agent')
      }
      if (hasValue(raw, 'compat_mode')) {
        const compat = text(raw.compat_mode)
        if (!['native', 'tssh', 'native_tssh'].includes(compat)) {
          missing('compat_mode', 'compat_mode 必须是 native、tssh 或 native_tssh')
        }
      }
      const jumpRaw = hasValue(raw, 'jump_target_id')
        ? raw.jump_target_id
        : hasValue(raw, 'jump_target')
          ? raw.jump_target
          : undefined
      if (jumpRaw !== undefined) {
        if (jumpRaw === null || text(jumpRaw) === '') step.jump_target_id = null
        else if (isRefValue(jumpRaw, planRefs)) step.jump_target_id = jumpRaw
        else {
          const jump = findServer(db, jumpRaw)
          if (!jump) missing('jump_target_id', `跳板机服务器不存在：${text(jumpRaw)}`)
          else step.jump_target_id = jump.id
        }
      }
      const profileRaw = hasValue(raw, 'interaction_profile_id')
        ? raw.interaction_profile_id
        : hasValue(raw, 'interaction_profile_name')
          ? raw.interaction_profile_name
          : undefined
      if (profileRaw !== undefined) {
        if (profileRaw === null || text(profileRaw) === '') step.interaction_profile_id = null
        else if (isRefValue(profileRaw, planRefs)) step.interaction_profile_id = profileRaw
        else {
          const profile = findInteractionProfile(db, profileRaw)
          if (!profile) missing('interaction_profile_id', `交互流程不存在：${text(profileRaw)}`)
          else step.interaction_profile_id = profile.id
        }
      }
      if (
        text(raw.auth_method) === 'password' ||
        hasValue(raw, 'password') ||
        raw.request_password === true
      ) {
        const key = addSecret(
          'password',
          alias,
          `服务器 ${alias || '(未命名)'} 的登录密码`,
          '需要在该服务器配置密码',
        )
        step.password_secret_key = key
      }
    }
    if (op === 'create_interaction_profile') {
      const name = text(raw.name)
      step.title = `创建交互流程 ${name || '(未命名)'}`
      step.summary = step.title
      if (!name) missing('name', '交互流程名称不能为空')
      else if (profileNames.has(name)) {
        conflict(`交互流程已存在：${name}`)
      }
      if (!text(raw.steps)) missing('steps', '交互步骤不能为空')
    }
    if (op === 'create_connection_link') {
      const name = text(raw.name)
      step.title = `创建连接链路 ${name || '(未命名)'}`
      step.summary = step.title
      if (!name) missing('name', '链路名称不能为空')
      else if (linkNames.has(name)) {
        conflict(`连接链路已存在：${name}`)
      }
      const targetRaw = raw.target ?? raw.server
      if (!targetRaw) missing('target', '链路目标服务器不能为空')
      else if (!isRefValue(targetRaw, planRefs)) {
        const target = findServer(db, targetRaw)
        if (!target) missing('target', `链路目标服务器不存在：${text(targetRaw)}`)
        else step.target_id = target.id
      }
      if (hasValue(raw, 'nodes')) {
        if (!Array.isArray(raw.nodes)) missing('nodes', 'nodes 必须是接入节点名称或 ID 的数组')
        const resolvedNodes: unknown[] = []
        for (const nodeRaw of Array.isArray(raw.nodes) ? raw.nodes : []) {
          if (isRefValue(nodeRaw, planRefs)) resolvedNodes.push(nodeRaw)
          else {
            const node = findAccessNode(db, nodeRaw)
            if (!node) missing('nodes', `接入节点不存在：${text(nodeRaw)}`)
            else resolvedNodes.push(node.id)
          }
        }
        step.node_ids = resolvedNodes
      }
    }
    if (op === 'update_server') planUpdateServer(ctx, raw, step)
    if (op === 'update_access_node') planUpdateAccessNode(ctx, raw, step)
    if (op === 'update_interaction_profile') planUpdateInteractionProfile(ctx, raw, step)
    if (op === 'update_connection_link') planUpdateConnectionLink(ctx, raw, step)
    if (op === 'bind_server') {
      const workspace = text(raw.workspace) || input.workspaceId || ''
      const server = text(raw.server ?? raw.target)
      step.title = `绑定服务器 ${server || '(未指定)'} 到工作区 ${workspace || '(未指定)'}`
      step.summary = step.title
      if (!text(raw.workspace) && !input.workspaceId) missing('workspace', '绑定需要工作区')
      if (!raw.server && !raw.target) missing('server', '绑定需要服务器')
    }
    if (op === 'test_server') {
      const server = text(raw.server ?? raw.alias)
      step.title = `测试服务器 ${server || '(未指定)'}`
      step.summary = step.title
      if (!raw.server && !raw.alias) missing('server', '测试需要服务器')
    }
  })
  payload.summary = payload.steps.length
    ? `共 ${payload.steps.length} 步：${payload.steps.map((step) => step.title || step.op).join('；')}`
    : ''
  return payload
}

function resolveValue(db: OpsDatabase, value: unknown, refs: Map<string, string>): string | null {
  if (value && typeof value === 'object' && '$ref' in (value as Record<string, unknown>)) {
    return refs.get(String((value as Record<string, unknown>).$ref)) ?? null
  }
  const raw = text(value)
  if (!raw) return null
  if (refs.has(raw)) return refs.get(raw) ?? null
  const server = findServer(db, raw)
  if (server) return server.id
  const workspace = listWorkspaces(db).find((item) => item.name === raw || item.id === raw)
  if (workspace) return workspace.id
  const node = findAccessNode(db, raw)
  if (node) return node.id
  const profile = findInteractionProfile(db, raw)
  if (profile) return profile.id
  const link = findConnectionLink(db, raw)
  if (link) return link.id
  return raw
}

async function applyPlan(
  db: OpsDatabase,
  planRow: { id: string; operations: unknown; plan: unknown },
): Promise<Record<string, unknown>> {
  const plan = planRow.plan as PlanPayload
  if (plan.missing.length > 0) throw new Error('计划缺少必填字段，不能执行')
  if (plan.conflicts.length > 0) throw new Error('计划存在名称冲突，不能执行')
  const secretRows = db
    .select()
    .from(configPlanSecrets)
    .where(eq(configPlanSecrets.planId, planRow.id))
    .all() as Array<{ secretKey: string; ciphertext: string }>
  const secrets = new Map(secretRows.map((row) => [row.secretKey, row.ciphertext]))
  const missingSecrets = (plan.secret_requests ?? []).filter((request) => !secrets.has(request.key))
  if (missingSecrets.length > 0) {
    throw new Error(
      `计划需要密钥，请先在计划卡片中填写：${missingSecrets
        .map((item) => item.label || item.field)
        .join('、')}`,
    )
  }
  const operations = planRow.operations as Step[]
  const refs = new Map<string, string>()
  const results: Array<Record<string, unknown>> = []
  for (const [index, step] of operations.entries()) {
    try {
      let targetId: string | null = null
      if (step.op === 'create_workspace') {
        const existing = step.reuse_existing
          ? listWorkspaces(db).find((item) => item.name === text(step.name))
          : null
        targetId = existing?.id ?? createWorkspace(db, { name: text(step.name) }).id
      } else if (step.op === 'create_access_node') {
        const passwordCiphertext = step.password_secret_key
          ? (secrets.get(String(step.password_secret_key)) ?? null)
          : null
        targetId = createAccessNode(db, {
          name: text(step.name),
          kind: text(step.kind) || 'jump',
          address: text(step.address) || text(step.host) || null,
          configAlias: text(step.config_alias) || null,
          sshUser: text(step.ssh_user) || text(step.user) || null,
          sshPort:
            step.ssh_port !== undefined || step.port !== undefined
              ? Number(step.ssh_port ?? step.port)
              : null,
          identityFile: text(step.identity_file) || null,
          authMethod: text(step.auth_method) || 'agent',
          passwordCiphertext,
          groupName: text(step.group_name) || null,
          description: text(step.description) || null,
          otpCredentialId: text(step.otp_credential_id) || null,
          enabled: step.enabled !== undefined ? Boolean(step.enabled) : null,
        }).id
      } else if (step.op === 'create_server') {
        const jumpId = resolveServerId(db, step.jump_target_id ?? step.jump_target, refs)
        if (jumpId && !getServerTarget(db, jumpId)) {
          throw new Error('跳板机服务器不存在')
        }
        const profileId = resolveProfileId(
          db,
          step.interaction_profile_id ?? step.interaction_profile_name,
          refs,
        )
        if (profileId && !getInteractionProfile(db, profileId)) {
          throw new Error('交互流程不存在')
        }
        const passwordCiphertext = step.password_secret_key
          ? (secrets.get(String(step.password_secret_key)) ?? null)
          : null
        targetId = createServerTarget(db, {
          alias: text(step.alias),
          name: text(step.name) || text(step.alias),
          address: text(step.address) || text(step.host) || null,
          configAlias: text(step.config_alias) || null,
          sshUser: text(step.ssh_user) || text(step.user) || null,
          sshPort:
            step.ssh_port !== undefined || step.port !== undefined
              ? Number(step.ssh_port ?? step.port)
              : null,
          identityFile: text(step.identity_file) || null,
          authMethod: text(step.auth_method) || 'agent',
          passwordCiphertext,
          groupName: text(step.group_name) || null,
          description: text(step.description) || null,
          interactionProfileId: profileId,
          interactionVars:
            step.interaction_vars && typeof step.interaction_vars === 'object'
              ? (step.interaction_vars as Record<string, unknown>)
              : null,
          jumpTargetId: jumpId,
          compatMode: text(step.compat_mode) || null,
          otpCredentialId: text(step.otp_credential_id) || null,
          enabled: step.enabled !== undefined ? Boolean(step.enabled) : null,
        }).id
      } else if (step.op === 'create_interaction_profile') {
        targetId = createInteractionProfile(db, {
          name: text(step.name),
          description: text(step.description) || null,
          steps: text(step.steps),
          timeoutSeconds: step.timeout_seconds ? Number(step.timeout_seconds) : null,
          enabled: step.enabled !== undefined ? Boolean(step.enabled) : null,
        }).id
      } else if (step.op === 'create_connection_link') {
        const linkTargetId = step.target_id
          ? String(step.target_id)
          : resolveValue(db, step.target ?? step.server, refs)
        if (!linkTargetId) throw new Error('链路目标无法解析')
        const rawNodes = Array.isArray(step.node_ids)
          ? step.node_ids
          : Array.isArray(step.nodes)
            ? step.nodes
            : []
        const nodeIds = rawNodes
          .map((item) => resolveNodeId(db, item, refs))
          .filter((item): item is string => Boolean(item))
        targetId = createConnectionLink(db, {
          name: text(step.name),
          targetId: linkTargetId,
          nodeIds,
          groupName: text(step.group_name) || null,
          description: text(step.description) || null,
          resourceStrategy: text(step.resource_strategy) || null,
          resourceValue: text(step.resource_value) || null,
          expectedAddress: text(step.expected_address) || null,
          accountPrompt: text(step.account_prompt) || null,
          passwordPrompt: text(step.password_prompt) || null,
        }).id
      } else if (step.op === 'update_server') {
        const selector = step.server ?? step.target ?? step.id ?? step.alias
        const existing = step.target_id
          ? getServerTarget(db, String(step.target_id))
          : findServer(db, selector)
        if (!existing) throw new Error(`服务器不存在：${text(selector)}`)
        const patch = { ...((step.patch as Record<string, unknown>) ?? {}) }
        if (patch.jumpTargetId !== undefined) {
          const jumpId = resolveServerId(db, patch.jumpTargetId, refs)
          if (jumpId) {
            if (jumpId === existing.id) throw new Error('跳板机不能指向服务器自身')
            if (!getServerTarget(db, jumpId)) throw new Error('跳板机服务器不存在')
            if (wouldCreateJumpCycle(db, existing.id, jumpId)) {
              throw new Error('跳板机链路存在循环')
            }
          }
          patch.jumpTargetId = jumpId
        }
        if (patch.interactionProfileId !== undefined) {
          const profileId = resolveProfileId(db, patch.interactionProfileId, refs)
          if (profileId && !getInteractionProfile(db, profileId)) {
            throw new Error('交互流程不存在')
          }
          patch.interactionProfileId = profileId
        }
        if (step.password_secret_key) {
          const ciphertext = secrets.get(String(step.password_secret_key))
          if (!ciphertext) throw new Error('缺少服务器登录密码')
          patch.passwordCiphertext = ciphertext
        }
        const updated = updateServerTarget(
          db,
          existing.id,
          patch as Parameters<typeof updateServerTarget>[2],
        )
        if (!updated) throw new Error('服务器不存在')
        targetId = updated.id
      } else if (step.op === 'update_access_node') {
        const selector = step.access_node ?? step.node ?? step.id ?? step.name
        const existing = step.target_id
          ? getAccessNode(db, String(step.target_id))
          : findAccessNode(db, selector)
        if (!existing) throw new Error(`接入节点不存在：${text(selector)}`)
        const patch = { ...((step.patch as Record<string, unknown>) ?? {}) }
        if (step.password_secret_key) {
          const ciphertext = secrets.get(String(step.password_secret_key))
          if (!ciphertext) throw new Error('缺少接入节点登录密码')
          patch.passwordCiphertext = ciphertext
        }
        const updated = updateAccessNode(
          db,
          existing.id,
          patch as Parameters<typeof updateAccessNode>[2],
        )
        if (!updated) throw new Error('接入节点不存在')
        targetId = updated.id
      } else if (step.op === 'update_interaction_profile') {
        const selector = step.interaction_profile ?? step.profile ?? step.id ?? step.name
        const existing = step.target_id
          ? getInteractionProfile(db, String(step.target_id))
          : findInteractionProfile(db, selector)
        if (!existing) throw new Error(`交互流程不存在：${text(selector)}`)
        const patch = { ...((step.patch as Record<string, unknown>) ?? {}) }
        const updated = updateInteractionProfile(
          db,
          existing.id,
          patch as Parameters<typeof updateInteractionProfile>[2],
        )
        if (!updated) throw new Error('交互流程不存在')
        targetId = updated.id
      } else if (step.op === 'update_connection_link') {
        const selector = step.connection_link ?? step.link ?? step.id ?? step.name
        const existing = step.target_id
          ? getConnectionLink(db, String(step.target_id))
          : findConnectionLink(db, selector)
        if (!existing) throw new Error(`连接链路不存在：${text(selector)}`)
        const patch = { ...((step.patch as Record<string, unknown>) ?? {}) }
        if (patch.targetId !== undefined) {
          const linkTargetId = resolveServerId(db, patch.targetId, refs)
          if (!linkTargetId || !getServerTarget(db, linkTargetId)) {
            throw new Error('链路目标服务器不存在')
          }
          patch.targetId = linkTargetId
        }
        if (patch.nodeIds !== undefined) {
          const nodeIds = (Array.isArray(patch.nodeIds) ? patch.nodeIds : [])
            .map((item) => resolveNodeId(db, item, refs))
            .filter((item): item is string => Boolean(item))
          for (const nodeId of nodeIds) {
            if (!getAccessNode(db, nodeId)) throw new Error(`接入节点不存在：${nodeId}`)
          }
          patch.nodeIds = nodeIds
        }
        const updated = updateConnectionLink(
          db,
          existing.id,
          patch as Parameters<typeof updateConnectionLink>[2],
        )
        if (!updated) throw new Error('连接链路不存在')
        targetId = updated.id
      } else if (step.op === 'bind_server') {
        const workspaceId = resolveValue(db, step.workspace ?? plan.workspace_id, refs)
        const serverId = resolveValue(db, step.server ?? step.target, refs)
        if (!workspaceId || !serverId) throw new Error('工作区或服务器无法解析')
        const serverRow = getServerTarget(db, serverId)
        if (!getWorkspace(db, workspaceId) || !serverRow) {
          throw new Error('工作区或服务器不存在')
        }
        createOpsProjectsService(db).resources.create(workspaceId, {
          resourceId: serverRow.alias,
          environment: text(step.environment) || null,
          role: text(step.role) || null,
        })
      } else if (step.op === 'test_server') {
        const serverId = resolveValue(db, step.server ?? step.alias, refs)
        const row = serverId ? getServerTarget(db, serverId) : null
        const host = row?.address || row?.configAlias || row?.alias
        if (!row || !host) {
          results.push({ index, op: step.op, status: 'failed', error: '服务器不存在或缺少地址' })
          continue
        }
        const probe = await execSshCommand({
          target: {
            host,
            user: row.sshUser,
            port: row.sshPort,
            identityFile: row.identityFile,
          },
          command: 'echo __ops_agent_ok__',
          timeoutMs: 10_000,
        }).catch((error) => ({ stdout: '', stderr: String(error), code: -1 }))
        const ok = probe.code === 0 && probe.stdout.includes('__ops_agent_ok__')
        results.push({
          index,
          op: step.op,
          status: ok ? 'succeeded' : 'failed',
          detail: ok ? '连接正常' : (probe.stderr || `SSH 退出码 ${probe.code}`).slice(0, 300),
        })
        continue
      }
      if (step.ref && targetId) refs.set(String(step.ref), targetId)
      if (step.alias && targetId) refs.set(text(step.alias), targetId)
      results.push({
        index,
        op: step.op,
        status: 'succeeded',
        id: targetId,
        ...(step.changes ? { changes: step.changes } : {}),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      results.push({ index, op: step.op, status: 'failed', error: message })
      throw Object.assign(new Error(message), { results })
    }
  }
  if (results.some((item) => item.status === 'failed')) {
    throw Object.assign(new Error('配置步骤执行失败'), { results })
  }
  return { results }
}

export interface ConfigTools {
  definitions: AgentTool[]
  execute: Record<string, (arguments_: Record<string, unknown>) => Promise<string>>
}

export function buildConfigTools(db: OpsDatabase): ConfigTools {
  const tool = (
    name: string,
    description: string,
    parameters: Record<string, unknown>,
    readOnly: boolean,
    requiresApproval: boolean,
  ): AgentTool => ({
    name,
    description,
    parameters,
    read_only: readOnly,
    destructive: false,
    requires_approval: requiresApproval,
    executor: 'server',
  })

  const listTool = tool(
    'config_list',
    '查询当前 Agent 的配置对象：工作区、服务器、接入节点（跳板/堡垒机）、连接链路、交互流程、OTP 凭据和分组。只读，不返回密码或 OTP 种子。新建或修改配置前先用它检查是否已存在、复用已有对象。',
    {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: [
            'workspaces',
            'servers',
            'access_nodes',
            'connection_links',
            'interaction_profiles',
            'otp_credentials',
            'groups',
          ],
        },
        query: { type: 'string' },
      },
      required: ['kind'],
    },
    true,
    false,
  )
  const planTool = tool(
    'config_plan',
    '生成配置变更计划（草稿，不写配置）：新增或修改服务器、接入节点（跳板/堡垒机）、交互流程、连接链路、工作区等配置。支持 create_* 与 update_* 操作，计划会展示每项变更的前后对比（changes/summary）。先调用 config_list 查询已有对象；缺失字段在 missing、冲突在 conflicts、需要密码时在 secret_requests 中返回，绝不要在聊天里索取或填写明文密码。把计划展示给用户确认后再调用 config_apply。',
    {
      type: 'object',
      properties: {
        title: { type: 'string' },
        operations: {
          type: 'array',
          minItems: 1,
          maxItems: 30,
          items: {
            type: 'object',
            additionalProperties: true,
            properties: {
              op: {
                type: 'string',
                enum: [...ALLOWED_OPS],
                description:
                  'create_* 新建；update_server/update_access_node/update_interaction_profile/update_connection_link 修改已有对象；bind_server 绑定；test_server 测试连接。',
              },
              reuse_existing: { type: 'boolean' },
              name: {
                type: 'string',
                description: '名称；update_* 时配合选择器字段修改名称（也可用 new_name）。',
              },
              new_name: { type: 'string', description: 'update_* 时的新名称。' },
              alias: {
                type: 'string',
                description:
                  'create_server 的服务器别名；update_server 若同时提供 server 则作为新别名，否则作为要修改的服务器选择器。',
              },
              new_alias: { type: 'string', description: 'update_server 时的新别名。' },
              kind: { type: 'string', enum: ['jump', 'bastion'] },
              address: { type: 'string', description: '主机地址；update_server 也可用 host。' },
              host: { type: 'string', description: 'address 的别名。' },
              ssh_user: { type: 'string', description: 'SSH 用户；update_server 也可用 user。' },
              user: { type: 'string', description: 'ssh_user 的别名。' },
              ssh_port: { type: 'integer', description: 'SSH 端口；update_server 也可用 port。' },
              port: { type: 'integer', description: 'ssh_port 的别名。' },
              auth_method: { type: 'string', enum: ['key', 'password', 'agent'] },
              identity_file: { type: 'string' },
              config_alias: { type: 'string' },
              group_name: { type: 'string' },
              description: { type: 'string' },
              compat_mode: { type: 'string', enum: ['native', 'tssh', 'native_tssh'] },
              compat_tssh_path: { type: 'string' },
              compat_user: { type: 'string' },
              interaction_profile_id: {
                type: 'string',
                description: '交互流程 ID 或名称；update_server 传空字符串可清除。',
              },
              interaction_profile_name: { type: 'string', description: '交互流程名称。' },
              interaction_vars: { type: 'object' },
              otp_credential_id: { type: 'string' },
              jump_target_id: {
                type: 'string',
                description: '跳板机服务器 ID/别名/名称；update_server 传空字符串可清除跳板。',
              },
              jump_target: { type: 'string', description: 'jump_target_id 的别名。' },
              clear_jump_target: { type: 'boolean' },
              clear_interaction_profile: { type: 'boolean' },
              request_password: {
                type: 'boolean',
                description:
                  '需要重新填写登录密码时设为 true；密码通过 secret_requests 在计划卡片填写。',
              },
              target: {
                type: 'string',
                description: '链路目标服务器；update_server 也可作为服务器选择器。',
              },
              nodes: { type: 'array', items: { type: 'string' } },
              resource_strategy: { type: 'string', enum: ['address', 'index', 'match'] },
              resource_value: { type: 'string' },
              resource_pattern: { type: 'string' },
              expected_address: { type: 'string' },
              account_prompt: { type: 'string' },
              password_prompt: { type: 'string' },
              is_default: { type: 'boolean' },
              steps: { type: 'string' },
              timeout_seconds: { type: 'integer' },
              workspace: { type: 'string' },
              server: {
                type: 'string',
                description: 'update_server 要修改的服务器（别名、ID 或名称）。',
              },
              access_node: {
                type: 'string',
                description: 'update_access_node 要修改的接入节点（名称或 ID）。',
              },
              node: { type: 'string', description: 'access_node 的别名。' },
              interaction_profile: {
                type: 'string',
                description: 'update_interaction_profile 要修改的交互流程（名称或 ID）。',
              },
              profile: { type: 'string', description: 'interaction_profile 的别名。' },
              connection_link: {
                type: 'string',
                description: 'update_connection_link 要修改的连接链路（名称或 ID）。',
              },
              link: { type: 'string', description: 'connection_link 的别名。' },
              flow: { type: 'object' },
              enabled: { type: 'boolean' },
              jump_only: { type: 'boolean' },
              environment: { type: 'string' },
              role: { type: 'string' },
            },
            required: ['op'],
          },
        },
        test: { type: 'boolean' },
        scan: { type: 'boolean' },
        workspace_id: { type: 'string' },
      },
      required: ['title', 'operations'],
    },
    true,
    false,
  )
  const applyTool = tool(
    'config_apply',
    '执行一个已生成且用户已确认的配置计划（新增或修改服务器、跳板机、认证方式、交互流程等）。必须提供 config_plan 返回的 plan_id；该工具始终需要人工审批；计划缺少必填字段、存在冲突或密钥未填写时不会执行。',
    {
      type: 'object',
      properties: { plan_id: { type: 'string' }, summary: { type: 'string' } },
      required: ['plan_id'],
    },
    false,
    true,
  )

  const definitions: AgentTool[] = [listTool, planTool, applyTool]
  return {
    definitions,
    execute: {
      config_list: async (arguments_) => {
        try {
          const kind = text(arguments_.kind)
          const items = listResources(db, kind, text(arguments_.query))
          return json({ ok: true, count: items.length, items })
        } catch (error) {
          return json({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      },
      config_plan: async (arguments_) => {
        try {
          const operations = Array.isArray(arguments_.operations)
            ? (arguments_.operations as Step[])
            : []
          if (operations.length === 0) throw new Error('operations 不能为空')
          const plan = buildPlan(db, {
            title: text(arguments_.title) || '配置计划',
            operations,
            workspaceId: text(arguments_.workspace_id) || null,
          })
          const id = randomUUID()
          const status =
            plan.missing.length > 0 || plan.conflicts.length > 0
              ? 'invalid'
              : plan.secret_requests.length > 0
                ? 'needs_secrets'
                : 'ready'
          db.insert(configPlans)
            .values({
              id,
              title: plan.title,
              workspaceId: plan.workspace_id,
              operations: plan.steps,
              plan,
              planHash: hashSteps(plan.steps),
              status,
              createdBy: 'agent',
              updatedAt: sqliteNow(),
            })
            .run()
          return json({ ok: true, plan: { plan_id: id, status, ...plan } })
        } catch (error) {
          return json({ ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      },
      config_apply: async (arguments_) => {
        const planId = text(arguments_.plan_id)
        if (!planId) return json({ ok: false, error: '缺少 plan_id' })
        const row = db.select().from(configPlans).where(eq(configPlans.id, planId)).get() as
          { id: string; operations: unknown; plan: unknown; status: string } | undefined
        if (!row) return json({ ok: false, error: '配置计划不存在' })
        if (row.status === 'applied') return json({ ok: false, error: '配置计划已执行' })
        try {
          const result = await applyPlan(db, row)
          db.update(configPlans)
            .set({ status: 'applied', result, appliedAt: sqliteNow(), updatedAt: sqliteNow() })
            .where(eq(configPlans.id, planId))
            .run()
          return json({ ok: true, ...result })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const partial = (error as { results?: unknown }).results
          db.update(configPlans)
            .set({ status: 'failed', error: message, updatedAt: sqliteNow() })
            .where(eq(configPlans.id, planId))
            .run()
          return json({ ok: false, error: message, ...(partial ? { results: partial } : {}) })
        }
      },
    },
  }
}
