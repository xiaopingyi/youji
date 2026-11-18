import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  checkRules,
  createWorkspace,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
  type OpsDatabase,
} from '@ops-agent/core-db'

import { createPage, getPage, listPages } from '../src/services/wiki-pages'
import { createRpcBatchDServices } from '../src/services/rpc-batch-d'
// 冒烟对象是被服务端真实装配的 RPC 面：approvals / agent / sessions / runs 的处理器
// 只存在于 server 的 rpc-registry，本地拼装 batch 无法覆盖，故直接复用该注册表。
import { createRpcServices } from '../../server/src/rpc-registry'
import { createRpcGateway } from '@ops-agent/rpc'
const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): OpsDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-rpc-batches-'))
  dirs.push(dir)
  const handle = openDatabase(join(dir, 'test.db'))
  applySchema(handle.sqlite, readSchemaFile(schemaPath))
  handles.push(handle)
  return handle.db
}

afterEach(() => {
  for (const handle of handles.splice(0)) handle.sqlite.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('wiki pages service', () => {
  it('creates a page with initial version, lists it, and rejects duplicates', () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '测试空间', folders: [] })
    const input = {
      workspaceId: workspace.id,
      scopeType: 'server',
      scopeId: 'host-1',
      category: 'overview',
      title: '主机概览',
      contentMd: '初始内容',
    }
    const created = createPage(db, input)
    expect(created.currentVersion).toBe(1)
    expect(getPage(db, created.id)?.title).toBe('主机概览')
    expect(listPages(db, { workspaceId: workspace.id })).toHaveLength(1)
    expect(() => createPage(db, input)).toThrowError(/已存在/)
  })
})

describe('ops rules services', () => {
  it('resets check rules to the 40 builtin definitions', () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '规则空间', folders: [] })
    const services = createRpcBatchDServices(db)
    const checkRuleOps = services['ops.check-rules']!
    const result = checkRuleOps.reset!({ workspace_id: workspace.id }) as {
      deleted: number
      rules: unknown[]
    }
    expect(result.deleted).toBe(0)
    expect(db.select().from(checkRules).all()).toHaveLength(40)
  })

  it('imports and exports alert rules within a workspace', () => {
    const db = createDatabase()
    const workspace = createWorkspace(db, { name: '告警空间', folders: [] })
    const services = createRpcBatchDServices(db)
    const alertRuleOps = services['ops.alert-rules']!
    alertRuleOps.import!({
      workspace_id: workspace.id,
      rules: [
        {
          name: 'CPU 持续偏高',
          metric: 'cpu.percent',
          comparator: '>',
          threshold: 90,
          severity: 'warning',
        },
      ],
    })
    const exported = alertRuleOps.export!({ workspace_id: workspace.id }) as {
      rules: Array<{ name: string; workspace_id: string }>
    }
    expect(exported.rules.map((rule) => rule.name)).toEqual(['CPU 持续偏高'])
    expect(exported.rules[0]?.workspace_id).toBe(workspace.id)
  })
})

/** 每个域各挑一个真实方法：不为 404（manifest 缺方法），也不为「尚未迁移」。 */
const smokeCases = [
  'sessions.list',
  'runs.active.list',
  'approvals.decision.create',
  'knowledge.documents.list',
  'ops.wiki.pages.list',
  'ops.check-rules.list',
  'settings.model-providers.list',
  'workspaces.list',
  'agent.me.list',
  'config-plans.list',
]

describe('rpc domain smoke', () => {
  it('answers each domain with a real handler', async () => {
    const db = createDatabase()
    const services = createRpcServices(db)
    const gateway = createRpcGateway({ services })
    for (const rpc of smokeCases) {
      const serviceKey = Object.keys(services)
        .filter((key) => rpc.startsWith(`${key}.`))
        .sort((a, b) => b.length - a.length)[0]
      expect(serviceKey, rpc).toBeTruthy()
      expect(typeof services[serviceKey!]?.[rpc.slice(serviceKey!.length + 1)], rpc).toBe(
        'function',
      )
      try {
        await gateway.invoke(rpc, {})
      } catch (error) {
        const { code, message } = error as { code?: string; message?: string }
        expect(message ?? '', rpc).not.toContain('尚未迁移')
        expect(message ?? '', rpc).not.toContain('未知 RPC 方法')
        expect(code, `${rpc}: ${message}`).not.toBe('not_found')
      }
    }
  })

  it('agent.me 的鉴权失败不是 RpcError（契约 §2 缺口）', async () => {
    const db = createDatabase()
    const gateway = createRpcGateway({ services: createRpcServices(db) })
    const error = (await gateway.invoke('agent.me.list', {}).catch((e: unknown) => e)) as {
      name: string
      code?: string
      statusCode?: number
    }
    // 真实差异：core-agent 抛 AgentAuthError（只有 statusCode=401），
    // 契约要求错误载荷带 code='unauthenticated'，RPC 侧只能退化为 internal。
    expect(error.name).toBe('AgentAuthError')
    expect(error.statusCode).toBe(401)
    expect(error.code).toBeUndefined()
  })
})
