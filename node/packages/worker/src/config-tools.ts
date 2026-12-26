import { createHash, randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'

import {
  configPlans,
  createAccessNode,
  createConnectionLink,
  createInteractionProfile,
  createServerTarget,
  createWorkspace,
  getAccessNode,
  getServerTarget,
  getWorkspace,
  listAccessNodes,
  listConnectionLinks,
  listInteractionProfiles,
  listServerTargets,
  listWorkspaces,
  sqliteNow,
  type OpsDatabase,
} from '@ops-agent/core-db'
import { execSshCommand } from '@ops-agent/core-connect'
import { createOpsProjectsService } from '@ops-agent/core-app'
import type { AgentTool } from '@ops-agent/core-agent'

/**
 * 配置助手工具：查询 → 生成可审批计划 → 执行计划。
 * 与 Python config_tools/config_plan_service 对齐：计划先落 config_plans，
 * 应用时按步骤执行，缺少密钥或存在冲突时拒绝执行。
 */

const ALLOWED_OPS = new Set([
  'create_workspace',
  'create_access_node',
  'create_server',
  'create_interaction_profile',
  'create_connection_link',
  'bind_server',
  'test_server',
])

interface Step {
  op: string
  ref?: string
  reuse_existing?: boolean
  status?: string
  error?: string
  [key: string]: unknown
}

interface PlanPayload {
  title: string
  workspace_id: string | null
  steps: Step[]
  missing: Array<{ index: number; field: string; message: string }>
  conflicts: Array<{ index: number; message: string }>
  secret_requests: Array<{ index: number; field: string; reason: string }>
  warnings: string[]
}

function json(value: unknown): string {
  return JSON.stringify(value)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function hashSteps(steps: Step[]): string {
  const stable = steps.map(({ status: _status, error: _error, ...rest }) => rest)
  return createHash('sha256').update(JSON.stringify(stable)).digest('hex')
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
    return listServerTargets(db)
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
        jump_target_id: item.jumpTargetId,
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

function buildPlan(
  db: OpsDatabase,
  input: { title: string; operations: Step[]; workspaceId?: string | null },
): PlanPayload {
  const payload: PlanPayload = {
    title: input.title,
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

  input.operations.forEach((raw, index) => {
    const op = text(raw.op)
    if (!ALLOWED_OPS.has(op)) {
      throw new Error(`不支持的配置操作：${op || '(空)'}`)
    }
    const step: Step = { ...raw, op, status: 'pending' }
    payload.steps.push(step)
    const missing = (field: string, message: string) =>
      payload.missing.push({ index, field, message })
    if (op === 'create_workspace') {
      if (!text(raw.name)) missing('name', '工作区名称不能为空')
      else if (names.has(text(raw.name)) && !raw.reuse_existing) {
        payload.conflicts.push({ index, message: `工作区已存在：${text(raw.name)}` })
      }
    }
    if (op === 'create_access_node') {
      if (!text(raw.name)) missing('name', '接入节点名称不能为空')
      else if (nodeNames.has(text(raw.name)) && !raw.reuse_existing) {
        payload.conflicts.push({ index, message: `接入节点已存在：${text(raw.name)}` })
      }
      if (!['jump', 'bastion'].includes(text(raw.kind)))
        missing('kind', 'kind 必须是 jump 或 bastion')
      if (!text(raw.address) && !text(raw.config_alias))
        missing('address', '地址或本机别名至少填一个')
      if (text(raw.auth_method) === 'password') {
        payload.secret_requests.push({
          index,
          field: 'password',
          reason: '需要在该接入节点配置密码',
        })
      }
    }
    if (op === 'create_server') {
      if (!text(raw.alias)) missing('alias', '服务器别名不能为空')
      else if (aliases.has(text(raw.alias)) && !raw.reuse_existing) {
        payload.conflicts.push({ index, message: `服务器别名已存在：${text(raw.alias)}` })
      }
      if (!text(raw.address) && !text(raw.config_alias))
        missing('address', '地址或本机别名至少填一个')
      if (text(raw.auth_method) === 'password') {
        payload.secret_requests.push({ index, field: 'password', reason: '需要在该服务器配置密码' })
      }
    }
    if (op === 'create_interaction_profile') {
      if (!text(raw.name)) missing('name', '交互流程名称不能为空')
      else if (profileNames.has(text(raw.name))) {
        payload.conflicts.push({ index, message: `交互流程已存在：${text(raw.name)}` })
      }
      if (!text(raw.steps)) missing('steps', '交互步骤不能为空')
    }
    if (op === 'create_connection_link') {
      if (!text(raw.name)) missing('name', '链路名称不能为空')
      else if (linkNames.has(text(raw.name))) {
        payload.conflicts.push({ index, message: `连接链路已存在：${text(raw.name)}` })
      }
      if (!raw.target && !raw.server) missing('target', '链路目标服务器不能为空')
    }
    if (op === 'bind_server') {
      if (!text(raw.workspace) && !input.workspaceId) missing('workspace', '绑定需要工作区')
      if (!raw.server && !raw.target) missing('server', '绑定需要服务器')
    }
    if (op === 'test_server' && !raw.server && !raw.alias) missing('server', '测试需要服务器')
  })
  return payload
}

function resolveValue(db: OpsDatabase, value: unknown, refs: Map<string, string>): string | null {
  if (value && typeof value === 'object' && '$ref' in (value as Record<string, unknown>)) {
    return refs.get(String((value as Record<string, unknown>).$ref)) ?? null
  }
  const raw = text(value)
  if (!raw) return null
  if (refs.has(raw)) return refs.get(raw) ?? null
  const server = listServerTargets(db).find((item) => item.alias === raw || item.id === raw)
  if (server) return server.id
  const workspace = listWorkspaces(db).find((item) => item.name === raw || item.id === raw)
  if (workspace) return workspace.id
  const node = listAccessNodes(db).find((item) => item.name === raw || item.id === raw)
  if (node) return node.id
  return raw
}

async function applyPlan(
  db: OpsDatabase,
  planRow: { id: string; operations: unknown; plan: unknown },
): Promise<Record<string, unknown>> {
  const plan = planRow.plan as PlanPayload
  if (plan.missing.length > 0) throw new Error('计划缺少必填字段，不能执行')
  if (plan.conflicts.length > 0) throw new Error('计划存在名称冲突，不能执行')
  if (plan.secret_requests.length > 0) throw new Error('计划需要密钥，请先在设置页填写后再执行')
  const operations = planRow.operations as Step[]
  const refs = new Map<string, string>()
  const results: Array<Record<string, unknown>> = []
  for (const [index, step] of operations.entries()) {
    try {
      let createdId: string | null = null
      if (step.op === 'create_workspace') {
        const existing = step.reuse_existing
          ? listWorkspaces(db).find((item) => item.name === text(step.name))
          : null
        createdId = existing?.id ?? createWorkspace(db, { name: text(step.name) }).id
      } else if (step.op === 'create_access_node') {
        createdId = createAccessNode(db, {
          name: text(step.name),
          kind: text(step.kind) || 'jump',
          address: text(step.address) || null,
          configAlias: text(step.config_alias) || null,
          sshUser: text(step.ssh_user) || null,
          sshPort: step.ssh_port ? Number(step.ssh_port) : null,
          authMethod: text(step.auth_method) || 'agent',
          groupName: text(step.group_name) || null,
        }).id
      } else if (step.op === 'create_server') {
        const jumpAlias = text(step.jump_target)
        const jump = jumpAlias
          ? listServerTargets(db).find((item) => item.alias === jumpAlias || item.id === jumpAlias)
          : null
        createdId = createServerTarget(db, {
          alias: text(step.alias),
          name: text(step.name) || text(step.alias),
          address: text(step.address) || null,
          configAlias: text(step.config_alias) || null,
          sshUser: text(step.ssh_user) || null,
          sshPort: step.ssh_port ? Number(step.ssh_port) : null,
          identityFile: text(step.identity_file) || null,
          authMethod: text(step.auth_method) || 'agent',
          groupName: text(step.group_name) || null,
          jumpTargetId: jump?.id ?? null,
        }).id
      } else if (step.op === 'create_interaction_profile') {
        createdId = createInteractionProfile(db, {
          name: text(step.name),
          steps: text(step.steps),
          timeoutSeconds: step.timeout_seconds ? Number(step.timeout_seconds) : null,
        }).id
      } else if (step.op === 'create_connection_link') {
        const targetId = resolveValue(db, step.target ?? step.server, refs)
        if (!targetId) throw new Error('链路目标无法解析')
        const nodeIds = (Array.isArray(step.nodes) ? step.nodes : [])
          .map((item) => resolveValue(db, item, refs))
          .filter((item): item is string => Boolean(item))
        createdId = createConnectionLink(db, {
          name: text(step.name),
          targetId,
          nodeIds,
          groupName: text(step.group_name) || null,
        }).id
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
      if (step.ref && createdId) refs.set(String(step.ref), createdId)
      if (step.alias && createdId) refs.set(text(step.alias), createdId)
      results.push({ index, op: step.op, status: 'succeeded', id: createdId })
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
    '查询当前 Agent 的配置对象：工作区、服务器、接入节点（跳板/堡垒机）、连接链路、交互流程、OTP 凭据和分组。只读，不返回密码或 OTP 种子。新建配置前先用它检查是否已存在、复用已有对象。',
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
    '把自然语言配置需求整理成结构化计划（草稿），不写配置。缺失字段在 missing、冲突在 conflicts、密钥需求在 secret_requests 中返回；展示给用户确认后再调用 config_apply。',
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
              },
              reuse_existing: { type: 'boolean' },
              name: { type: 'string' },
              alias: { type: 'string' },
              kind: { type: 'string', enum: ['jump', 'bastion'] },
              address: { type: 'string' },
              ssh_user: { type: 'string' },
              ssh_port: { type: 'integer' },
              auth_method: { type: 'string', enum: ['key', 'password', 'agent'] },
              identity_file: { type: 'string' },
              config_alias: { type: 'string' },
              group_name: { type: 'string' },
              description: { type: 'string' },
              compat_mode: { type: 'string', enum: ['native', 'tssh', 'native_tssh'] },
              interaction_profile_name: { type: 'string' },
              interaction_vars: { type: 'object' },
              otp_credential_id: { type: 'string' },
              jump_target: { type: 'string' },
              target: { type: 'string' },
              nodes: { type: 'array', items: { type: 'string' } },
              resource_strategy: { type: 'string', enum: ['index', 'match'] },
              resource_value: { type: 'string' },
              expected_address: { type: 'string' },
              account_prompt: { type: 'string' },
              password_prompt: { type: 'string' },
              steps: { type: 'string' },
              timeout_seconds: { type: 'integer' },
              workspace: { type: 'string' },
              server: { type: 'string' },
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
    '执行一个已生成且用户已确认的配置计划。必须提供 config_plan 返回的 plan_id；计划缺少密钥或存在冲突时不会执行。',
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
          db.insert(configPlans)
            .values({
              id,
              title: plan.title,
              workspaceId: plan.workspace_id,
              operations,
              plan,
              planHash: hashSteps(operations),
              status: 'planned',
              createdBy: 'agent',
              updatedAt: sqliteNow(),
            })
            .run()
          return json({ ok: true, plan: { plan_id: id, ...plan } })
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
