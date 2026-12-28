import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  configPlanSecrets,
  configPlans,
  createAccessNode,
  createConnectionLink,
  createInteractionProfile,
  createRun,
  createServerTarget,
  createSession,
  getServerTarget,
  listAccessNodes,
  listConnectionLinks,
  listInteractionProfiles,
  listServerTargets,
  listWorkspaces,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { buildConfigTools } from '../src/config-tools'
import { createSystemPrompt } from '../src/prompt'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function setup(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-config-tools-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function savePlanSecret(db: OpsDatabase, planId: string, key: string, ciphertext: string): void {
  db.insert(configPlanSecrets)
    .values({ id: randomUUID(), planId, secretKey: key, ciphertext })
    .run()
}

describe('配置助手工具', () => {
  it('列出配置对象并按关键字过滤', async () => {
    const { db } = setup()
    const tools = buildConfigTools(db)
    const created = await tools.execute.config_plan!({
      title: '建工作区',
      operations: [{ op: 'create_workspace', name: '运维项目' }],
    })
    expect(JSON.parse(created).ok).toBe(true)
    await tools.execute.config_apply!({ plan_id: JSON.parse(created).plan.plan_id })
    const list = JSON.parse(await tools.execute.config_list!({ kind: 'workspaces', query: '运维' }))
    expect(list.count).toBe(1)
    expect(list.items[0].name).toBe('运维项目')
  })

  it('计划返回缺失字段、冲突与密钥需求', async () => {
    const { db } = setup()
    const tools = buildConfigTools(db)
    const first = JSON.parse(
      await tools.execute.config_plan!({
        title: '第一台',
        operations: [{ op: 'create_server', alias: 'web-1', address: '10.0.0.1' }],
      }),
    )
    expect(first.ok).toBe(true)
    await tools.execute.config_apply!({ plan_id: first.plan.plan_id })

    const plan = JSON.parse(
      await tools.execute.config_plan!({
        title: '冲突计划',
        operations: [
          { op: 'create_server', alias: 'web-1', address: '10.0.0.2' },
          { op: 'create_server', alias: 'web-2', auth_method: 'password' },
          { op: 'create_access_node', name: '跳板' },
        ],
      }),
    )
    expect(plan.ok).toBe(true)
    expect(plan.plan.conflicts.length).toBeGreaterThan(0)
    expect(plan.plan.missing.some((item: any) => item.field === 'address')).toBe(true)
    expect(plan.plan.secret_requests.some((item: any) => item.field === 'password')).toBe(true)
    const applied = JSON.parse(await tools.execute.config_apply!({ plan_id: plan.plan.plan_id }))
    expect(applied.ok).toBe(false)
  })

  it('test_server 连接失败时把步骤标记为失败', async () => {
    const { db } = setup()
    const tools = buildConfigTools(db)
    const created = JSON.parse(
      await tools.execute.config_plan!({
        title: '测试计划',
        operations: [
          {
            op: 'create_server',
            alias: 'local-only',
            name: '本机',
            address: '127.0.0.1',
            ssh_port: 1,
            ref: 'srv',
          },
          { op: 'test_server', server: 'srv' },
        ],
      }),
    )
    const applied = JSON.parse(await tools.execute.config_apply!({ plan_id: created.plan.plan_id }))
    expect(applied.ok).toBe(false)
    expect(JSON.stringify(applied)).toMatch(/SSH|拒绝|refused|退出码/)
  })

  it('执行计划后写入工作区和服务器并标记 applied', async () => {
    const { db } = setup()
    const tools = buildConfigTools(db)
    const created = JSON.parse(
      await tools.execute.config_plan!({
        title: '新建链路',
        operations: [
          { op: 'create_workspace', name: '新项目', ref: 'ws' },
          { op: 'create_server', alias: 'api-1', name: 'API', address: '10.1.1.1', ref: 'srv' },
          { op: 'bind_server', workspace: 'ws', server: 'srv' },
        ],
      }),
    )
    expect(created.ok).toBe(true)
    const applied = JSON.parse(await tools.execute.config_apply!({ plan_id: created.plan.plan_id }))
    expect(applied.ok).toBe(true)
    expect(listWorkspaces(db)).toHaveLength(1)
    expect(listServerTargets(db)).toHaveLength(1)
    const row = db.select().from(configPlans).all()[0] as any
    expect(row.status).toBe('applied')
    const again = JSON.parse(await tools.execute.config_apply!({ plan_id: created.plan.plan_id }))
    expect(again.ok).toBe(false)
  })
})

describe('配置助手工具 - 修改已有配置', () => {
  it('update_server 计划展示变更前后，填写密钥后应用修改', async () => {
    const { db } = setup()
    const tools = buildConfigTools(db)
    const jump = createServerTarget(db, {
      alias: '10.36.16.190',
      name: '公司台式',
      address: '10.36.16.190',
      sshUser: 'yixiaoping',
      sshPort: 22,
      authMethod: 'password',
    })
    const profile = createInteractionProfile(db, {
      name: '残联设备网关',
      steps: '选择要访问的设备 => 0',
    })
    const target = createServerTarget(db, {
      alias: 'canlian',
      name: 'canlian',
      address: '10.51.0.89',
      sshUser: 'yixiaoping',
      sshPort: 222,
      authMethod: 'agent',
    })

    const planned = JSON.parse(
      await tools.execute.config_plan!({
        title: '修改 canlian 连接配置',
        operations: [
          {
            op: 'update_server',
            server: 'canlian',
            jump_target_id: '10.36.16.190',
            auth_method: 'password',
            interaction_profile_id: '残联设备网关',
          },
        ],
      }),
    )
    expect(planned.ok).toBe(true)
    const plan = planned.plan
    expect(plan.steps[0].title).toBe('修改服务器 canlian')
    expect(plan.steps[0].summary).toContain('跳板机')
    expect(plan.steps[0].summary).toContain('公司台式 (10.36.16.190)')
    const changes = plan.steps[0].changes as Array<{
      field: string
      before: unknown
      after: unknown
      after_label?: string
    }>
    expect(changes.find((change) => change.field === 'jump_target_id')).toMatchObject({
      before: null,
      after: jump.id,
      after_label: '公司台式 (10.36.16.190)',
    })
    expect(changes.find((change) => change.field === 'auth_method')).toMatchObject({
      before: 'agent',
      after: 'password',
    })
    expect(changes.find((change) => change.field === 'interaction_profile_id')).toMatchObject({
      before: null,
      after: profile.id,
      after_label: '残联设备网关',
    })
    expect(changes.find((change) => change.field === 'password')).toBeTruthy()
    expect(plan.secret_requests).toHaveLength(1)
    expect(plan.secret_requests[0]).toMatchObject({
      key: 'password:0',
      field: 'password',
      kind: 'password',
      target: 'canlian',
    })
    expect(plan.secret_requests[0].label).toContain('canlian')
    expect(plan.missing).toEqual([])
    expect(plan.conflicts).toEqual([])
    expect(plan.status).toBe('needs_secrets')

    const beforeSecret = JSON.parse(await tools.execute.config_apply!({ plan_id: plan.plan_id }))
    expect(beforeSecret.ok).toBe(false)
    expect(beforeSecret.error).toContain('密钥')

    savePlanSecret(db, plan.plan_id, 'password:0', 'enc:canlian-password')
    const applied = JSON.parse(await tools.execute.config_apply!({ plan_id: plan.plan_id }))
    expect(applied.ok).toBe(true)
    expect(applied.results[0]).toMatchObject({
      op: 'update_server',
      status: 'succeeded',
      id: target.id,
    })
    const updated = getServerTarget(db, target.id)!
    expect(updated.jumpTargetId).toBe(jump.id)
    expect(updated.authMethod).toBe('password')
    expect(updated.interactionProfileId).toBe(profile.id)
    expect(updated.passwordCiphertext).toBe('enc:canlian-password')
    expect(updated.address).toBe('10.51.0.89')
    expect(updated.sshPort).toBe(222)
    expect(updated.sshUser).toBe('yixiaoping')
  })

  it('update_server 支持 host/port/user/name，并返回冲突与缺失', async () => {
    const { db } = setup()
    const tools = buildConfigTools(db)
    const server = createServerTarget(db, {
      alias: 'web-1',
      name: 'Web',
      address: '10.0.0.1',
      sshUser: 'root',
      sshPort: 22,
      authMethod: 'key',
    })
    createServerTarget(db, { alias: 'web-2', name: 'Web2', address: '10.0.0.2' })

    const planned = JSON.parse(
      await tools.execute.config_plan!({
        title: '改地址端口用户',
        operations: [
          {
            op: 'update_server',
            server: 'web-1',
            host: '10.0.0.9',
            port: 2222,
            user: 'deploy',
            name: 'Web 新',
          },
        ],
      }),
    )
    expect(planned.ok).toBe(true)
    expect(planned.plan.status).toBe('ready')
    const changes = planned.plan.steps[0].changes as Array<{
      field: string
      before: unknown
      after: unknown
    }>
    expect(changes.find((change) => change.field === 'address')).toMatchObject({
      before: '10.0.0.1',
      after: '10.0.0.9',
    })
    expect(changes.find((change) => change.field === 'ssh_port')).toMatchObject({
      before: 22,
      after: 2222,
    })
    expect(changes.find((change) => change.field === 'ssh_user')).toMatchObject({
      before: 'root',
      after: 'deploy',
    })
    expect(changes.find((change) => change.field === 'name')).toMatchObject({
      before: 'Web',
      after: 'Web 新',
    })
    const applied = JSON.parse(await tools.execute.config_apply!({ plan_id: planned.plan.plan_id }))
    expect(applied.ok).toBe(true)
    expect(getServerTarget(db, server.id)).toMatchObject({
      address: '10.0.0.9',
      sshPort: 2222,
      sshUser: 'deploy',
      name: 'Web 新',
    })

    const a = createServerTarget(db, { alias: 'a', name: 'A', address: '10.0.0.3' })
    createServerTarget(db, {
      alias: 'b',
      name: 'B',
      address: '10.0.0.4',
      jumpTargetId: a.id,
    })
    const conflictPlan = JSON.parse(
      await tools.execute.config_plan!({
        title: '冲突',
        operations: [
          { op: 'update_server', server: 'web-1', new_alias: 'web-2' },
          { op: 'update_server', server: 'web-1', jump_target_id: 'web-1' },
          { op: 'update_server', server: 'a', jump_target_id: 'b' },
          { op: 'update_server', server: 'missing', name: 'x' },
          { op: 'update_server', server: 'web-1', jump_target_id: 'nope' },
          { op: 'update_server', server: 'web-1' },
          { op: 'update_server', server: 'web-1', host: '' },
        ],
      }),
    )
    expect(conflictPlan.ok).toBe(true)
    expect(conflictPlan.plan.status).toBe('invalid')
    expect(
      conflictPlan.plan.conflicts.some((item: { message: string }) =>
        item.message.includes('服务器别名已存在'),
      ),
    ).toBe(true)
    expect(
      conflictPlan.plan.conflicts.some((item: { message: string }) =>
        item.message.includes('不能指向服务器自身'),
      ),
    ).toBe(true)
    expect(
      conflictPlan.plan.conflicts.some((item: { message: string }) =>
        item.message.includes('循环'),
      ),
    ).toBe(true)
    expect(
      conflictPlan.plan.missing.some((item: { field: string }) => item.field === 'server'),
    ).toBe(true)
    expect(
      conflictPlan.plan.missing.some((item: { field: string }) => item.field === 'jump_target_id'),
    ).toBe(true)
    expect(
      conflictPlan.plan.missing.some((item: { field: string }) => item.field === 'changes'),
    ).toBe(true)
    expect(
      conflictPlan.plan.missing.some((item: { field: string }) => item.field === 'address'),
    ).toBe(true)
    const blocked = JSON.parse(
      await tools.execute.config_apply!({ plan_id: conflictPlan.plan.plan_id }),
    )
    expect(blocked.ok).toBe(false)
  })

  it('update_server 不接收明文密码，只生成 secret_requests', async () => {
    const { db } = setup()
    const tools = buildConfigTools(db)
    const server = createServerTarget(db, {
      alias: 'pw-srv',
      name: 'PW',
      address: '10.0.0.5',
      authMethod: 'agent',
    })
    const planned = JSON.parse(
      await tools.execute.config_plan!({
        title: '改密码',
        operations: [
          {
            op: 'update_server',
            server: 'pw-srv',
            auth_method: 'password',
            password: 'plain-secret-123',
          },
        ],
      }),
    )
    expect(planned.ok).toBe(true)
    expect(JSON.stringify(planned)).not.toContain('plain-secret-123')
    expect(planned.plan.warnings.some((warning: string) => warning.includes('明文密码'))).toBe(true)
    expect(planned.plan.secret_requests[0]).toMatchObject({
      key: 'password:0',
      field: 'password',
    })
    const row = db.select().from(configPlans).all().at(-1) as {
      operations: unknown
      plan: unknown
    }
    expect(JSON.stringify(row.operations)).not.toContain('plain-secret-123')
    expect(JSON.stringify(row.plan)).not.toContain('plain-secret-123')
    const failed = JSON.parse(await tools.execute.config_apply!({ plan_id: planned.plan.plan_id }))
    expect(failed.ok).toBe(false)
    savePlanSecret(db, planned.plan.plan_id, 'password:0', 'enc:pw')
    const applied = JSON.parse(await tools.execute.config_apply!({ plan_id: planned.plan.plan_id }))
    expect(applied.ok).toBe(true)
    expect(getServerTarget(db, server.id)!.passwordCiphertext).toBe('enc:pw')
  })

  it('update_access_node / update_interaction_profile / update_connection_link 计划与应用', async () => {
    const { db } = setup()
    const tools = buildConfigTools(db)
    const node = createAccessNode(db, {
      name: 'jump-1',
      kind: 'jump',
      address: '10.0.0.10',
      sshUser: 'root',
      sshPort: 22,
      authMethod: 'key',
    })
    createAccessNode(db, { name: 'jump-2', kind: 'jump', address: '10.0.0.13' })
    const profile = createInteractionProfile(db, {
      name: 'flow-1',
      steps: 'a => 1',
      timeoutSeconds: 12,
    })
    createInteractionProfile(db, { name: 'flow-2', steps: 'x => 1' })
    const server = createServerTarget(db, { alias: 'srv-1', name: 'SRV', address: '10.0.0.11' })
    const link = createConnectionLink(db, { name: 'link-1', targetId: server.id, nodeIds: [] })
    createConnectionLink(db, { name: 'link-2', targetId: server.id })

    const planned = JSON.parse(
      await tools.execute.config_plan!({
        title: '批量修改',
        operations: [
          {
            op: 'update_access_node',
            access_node: 'jump-1',
            host: '10.0.0.12',
            port: 2200,
            user: 'ops',
            kind: 'bastion',
          },
          {
            op: 'update_interaction_profile',
            interaction_profile: 'flow-1',
            steps: 'a => 1\nb => 2',
            timeout_seconds: 30,
          },
          {
            op: 'update_connection_link',
            connection_link: 'link-1',
            target: 'srv-1',
            nodes: ['jump-1'],
            resource_strategy: 'index',
            resource_value: '2',
          },
        ],
      }),
    )
    expect(planned.ok).toBe(true)
    expect(planned.plan.steps).toHaveLength(3)
    expect(
      planned.plan.steps[0].changes.some((change: { field: string }) => change.field === 'address'),
    ).toBe(true)
    expect(
      planned.plan.steps[1].changes.some((change: { field: string }) => change.field === 'steps'),
    ).toBe(true)
    expect(
      planned.plan.steps[2].changes.some((change: { field: string }) => change.field === 'nodes'),
    ).toBe(true)
    const applied = JSON.parse(await tools.execute.config_apply!({ plan_id: planned.plan.plan_id }))
    expect(applied.ok).toBe(true)
    expect(listAccessNodes(db).find((item) => item.id === node.id)).toMatchObject({
      address: '10.0.0.12',
      sshPort: 2200,
      sshUser: 'ops',
      kind: 'bastion',
    })
    expect(listInteractionProfiles(db).find((item) => item.id === profile.id)).toMatchObject({
      steps: 'a => 1\nb => 2',
      timeoutSeconds: 30,
    })
    expect(listConnectionLinks(db).find((item) => item.id === link.id)).toMatchObject({
      targetId: server.id,
      nodeIds: [node.id],
      resourceStrategy: 'index',
      resourceValue: '2',
    })

    const conflicts = JSON.parse(
      await tools.execute.config_plan!({
        title: '冲突',
        operations: [
          { op: 'update_access_node', access_node: 'jump-1', new_name: 'jump-2' },
          { op: 'update_interaction_profile', interaction_profile: 'flow-1', new_name: 'flow-2' },
          { op: 'update_connection_link', connection_link: 'link-1', new_name: 'link-2' },
          { op: 'update_connection_link', connection_link: 'link-1', target: 'missing' },
          { op: 'update_connection_link', connection_link: 'link-1', nodes: ['missing-node'] },
        ],
      }),
    )
    expect(
      conflicts.plan.conflicts.some((item: { message: string }) =>
        item.message.includes('接入节点已存在'),
      ),
    ).toBe(true)
    expect(
      conflicts.plan.conflicts.some((item: { message: string }) =>
        item.message.includes('交互流程已存在'),
      ),
    ).toBe(true)
    expect(
      conflicts.plan.conflicts.some((item: { message: string }) =>
        item.message.includes('连接链路已存在'),
      ),
    ).toBe(true)
    expect(conflicts.plan.missing.some((item: { field: string }) => item.field === 'target')).toBe(
      true,
    )
    expect(conflicts.plan.missing.some((item: { field: string }) => item.field === 'nodes')).toBe(
      true,
    )
  })

  it('update_server 切到密码认证但已有密码时不重复索取密钥', async () => {
    const { db } = setup()
    const tools = buildConfigTools(db)
    const server = createServerTarget(db, {
      alias: 'has-pw',
      name: 'HasPW',
      address: '10.0.0.6',
      authMethod: 'agent',
      passwordCiphertext: 'enc:existing',
    })
    const planned = JSON.parse(
      await tools.execute.config_plan!({
        title: '切密码认证',
        operations: [{ op: 'update_server', server: 'has-pw', auth_method: 'password' }],
      }),
    )
    expect(planned.ok).toBe(true)
    expect(planned.plan.status).toBe('ready')
    expect(planned.plan.secret_requests).toEqual([])
    const applied = JSON.parse(await tools.execute.config_apply!({ plan_id: planned.plan.plan_id }))
    expect(applied.ok).toBe(true)
    expect(getServerTarget(db, server.id)).toMatchObject({
      authMethod: 'password',
      passwordCiphertext: 'enc:existing',
    })
  })

  it('create_server 需要密码时填写密钥后可执行', async () => {
    const { db } = setup()
    const tools = buildConfigTools(db)
    const planned = JSON.parse(
      await tools.execute.config_plan!({
        title: '新建密码服务器',
        operations: [
          { op: 'create_server', alias: 'pw-new', address: '10.0.0.20', auth_method: 'password' },
        ],
      }),
    )
    expect(planned.ok).toBe(true)
    expect(planned.plan.secret_requests[0]).toMatchObject({
      key: 'password:0',
      field: 'password',
    })
    const failed = JSON.parse(await tools.execute.config_apply!({ plan_id: planned.plan.plan_id }))
    expect(failed.ok).toBe(false)
    savePlanSecret(db, planned.plan.plan_id, 'password:0', 'enc:new-pw')
    const applied = JSON.parse(await tools.execute.config_apply!({ plan_id: planned.plan.plan_id }))
    expect(applied.ok).toBe(true)
    const row = listServerTargets(db).find((item) => item.alias === 'pw-new')!
    expect(row.passwordCiphertext).toBe('enc:new-pw')
  })

  it('update_server 支持引用同计划新建的跳板机', async () => {
    const { db } = setup()
    const tools = buildConfigTools(db)
    const target = createServerTarget(db, {
      alias: 'canlian',
      name: 'canlian',
      address: '10.51.0.89',
    })
    const planned = JSON.parse(
      await tools.execute.config_plan!({
        title: '新建跳板并关联',
        operations: [
          { op: 'create_server', alias: 'jump-new', address: '10.0.0.30', ref: 'jump' },
          { op: 'update_server', server: 'canlian', jump_target_id: 'jump' },
        ],
      }),
    )
    expect(planned.ok).toBe(true)
    expect(planned.plan.missing).toEqual([])
    const applied = JSON.parse(await tools.execute.config_apply!({ plan_id: planned.plan.plan_id }))
    expect(applied.ok).toBe(true)
    const jump = listServerTargets(db).find((item) => item.alias === 'jump-new')!
    expect(getServerTarget(db, target.id)!.jumpTargetId).toBe(jump.id)
  })

  it('config_apply 始终需要人工审批，config_plan/config_list 只读', () => {
    const { db } = setup()
    const tools = buildConfigTools(db)
    const byName = new Map(tools.definitions.map((item) => [item.name, item]))
    expect(byName.get('config_list')).toMatchObject({
      read_only: true,
      requires_approval: false,
    })
    expect(byName.get('config_plan')).toMatchObject({
      read_only: true,
      requires_approval: false,
    })
    expect(byName.get('config_apply')).toMatchObject({
      read_only: false,
      requires_approval: true,
    })
    expect(byName.get('config_plan')?.description).toContain('修改')
    expect(byName.get('config_plan')?.description).toContain('update_')
    expect(byName.get('config_apply')?.description).toContain('人工审批')
  })

  it('系统提示包含配置变更指引', () => {
    const { db } = setup()
    const session = createSession(db, { title: '配置' })
    const run = createRun(db, { sessionId: session.id, question: 'A' })
    const prompt = createSystemPrompt({ db })(run.id) ?? ''
    expect(prompt).toContain('config_plan')
    expect(prompt).toContain('update_')
    expect(prompt).toContain('不要因为看不到就认为没有写接口')
  })
})
