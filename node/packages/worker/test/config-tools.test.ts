import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  configPlans,
  listServerTargets,
  listWorkspaces,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'

import { buildConfigTools } from '../src/config-tools'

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
