import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applySchema,
  createSession,
  openDatabase,
  readSchemaFile,
  type DatabaseHandle,
} from '@ops-agent/core-db'
import { createRpcGateway } from '@ops-agent/rpc'

import { buildApp } from '../src/app'
import { createRpcServices } from '../src/rpc-registry'

const schemaPath = resolve(process.cwd(), '..', 'contracts', 'schema.sql')
const handles: DatabaseHandle[] = []
const dirs: string[] = []

function createDatabase(): DatabaseHandle {
  const dir = mkdtempSync(join(tmpdir(), 'ops-agent-session-settings-'))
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

describe('会话级选择持久化', () => {
  it('REST 与 RPC 都能保存并回读服务器/技能/MCP 选择', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null, logger: false })
    await app.ready()
    const gateway = createRpcGateway({ services: createRpcServices(db) })
    const created = createSession(db, { title: '选择测试' })

    const rest = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${created.id}`,
      payload: {
        project_aliases: ['nas', 'tokyo'],
        project_alias: 'nas',
        skill_item_ids: ['skill-1'],
        mcp_server_ids: ['mcp-1'],
      },
    })
    expect(rest.statusCode).toBe(200)
    const restBody = rest.json() as Record<string, unknown>
    expect(restBody.project_aliases).toEqual(['nas', 'tokyo'])
    expect(restBody.project_alias).toBe('nas')
    expect(restBody.skill_item_ids).toEqual(['skill-1'])
    expect(restBody.mcp_server_ids).toEqual(['mcp-1'])

    const rpc = (await gateway.invoke('sessions.update', {
      session_id: created.id,
      patch: {
        project_aliases: ['xinjiapo'],
        project_alias: 'xinjiapo',
        skill_item_ids: [],
        mcp_server_ids: null,
      },
    })) as Record<string, unknown>
    expect(rpc.project_aliases).toEqual(['xinjiapo'])
    expect(rpc.project_alias).toBe('xinjiapo')
    expect(rpc.skill_item_ids).toEqual([])
    expect(rpc.mcp_server_ids).toBeNull()
    await app.close()
  })
})

describe('模型删除后的会话引用', () => {
  it('删除模型条目会清空会话的 model_entry_id', async () => {
    const { db } = createDatabase()
    const app = buildApp({ db, apiToken: null, logger: false })
    await app.ready()
    const gateway = createRpcGateway({ services: createRpcServices(db) })
    const provider = (await gateway.invoke('settings.model-providers.create', {
      name: '临时',
      base_url: 'https://example.invalid/v1',
      protocol: 'openai',
    })) as Record<string, unknown>
    const entry = (await gateway.invoke('settings.model-providers.models.create', {
      provider_id: provider.id,
      model_id: 'probe-model',
      display_name: 'probe',
    })) as Record<string, unknown>
    const session = createSession(db, { title: '绑定' })
    await gateway.invoke('sessions.update', {
      session_id: session.id,
      patch: { model_entry_id: entry.id },
    })

    await gateway.invoke('settings.model-entries.delete', { entry_id: entry.id })
    const after = (await gateway.invoke('sessions.list', {})) as Array<Record<string, unknown>>
    const row = after.find((item) => item.id === session.id)
    expect(row?.model_entry_id).toBeNull()
    expect(row?.model_provider_id).toBeNull()
    await app.close()
  })
})
